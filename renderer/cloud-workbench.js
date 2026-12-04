'use strict';

;(function (root) {
  const W = root.WBCore;
  const { cloudError } = root.MyDeskCloud;
  const BUILTINS = new Map(W.ModuleDefs.filter(def => def.metadata.id !== 'projects' && def.metadata.id !== 'agent')
    .map(def => [def.metadata.id, def]));
  const ASSISTANT = W.ModuleDefs.find(def => def.metadata.id === 'agent');
  const BLOCKED_MODULES = new Set(['agent', 'projects', 'manager', 'settings', 'universe']);
  const AGENT_TOOLS = ['list_modules', 'query_records', 'propose_records', 'search_chat_history'];
  const MEDIA = '/storage/v1/object/';
  const VIEW_CACHE_MS = 30_000;
  const esc = encodeURIComponent;
  const id = () => root.crypto.randomUUID();
  const recordChange = (moduleId, row, version, data, moduleVersion) => ({
    kind: 'record', op: data ? 'put' : 'delete', module_id: moduleId, id: row,
    expected_version: version, expected_module_version: moduleVersion, ...(data ? { data } : {}),
  });
  const moduleChange = (id, version, definition) => ({
    kind: 'module', op: definition ? 'put' : 'delete', id, expected_version: version, ...(definition ? { data: definition } : {}),
  });

  function canonical(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }

  function definition(value, moduleId) {
    if (typeof moduleId !== 'string' || !/^[\w.-]{1,200}$/.test(moduleId) || BLOCKED_MODULES.has(moduleId) ||
        !value?.metadata?.name || !Array.isArray(value.schema?.fields)) throw cloudError('模块定义不受支持', 'INVALID_MODULE');
    const schema = W.Schema.normalize(W.Util.clone(value.schema), value);
    const builtin = BUILTINS.get(moduleId);
    const deps = Array.isArray(value.deps) ? [...new Set(value.deps.filter(id => typeof id === 'string' && /^[\w.-]{1,200}$/.test(id)))].sort() : [];
    return {
      metadata: {
        id: moduleId, name: String(value.metadata.name).slice(0, 120), description: String(value.metadata.description || '').slice(0, 2000),
        version: String(value.metadata.version || '1.0.0'), icon: String(value.metadata.icon || 'grid'),
        ui: builtin?.metadata.ui || 'generic', builtin: !!builtin,
        capabilities: [...(builtin?.metadata.capabilities || ['search', 'import', 'export'])],
      },
      schema, state: ['enabled', 'disabled', 'uninstalled'].includes(value.state) ? value.state : 'enabled',
      permissions: { read: true, write: true, admin: true, agentWrite: value.permissions?.agentWrite !== false },
      ...(deps.length ? { deps } : {}),
    };
  }

  function dataImage(value) {
    const match = /^data:(image\/(?:png|jpe?g|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(value);
    if (!match) return null;
    const bytes = Uint8Array.from(atob(match[2]), char => char.charCodeAt(0));
    if (bytes.byteLength > 5 * 1024 * 1024) throw cloudError('图片超过 5 MB', 'IMAGE_TOO_LARGE');
    return { bytes, mime: match[1] === 'image/jpg' ? 'image/jpeg' : match[1] };
  }

  function pathFor(key) { return key.split('/').map(esc).join('/'); }

  function projectList(source) {
    if (!Array.isArray(source?.projects) || !Array.isArray(source.categories)) {
      throw cloudError('请选择本地工作台的 workbench.json 文件。', 'INVALID_PROJECT_LIST');
    }
    const categories = new Map(source.categories.filter(row => row?.id).map(row => [row.id, row.name]));
    const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
    const seen = new Set();
    return source.projects.map(row => {
      const id = text(row?.id, 256), name = text(row?.name, 200);
      if (!id || !name || seen.has(id)) throw cloudError('清单内有缺少名称、标识或重复的项目。', 'INVALID_PROJECT_LIST');
      seen.add(id);
      return { id, name, description: text(row.description, 2000), category: text(categories.get(row.categoryId), 200) };
    });
  }

  class CloudWorkbench {
    constructor(client, emit) {
      this.client = client;
      this.emit = emit;
      this.pending = new Map();
      this.images = new Map();
      this.lastSeen = new Map();
      this.agentReads = new Map();
      this.agentValues = new Map();
      this.modelCheck = null;
      this.billingCache = new W.ProviderBalance.Cache();
      this.viewSnapshot = null;
      this.viewSnapshotRequest = null;
      this.sessionVersion = 0;
      this.client.subscribeSession(() => {
        this.sessionVersion++;
        this.pending.clear();
        this.lastSeen.clear();
        this.images.clear();
        this.modelCheck = null;
        this.billingCache.clear();
        this.invalidateViewSnapshot();
        this.invalidateAgentReads();
      });
      this.client.subscribeRevision(() => this.changed());
      root.addEventListener('online', () => this.changed());
      root.addEventListener('focus', () => this.changed());
    }

    changed() {
      this.invalidateViewSnapshot();
      this.invalidateAgentReads();
      if (this.client.mode === 'cloud' && this.client.hasSession) this.emit({ type: 'cloud-changed' });
    }

    invalidateViewSnapshot() {
      this.viewSnapshot = null;
      this.viewSnapshotRequest = null;
    }

    invalidateAgentReads() {
      this.agentReads.clear();
      this.agentValues.clear();
    }

    snapshot(moduleId = null) { return this.client.rpc('mydesk_snapshot', { p_module_id: moduleId }); }

    readViewSnapshot(refresh = false) {
      if (!refresh && this.viewSnapshot?.expires > Date.now()) return Promise.resolve(this.viewSnapshot.data);
      if (this.viewSnapshotRequest) return this.viewSnapshotRequest;
      const pending = this.snapshot().then(data => {
        if (this.viewSnapshotRequest === pending) this.viewSnapshot = { data, expires: Date.now() + VIEW_CACHE_MS };
        return data;
      }).finally(() => {
        if (this.viewSnapshotRequest === pending) this.viewSnapshotRequest = null;
      });
      this.viewSnapshotRequest = pending;
      return pending;
    }

    async apply(changes, requestId = id()) {
      if (!changes.length) return { applied: [] };
      const result = await this.client.rpc('mydesk_apply', { p_request_id: requestId, p_changes: changes });
      this.invalidateViewSnapshot();
      return result;
    }

    async initialize() {
      const state = await this.readViewSnapshot(true);
      // Once an account has a catalog, missing entries may be intentional removals.
      if (state.modules.length || state.revision > 0) return this.registry(state);
      const changes = [...BUILTINS].map(([key, def]) => moduleChange(key, 0, definition(def, key)));
      if (!changes.length) return this.registry(state);
      await this.apply(changes).catch(err => {
        if (err.code !== '40001') throw err;
        // Another device can initialize the same account.
      });
      return this.registry();
    }

    async moduleState(moduleId, state) {
      state ??= await this.snapshot(moduleId);
      const found = state.modules.find(row => row.id === moduleId);
      if (!found) throw cloudError('找不到云端模块', 'MODULE_NOT_FOUND');
      return { ...found, definition: definition(found.definition, moduleId), records: state.records.filter(row => row.module_id === moduleId) };
    }

    async imageURL(path) {
      const existing = this.images.get(path);
      if (existing && existing.expires > Date.now()) return existing.url;
      const account = this.client.user?.id;
      if (!account || !path.startsWith(account + '/')) return '';
      const response = await this.client.authenticated(MEDIA + 'sign/mydesk-media/' + pathFor(path), { body: { expiresIn: 900 } });
      const signed = response?.signedURL;
      if (typeof signed !== 'string') throw cloudError('云端未返回图片地址', 'INVALID_IMAGE');
      const url = new URL(signed.startsWith('/object/sign/') ? '/storage/v1' + signed : signed, this.client.config.url);
      if (url.origin !== this.client.config.url || !url.pathname.startsWith('/storage/v1/object/sign/')) throw cloudError('图片地址不受信任', 'INVALID_IMAGE');
      this.images.set(path, { url: url.href, expires: Date.now() + 13 * 60000 });
      return url.href;
    }

    async upload(moduleId, recordId, field, image) {
      const hash = new Uint8Array(await root.crypto.subtle.digest('SHA-256', image.bytes));
      const name = [...hash].map(value => value.toString(16).padStart(2, '0')).join('') + '.' + image.mime.split('/')[1];
      const key = [this.client.user.id, moduleId, recordId, field, name].map(esc).join('/');
      await this.client.authenticated(MEDIA + 'mydesk-media/' + pathFor(key), {
        method: 'POST', raw: true, body: image.bytes, headers: { 'Content-Type': image.mime, 'x-upsert': 'true' },
      });
      return { mydeskImage: key };
    }

    async renderRow(row, schema, exportImages = false) {
      const data = { ...row.data, id: row.id };
      for (const field of schema.fields.filter(field => field.type === 'url')) {
        if (!/^https?:\/\//i.test(data[field.key] || '')) data[field.key] = '';
      }
      for (const field of schema.fields.filter(field => field.type === 'image')) {
        const path = data[field.key]?.mydeskImage;
        if (!path) continue;
        const url = await this.imageURL(path);
        if (!exportImages) { data[field.key] = url; continue; }
        const response = await root.fetch(url, { redirect: 'error' });
        if (!response.ok) throw cloudError('备份图片读取失败，请重试导出', 'MEDIA_EXPORT_FAILED');
        data[field.key] = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = reject;
          response.blob().then(blob => reader.readAsDataURL(blob), reject);
        });
      }
      return data;
    }

    async prepareRow(module, recordId, raw, old = {}, partial = false) {
      const schema = module.definition.schema;
      const payload = { ...raw };
      const retained = {};
      for (const field of schema.fields.filter(field => field.type === 'image')) {
        if (!Object.hasOwn(payload, field.key)) continue;
        const previous = old[field.key]?.mydeskImage;
        if (previous && (payload[field.key] === this.images.get(previous)?.url || payload[field.key]?.mydeskImage === previous)) {
          retained[field.key] = old[field.key];
          delete payload[field.key];
        }
      }
      const result = W.Schema.validate(schema, payload, { partial });
      if (!result.valid && (!partial || Object.keys(payload).length || !Object.keys(retained).length)) {
        throw cloudError(result.errors.map(entry => entry.message).join('、'), 'INVALID_RECORD');
      }
      const now = Date.now();
      const values = { ...result.value, ...retained };
      for (const field of schema.fields) {
        if (!partial && field.autoNow && !values[field.key]) values[field.key] = now;
        if (field.type === 'image' && typeof values[field.key] === 'string' && values[field.key]) {
          const image = dataImage(values[field.key]);
          if (!image) throw cloudError('请选择有效的图片文件', 'INVALID_IMAGE');
          values[field.key] = await this.upload(module.id, recordId, field.key, image);
        }
        if (field.type === 'url' && values[field.key] && !/^https?:\/\//i.test(values[field.key])) {
          throw cloudError('链接需要使用 HTTP 或 HTTPS', 'INVALID_RECORD');
        }
      }
      const prepared = { ...old, ...values, id: recordId, createdAt: old.createdAt ?? raw.createdAt ?? now, updatedAt: now, _sample: false };
      const hooks = BUILTINS.get(module.id)?.hooks;
      return (partial ? hooks?.beforeUpdate : hooks?.beforeCreate)?.(prepared) || prepared;
    }

    async query(moduleId, params = {}) {
      const sessionVersion = this.sessionVersion;
      const module = await this.moduleState(moduleId, await this.readViewSnapshot());
      const rows = module.records.map(row => ({ ...row.data, id: row.id }));
      const { schema } = module.definition;
      const result = W.Schema.applyQuery(rows, params, schema);
      const decorate = BUILTINS.get(moduleId)?.hooks?.decorate;
      const extra = decorate ? decorate(params,
        W.Schema.applyQuery(rows, { ...params, limit: null, offset: 0, aggregate: null, groupBy: null }, schema).items) : {};
      const byId = new Map(module.records.map(row => [row.id, row]));
      result.items = await Promise.all(result.items.map(async item => {
        const row = byId.get(item.id);
        const hydrated = await this.renderRow(row, schema);
        return { ...hydrated, cloudVersion: row.version };
      }));
      if (sessionVersion !== this.sessionVersion) throw cloudError('登录会话已变更，请重试', 'SESSION_CHANGED');
      for (const row of result.items) this.lastSeen.set(moduleId + '/' + row.id, row.cloudVersion);
      return { ...result, ...extra, moduleId };
    }

    async mutation(params) {
      const { moduleId, action, payload = {} } = params;
      const key = canonical(params);
      let entry = this.pending.get(key);
      if (!entry) {
        const module = await this.moduleState(moduleId);
        if (module.definition.state !== 'enabled') throw cloudError('此模块已停用', 'MODULE_DISABLED');
        const row = module.records.find(row => row.id === payload.id);
        const version = params.expectedVersion ?? this.lastSeen.get(moduleId + '/' + payload.id) ?? row?.version;
        if (action !== 'create' && (!row || row.version !== version)) throw cloudError('记录已在另一端发生变化，请刷新后编辑', '40001');
        const recordId = action === 'create' ? id() : payload.id;
        let data;
        if (action === 'create' || action === 'update') {
          data = await this.prepareRow(module, recordId, action === 'create' ? payload : payload.patch, row?.data || {}, action === 'update');
        } else if (action !== 'delete') throw cloudError('云端暂不支持此操作', 'METHOD_NOT_ALLOWED');
        entry = { requestId: id(), change: recordChange(moduleId, recordId, version ?? 0, data, module.version), data };
        this.pending.set(key, entry);
      }
      try {
        await this.apply([entry.change], entry.requestId);
        this.pending.delete(key);
        this.changed();
        return entry.data || { id: entry.change.id };
      } catch (err) {
        if (err.status > 0 && err.status < 500) this.pending.delete(key);
        throw err;
      }
    }

    async registry(state) {
      state ??= await this.readViewSnapshot(true);
      const modules = state.modules.map(module => definition(module.definition, module.id)).filter(mod => mod.state !== 'uninstalled');
      const counts = new Map();
      for (const row of state.records) counts.set(row.module_id, (counts.get(row.module_id) || 0) + 1);
      const described = modules.map(mod => ({ ...mod, custom: !BUILTINS.has(mod.metadata.id), count: counts.get(mod.metadata.id) || 0, capabilities: mod.metadata.capabilities,
        templates: W.Util.clone(BUILTINS.get(mod.metadata.id)?.templates || []) }));
      described.unshift({ metadata: ASSISTANT.metadata, schema: ASSISTANT.schema, state: 'enabled', capabilities: [], permissions: {} });
      return { total: described.length, enabled: described.filter(mod => mod.state === 'enabled').length, modules: described, settings: { seedSamples: false }, errors: W.Errors.MESSAGES };
    }

    async universeSummary() {
      const { modules } = await this.readViewSnapshot();
      const pages = [{ id: 'agent', name: ASSISTANT.metadata.name, description: ASSISTANT.metadata.description },
        { id: 'projects', name: '本地项目', description: '查看同步到当前账号的项目清单。' }]
        .map(page => ({ ...page, kind: 'page', status: 'enabled' }));
      const data = modules.filter(module => !BLOCKED_MODULES.has(module.id)).map(module => {
        const { metadata, state } = definition(module.definition, module.id);
        return { id: module.id, name: metadata.name, description: metadata.description, kind: 'data', status: state };
      });
      const nodes = [...pages, ...data];
      const ids = new Set(nodes.map(node => node.id));
      const edges = [];
      for (const { id, definition: stored } of modules) {
        if (!ids.has(id) || !Array.isArray(stored?.deps)) continue;
        for (const to of new Set(stored.deps)) {
          if (id !== to && ids.has(to)) edges.push({ from: id, to, type: 'dep' });
        }
      }
      return { nodes, edges };
    }

    async updateModule(method, params) {
      const moduleId = params.moduleId;
      if (method === 'module.previewGenerate') return new W.ModuleGen.ModuleGenerator().preview(params.text);
      if (method === 'module.generate' || method === 'module.register') {
        const draft = method === 'module.generate' ? W.ModuleGen.buildDefinition(params.text, Date.now()) : params.definition || params.def;
        const key = draft.metadata.id;
        const value = definition(draft, key);
        await this.apply([moduleChange(key, 0, value)]);
        this.changed();
        return { module: value, moduleId: key, definition: value, metadata: value.metadata };
      }
      const current = await this.moduleState(moduleId);
      const next = current.definition;
      if (method === 'module.disable' || method === 'module.enable') next.state = method === 'module.enable' ? 'enabled' : 'disabled';
      if (method === 'module.uninstall') {
        if (params.purge) { await this.apply([moduleChange(moduleId, current.version, null)]); this.changed(); return { removed: true }; }
        next.state = 'uninstalled';
      }
      if (method === 'module.permissions' && typeof params.permissions?.agentWrite === 'boolean') next.permissions.agentWrite = params.permissions.agentWrite;
      if (method === 'module.modify') {
        const patch = params.patch || {};
        for (const key of ['name', 'description', 'icon']) if (typeof patch[key] === 'string') next.metadata[key] = patch[key];
        if (Array.isArray(patch.fields)) next.schema.fields = patch.fields;
      }
      if (method === 'module.upgrade') {
        const parts = next.metadata.version.split('.').map(Number);
        next.metadata.version = [parts[0] || 1, parts[1] || 0, (parts[2] || 0) + 1].join('.');
      }
      const checked = definition(next, moduleId);
      await this.apply([moduleChange(moduleId, current.version, checked)]);
      this.changed();
      return { ...checked, moduleId, version: checked.metadata.version };
    }

    async backupReport(bundle, write) {
      if (bundle?.format !== 'mydesk-cloud-backup' || bundle.version !== 1 || !Array.isArray(bundle.modules) || !Array.isArray(bundle.chat)) {
        throw cloudError('请选择 MYDESK 云端备份 JSON', 'INVALID_BACKUP');
      }
      const state = await this.snapshot();
      const messages = bundle.chat.filter(row => row?.id && ['user', 'assistant'].includes(row.role));
      const report = { modules: 0, records: 0, chat: 0, attachments: 0, conflicts: [] };
      const existingMessages = new Map((messages.length ? await this.chatHistory() : [])
        .map(row => [row.sourceId || row.id, row]));
      const newMessages = [];
      const chatValue = row => ({ role: row.role, content: row.content, occurredAt: row.occurredAt == null ? null : Number(row.occurredAt) });
      for (const message of messages) {
        const key = message.sourceId || message.id;
        const prior = existingMessages.get(key);
        if (prior) {
          if (canonical(chatValue(prior)) !== canonical(chatValue(message))) {
            report.conflicts.push({ moduleId: 'agent', id: key, reason: '对话内容不同' });
          }
        } else {
          newMessages.push(message);
          existingMessages.set(key, message);
        }
      }
      report.chat = newMessages.length;
      for (const entry of bundle.modules) {
        const moduleId = entry.id;
        const def = definition(entry.definition, moduleId);
        if (!Array.isArray(entry.records)) throw cloudError('备份记录格式不正确', 'INVALID_BACKUP');
        const existing = state.modules.find(row => row.id === moduleId);
        const existingRecords = new Map(state.records.filter(row => row.module_id === moduleId).map(row => [row.id, row]));
        const differs = existing && canonical(definition(existing.definition, moduleId)) !== canonical(def);
        const builtin = BUILTINS.get(moduleId);
        const seeded = !!(existing && builtin && !existingRecords.size &&
          canonical(definition(existing.definition, moduleId)) === canonical(definition(builtin, moduleId)));
        if (differs && !seeded) {
          report.conflicts.push({ moduleId, id: moduleId, reason: '模块名称或字段定义不同' });
          continue;
        }
        if (!existing || differs) report.modules++;
        const changes = !existing || differs ? [moduleChange(moduleId, existing?.version ?? 0, def)] : [];
        for (const data of entry.records) {
          if (!data?.id || typeof data.id !== 'string') throw cloudError('备份记录缺少稳定 ID', 'INVALID_BACKUP');
          const prior = existingRecords.get(data.id);
          const files = def.schema.fields.filter(field => field.type === 'image' && typeof data[field.key] === 'string' && data[field.key]);
          if (prior) {
            const rendered = await this.renderRow(prior, def.schema, files.length > 0);
            if (canonical(rendered) !== canonical(data)) report.conflicts.push({ moduleId, id: data.id, reason: '记录内容不同' });
            continue;
          }
          report.records++;
          report.attachments += files.length;
          if (!write) continue;
          const clean = { ...data };
          for (const field of files) {
            const image = dataImage(data[field.key]);
            if (!image) throw cloudError('备份中的图片格式不正确', 'INVALID_IMAGE');
            clean[field.key] = await this.upload(moduleId, data.id, field.key, image);
          }
          changes.push(recordChange(moduleId, data.id, 0, clean));
        }
        if (write) {
          for (let offset = 0; offset < changes.length; offset += 100) await this.apply(changes.slice(offset, offset + 100));
        }
      }
      if (write && newMessages.length) {
        report.chat = 0;
        for (let offset = 0; offset < newMessages.length; offset += 100) {
          const items = newMessages.slice(offset, offset + 100).map(row => ({
            id: row.sourceId || row.id, ...chatValue(row),
          })).filter(row => ['user', 'assistant'].includes(row.role));
          if (!items.length) continue;
          const value = await this.client.assistant({ action: 'import', items });
          report.chat += value.imported;
          report.conflicts.push(...value.conflicts.map(row => ({ ...row, moduleId: 'agent' })));
        }
      }
      if (write) this.changed();
      return report;
    }

    async chatHistory() {
      let chat = [], before;
      do {
        const result = await this.client.assistant({ action: 'history', all: true, limit: 100, before });
        chat = result.items.concat(chat);
        before = result.nextBefore;
      } while (before);
      return chat;
    }

    async exportBundle() {
      const state = await this.snapshot();
      const modules = [];
      for (const module of state.modules) {
        const def = definition(module.definition, module.id);
        const records = await Promise.all(state.records.filter(row => row.module_id === module.id)
          .map(row => this.renderRow(row, def.schema, true)));
        modules.push({ id: module.id, definition: def, records });
      }
      const chat = await this.chatHistory();
      return { format: 'mydesk-cloud-backup', version: 1, modules, chat };
    }

    agentRead(action, data) {
      const key = canonical([action, data ?? null]);
      const value = this.agentValues.get(key);
      if (value?.expires > Date.now()) return Promise.resolve(value.data);
      const existing = this.agentReads.get(key);
      if (existing) return existing;
      const pending = this.client.assistant({ ...data, action }).then(result => {
        if (this.agentReads.get(key) === pending) this.agentValues.set(key, { data: result, expires: Date.now() + VIEW_CACHE_MS });
        return result;
      }).finally(() => {
        if (this.agentReads.get(key) === pending) this.agentReads.delete(key);
      });
      this.agentReads.set(key, pending);
      return pending;
    }

    async agentRPC(method, p) {
      const call = (action, data) => this.client.assistant({ ...data, action });
      const update = async (action, data) => {
        const result = await call(action, data);
        if (action === 'confirm' || action === 'rewind') this.invalidateViewSnapshot();
        this.invalidateAgentReads();
        return result;
      };
      const identityKey = () => 'mydesk.cloud.identity.' + this.client.config.url + '/' + this.client.user.id;
      if (method === 'agent.identity') {
        try { return JSON.parse(this.client.read(identityKey())) || { name: '小爱同学', avatar: '爱', avatarColor: 'c1' }; }
        catch { return { name: '小爱同学', avatar: '爱', avatarColor: 'c1' }; }
      }
      if (method === 'agent.identity.set') {
        const value = p.identity || {};
        const identity = { name: String(value.name || '').trim().slice(0, 12) || '小爱同学',
          avatar: String(value.avatar || '爱').slice(0, 2), avatarColor: /^c[1-6]$/.test(value.avatarColor) ? value.avatarColor : 'c1',
          avatarData: typeof value.avatarData === 'string' && value.avatarData.length <= 180000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(value.avatarData) ? value.avatarData : '' };
        this.client.write(identityKey(), JSON.stringify(identity));
        return identity;
      }
      if (method === 'agent.tools') return { tools: AGENT_TOOLS.map(name => ({ name })) };
      if (method === 'agent.balance') {
        const session = this.sessionVersion;
        const { current: profile } = await this.agentRead('config');
        if (session !== this.sessionVersion) throw cloudError('登录会话已变更，请重试', 'SESSION_CHANGED');
        if (!profile || (p.profileId && p.profileId !== profile.id)) return null;
        const type = W.ProviderBalance.descriptor(profile.provider, profile.baseUrl, profile.hasBalanceKey);
        const value = await this.billingCache.read(canonical([profile.id, profile.revision]), type,
          () => {
            if (session !== this.sessionVersion) throw cloudError('登录会话已变更，请重试', 'SESSION_CHANGED');
            return call('balance', { id: profile.id, revision: profile.revision });
          }, p.refresh === true);
        if (session !== this.sessionVersion) throw cloudError('登录会话已变更，请重试', 'SESSION_CHANGED');
        return value;
      }
      if (method === 'agent.history' || method === 'agent.checkpoints') {
        const item = await this.agentRead('history', { limit: p.limit || 60,
          ...(typeof p.before === 'string' ? { before: p.before } : {}) });
        return method === 'agent.history' ? item : { list: item.checkpoints };
      }
      if (method === 'agent.chat') {
        const key = 'turn:' + canonical([p.message, p.images]);
        const requestId = this.pending.get(key) || p.requestId || id();
        this.pending.set(key, requestId);
        try {
          const streaming = p.stream === true && Boolean(p.turnId);
          const result = await this.client.assistant({ action: 'chat', requestId, message: p.message, images: p.images,
            ...(streaming ? { stream: true } : {}), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
          streaming ? ({ phase, text, metrics }) => this.emit({ type: 'chat-stream', payload: { turnId: p.turnId, phase, text, metrics } }) : undefined);
          this.pending.delete(key);
          this.changed();
          return result;
        } catch (err) {
          if (err.status > 0 && err.status < 500 && err.status !== 409) this.pending.delete(key);
          throw err;
        }
      }
      if (method === 'agent.confirm' || method === 'agent.cancel') return update(method.split('.').at(-1), { token: p.token });
      if (method === 'agent.rollbackTo') return update('rewind', { ckptId: p.id });
      if (method === 'agent.history.clear') return update('clear');
      if (method === 'agent.context.compact') return call('compact-context', {});
      if (method === 'agent.writeMode.set') return update('prefs', { mode: p.mode });
      if (method === 'agent.testConfig') return call('test', { id: p.id, profile: p.config });
      if (['save', 'update', 'select', 'remove'].some(action => method === `agent.profile.${action}`)) {
        return update('profile-' + method.split('.').at(-1), { id: p.id, profile: p.config });
      }
      const config = await this.agentRead('config');
      const providers = config.providers || [];
      const profile = config.current;
      const tools = AGENT_TOOLS.map(name => ({ name }));
      const describe = item => ({ configured: Boolean(item), provider: item?.provider || 'offline',
        providerLabel: item?.label || '云端工作台', model: item?.model || '', toolCount: item ? tools.length : 0 });
      if (method === 'agent.testBrain') {
        let result;
        try { result = await call('test'); }
        catch (error) { result = { ok: false, error: error.message }; }
        if (profile) this.modelCheck = { revision: profile.revision, result };
        return result;
      }
      if (method === 'agent.writeMode') return { mode: config.mode };
      if (method === 'agent.profiles') return { active: config.active || null, list: (config.list || []).map(item => ({
        id: item.id, name: item.model, provider: item.provider, providerLabel: item.label, model: item.model, endpoint: item.baseUrl,
      })) };
      if (method === 'agent.brain' || method === 'agent.brainStatus') return {
        ...describe(profile), mode: profile ? 'model' : 'offline',
        ...(profile && this.modelCheck?.revision === profile.revision ? this.modelCheck.result : { ok: null }),
      };
      if (method === 'agent.config' || method === 'agent.profile.get') {
        const item = method === 'agent.profile.get' ? (config.list || []).find(candidate => candidate.id === p.id) : profile;
        if (method === 'agent.profile.get' && !item) throw cloudError('找不到模型配置', 'NOT_FOUND');
        return { config: { ...item, apiKey: '' }, describe: describe(item), providers, tools, profileId: item?.id,
          balanceKeyAvailable: true, hasBalanceKey: item?.hasBalanceKey === true };
      }
      throw cloudError('此操作请在 Windows 本地工作台使用', 'METHOD_NOT_ALLOWED');
    }

    async rpc(method, p = {}) {
      if (!this.client.hasSession) throw cloudError('请登录云端账号', 'UNAUTHORIZED');
      if (method === 'registry.list') return this.registry();
      if (method === 'module.query') return this.query(p.moduleId, p.params);
      if (method === 'module.mutate') return this.mutation(p);
      if (method === 'module.describe' || method === 'module.schema') {
        const value = (await this.moduleState(p.moduleId)).definition;
        return method === 'module.schema' ? value.schema : value;
      }
      if (method === 'module.export') {
        const module = await this.moduleState(p.moduleId);
        const items = await Promise.all(module.records.map(row => this.renderRow(row, module.definition.schema, true)));
        return { format: 'json', moduleId: p.moduleId, items };
      }
      if (method === 'module.import') {
        const module = await this.moduleState(p.moduleId);
        const records = p.records.map(row => ({ ...row, id: row.id || id() }));
        const report = await this.backupReport({ format: 'mydesk-cloud-backup', version: 1, modules: [{ id: module.id, definition: module.definition, records }], chat: [] }, true);
        return { ...report, imported: report.records, skipped: records.length - report.records };
      }
      if (method === 'module.clearSamples' || method === 'module.clearAll') {
        const module = await this.moduleState(p.moduleId);
        const selected = module.records.filter(row => method === 'module.clearAll' || row.data._sample);
        for (let i = 0; i < selected.length; i += 100) await this.apply(selected.slice(i, i + 100)
          .map(row => recordChange(module.id, row.id, row.version, null, module.version)));
        this.changed();
        return { removed: selected.length };
      }
      if (['module.generate', 'module.previewGenerate', 'module.register', 'module.enable', 'module.disable', 'module.uninstall',
        'module.permissions', 'module.modify', 'module.upgrade'].includes(method)) return this.updateModule(method, p);
      if (method.startsWith('agent.')) return this.agentRPC(method, p);
      if (method === 'universe.summary') return this.universeSummary();
      if (method === 'universe.history') return this.client.rpc('mydesk_module_history');
      if (method === 'projectCatalog.get') return this.client.rpc('mydesk_project_list');
      if (method === 'projectCatalog.sync') return this.client.rpc('mydesk_project_list', { p_items: projectList(p) });
      if (method === 'engineering.list' || method === 'system.dataDir') return { supported: false, items: [] };
      if (method === 'ui.report') return {};
      if (method === 'settings.get') {
        const raw = this.client.read('mydesk.cloud.setting.' + p.key);
        try { return { value: JSON.parse(raw) }; } catch { return { value: raw }; }
      }
      if (method === 'settings.set') {
        this.client.write('mydesk.cloud.setting.' + p.key, JSON.stringify(p.value));
        return { value: p.value };
      }
      throw cloudError('此操作请在 Windows 本地工作台使用', 'METHOD_NOT_ALLOWED');
    }
  }

  root.MyDeskCloud.CloudWorkbench = CloudWorkbench;
  root.MyDeskCloud.cloudDefinition = definition;
})(typeof globalThis !== 'undefined' ? globalThis : this);
