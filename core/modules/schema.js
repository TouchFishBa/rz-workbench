'use strict';
/* ============================================================
 * Schema：字段定义 / 校验 / 通用查询执行器  ·  Node / 浏览器同构
 * 模块声明式定义的数据结构，Agent 通过它自动理解与校验数据。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util;

  const TYPES = ['text', 'textarea', 'number', 'enum', 'tags', 'url', 'date', 'datetime', 'boolean', 'image'];
  const SYSTEM_FIELDS = ['id', 'createdAt', 'updatedAt', '_sample'];

  /** 补全 schema 默认值 */
  function normalize(schema, def) {
    const s = U.clone(schema || {});
    s.fields = Array.isArray(s.fields) ? s.fields : [];
    s.fields = s.fields.map((f) => ({
      key: U.str(f.key), label: U.str(f.label) || U.str(f.key),
      type: TYPES.includes(f.type) ? f.type : 'text',
      required: !!f.required,
      autoNow: !!f.autoNow,
      options: Array.isArray(f.options) ? f.options.slice() : [],
      default: f.default === undefined ? null : f.default,
      placeholder: U.str(f.placeholder),
      hint: U.str(f.hint),
      agentHint: U.str(f.agentHint),
    })).filter((f) => f.key && !SYSTEM_FIELDS.includes(f.key));
    s.primary = U.str(s.primary) || (s.fields[0] && s.fields[0].key) || 'id';
    s.dateField = U.str(s.dateField) || (s.fields.find((f) => f.type === 'datetime' || f.type === 'date') || {}).key || 'createdAt';
    s.amountField = U.str(s.amountField) || (s.fields.find((f) => f.type === 'number') || {}).key || '';
    s.tagField = U.str(s.tagField) || (s.fields.find((f) => f.type === 'tags') || {}).key || '';
    // 主键/时间轴等指向的字段被删除时自动兜底，避免悬空引用（用户有权删任何字段）
    const has = (k) => s.fields.some((f) => f.key === k);
    if (!has(s.primary)) s.primary = (s.fields[0] && s.fields[0].key) || 'id';
    if (!has(s.dateField) && s.dateField !== 'createdAt') s.dateField = (s.fields.find((f) => f.type === 'datetime' || f.type === 'date') || {}).key || 'createdAt';
    if (!has(s.amountField)) s.amountField = (s.fields.find((f) => f.type === 'number') || {}).key || '';
    if (!has(s.tagField)) s.tagField = (s.fields.find((f) => f.type === 'tags') || {}).key || '';
    s.title = U.str(s.title) || (def && def.metadata && def.metadata.name) || '记录';
    return s;
  }

  function findField(schema, key) { return schema.fields.find((f) => f.key === key) || null; }

  /** 单字段类型转换，返回 { value, error } */
  function coerce(field, raw) {
    const v = raw;
    if (v === null || v === undefined || v === '') {
      if (field.required) return { error: `${field.label}不能为空` };
      return { value: field.default !== null ? U.clone(field.default) : (field.type === 'tags' ? [] : '') };
    }
    switch (field.type) {
      case 'number': {
        const n = Number(String(v).replace(/[,¥\s]/g, ''));
        if (!Number.isFinite(n)) return { error: `${field.label}必须是数字` };
        return { value: n };
      }
      case 'boolean': return { value: v === true || v === 'true' || v === 1 || v === '1' || v === 'on' };
      case 'tags': return { value: U.splitTags(v) };
      case 'enum': {
        const s = U.str(v);
        if (field.options.length && !field.options.some((o) => U.str(o.value !== undefined ? o.value : o) === s)) {
          // 状态不写死：出现新的合法语义值（如「已过期」）时先放行，
          // 由 BaseModule 把这个值补进字段 options，下拉框和看板随后自动多出一列。
          return { value: s, extraOption: s };
        }
        return { value: s };
      }
      case 'url': {
        const s = U.str(v);
        if (!/^https?:\/\//i.test(s)) return { error: `${field.label}必须以 http:// 或 https:// 开头` };
        return { value: s };
      }
      case 'image': {
        const s = U.str(v);
        if (!/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(s)) return { error: `${field.label}必须是上传的图片` };
        if (s.length > 2_000_000) return { error: `${field.label}图片过大，请换一张小一点的` };
        return { value: s };
      }
      case 'date':
      case 'datetime': {
        const t = U.toTime(v);
        if (t === null) return { error: `${field.label}时间格式无效` };
        return { value: t };
      }
      default: return { value: U.str(v, 2000) };
    }
  }

  /** 按 schema 白名单校验并规范化 payload；partial=true 时允许缺字段 */
  function validate(schema, payload, options) {
    const partial = !!(options && options.partial);
    const src = payload && typeof payload === 'object' ? payload : {};
    const value = {}, errors = [], newOptions = [];
    for (const field of schema.fields) {
      if (!Object.prototype.hasOwnProperty.call(src, field.key)) {
        if (!partial) {
          // autoNow 字段由 BaseModule 在落库前自动补当前时间，不要求调用方传入
          if (field.required && !field.autoNow) errors.push({ key: field.key, message: `${field.label}不能为空` });
          else if (field.default !== null) value[field.key] = U.clone(field.default);
          else value[field.key] = field.type === 'tags' ? [] : field.type === 'boolean' ? false : '';
        }
        continue;
      }
      const r = coerce(field, src[field.key]);
      if (r.error) errors.push({ key: field.key, message: r.error });
      else {
        value[field.key] = r.value;
        if (r.extraOption) newOptions.push({ key: field.key, value: r.extraOption });
      }
    }
    if (partial && Object.keys(src).length === 0) errors.push({ key: '', message: '没有需要更新的字段' });
    return { valid: errors.length === 0, value, errors, newOptions };
  }

  const RESERVED = new Set([
    'search', 'tags', 'from', 'to', 'minAmount', 'maxAmount', 'amountField', 'dateField',
    'limit', 'offset', 'sortBy', 'sortDir', 'id', 'aggregate', 'groupBy', 'period', 'stats',
    'filters', 'periodField', 'returnRaw', 'action', 'moduleId',
  ]);

  function rowTime(row, schema, params) {
    const key = U.str(params && params.dateField) || schema.dateField;
    return U.toTime(row[key]) || U.toTime(row.createdAt) || 0;
  }
  function rowAmount(row, schema, params) {
    const key = U.str(params && params.amountField) || schema.amountField;
    return key ? U.num(row[key]) : 0;
  }
  function rowText(row, schema) {
    return schema.fields.filter((f) => f.type !== 'tags' && f.type !== 'boolean' && f.type !== 'image')
      .map((f) => U.str(row[f.key])).join(' ').toLowerCase();
  }

  /**
   * 通用查询执行器：搜索 / 标签 / 时间范围 / 金额区间 / 字段等值 / 排序 / 分页 / 聚合。
   * 返回 { items, total, aggregate?, groups? }
   */
  function applyQuery(rows, params, schema) {
    const p = params && typeof params === 'object' ? params : {};
    const list = Array.isArray(rows) ? rows.slice() : [];
    const filters = p.filters && typeof p.filters === 'object' ? p.filters : {};
    let out = list.filter((row) => {
      if (!row || typeof row !== 'object') return false;
      if (p.id !== undefined && p.id !== null && p.id !== '' && row.id !== p.id) return false;
      if (p.search) {
        const q = U.str(p.search).toLowerCase();
        if (!rowText(row, schema).includes(q)) return false;
      }
      if (p.tags) {
        const wanted = U.splitTags(p.tags);
        const own = schema.tagField ? U.splitTags(row[schema.tagField]) : [];
        if (wanted.length && !wanted.some((t) => own.includes(t))) return false;
      }
      if (!U.inRange(rowTime(row, schema, p), { from: p.from, to: p.to })) return false;
      if (p.minAmount !== undefined && p.minAmount !== null && p.minAmount !== '') {
        if (rowAmount(row, schema, p) < U.num(p.minAmount)) return false;
      }
      if (p.maxAmount !== undefined && p.maxAmount !== null && p.maxAmount !== '') {
        if (rowAmount(row, schema, p) > U.num(p.maxAmount)) return false;
      }
      // 任意 schema 字段的等值 / 模糊筛选（p.<fieldKey> 或 p.filters.<fieldKey>）
      for (const f of schema.fields) {
        const wanted = Object.prototype.hasOwnProperty.call(filters, f.key) ? filters[f.key]
          : (!RESERVED.has(f.key) && Object.prototype.hasOwnProperty.call(p, f.key) ? p[f.key] : undefined);
        if (wanted === undefined || wanted === null || wanted === '') continue;
        const own = row[f.key];
        if (f.type === 'tags') {
          if (!U.splitTags(wanted).some((t) => U.splitTags(own).includes(t))) return false;
        } else if (f.type === 'number') {
          if (U.num(own) !== U.num(wanted)) return false;
        } else if (f.type === 'boolean') {
          if ((!!own) !== (wanted === true || wanted === 'true' || wanted === 1)) return false;
        } else if (!U.str(own).toLowerCase().includes(U.str(wanted).toLowerCase())) return false;
      }
      return true;
    });

    const total = out.length;
    const sortBy = U.str(p.sortBy) || schema.dateField;
    const dir = p.sortDir === 'asc' ? 1 : -1;
    const sortField = findField(schema, sortBy);
    out.sort((a, b) => {
      let x, y;
      if (sortBy === 'createdAt' || sortBy === 'updatedAt' || (sortField && (sortField.type === 'date' || sortField.type === 'datetime'))) {
        x = U.toTime(a[sortBy]) || 0; y = U.toTime(b[sortBy]) || 0;
      } else if (sortField && sortField.type === 'number') { x = U.num(a[sortBy]); y = U.num(b[sortBy]); }
      else { x = U.str(a[sortBy]); y = U.str(b[sortBy]); }
      return x === y ? 0 : (x > y ? dir : -dir);
    });

    const result = { items: out, total };
    if (p.aggregate) {
      const vals = out.map((r) => rowAmount(r, schema, p));
      if (p.aggregate === 'count') result.aggregate = out.length;
      else if (p.aggregate === 'avg') result.aggregate = out.length ? vals.reduce((a, b) => a + b, 0) / out.length : 0;
      else result.aggregate = vals.reduce((a, b) => a + b, 0);
    }
    if (p.groupBy) {
      const key = U.str(p.groupBy);
      const map = new Map();
      for (const r of out) {
        const k = key === schema.dateField ? U.dayKey(rowTime(r, schema, p), U.str(p.period) || 'day') : U.str(r[key]) || '未分类';
        const g = map.get(k) || { key: k, label: k, count: 0, amount: 0 };
        g.count++; g.amount += rowAmount(r, schema, p);
        map.set(k, g);
      }
      result.groups = [...map.values()].sort((a, b) => a.key.localeCompare(b.key));
    }
    const offset = Math.max(0, U.num(p.offset));
    const limit = p.limit === undefined || p.limit === null || p.limit === '' ? null : Math.max(0, U.num(p.limit));
    if (limit !== null) result.items = out.slice(offset, offset + limit);
    else if (offset) result.items = out.slice(offset);
    return result;
  }

  /** 给 Agent / LLM 的精简 schema 摘要 */
  function describeForAgent(schema) {
    return {
      primary: schema.primary, dateField: schema.dateField, amountField: schema.amountField,
      fields: schema.fields.map((f) => ({
        key: f.key, label: f.label, type: f.type, required: f.required,
        options: f.options.map((o) => U.str(o.value !== undefined ? o.value : o)),
        hint: f.agentHint || f.hint,
      })),
    };
  }

  const Schema = { TYPES, SYSTEM_FIELDS, normalize, findField, coerce, validate, applyQuery, describeForAgent };
  NS.Schema = Schema;
  if (typeof module === 'object' && module.exports) module.exports = Schema;
})(typeof globalThis !== 'undefined' ? globalThis : this);
