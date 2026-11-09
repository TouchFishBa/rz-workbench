'use strict';
/* ============================================================
 * BaseModule：所有模块的统一接口实现
 *   metadata / query(params) / mutate(action, payload) / schema
 *   生命周期 onInstall / onEnable / onDisable / onUninstall / onUpgrade
 * 声明式定义 + 钩子扩展，动态生成的模块自动获得完全一致的能力。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util, S = NS.Schema;

  const BASE_CAPABILITIES = ['query', 'create', 'update', 'delete', 'import', 'export', 'search'];

  class BaseModule {
    constructor(def, ctx) {
      const c = ctx || {};
      this.def = def;
      this.metadata = Object.assign({
        id: '', name: '', description: '', version: '1.0.0', icon: 'grid',
        builtin: true, defaultView: false,
        capabilities: BASE_CAPABILITIES.slice(),
        keywords: [], ui: 'generic',
      }, def.metadata || {});
      this.id = this.metadata.id;
      this.capabilities = U.unique([...BASE_CAPABILITIES, ...(this.metadata.capabilities || [])]);
      this.schema = S.normalize(def.schema, def);
      this.store = c.store;
      this.registry = c.registry || null;
      this.adapter = def.external ? (c.adapter || null) : null;
      this.hooks = def.hooks || {};
      this.templates = def.templates || [];
      this.intents = def.intents || {};
      this.seed = def.sample || null;
      this.state = 'installed';
      this.permissions = Object.assign({ read: true, write: true, agentWrite: true, admin: false }, def.permissions || {});
    }

    // ---------- 生命周期 ----------
    /** 注入示例数据。默认只在数据为空时执行；force=true 可在已有真实数据后追加。 */
    onInstall(options) {
      const o = options || {};
      if (!this.store || this.adapter) return E.ok({ seeded: 0 });
      const existing = this.store.read(this.id);
      if (!o.force && existing.length) return E.ok({ seeded: 0 });
      if (o.force && existing.some((r) => r && r._sample)) return E.ok({ seeded: 0, reason: '已有示例数据' });
      const make = typeof this.seed === 'function' ? this.seed(Date.now()) : (this.seed || []);
      if (!Array.isArray(make) || !make.length) return E.ok({ seeded: 0 });
      const now = Date.now();
      const rows = make.map((r, i) => Object.assign({
        id: U.uid(this.id.slice(0, 4)), createdAt: now - i * 60000, updatedAt: now - i * 60000, _sample: true,
      }, U.clone(r)));
      this.store.write(this.id, existing.concat(rows));
      return E.ok({ seeded: rows.length });
    }
    onEnable() { this.state = 'enabled'; return E.ok({ id: this.id, state: this.state }); }
    onDisable() { this.state = 'disabled'; return E.ok({ id: this.id, state: this.state }); }
    onUninstall(purge) {
      this.state = 'uninstalled';
      if (purge && this.store) this.store.remove(this.id);
      return E.ok({ id: this.id, purged: !!purge, state: this.state });
    }
    onUpgrade(fromVersion, def) {
      this.def = Object.assign({}, this.def, def || {});
      this.metadata = Object.assign(this.metadata, (def && def.metadata) || {});
      this.schema = S.normalize((def && def.schema) || this.schema, this.def);
      this.hooks = (def && def.hooks) || this.hooks;
      this.templates = (def && def.templates) || this.templates;
      this.capabilities = U.unique([...BASE_CAPABILITIES, ...(this.metadata.capabilities || [])]);
      return E.ok({ id: this.id, from: fromVersion, to: this.metadata.version });
    }

    describe() {
      return {
        metadata: U.clone(this.metadata),
        capabilities: this.capabilities.slice(),
        schema: U.clone(this.schema),
        templates: U.clone(this.templates),
        permissions: U.clone(this.permissions),
        state: this.state,
        count: this.adapter ? null : (this.store ? this.store.read(this.id).length : 0),
        external: !!this.adapter,
      };
    }

    // ---------- 统一调用入口 ----------
    invoke(method, params, context) {
      return E.attempt(() => {
        switch (method) {
          case 'query': return this.query(params);
          case 'mutate': {
            const p = params || {};
            return this.mutate(p.action, p.payload === undefined ? p : p.payload, context);
          }
          case 'schema': return E.ok(U.clone(this.schema));
          case 'metadata': return E.ok(U.clone(this.metadata));
          case 'describe': return E.ok(this.describe());
          case 'export': return E.ok({ format: 'json', moduleId: this.id, exportedAt: Date.now(), items: this._rows() });
          default:
            if (typeof this.hooks.invoke === 'function') {
              const r = this.hooks.invoke(method, params, this, context);
              return r && typeof r.success === 'boolean' ? r : E.ok(r);
            }
            return E.fail('METHOD_NOT_ALLOWED', `模块 ${this.metadata.name} 不支持方法 ${method}`);
        }
      });
    }

    /** 写入时遇到枚举里还没有的新状态值：把值补进 schema，让下拉框/看板自动扩展 */
    _extendEnums(additions) {
      if (!additions || !additions.length || !this.registry || typeof this.registry.extendEnumOptions !== 'function') return;
      try { this.registry.extendEnumOptions(this.id, additions); } catch { /* 结构扩展失败不影响本次写入 */ }
    }

    _rows() {
      if (this.adapter) {
        const r = this.adapter.query({});
        return E.isOk(r) && r.data && Array.isArray(r.data.items) ? r.data.items : [];
      }
      return this.store ? this.store.read(this.id) : [];
    }
    _save(rows) { if (this.store) this.store.write(this.id, rows); }

    // ---------- query(params) ----------
    query(params) {
      const p = params && typeof params === 'object' ? params : {};
      if (this.adapter) {
        const r = this.adapter.query(p);
        return r && typeof r.success === 'boolean' ? r : E.ok(r);
      }
      const rows = this._rows();
      // 第一遍：全量过滤（不分页不聚合），供统计钩子使用
      const filtered = S.applyQuery(rows, Object.assign({}, p, { limit: null, offset: 0, aggregate: null, groupBy: null }), this.schema);
      let extras = {};
      if (typeof this.hooks.decorate === 'function') {
        extras = this.hooks.decorate(p, filtered.items, this) || {};
      }
      // 第二遍：在过滤结果上做聚合 / 分组 / 排序 / 分页
      const result = S.applyQuery(filtered.items, p, this.schema);
      const out = { items: result.items, total: result.total, moduleId: this.id };
      if (result.aggregate !== undefined) out.aggregate = result.aggregate;
      if (result.groups !== undefined) out.groups = result.groups;
      for (const [k, v] of Object.entries(extras)) {
        if (!['items', 'total', 'moduleId', 'success', 'error'].includes(k)) out[k] = v;
      }
      if (p.export) out.export = { format: 'json', moduleId: this.id, exportedAt: Date.now(), items: filtered.items };
      return E.ok(out);
    }

    // ---------- mutate(action, payload) ----------
    mutate(action, payload, context) {
      return E.attempt(() => {
        if (this.adapter) {
          const r = this.adapter.mutate(action, payload);
          return r && typeof r.success === 'boolean' ? r : E.ok(r);
        }
        const p = payload && typeof payload === 'object' ? payload : {};
        switch (action) {
          case 'create': return this._create(p);
          case 'update': return this._update(p);
          case 'delete': return this._delete(p);
          case 'import': return this._import(p);
          case 'clear-samples': {
            const rows = this._rows().filter((r) => !r._sample);
            const removed = this._rows().length - rows.length;
            this._save(rows);
            return E.ok({ removed });
          }
          case 'clear': this._save([]); return E.ok({ removed: 'all' });
          default:
            if (typeof this.hooks.mutate === 'function') {
              const r = this.hooks.mutate(action, p, this, context);
              return r && typeof r.success === 'boolean' ? r : E.ok(r);
            }
            return E.fail('UNKNOWN_ACTION', `未知操作：${action}`);
        }
      });
    }

    _create(input) {
      const v = S.validate(this.schema, input, {});
      if (!v.valid) return E.fail('VALIDATION_ERROR', v.errors.map((e) => e.message).join('；'), v.errors);
      this._extendEnums(v.newOptions);
      let row = Object.assign({}, v.value);
      const now = Date.now();
      for (const f of this.schema.fields) {
        if (f.autoNow && (row[f.key] === '' || row[f.key] === null || row[f.key] === undefined || !U.toTime(row[f.key]))) row[f.key] = now;
      }
      if (typeof this.hooks.beforeCreate === 'function') row = this.hooks.beforeCreate(row, input, this) || row;
      const record = Object.assign({ id: U.uid(this.id.slice(0, 4)), createdAt: now, updatedAt: now, _sample: false }, row);
      const rows = this._rows();
      rows.push(record);
      this._save(rows);
      return E.ok(record);
    }

    _update(input) {
      const id = typeof input === 'string' ? input : U.str(input.id);
      const patch = typeof input === 'string' ? {} : (input.patch !== undefined ? input.patch : U.pick(input, this.schema.fields.map((f) => f.key)));
      const rows = this._rows();
      const i = rows.findIndex((r) => r.id === id);
      if (i === -1) return E.fail('NOT_FOUND', '记录不存在');
      const v = S.validate(this.schema, patch, { partial: true });
      if (!v.valid) return E.fail('VALIDATION_ERROR', v.errors.map((e) => e.message).join('；'), v.errors);
      this._extendEnums(v.newOptions);
      let merged = Object.assign({}, rows[i], v.value, { updatedAt: Date.now(), _sample: false });
      if (typeof this.hooks.beforeUpdate === 'function') merged = this.hooks.beforeUpdate(merged, patch, this) || merged;
      rows[i] = merged;
      this._save(rows);
      return E.ok(merged);
    }

    _delete(input) {
      const id = typeof input === 'string' ? input : U.str(input && input.id);
      const rows = this._rows();
      const i = rows.findIndex((r) => r.id === id);
      if (i === -1) return E.fail('NOT_FOUND', '记录不存在');
      const [removed] = rows.splice(i, 1);
      this._save(rows);
      return E.ok({ id, removed });
    }

    _import(input) {
      const records = Array.isArray(input) ? input : input.records;
      if (!Array.isArray(records)) return E.fail('INVALID_PARAMS', '导入数据必须是数组');
      const mode = (input && input.mode) === 'replace' ? 'replace' : 'merge';
      const errors = [], accepted = [];
      for (let i = 0; i < records.length; i++) {
        const v = S.validate(this.schema, records[i] || {}, {});
        if (!v.valid) { errors.push({ index: i, errors: v.errors }); continue; }
        const now = Date.now();
        accepted.push(Object.assign({
          id: U.str((records[i] || {}).id) || U.uid(this.id.slice(0, 4)),
          createdAt: U.toTime((records[i] || {}).createdAt) || now,
          updatedAt: now, _sample: false,
        }, v.value));
      }
      if (errors.length && mode === 'replace') return E.fail('VALIDATION_ERROR', `第 ${errors.map((e) => e.index + 1).join('、')} 条数据校验失败`, errors);
      const rows = mode === 'replace' ? accepted : this._rows().concat(accepted);
      if (mode === 'merge') {
        const seen = new Set();
        const dedup = rows.filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
        this._save(dedup);
      } else this._save(rows);
      return E.ok({ imported: accepted.length, skipped: errors.length, mode, errors });
    }
  }

  NS.Base = { BaseModule, BASE_CAPABILITIES };
  if (typeof module === 'object' && module.exports) module.exports = NS.Base;
})(typeof globalThis !== 'undefined' ? globalThis : this);
