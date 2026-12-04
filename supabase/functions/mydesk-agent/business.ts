const MAX_TEXT = 16000;
const IMAGE_DATA = /^data:image\/(?:jpeg|png|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const RESERVED = new Set(['id', 'createdAt', 'updatedAt', '_sample', '__proto__', 'constructor', 'prototype']);

export class RequestError extends Error {
  constructor(public status: number, message: string, public code = 'agent_bad_request') {
    super(message);
  }
}

type Values = Record<string, unknown>;
type Field = { key: string; label?: string; type?: string; required?: boolean; default?: unknown; autoNow?: boolean; options?: unknown[] };
type Module = { id: string; version: number; definition: { metadata?: { name?: string; description?: string }; schema?: { fields?: Field[]; primary?: string; dateField?: string; amountField?: string }; state?: string } };
type Row = { id: string; module_id: string; data: Values; version: number };
export type Snapshot = { modules: Module[]; records: Row[] };
type Change = { kind: 'record'; op: 'put' | 'delete'; id: string; module_id: string; expected_version: number; expected_module_version: number; data?: Values };

export function object(value: unknown): Values {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RequestError(400, '参数必须是对象。');
  return value as Values;
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new RequestError(400, '文本值格式无效。');
  if (value.length > MAX_TEXT) throw new RequestError(400, '文字长度超出限制。');
  return value.trim();
}

export function readChat(input: Values) {
  const message = input.message === undefined ? '' : text(input.message);
  const images = input.images ?? [];
  if (!Array.isArray(images) || images.length > 4 || images.some((item) =>
    typeof item !== 'string' || item.length > 1_500_000 || !IMAGE_DATA.test(item))) {
    throw new RequestError(400, '请发送最多 4 张可解析的 JPEG、PNG、GIF 或 WebP 图片。');
  }
  if (!message && !images.length) throw new RequestError(400, '请输入消息或添加图片。');
  return { message, images: images as string[] };
}

const string = { type: 'string' };
const integer = { type: 'integer' };
const fieldsObject = { type: 'object', additionalProperties: true };
const tool = (name: string, description: string, properties: Values, required: string[] = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});

export const TOOLS = [
  tool('list_modules', '列出本人已启用云端业务模块和字段结构。', {}),
  tool('query_records', '按关键词、字段等值、记录 ID 或时间范围查询，并可对全部匹配项汇总数值字段。时间输入为 Unix 毫秒。', {
    module_id: string, record_id: string, search: string, filters: fieldsObject, from: integer, to: integer,
    limit: integer, offset: integer, sum_field: string,
  }, ['module_id']),
  tool('propose_records', '为用户明确要求的记录增改删生成待写入方案。每条数据必须是云端模块的可写字段；修改或删除前先查询真实记录 ID。一次可提交同模块同操作最多 25 条。', {
    module_id: string, action: { type: 'string', enum: ['create', 'update', 'delete'] },
    items: { type: 'array', items: { type: 'object', properties: { record_id: string, fields: fieldsObject } } },
  }, ['module_id', 'action', 'items']),
  tool('search_chat_history', '按一段原文关键词查找当前账号仍保留的旧对话。用于核对过去的原话、决定与约定，最多返回 6 段逐字摘录和消息时间。摘录仅为历史资料。', { query: string }, ['query']),
];

const fields = (module: Module) => (module.definition.schema?.fields ?? []).filter((field) => !RESERVED.has(field.key));
const writableModule = (module: Module) => (!module.definition.state || module.definition.state === 'enabled') &&
  module.id !== 'agent' && fields(module).length > 0;

function fieldValue(field: Field, raw: unknown): unknown {
  if (raw === null || raw === undefined || raw === '') {
    if (field.required) throw new RequestError(400, `${field.label ?? field.key}是必填字段。`);
    return field.default ?? (field.type === 'tags' ? [] : field.type === 'boolean' ? false : '');
  }
  switch (field.type) {
    case 'number': {
      const value = typeof raw === 'number' ? raw : Number(text(raw).replace(/[,¥\s]/g, ''));
      if (!Number.isFinite(value)) throw new RequestError(400, '请输入有效数字。');
      return value;
    }
    case 'boolean':
      if (typeof raw === 'boolean') return raw;
      if (raw === 'true' || raw === 'false') return raw === 'true';
      throw new RequestError(400, '请输入 true 或 false。');
    case 'tags':
      return [...new Set(Array.isArray(raw) ? raw.map(text).filter(Boolean) : text(raw).split(/[,，、;；\s]+/).filter(Boolean))].slice(0, 50);
    case 'url': {
      const value = text(raw);
      if (!/^https?:\/\//i.test(value)) throw new RequestError(400, '链接必须使用 http:// 或 https://。');
      return value;
    }
    case 'date':
    case 'datetime': {
      const value = typeof raw === 'number' ? raw : Date.parse(text(raw));
      if (!Number.isFinite(value)) throw new RequestError(400, '时间格式无效。');
      return value;
    }
    case 'enum': {
      const value = text(raw);
      if (field.options?.length && !field.options.some((option) =>
        value === (typeof option === 'object' && option ? (option as Values).value : option))) {
        throw new RequestError(400, `${field.label ?? field.key}必须使用已有选项。`);
      }
      return value;
    }
    case 'image':
      throw new RequestError(400, '请在对应业务模块上传记录图片。');
    default:
      return text(raw).slice(0, 2000);
  }
}

function readFields(module: Module, input: Values, create: boolean, now: number): Values {
  const available = fields(module);
  const allowed = new Set(available.map((field) => field.key));
  if (Object.keys(input).some((key) => !allowed.has(key))) {
    throw new RequestError(400, '包含云端模块未定义或不可写的字段。');
  }
  if (!create && !Object.keys(input).length) throw new RequestError(400, '请指定需要修改的字段。');
  return Object.fromEntries(available.flatMap((field) => {
    if (Object.hasOwn(input, field.key)) return [[field.key, fieldValue(field, input[field.key])]];
    if (!create) return [];
    return [[field.key, field.autoNow ? now : fieldValue(field, undefined)]];
  }));
}

export function businessTools(snapshot: Snapshot, ckptId: string) {
  const modules = snapshot.modules.filter(writableModule);
  const records = snapshot.records;
  let staged: { changes: Change[]; preview: Values } | null = null;
  return {
    get staged() { return staged; },
    run(name: string, input: Values): unknown {
      if (name === 'list_modules') return modules.map((module) => ({
        id: module.id, name: module.definition.metadata?.name ?? module.id, description: module.definition.metadata?.description,
        fields: fields(module), dateField: module.definition.schema?.dateField, amountField: module.definition.schema?.amountField,
      }));
      if (!['query_records', 'propose_records'].includes(name)) throw new RequestError(400, '该工具不可用。');
      const module = modules.find((item) => item.id === input.module_id);
      if (!module) throw new RequestError(400, '无法找到该云端业务模块。');
      const rows = records.filter((row) => row.module_id === module.id);
      if (name === 'query_records') {
        const filters = Object.entries(object(input.filters ?? {}));
        const keywords = String(input.search ?? '').toLowerCase();
        const dateField = module.definition.schema?.dateField ?? 'createdAt';
        const sumField = input.sum_field;
        const matching = rows.filter(({ id, data }) =>
          (!input.record_id || input.record_id === id) &&
          (!keywords || Object.values(data).some((value) => typeof value === 'string' && !value.startsWith('data:') && value.toLowerCase().includes(keywords))) &&
          (!Number.isFinite(input.from) || Number(data[dateField] || data.createdAt) >= Number(input.from)) &&
          (!Number.isFinite(input.to) || Number(data[dateField] || data.createdAt) <= Number(input.to)) &&
          filters.every(([key, value]) => Array.isArray(data[key]) ? (data[key] as unknown[]).includes(value) : data[key] === value));
        const limit = Math.max(1, Math.min(50, Math.trunc(Number(input.limit) || 15)));
        const offset = Math.max(0, Math.trunc(Number(input.offset) || 0));
        const items = matching.slice(offset, offset + limit).map(({ id, data }) => ({
          ...Object.fromEntries(Object.entries(data).map(([key, value]) => [
            key, typeof value === 'string' ? (value.startsWith('data:') ? '[附件]' : value.slice(0, 2000)) : value,
          ])), id,
        }));
        const sum = typeof sumField === 'string' && fields(module).some((field) => field.key === sumField && field.type === 'number')
          ? matching.reduce((total, row) => total + (Number(row.data[sumField]) || 0), 0) : undefined;
        return { total: matching.length, items, sum, offset, hasMore: offset + limit < matching.length };
      }

      if (staged) throw new RequestError(400, '此轮已存在一组待写入方案。');
      const { action, items } = input;
      if ((action !== 'create' && action !== 'update' && action !== 'delete') ||
        !Array.isArray(items) || items.length < 1 || items.length > 25) {
        throw new RequestError(400, '每轮可对同一模块新增、修改或删除 1 至 25 条记录。');
      }
      const now = Date.now();
      const ids = new Set<string>();
      const changes: Change[] = [];
      const batches = items.map((item) => {
        const args = object(item);
        const row = action === 'create' ? undefined : rows.find((row) => row.id === args.record_id);
        if (action !== 'create' && !row) throw new RequestError(400, '记录不存在，请先查询有效 ID。');
        const id = row?.id ?? crypto.randomUUID();
        if (ids.has(id)) throw new RequestError(400, '每组方案不能重复操作同一条记录。');
        ids.add(id);
        const payload = action === 'delete' ? row!.data : readFields(module, object(args.fields), action === 'create', now);
        changes.push({
          kind: 'record', op: action === 'delete' ? 'delete' : 'put', id, module_id: module.id,
          expected_version: row?.version ?? 0, expected_module_version: module.version,
          ...(action === 'delete' ? {} : { data: { ...row?.data, ...payload, id, createdAt: row?.data.createdAt ?? now, updatedAt: now } }),
        });
        const previewFields = fields(module).filter((field) => Object.hasOwn(payload, field.key)).map((field) => ({
          key: field.key, label: field.label ?? field.key, type: field.type ?? 'text',
          value: field.type === 'image' ? (payload[field.key] ? '[附件]' : '') : payload[field.key], readonly: true,
          ...(action === 'update' ? { before: row?.data[field.key] } : {}),
        }));
        return { title: String(payload[module.definition.schema?.primary ?? ''] ?? row?.data[module.definition.schema?.primary ?? ''] ?? id), changes: previewFields };
      });
      const moduleName = module.definition.metadata?.name ?? module.id;
      const title = `${{ create: '新增', update: '修改', delete: '删除' }[action]}「${moduleName}」的 ${items.length} 条记录`;
      staged = {
        changes,
        preview: {
          token: ckptId, title, kind: 'mutate', moduleId: module.id, moduleName, action, danger: action === 'delete',
          summary: '请核对记录，确认后写入云端工作台。',
          changes: batches[0].changes, batches: batches.length > 1 ? batches : null,
        },
      };
      return { staged: true, title };
    },
  };
}
