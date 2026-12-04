'use strict';
/* ============================================================
 * Universe · 统一模块模型（一切皆可模块）
 *
 * 页面 / 数据 / 配置 / 能力 / 代码 / 组合 / 工作区 都是同一种 ModuleRecord，
 * 共用一套 create / read / update / rename / delete / query / compose 接口。
 *
 * 对标 Cordis「空间可组合性」：deps 声明依赖、循环检测、卸载时反应式去激活
 * 依赖方；code 模块额外从源码里抽取 require/import 关系，供 Agent 全局感知。
 * 所有写都通过 AuditService 落盘（doc 事务），因此天然可追溯、可回滚。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util, St = NS.Storage;

  const KINDS = ['page', 'data', 'config', 'capability', 'code', 'composite', 'workspace'];
  const DOC_KEY = 'universe';
  const OVERRIDE_KEY = 'module_overrides';   // 业务模块显示名/说明的覆盖配置，由 registry 应用
  const MUTABLE = ['name', 'description', 'deps', 'files', 'tags', 'status',
    'schema', 'config', 'layout', 'capability'];

  function emptyDoc() { return { version: 1, seq: 0, modules: [] }; }

  class Universe {
    constructor(options) {
      const o = options || {};
      this.adapter = o.adapter;
      this.guard = o.guard;
      this.audit = o.audit;
      this.registry = o.registry || null;
      if (!St.readJson(this.adapter, DOC_KEY, null)) St.writeJson(this.adapter, DOC_KEY, emptyDoc());
    }

    _doc() {
      const d = St.readJson(this.adapter, DOC_KEY, null);
      return d && Array.isArray(d.modules) ? d : emptyDoc();
    }
    /**
     * 所有变更统一走审计事务。fn 可返回 extraOps，把「业务模块显示名覆盖」
     * 并进同一个事务 —— 这样改名与撤销都是原子的，不会出现宇宙记录改了、
     * 侧边栏却没变（或回滚只回一半）的情况。
     */
    _commit(meta, fn) {
      const before = U.clone(this._doc());
      const after = U.clone(before);
      const produced = fn(after) || {};
      if (typeof produced.success === 'boolean' && !produced.success) return produced;
      after.seq = (before.seq || 0) + 1;
      const ops = [{ type: 'doc', key: DOC_KEY, before, after }];
      if (Array.isArray(produced.extraOps)) ops.push(...produced.extraOps);
      const r = this.audit.apply(Object.assign({ tool: 'universe' }, meta || {}), ops);
      if (!E.isOk(r)) return r;
      const out = Object.assign({ changeId: r.data.changeId, seq: r.data.seq, docSeq: after.seq, ops: ops.length }, produced);
      delete out.extraOps;
      return E.ok(out);
    }

    /**
     * 三种标识都能定位模块：宇宙 id（um_sys_navigation）、业务模块 id
     * （navigation，侧边栏/registry 用的就是它）、或模块显示名称（个人网站导航）。
     * 上一版只认第一种，Agent 传 navigation 会误报「模块不存在」。
     */
    resolveId(input, options) {
      const s = U.str(input);
      const includeDeleted = !!(options && options.includeDeleted);
      const alive = (x) => includeDeleted || x.status !== 'deleted';
      const mods = this._doc().modules;
      let m = mods.find((x) => x.id === s && alive(x));
      if (!m) m = mods.find((x) => x.refId === s && alive(x));
      if (!m) m = mods.find((x) => x.name === s && alive(x));
      // 宽容匹配：用户/模型常说「备忘模块」「随手备忘模块」，去掉尾部「模块」再试，
      // 仍不中就做唯一子串匹配（多个候选时不猜，如实报错）。软件是 Agent 的身体，不该因称呼差异认不出自己。
      if (!m) {
        const core = s.replace(/模块$/,'').trim();
        if (core && core !== s) {
          m = mods.find((x) => (x.refId === core || x.name === core) && alive(x));
        }
        if (!m && core) {
          const cand = mods.filter((x) => alive(x) && (x.name.includes(core) || core.includes(x.name)));
          if (cand.length === 1) m = cand[0];
        }
      }
      if (!m) return E.fail('NOT_FOUND', `找不到模块「${s}」；可用宇宙 id、业务模块 id（如 navigation）或模块名称`);
      const own = this.guard.assertOwner(m.owner);
      if (!E.isOk(own)) return own;
      return E.ok({ id: m.id, refId: m.refId || null, name: m.name });
    }

    _visible(m, query) {
      const q = query || {};
      const scope = this.guard.scope();
      if (q.includeDeleted !== true && m.status === 'deleted') return false;
      if (q.kind && m.kind !== q.kind) return false;
      if (q.status && m.status !== q.status) return false;
      if (q.owner && m.owner !== q.owner) return false;
      if (!q.allUsers && m.owner !== '*' && m.owner !== scope.userId) return false;
      if (m.workspaceId && m.workspaceId !== scope.workspaceId) return false;
      if (q.query) {
        const hay = (m.name + ' ' + U.str(m.description) + ' ' + (m.tags || []).join(' ') + ' ' + m.kind).toLowerCase();
        if (!hay.includes(String(q.query).toLowerCase())) return false;
      }
      return true;
    }
    list(query) { return this._doc().modules.filter((m) => this._visible(m, query)); }
    get(id) {
      const resolved = this.resolveId(id, { includeDeleted: true });
      if (!E.isOk(resolved)) return resolved;
      const m = this._doc().modules.find((x) => x.id === resolved.data.id);
      if (!m) return E.fail('NOT_FOUND', `模块 ${id} 不存在`);
      const ws = this.guard.assertWorkspace(m.workspaceId);
      if (!E.isOk(ws)) return ws;
      return E.ok(m);
    }
    stats() {
      const by = {};
      for (const m of this.list({ includeDeleted: true })) by[m.kind] = (by[m.kind] || 0) + 1;
      return { total: this.list().length, deleted: this.list({ status: 'deleted' }).length, byKind: by, kinds: KINDS.slice() };
    }

    /** 循环依赖检测：以 start 为起点能否沿 deps 走回自己 */
    _wouldCycle(doc, start, deps) {
      const map = new Map(doc.modules.map((m) => [m.id, m.deps || []]));
      map.set(start, deps || []);
      const walk = (id, seen) => {
        if (seen.has(id)) return true;
        seen.add(id);
        for (const d of (map.get(id) || [])) if (walk(d, seen)) return true;
        seen.delete(id);
        return false;
      };
      return walk(start, new Set());
    }
    _validateDeps(doc, deps, selfId) {
      for (const d of deps || []) {
        const t = doc.modules.find((m) => m.id === d && m.status !== 'deleted');
        if (!t) return E.fail('NOT_FOUND', `依赖的模块不存在：${d}`);
      }
      if (selfId && this._wouldCycle(doc, selfId, deps)) {
        return E.fail('CIRCULAR_DEPENDENCY', '这组依赖会形成环，已拒绝');
      }
      return E.ok({ deps: U.unique(deps || []) });
    }
    _validateFiles(files) {
      for (const f of files || []) {
        const r = this.guard.resolve(f);
        if (!E.isOk(r)) return r;
      }
      return E.ok({ files: U.unique(files || []) });
    }

    create(input, meta) {
      const i = input || {};
      const kind = U.str(i.kind);
      if (!KINDS.includes(kind)) return E.fail('INVALID_PARAMS', `模块类型必须是 ${KINDS.join(' / ')} 之一`);
      const name = U.str(i.name, 60);
      if (!name) return E.fail('INVALID_PARAMS', '模块名称不能为空');
      const scope = this.guard.scope();
      const owner = U.str(i.owner) || scope.userId;
      const own = this.guard.assertOwner(owner);
      if (!E.isOk(own)) return own;
      const ws = this.guard.assertWorkspace(i.workspaceId || scope.workspaceId);
      if (!E.isOk(ws)) return ws;
      const files = this._validateFiles(i.files);
      if (!E.isOk(files)) return files;
      const id = U.str(i.id) || ('um_' + U.slug(name) + '_' + U.uid('m').slice(-5));
      const now = Date.now();
      const record = {
        id, kind, name,
        description: U.str(i.description, 500),
        owner, workspaceId: ws.data.workspaceId,
        status: i.status === 'disabled' ? 'disabled' : 'enabled',
        version: 1,
        deps: [], files: files.data.files,
        schema: i.schema === undefined ? null : U.clone(i.schema),
        config: i.config === undefined ? null : U.clone(i.config),
        layout: i.layout === undefined ? null : U.clone(i.layout),
        capability: i.capability === undefined ? null : U.clone(i.capability),
        tags: Array.isArray(i.tags) ? U.unique(i.tags.map((x) => U.str(x, 24)).filter(Boolean)) : [],
        createdAt: now, updatedAt: now,
        createdBy: (meta && meta.actor) || 'user',
        history: [{ at: now, action: 'create', by: (meta && meta.actor) || 'user' }],
      };
      return this._commit(Object.assign({ tool: 'create_module', reason: U.str(i.reason) }, meta || {}), (doc) => {
        if (doc.modules.some((m) => m.id === id)) return E.fail('DUPLICATE', `模块 id 已存在：${id}`);
        const v = this._validateDeps(doc, i.deps, id);
        if (!E.isOk(v)) return v;
        record.deps = v.data.deps;
        doc.modules.push(record);
        return { record: U.clone(record) };
      });
    }

    update(id, patch, meta) {
      const resolved = this.resolveId(id);
      if (!E.isOk(resolved)) return resolved;
      const rid = resolved.data.id;
      const p = patch || {};
      const files = p.files === undefined ? null : this._validateFiles(p.files);
      if (files && !E.isOk(files)) return files;
      return this._commit(Object.assign({ tool: 'update_module', reason: U.str(p.reason) }, meta || {}), (doc) => {
        const m = doc.modules.find((x) => x.id === rid);
        if (!m) return E.fail('NOT_FOUND', `模块 ${id} 不存在`);
        if (p.deps !== undefined) {
          const v = this._validateDeps(doc, p.deps, rid);
          if (!E.isOk(v)) return v;
        }
        for (const k of MUTABLE) {
          if (!Object.prototype.hasOwnProperty.call(p, k)) continue;
          m[k] = k === 'deps' ? U.unique(p.deps || [])
            : k === 'files' ? files.data.files
              : k === 'tags' ? U.unique((p.tags || []).map((x) => U.str(x, 24)).filter(Boolean))
                : U.clone(p[k]);
        }
        m.name = U.str(m.name, 60);
        if (!m.name) return E.fail('INVALID_PARAMS', '模块名称不能为空');
        m.version = (m.version || 1) + 1;
        m.updatedAt = Date.now();
        m.history.push({ at: m.updatedAt, action: 'update', by: (meta && meta.actor) || 'user', fields: Object.keys(p) });
        // 系统模块（由 seedSystem 从 registry 登记）改名 / 改说明时，
        // 同一事务里写一份覆盖配置，registry 会据此更新运行时 metadata，
        // 侧边栏与模块管理页随之刷新；撤销时两份文档一起恢复。
        const extraOps = [];
        if (m.refId && (p.name !== undefined || p.description !== undefined)) {
          const ob = St.readJson(this.adapter, OVERRIDE_KEY, {}) || {};
          const oa = U.clone(ob);
          const entry = Object.assign({}, oa[m.refId] || {});
          if (p.name !== undefined) entry.name = U.str(p.name, 60);
          if (p.description !== undefined) entry.description = U.str(p.description, 300);
          oa[m.refId] = entry;
          extraOps.push({ type: 'doc', key: OVERRIDE_KEY, before: ob, after: oa });
        }
        return { record: U.clone(m), extraOps };
      });
    }
    rename(id, name, meta) {
      const n = U.str(name, 60);
      if (!n) return E.fail('INVALID_PARAMS', '新名称不能为空');
      return this.update(id, { name: n, reason: `重命名为「${n}」` }, Object.assign({ tool: 'rename_module' }, meta || {}));
    }
    /** 软删除：保留记录可恢复；仍有依赖方时要求显式 force，并反应式停用依赖方 */
    remove(id, options, meta) {
      const o = options || {};
      const resolved = this.resolveId(id);
      if (!E.isOk(resolved)) return resolved;
      const rid = resolved.data.id;
      return this._commit(Object.assign({ tool: 'delete_module', reason: U.str(o.reason) }, meta || {}), (doc) => {
        const m = doc.modules.find((x) => x.id === rid);
        if (!m) return E.fail('NOT_FOUND', `模块 ${id} 不存在`);
        const dependents = doc.modules.filter((x) => x.status !== 'deleted' && (x.deps || []).includes(rid));
        if (dependents.length && !o.force) {
          return E.fail('INVALID_PARAMS', `仍有 ${dependents.length} 个模块依赖它（${dependents.slice(0, 3).map((x) => x.name).join('、')}），请先解除依赖或传 force 级联停用`);
        }
        m.status = 'deleted';
        m.deletedAt = Date.now();
        m.version = (m.version || 1) + 1;
        m.history.push({ at: m.deletedAt, action: 'delete', by: (meta && meta.actor) || 'user' });
        const deactivated = [];
        for (const d of dependents) {
          d.status = 'disabled';
          d.updatedAt = Date.now();
          d.history.push({ at: d.updatedAt, action: 'deactivate', by: 'system', reason: `依赖 ${rid} 被移除` });
          deactivated.push(d.id);
        }
        return { record: U.clone(m), deactivated, extraOps: this._registryStateOps(m.refId, 'disabled') };
      });
    }

    /** 业务模块（有 refId）的启停同步：把注册表 manifest 作为 doc op 纳入同一事务，
     *  侧边栏随之刷新，撤销/回滚时注册表状态一起恢复。纯宇宙模块无 refId，返回空。 */
    _registryStateOps(refId, state) {
      if (!refId || !this.registry || !this.registry.get(refId)) return [];
      const before = U.clone(this.registry.manifest);
      const after = U.clone(before);
      if (after.modules[refId]) after.modules[refId].state = state;
      return [{ type: 'doc', key: 'registry', before, after }];
    }
    restore(id, meta) {
      const resolved = this.resolveId(id, { includeDeleted: true });
      if (!E.isOk(resolved)) return resolved;
      const rid = resolved.data.id;
      return this._commit(Object.assign({ tool: 'restore_module' }, meta || {}), (doc) => {
        const m = doc.modules.find((x) => x.id === rid);
        if (!m) return E.fail('NOT_FOUND', `模块 ${id} 不存在`);
        const own = this.guard.assertOwner(m.owner);
        if (!E.isOk(own)) return own;
        m.status = 'enabled';
        delete m.deletedAt;
        m.updatedAt = Date.now();
        m.history.push({ at: m.updatedAt, action: 'restore', by: (meta && meta.actor) || 'user' });
        return { record: U.clone(m), extraOps: this._registryStateOps(m.refId, 'enabled') };
      });
    }
    /** 组合：把若干模块合成一个 composite（空间可组合） */
    compose(ids, name, meta) {
      const raw = Array.isArray(ids) ? U.unique(ids) : [];
      if (raw.length < 2) return E.fail('INVALID_PARAMS', '组合至少需要 2 个模块');
      const list = [];
      for (const id of raw) {
        const g = this.resolveId(id);
        if (!E.isOk(g)) return g;
        list.push(g.data.id);
      }
      return this.create({
        kind: 'composite', name: name || ('组合 · ' + list.length + ' 个模块'),
        description: `由 ${list.length} 个模块组合而成`, deps: U.unique(list),
        tags: ['composite'],
      }, Object.assign({ tool: 'compose_modules' }, meta || {}));
    }

    deps(id) {
      const r = this.resolveId(id, { includeDeleted: true });
      const key = E.isOk(r) ? r.data.id : id;
      const m = this._doc().modules.find((x) => x.id === key);
      return m ? (m.deps || []).slice() : [];
    }
    dependents(id) {
      const r = this.resolveId(id, { includeDeleted: true });
      const key = E.isOk(r) ? r.data.id : id;
      return this.list({ includeDeleted: true }).filter((m) => (m.deps || []).includes(key)).map((m) => m.id);
    }
    /** 代码关系：从 code 模块关联文件里抽 require/import，映射到已知模块 */
    codeRelations() {
      const doc = this._doc(), out = [];
      for (const m of doc.modules) {
        if (m.kind !== 'code' || m.status === 'deleted') continue;
        for (const rel of (m.files || [])) {
          const r = this.guard.read(rel);
          const text = E.isOk(r) && r.data ? String(r.data) : '';
          const re = /(?:require\s*\(\s*['"]|from\s+['"]|import\s*['"])([^'"]+)['"]/g;
          let hit;
          while ((hit = re.exec(text))) {
            const ref = hit[1];
            const target = doc.modules.find((x) => x.status !== 'deleted'
              && (x.files || []).some((f) => f === ref || f.endsWith(ref.replace(/^\.\//, ''))));
            out.push({ from: m.id, to: target ? target.id : ref, type: target ? 'import' : 'external', via: rel, ref });
          }
        }
      }
      return out;
    }
    /** 全局依赖图：节点 + 依赖边 + 代码引用边 */
    graph() {
      const mods = this.list({ includeDeleted: true });
      const nodes = mods.map((m) => ({ id: m.id, name: m.name, kind: m.kind, status: m.status, owner: m.owner, files: m.files || [], deps: m.deps || [] }));
      const edges = [];
      for (const m of mods) for (const d of (m.deps || [])) edges.push({ from: m.id, to: d, type: 'dep' });
      for (const e of this.codeRelations()) edges.push(e);
      return { nodes, edges, kinds: KINDS.slice(), scope: this.guard.scope() };
    }

    /**
     * 幂等迁移：早期 seedSystem 生成的系统记录没有 refId，导致用业务模块 id
     * （navigation）定位时报「模块不存在」。启动时补一次，变更同样进审计链。
     */
    ensureRefIds() {
      const before = U.clone(this._doc());
      const after = U.clone(before);
      let n = 0;
      for (const m of after.modules) {
        if (m.refId) continue;
        if (/^um_sys_/.test(m.id)) {
          // 只有确实对应 registry 里业务模块的记录才补 refId；
          // um_sys_page_agent 之类的页面/能力模块不能误当成业务模块 id。
          const candidate = m.id.slice(7);
          if (this.registry && this.registry.get(candidate)) { m.refId = candidate; n += 1; }
        } else if (this.registry && this.registry.get(m.id)) { m.refId = m.id; n += 1; }
      }
      if (!n) return 0;
      const r = this.audit.apply({ actor: 'system', tool: 'ensure_ref_ids', reason: '补齐业务模块 id 映射' },
        [{ type: 'doc', key: DOC_KEY, before, after }]);
      return E.isOk(r) ? n : 0;
    }

    /**
     * 幂等同步系统声明（页面/配置/能力/代码）：只按 id upsert system:true 的记录，
     * 内容没变不落审计；用户接管过（system 被摘掉）的记录绝不覆盖。
     * 声明由 SelfModel.declarations() 动态生成，取代 seedSystem 里的手写静态清单。
     */
    syncSystemDeclarations(declarations) {
      if (!Array.isArray(declarations) || !declarations.length) return 0;
      const before = U.clone(this._doc());
      const after = U.clone(before);
      const scope = this.guard.scope();
      const now = Date.now();
      let n = 0;
      for (const d of declarations) {
        if (!d || !d.id || !KINDS.includes(d.kind)) continue;
        const existing = after.modules.find((m) => m.id === d.id);
        if (existing) {
          if (!existing.system || existing.status === 'deleted') continue;
          const wantStatus = d.status === 'disabled' ? 'disabled' : 'enabled';
          const same = existing.name === d.name && existing.description === d.description
            && JSON.stringify(existing.files || []) === JSON.stringify(d.files || [])
            && JSON.stringify(existing.deps || []) === JSON.stringify(d.deps || [])
            && existing.status === wantStatus;
          if (same) continue;
          Object.assign(existing, { name: d.name, description: d.description, files: U.clone(d.files || []), deps: U.clone(d.deps || []), status: wantStatus, updatedAt: now });
          existing.history = (existing.history || []).concat([{ at: now, action: 'update', by: 'system' }]);
          n += 1;
        } else {
          after.modules.push({
            id: d.id, refId: d.refId || null, kind: d.kind, name: d.name, description: U.str(d.description, 300),
            owner: '*', workspaceId: scope.workspaceId, status: d.status === 'disabled' ? 'disabled' : 'enabled', version: 1,
            deps: U.clone(d.deps || []), files: U.clone(d.files || []), tags: U.clone(d.tags || ['system']),
            schema: null, config: null, layout: null, capability: null,
            createdAt: now, updatedAt: now, createdBy: 'system', history: [{ at: now, action: 'create', by: 'system' }],
            system: true,
          });
          n += 1;
        }
      }
      if (!n) return 0;
      const r = this.audit.apply({ actor: 'system', tool: 'sync_system_declarations', reason: '同步系统页面/配置/能力声明' },
        [{ type: 'doc', key: DOC_KEY, before, after }]);
      return E.isOk(r) ? n : 0;
    }

    /** 首次启动：把现有真实模块注册为系统级数据模块，并声明页面/配置/能力/代码模块（不造假数据） */
    seedSystem(registry) {
      if (this._doc().modules.length) return 0;
      const scope = this.guard.scope();
      const now = Date.now();
      const mk = (o) => Object.assign({
        owner: '*', workspaceId: scope.workspaceId, status: 'enabled', version: 1,
        deps: [], files: [], tags: ['system'], schema: null, config: null, layout: null, capability: null,
        createdAt: now, updatedAt: now, createdBy: 'system', history: [{ at: now, action: 'create', by: 'system' }],
        system: true,
      }, o);
      const builtins = registry ? registry.describeAll().modules : [];
      const seeds = builtins.map((m) => mk({
        id: 'um_sys_' + m.metadata.id, refId: m.metadata.id,
        kind: 'data', name: m.metadata.name,
        description: U.str(m.metadata.description, 300), schema: U.clone(m.schema),
        files: ['data/modules/data_' + m.metadata.id + '.json'],
      }));
      seeds.push(
        mk({ id: 'um_sys_page_agent', kind: 'page', name: 'Agent 对话页', description: '默认首页，聊天与变更预览', files: ['renderer/modules/agent.js'], deps: ['um_sys_agent'], tags: ['system', 'page'] }),
        mk({ id: 'um_sys_page_universe', kind: 'page', name: '模块宇宙管理页', description: '模块目录 / 依赖图 / 审计回滚', files: ['renderer/modules/universe.js'], tags: ['system', 'page'] }),
        mk({ id: 'um_sys_config_profiles', kind: 'config', name: '模型接入配置', description: '保存的模型预设与当前大脑', files: ['data/modules/agent_profiles.json'], tags: ['system', 'config'] }),
        mk({ id: 'um_sys_cap_rpc', kind: 'capability', name: '统一 RPC 方法表', description: '三端共用的方法白名单', files: ['core/modules/rpc.js'], tags: ['system', 'capability'] }),
        mk({ id: 'um_sys_code_registry', kind: 'code', name: '模块注册中心内核', description: '生命周期与权限裁决', files: ['core/modules/registry.js'], deps: ['um_sys_cap_rpc'], tags: ['system', 'code'] }),
      );
      const r = this.audit.apply({ actor: 'system', tool: 'seed_system', reason: '初始化真实模块目录' },
        [{ type: 'doc', key: DOC_KEY, before: emptyDoc(), after: { version: 1, seq: 1, modules: seeds } }]);
      return E.isOk(r) ? seeds.length : 0;
    }
  }

  NS.Universe = { Universe, KINDS, DOC_KEY, OVERRIDE_KEY };
  if (typeof module === 'object' && module.exports) module.exports = NS.Universe;
})(typeof globalThis !== 'undefined' ? globalThis : this);
