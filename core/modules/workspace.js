'use strict';
/* ============================================================
 * WorkspaceGuard · 工作区沙箱 + 用户隔离域
 *
 * 一切文件读写都必须经过这里：路径规范化、越界拒绝、owner / workspace 校验。
 * 文件 IO 由宿主注入（Node fs / 浏览器内存 / 测试内存），内核不直接碰 fs，
 * 因此 Electron / Web / Demo / 纯 Node 测试共用同一套边界判定。
 *
 * 对标 Cordis「余效应拦截」：文件系统依赖携带路径白名单，
 * Agent 拥有全 CRUD，但所有写被拦在当前用户 + 当前工作区的作用域内。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util;

  // 审计与快照由专用审计服务访问，通用文件工具不可读写。
  const PROTECTED = ['data/modules/universe_audit', 'data/modules/universe_snap_'];
  const PRIVATE_NAMES = new Set([
    '.git', '.omx', '.agents', '.codex', '.workbuddy', '.claude', '.gemini', '.cursor',
    '.ssh', '.aws', '.azure', '.gnupg', '.git-credentials', '.npmrc', '.pypirc', '.netrc', '_netrc',
    'workbench.path.json', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
  ]);
  const ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);
  const WIN_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?: *\.|$)/i;

  function normalize(p) {
    return U.str(p).replace(/\\/g, '/').replace(/^\.\//, '');
  }

  // Windows 的不区分大小写匹配还可能涉及 Unicode 大写别名。
  function pathKey(p) { return p.toUpperCase().toLowerCase(); }

  function relativeParts(raw, allowEmpty) {
    const slash = raw.replace(/\\/g, '/');
    if (slash.startsWith('/')) return null;
    if (!slash) return allowEmpty ? [] : null;
    const segments = slash.split('/');
    if (allowEmpty && segments.at(-1) === '') segments.pop();
    const parts = segments.filter((part) => part !== '.');
    if (parts.some((part) => !part || /[\x00-\x1f<>:"|?*]|^ |[. ]$/.test(part) || WIN_DEVICE.test(part))) return null;
    return parts.length || allowEmpty ? parts : null;
  }

  function protectedPath(parts, protectWorkbenchData) {
    const names = parts.map(pathKey);
    const rel = names.join('/');
    if (PROTECTED.some((prefix) => rel.startsWith(prefix))) {
      return E.fail('AUDIT_PROTECTED', '审计与快照目录受保护，通用文件工具不可访问');
    }
    if ((protectWorkbenchData && names[0] === 'data' && rel !== 'data/.gitkeep') || names.some((name) =>
      PRIVATE_NAMES.has(name) || /^\.env(?:\.|$)/.test(name) && !ENV_TEMPLATES.has(name)
      || /\.(?:key|pem|pfx|p12|ppk)$/.test(name) || /^\.wb-file-[0-9a-f-]{36}\.tmp$/.test(name))) {
      return E.fail('PERMISSION_DENIED', '通用文件工具不可访问宿主数据、控制文件或凭据');
    }
    return null;
  }

  // 解码只用于额外的安全检查，交给宿主的文件名保留原字面值。
  function validatePath(rel, options = {}) {
    const raw = rel == null ? '' : String(rel);
    const parts = relativeParts(raw, options?.allowEmpty);
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch { /* 原文件名可能含有字面百分号 */ }
    const decodedParts = decoded === raw ? parts : relativeParts(decoded, options?.allowEmpty);
    if (!parts || !decodedParts) return E.fail('PATH_ESCAPE_DENIED', '路径必须是工作区内的有效相对路径');
    const protectWorkbenchData = options?.protectWorkbenchData !== false;
    return protectedPath(parts, protectWorkbenchData)
      || (decoded !== raw && protectedPath(decodedParts, protectWorkbenchData)) || E.ok(parts.join('/'));
  }

  /** 默认内存 IO：Demo / 测试使用；Node 宿主会注入基于 fs 的实现 */
  class MemoryIO {
    constructor() { this.map = new Map(); this.kind = 'memory'; }
    read(rel) { return this.map.has(rel) ? this.map.get(rel) : null; }
    write(rel, content, expected) {
      if (expected !== undefined && this.read(rel) !== expected) E.raise('CONFLICT');
      this.map.set(rel, String(content));
      return true;
    }
    remove(rel) { return this.map.delete(rel); }
    list(prefix) { return [...this.map.keys()].filter((k) => !prefix || k.startsWith(prefix)); }
    exists(rel) { return this.map.has(rel); }
  }

  class WorkspaceGuard {
    constructor(options) {
      const o = options || {};
      this.root = normalize(o.root || '.').replace(/\/+$/, '') || '.';
      this.workspaceId = U.str(o.workspaceId) || 'default';
      this.userId = U.str(o.userId) || 'local-user';
      this.io = o.io || new MemoryIO();
      this.users = new Map();
      this.registerUser(this.userId, { workspaceId: this.workspaceId });
    }

    registerUser(id, info) {
      this.users.set(id, Object.assign({ id, workspaceId: this.workspaceId }, info || {}));
      return this;
    }
    scope() { return { workspaceId: this.workspaceId, userId: this.userId, root: this.root }; }
    setUser(id) {
      if (!this.users.has(id)) return E.fail('CROSS_USER_DENIED', `未注册的用户：${id}`);
      const u = this.users.get(id);
      if (u.workspaceId !== this.workspaceId) {
        return E.fail('CROSS_WORKSPACE_DENIED', `用户「${id}」属于工作区「${u.workspaceId}」`);
      }
      this.userId = id;
      return E.ok(this.scope());
    }

    resolve(rel, options) {
      return this._withPath(rel, options, (p) => {
        if (this.io.check) this.io.check(p, options);
        return E.ok({ rel: p, abs: this.root + '/' + p, workspaceId: this.workspaceId });
      });
    }
    _withPath(rel, options, operation) {
      const r = validatePath(rel, options);
      return E.isOk(r) ? E.attempt(() => operation(r.data)) : r;
    }
    assertWritable(rel) { return this.resolve(rel, { forWrite: true }); }
    assertOwner(owner) {
      const o = U.str(owner) || '*';
      if (o !== '*' && o !== this.userId) {
        return E.fail('CROSS_USER_DENIED', `模块属于用户「${o}」，当前用户「${this.userId}」不可操作`);
      }
      return E.ok({ owner: o });
    }
    assertWorkspace(ws) {
      const w = U.str(ws) || this.workspaceId;
      if (w !== this.workspaceId) {
        return E.fail('CROSS_WORKSPACE_DENIED', `目标工作区「${w}」不属于当前工作区「${this.workspaceId}」`);
      }
      return E.ok({ workspaceId: w });
    }

    read(rel) {
      return this._withPath(rel, undefined, (p) => E.ok(this.io.read(p)));
    }
    write(rel, content, expected) {
      return this._withPath(rel, undefined, (p) => {
        const text = String(content ?? '');
        this.io.write(p, text, expected);
        return E.ok({ rel: p, bytes: text.length });
      });
    }
    remove(rel) {
      return this._withPath(rel, undefined, (p) => E.ok({ rel: p, removed: this.io.remove(p) }));
    }
    list(prefix) {
      return this._withPath(prefix, { allowEmpty: true }, (p) => E.ok(this.io.list(p).filter((entry) => E.isOk(validatePath(entry)))));
    }
    exists(rel) {
      return this._withPath(rel, undefined, (p) => E.ok(!!this.io.exists(p)));
    }
  }

  NS.Workspace = { WorkspaceGuard, MemoryIO, PROTECTED, validatePath, pathKey };
  if (typeof module === 'object' && module.exports) module.exports = NS.Workspace;
})(typeof globalThis !== 'undefined' ? globalThis : this);
