'use strict';
/* ============================================================
 * ModuleRegistry · 工作台统一模块注册中心
 *  - 生命周期：install → enable ⇄ disable → uninstall / upgrade
 *  - 权限控制：read / write / agentWrite / admin，按调用方 actor 裁决
 *  - 统一调用：invoke(moduleId, method, params, context) 恒返回 Result
 *  - 自定义模块定义持久化，重启后自动恢复并出现在侧边栏
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util, St = NS.Storage;

  const READ_METHODS = new Set(['query', 'schema', 'metadata', 'describe', 'export']);
  const META_METHODS = new Set(['schema', 'metadata', 'describe']); // 停用后仍可查看元数据
  const AGENT_ALLOWED_MUTATIONS = new Set(['create']);

  function serializable(def) {
    return U.clone({
      metadata: def.metadata, schema: def.schema, permissions: def.permissions,
      templates: def.templates, intents: def.intents, external: def.external,
      sample: Array.isArray(def.sample) ? def.sample : null,
      custom: true, generated: !!def.generated,
    });
  }

  class ModuleRegistry {
    constructor(options) {
      const o = options || {};
      this.adapter = o.adapter || St.autoAdapter(o);
      this.store = new St.CollectionStore(this.adapter, 'data_');
      this.manifest = St.readJson(this.adapter, 'registry', { version: 1, settings: { seedSamples: false }, modules: {} });
      if (!this.manifest || !this.manifest.modules) this.manifest = { version: 1, settings: { seedSamples: false }, modules: {} };
      if (!this.manifest.settings || typeof this.manifest.settings !== 'object') this.manifest.settings = {};
      // 示例数据默认关闭：工作台开箱为空，由用户录入真实数据；可在模块管理里手动开启/加载
      if (typeof this.manifest.settings.seedSamples !== 'boolean') this.manifest.settings.seedSamples = false;
      // 测试或显式配置可覆盖（会随 manifest 持久化）
      if (o.seedSamples !== undefined) this.manifest.settings.seedSamples = !!o.seedSamples;
      this.modules = new Map();
      this.adapters = new Map();
      this.listeners = new Set();
      this.autoSeed = o.autoSeed !== false;
    }

    on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    emit(type, payload) {
      for (const fn of [...this.listeners]) { try { fn({ type, payload }); } catch (err) { console.error('[registry] listener', err); } }
    }
    _save() { St.writeJson(this.adapter, 'registry', this.manifest); }
    _changed(type, id) { this.emit('changed', { type, id, at: Date.now() }); }

    /** 供 Workbench 注入外部数据源适配器（如旧项目 Store） */
    attachAdapter(id, adapter) {
      this.adapters.set(id, adapter);
      const mod = this.modules.get(id);
      if (mod) mod.adapter = adapter;
    }

    _install(def, opts) {
      const o = opts || {};
      const id = def.metadata.id;
      const mod = new NS.Base.BaseModule(def, { store: this.store, registry: this, adapter: this.adapters.get(id) || null });
      this.modules.set(id, mod);
      const now = Date.now();
      let rec = this.manifest.modules[id];
      if (!rec) {
        rec = {
          state: 'enabled', version: mod.metadata.version, installedAt: now, updatedAt: now,
          builtin: !o.custom, custom: !!o.custom,
          permissions: U.clone(mod.permissions),
          customDef: o.custom ? serializable(def) : null,
          seeded: false,
        };
        this.manifest.modules[id] = rec;
      } else {
        rec.version = mod.metadata.version;
        rec.updatedAt = now;
        rec.permissions = Object.assign({ read: true, write: true, agentWrite: true, admin: false }, rec.permissions || {});
        if (o.custom) rec.customDef = serializable(def);
        // 老版本 manifest 没有 seeded 字段：视为已注入过，避免升级后示例数据「复活」
        if (rec.seeded === undefined) rec.seeded = true;
      }
      mod.permissions = U.clone(rec.permissions);
      // 只有显式开启示例数据、且该模块从未注入过时才会写入样例
      if (!o.noSeed && this.autoSeed && this.manifest.settings.seedSamples && !rec.seeded) {
        mod.onInstall();
        rec.seeded = true;
      }
      if (rec.state === 'enabled') mod.onEnable(); else mod.state = 'disabled';
      return mod;
    }

    /** 启动装配：内置模块 + 持久化的自定义模块 */
    bootstrap() {
      const seededOnce = this.manifest.settings.seededOnce || {};
      for (const def of (NS.ModuleDefs || [])) {
        const id = def.metadata.id;
        // seedOnce：默认播种一次的普通模块，可停用可卸载，卸载后不复活
        if (def.metadata.seedOnce) {
          const rec = this.manifest.modules[id];
          if (rec && rec.builtin && !rec.custom) {
            // 旧版曾把它装成内置：迁移为普通模块，已有数据不动
            rec.builtin = false; rec.custom = true;
            this._install(def, { custom: true });
          } else if (!rec && !seededOnce[id]) {
            this._install(def, { custom: true });
          }
          seededOnce[id] = true;
          continue;
        }
        this._install(def, { builtin: true });
      }
      this.manifest.settings.seededOnce = seededOnce;
      for (const [id, rec] of Object.entries(this.manifest.modules)) {
        if (this.modules.has(id) || !rec.custom || !rec.customDef) continue;
        try { this._install(rec.customDef, { custom: true }); } catch (err) { console.error('[registry] 恢复自定义模块失败', id, err); }
      }
      this._save();
      this.applyOverrides();   // 重启后重新套用用户改过的模块名 / 说明
      return this.describeAll();
    }

    // ---------- 生命周期 ----------
    register(def, options) {
      return E.attempt(() => {
        const o = options || {};
        if (!def || !def.metadata || !U.str(def.metadata.id)) E.raise('INVALID_PARAMS', '模块缺少 id');
        const id = U.str(def.metadata.id);
        if (this.modules.has(id)) E.raise('MODULE_ALREADY_EXISTS', `模块 ${id} 已存在`);
        if (!def.schema || !Array.isArray(def.schema.fields) || !def.schema.fields.length) E.raise('INVALID_PARAMS', '模块缺少字段定义');
        const mod = this._install(def, { custom: !o.builtin });
        this._save();
        this._changed('registered', id);
        return mod.describe();
      });
    }

    enable(id) {
      return E.attempt(() => {
        const mod = this._require(id);
        const rec = this.manifest.modules[id];
        rec.state = 'enabled'; rec.updatedAt = Date.now();
        mod.onEnable(); this._save(); this._changed('enabled', id);
        return mod.describe();
      });
    }
    disable(id) {
      return E.attempt(() => {
        const mod = this._require(id);
        const rec = this.manifest.modules[id];
        rec.state = 'disabled'; rec.updatedAt = Date.now();
        mod.onDisable(); this._save(); this._changed('disabled', id);
        return mod.describe();
      });
    }
    uninstall(id, options) {
      return E.attempt(() => {
        const o = options || {};
        const mod = this._require(id);
        const rec = this.manifest.modules[id];
        if (rec.builtin && !o.force) E.raise('MODULE_BUILTIN_LOCKED', '内置模块不允许卸载，可改用「停用」');
        mod.onUninstall(!!o.purge);
        this.modules.delete(id);
        delete this.manifest.modules[id];
        this._save(); this._changed('uninstalled', id);
        return { id, purged: !!o.purge };
      });
    }
    upgrade(id, def) {
      return E.attempt(() => {
        const mod = this._require(id);
        const rec = this.manifest.modules[id];
        if (!def || !def.metadata || !def.metadata.version) E.raise('INVALID_PARAMS', '升级需要提供新版本定义');
        if (U.compareVersion(def.metadata.version, rec.version) <= 0) {
          E.raise('UPGRADE_INVALID', `新版本 ${def.metadata.version} 必须高于当前 ${rec.version}`);
        }
        mod.onUpgrade(rec.version, def);
        rec.version = mod.metadata.version; rec.updatedAt = Date.now();
        if (rec.custom) rec.customDef = serializable(Object.assign({}, def, { custom: true }));
        rec.permissions = U.clone(mod.permissions);
        this._save(); this._changed('upgraded', id);
        return mod.describe();
      });
    }
    setPermissions(id, patch) {
      return E.attempt(() => {
        const mod = this._require(id);
        const rec = this.manifest.modules[id];
        const allow = ['read', 'write', 'agentWrite', 'admin'];
        for (const k of allow) if (Object.prototype.hasOwnProperty.call(patch || {}, k)) rec.permissions[k] = !!patch[k];
        mod.permissions = U.clone(rec.permissions);
        rec.updatedAt = Date.now();
        this._save(); this._changed('permissions', id);
        return mod.describe();
      });
    }

    /** 内置模块开放结构编辑：把当前运行时定义固化为 customDef，之后与自定义模块同权（持久化、可审计撤销） */
    makeCustomizable(id) {
      return E.attempt(() => {
        const mod = this._require(id);
        const rec = this.manifest.modules[id];
        if (rec.custom) return E.ok({ id, custom: true });
        rec.custom = true;
        rec.customDef = serializable({
          metadata: mod.metadata, schema: mod.schema,
          templates: mod.templates, permissions: mod.permissions,
        });
        rec.updatedAt = Date.now();
        this._save(); this._changed('upgraded', id);
        return E.ok({ id, custom: true });
      });
    }

    /**
     * 运行时扩展枚举选项：模型/用户写入一个尚不存在的状态值（如「已过期」）时，
     * 不再整条写入失败，而是把新值补进字段定义，下拉框与看板随后自动出现该列。
     * 自定义模块会持久化到 customDef；内置模块只在本次会话内生效。
     */
    extendEnumOptions(id, additions) {
      return E.attempt(() => {
        const mod = this.get(id);
        if (!mod) E.raise('MODULE_NOT_FOUND');
        const rec = this.manifest.modules[id];
        let added = 0;
        for (const a of (Array.isArray(additions) ? additions : [])) {
          const field = mod.schema.fields.find((f) => f.key === a.key);
          if (!field || field.type !== 'enum') continue;
          const val = U.str(a.value);
          if (!val || field.options.some((o) => U.str(o.value !== undefined ? o.value : o) === val)) continue;
          field.options.push({ value: val, label: val });
          if (rec && rec.custom && rec.customDef && rec.customDef.schema) {
            const cf = (rec.customDef.schema.fields || []).find((f) => f.key === a.key);
            if (cf) {
              cf.options = Array.isArray(cf.options) ? cf.options : [];
              if (!cf.options.some((o) => U.str(o.value !== undefined ? o.value : o) === val)) cf.options.push({ value: val, label: val });
            }
          }
          added += 1;
        }
        if (!added) return E.ok({ added: 0, id });
        this._save();
        this._changed('schema-extended', id);
        return E.ok({ added, id });
      });
    }

    /** 模块显示名 / 说明的覆盖配置（模块宇宙改名时写入，与宇宙记录同一事务） */
    moduleOverrides() {
      const v = St.readJson(this.adapter, 'module_overrides', {});
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    }
    /**
     * 把覆盖应用到运行时 metadata，并推 change 事件让侧边栏 / 模块管理页实时刷新。
     * 自定义模块同步写回 customDef（重启不丢）；内置模块靠 bootstrap 重新应用。
     */
    applyOverrides() {
      // 审计事务可能改写了注册表 manifest（删除/恢复业务模块会把它作为 doc op 纳入事务）：
      // 先从适配器重载，再据此同步各模块启停状态，侧边栏才能随删除/撤销/回滚实时刷新。
      this.manifest = St.readJson(this.adapter, 'registry', this.manifest);
      for (const [id, mod] of this.modules) {
        const rec = this.manifest.modules[id];
        if (!rec) continue;
        const want = rec.state === 'disabled' ? 'disabled' : 'enabled';
        if (mod.state !== want) { if (want === 'disabled') mod.onDisable(); else mod.onEnable(); }
      }
      // 自定义模块的 schema 以 customDef 为准：审计撤销/回滚字段编辑后，
      // 运行时字段要跟着重载，界面与校验才同步恢复。
      for (const [id, mod] of this.modules) {
        const rec = this.manifest.modules[id];
        if (!rec || !rec.custom || !rec.customDef || !rec.customDef.schema) continue;
        mod.schema = NS.Schema.normalize(U.clone(rec.customDef.schema));
        if (rec.version) mod.metadata.version = rec.version;
      }
      const ov = this.moduleOverrides();
      const builtinDefs = NS.ModuleDefs || [];
      // 先恢复到定义里的原值，再套用覆盖：否则撤销一条改名后，
      // 运行时 metadata 会残留上一次覆盖的值，看起来「回滚没生效」。
      for (const [id, mod] of this.modules) {
        const builtin = builtinDefs.find((d) => d.metadata && d.metadata.id === id);
        const rec = this.manifest.modules[id];
        const base = builtin && builtin.metadata ? builtin.metadata
          : (rec && rec.custom && rec.customDef && rec.customDef.metadata) || null;
        if (!base) continue;
        mod.metadata.name = U.str(base.name, 60) || mod.metadata.name;
        mod.metadata.description = U.str(base.description, 300);
      }
      let n = 0;
      for (const [id, patch] of Object.entries(ov)) {
        const mod = this.modules.get(id);
        if (!mod || !patch || typeof patch !== 'object') continue;
        if (U.str(patch.name)) mod.metadata.name = U.str(patch.name, 60);
        if (patch.description !== undefined) mod.metadata.description = U.str(patch.description, 300);
        n += 1;
      }
      // 覆盖只存独立配置，不污染 customDef：这样「原始定义 + 覆盖」两层永远可分，
      // 重启与回滚都从同一套基准重建。
      this._changed('metadata', null);
      return n;
    }

    /** 恢复快照后，按存储中的注册表同步运行时模块。 */
    syncFromDisk() {
      this.manifest = St.readJson(this.adapter, 'registry', this.manifest);
      if (!this.manifest || !this.manifest.modules) this.manifest = { version: 1, settings: { seedSamples: false }, modules: {} };
      const defs = NS.ModuleDefs || [];
      for (const [id] of [...this.modules]) if (!this.manifest.modules[id]) this.modules.delete(id);
      for (const [id, rec] of Object.entries(this.manifest.modules)) {
        const def = rec.custom && rec.customDef ? rec.customDef : defs.find((d) => d.metadata.id === id);
        if (!def) continue;
        if (!this.modules.has(id)) {
          try { this._install(def, { custom: !!rec.custom, noSeed: true }); }
          catch (err) { console.error('[registry] 回撤恢复模块失败', id, err); }
          continue;
        }
        const mod = this.modules.get(id);
        mod.schema = NS.Schema.normalize(U.clone(def.schema), def);
        mod.metadata.version = rec.version || mod.metadata.version;
        mod.permissions = U.clone(rec.permissions || mod.permissions);
      }
      this.applyOverrides();
      this._changed('rollback', null);
      return this.describeAll();
    }

    /** 全局开关：新模块是否自动注入示例数据（默认关闭） */
    setSeedSamples(enabled) {
      this.manifest.settings.seedSamples = !!enabled;
      this._save(); this._changed('settings', 'registry');
      return E.ok(U.clone(this.manifest.settings));
    }

    /** 手动为单个模块加载示例数据（不覆盖已有数据） */
    seedSamples(id, options) {
      return E.attempt(() => {
        const mod = this._require(id);
        const r = mod.onInstall({ force: !!(options && options.force) });
        if (E.isOk(r) && this.manifest.modules[id]) {
          this.manifest.modules[id].seeded = true;
          this._save(); this._changed('seeded', id);
        }
        return r;
      });
    }

    _require(id) {
      const mod = this.modules.get(id);
      if (!mod) E.raise('MODULE_NOT_FOUND', `未找到模块：${id}`);
      return mod;
    }

    // ---------- 权限裁决 ----------
    check(id, method, params, context) {
      const mod = this.modules.get(id);
      if (!mod) return E.fail('MODULE_NOT_FOUND', `未找到模块：${id}`);
      const rec = this.manifest.modules[id];
      const ctx = Object.assign({ actor: 'user', scopes: [], confirmed: false }, context || {});
      if (rec.state !== 'enabled' && !META_METHODS.has(method)) {
        return E.fail('MODULE_DISABLED', `模块「${mod.metadata.name}」已停用，请先在模块管理里启用`);
      }
      if (ctx.actor === 'system') return E.ok({ allowed: true });
      const isRead = READ_METHODS.has(method) || method === 'query';
      if (isRead) {
        if (!mod.permissions.read) return E.fail('PERMISSION_DENIED', `模块「${mod.metadata.name}」未开放读取权限`);
        return E.ok({ allowed: true });
      }
      if (!mod.permissions.write) return E.fail('PERMISSION_DENIED', `模块「${mod.metadata.name}」未开放写入权限`);
      if (ctx.actor === 'agent') {
        if (!mod.permissions.agentWrite) return E.fail('AGENT_WRITE_RESTRICTED');
        // 模块宇宙模式：Agent 在当前用户 / 工作区内拥有最高 CRUD，由 PermissionGuard
        // 统一裁决（仍受路径沙箱 + 审计事务约束）。fullAccess=false 时回落旧策略。
        if (this.permissionGuard && this.permissionGuard.agentFull()) {
          const g = this.permissionGuard.authorize({
            actor: 'agent', action: method === 'mutate' ? U.str((params || {}).action) : method,
            targets: [{ type: 'module', target: id, owner: '*' }],
          });
          if (!E.isOk(g)) return g;
          return E.ok({ allowed: true });
        }
        const action = method === 'mutate' ? U.str((params || {}).action) : '';
        if (!AGENT_ALLOWED_MUTATIONS.has(action)) {
          return E.fail('AGENT_WRITE_RESTRICTED', `Agent 不允许执行 ${action || method} 操作`);
        }
        if (!ctx.confirmed) return E.fail('CONFIRM_REQUIRED');
      }
      return E.ok({ allowed: true });
    }

    /** 统一调用入口：所有模块访问都必须经过这里 */
    invoke(id, method, params, context) {
      return E.attempt(() => {
        const gate = this.check(id, method, params, context);
        if (!E.isOk(gate)) return gate;
        const mod = this._require(id);
        return mod.invoke(method, params, Object.assign({ actor: 'user' }, context || {}));
      });
    }

    // ---------- 元数据 ----------
    get(id) { return this.modules.get(id) || null; }
    describeAll() {
      const modules = [...this.modules.values()].map((m) => {
        const d = m.describe();
        const rec = this.manifest.modules[m.id] || {};
        d.installedAt = rec.installedAt || null;
        d.updatedAt = rec.updatedAt || null;
        d.builtin = !!rec.builtin;
        d.custom = !!rec.custom;
        d.version = rec.version || m.metadata.version;
        return d;
      });
      return {
        modules,
        total: modules.length,
        enabled: modules.filter((m) => m.state === 'enabled').length,
        errors: E.MESSAGES,
        settings: U.clone(this.manifest.settings),
      };
    }
    /** 给 Agent / LLM 的模块能力摘要 */
    digest() {
      return [...this.modules.values()].filter((m) => m.state === 'enabled').map((m) => ({
        id: m.id, name: m.metadata.name, description: m.metadata.description,
        version: m.metadata.version, capabilities: m.capabilities.slice(),
        keywords: (m.metadata.keywords || []).slice(),
        schema: NS.Schema.describeForAgent(m.schema),
        permissions: U.clone(m.permissions),
      }));
    }
    /** 按文本中的关键词找出最匹配的模块 */
    findByKeyword(text) {
      const s = U.str(text).toLowerCase();
      if (!s) return null;
      let best = null, score = 0;
      for (const m of this.modules.values()) {
        if (m.state !== 'enabled' || m.id === 'agent') continue;
        let sc = 0;
        if (s.includes(m.metadata.name.toLowerCase())) sc += 10;
        for (const k of (m.metadata.keywords || [])) if (k && s.includes(U.str(k).toLowerCase())) sc += Math.max(2, U.str(k).length);
        if (sc > score) { score = sc; best = m; }
      }
      return score >= 2 ? best : null;
    }
  }

  NS.Registry = { ModuleRegistry, READ_METHODS, AGENT_ALLOWED_MUTATIONS };
  if (typeof module === 'object' && module.exports) module.exports = NS.Registry;
})(typeof globalThis !== 'undefined' ? globalThis : this);
