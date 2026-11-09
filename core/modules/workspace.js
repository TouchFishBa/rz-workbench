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

  // 审计与快照目录不允许 Agent 改写，否则「可追溯」会被自己抹掉
  const PROTECTED = ['data/modules/universe_audit', 'data/modules/universe_snap_'];

  function normalize(p) {
    return U.str(p).replace(/\\/g, '/').replace(/^\.\//, '');
  }

  /** 默认内存 IO：Demo / 测试使用；Node 宿主会注入基于 fs 的实现 */
  class MemoryIO {
    constructor() { this.map = new Map(); this.kind = 'memory'; }
    read(rel) { return this.map.has(rel) ? this.map.get(rel) : null; }
    write(rel, content) { this.map.set(rel, String(content)); return true; }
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

    /**
     * 路径解析。拒绝：空、绝对路径、Windows 盘符、UNC、.. 逃逸、URL 编码绕过、NUL。
     * forWrite=true 时额外拒绝改写审计 / 快照目录。
     */
    resolve(rel, options) {
      const o = options || {};
      const raw = U.str(rel);
      if (!raw && !o.allowEmpty) return E.fail('PATH_ESCAPE_DENIED', '路径不能为空');
      if (raw.includes('\0')) return E.fail('PATH_ESCAPE_DENIED', '路径含有非法字符');
      if (/^[a-zA-Z]:[\\/]/.test(raw) || /^\//.test(raw) || /^\\\\/.test(raw)) {
        return E.fail('PATH_ESCAPE_DENIED', '不接受绝对路径或跨盘路径，只能写当前项目内的相对路径');
      }
      const p = normalize(raw);
      let decoded = p;
      try { decoded = decodeURIComponent(p); } catch { /* 保留原串 */ }
      const parts = decoded.split('/');
      if (parts.includes('..') || parts.includes('') && !o.allowEmpty) {
        return E.fail('PATH_ESCAPE_DENIED', '路径不能包含 .. 或空段');
      }
      if (o.forWrite && PROTECTED.some((pre) => p.startsWith(pre) || decoded.startsWith(pre))) {
        return E.fail('AUDIT_PROTECTED', '审计与快照目录受保护，不允许改写');
      }
      return E.ok({ rel: p, abs: this.root + '/' + p, workspaceId: this.workspaceId });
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
      const r = this.resolve(rel);
      if (!E.isOk(r)) return r;
      return E.ok(this.io.read(r.data.rel));
    }
    write(rel, content) {
      const r = this.assertWritable(rel);
      if (!E.isOk(r)) return r;
      const text = String(content === undefined || content === null ? '' : content);
      this.io.write(r.data.rel, text);
      return E.ok({ rel: r.data.rel, bytes: text.length });
    }
    remove(rel) {
      const r = this.assertWritable(rel);
      if (!E.isOk(r)) return r;
      return E.ok({ rel: r.data.rel, removed: this.io.remove(r.data.rel) });
    }
    list(prefix) {
      const r = prefix ? this.resolve(prefix) : this.resolve('', { allowEmpty: true });
      if (!E.isOk(r)) return r;
      return E.ok(this.io.list(r.data.rel));
    }
    exists(rel) {
      const r = this.resolve(rel);
      return E.isOk(r) ? E.ok(!!this.io.exists(r.data.rel)) : r;
    }
  }

  NS.Workspace = { WorkspaceGuard, MemoryIO, PROTECTED };
  if (typeof module === 'object' && module.exports) module.exports = NS.Workspace;
})(typeof globalThis !== 'undefined' ? globalThis : this);
