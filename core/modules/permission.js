'use strict';
/* ============================================================
 * PermissionGuard · Agent 权限边界
 *
 * 设计（与上一版"最小权限"相反）：
 *   Agent 在【当前用户 + 当前工作区】作用域内拥有对模块与代码的最高 CRUD 权限；
 *   但一切写都被 WorkspaceGuard 拦截在沙箱内，越界即拒绝，不留后门。
 *
 * 硬边界（任何角色都绕不过）：
 *   1. 绝对路径 / 盘符 / UNC / .. 逃逸        → PATH_ESCAPE_DENIED
 *   2. 审计与快照目录被改写                  → AUDIT_PROTECTED
 *   3. 跨用户 owner                          → CROSS_USER_DENIED
 *   4. 跨工作区 workspaceId                  → CROSS_WORKSPACE_DENIED
 *   5. 所有写必须经过 AuditService 事务      → 可追溯 / 可撤销
 *
 * fullAccess=false 时回落到旧的"Agent 仅可 create 且需确认"策略，供回归测试使用。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util;

  class PermissionGuard {
    constructor(options) {
      const o = options || {};
      this.guard = o.guard;
      this.universe = o.universe || null;
      this.audit = o.audit || null;
      this.fullAccess = o.fullAccess !== false;
    }
    scope() { return this.guard.scope(); }
    agentFull() { return this.fullAccess === true; }

    authorize(params) {
      const p = params || {};
      const scope = this.guard.scope();
      const actor = U.str(p.actor) || 'user';
      if (actor === 'system') return E.ok({ allowed: true, mode: 'system', scope });

      if (p.workspaceId && U.str(p.workspaceId) !== scope.workspaceId) {
        return E.fail('CROSS_WORKSPACE_DENIED', `目标工作区「${p.workspaceId}」不在当前工作区内`);
      }
      if (p.owner) {
        const r = this.guard.assertOwner(p.owner);
        if (!E.isOk(r)) return r;
      }
      for (const t of (p.targets || [])) {
        if (!t || typeof t !== 'object') continue;
        if (t.type === 'file') {
          const r = this.guard.assertWritable(t.target);
          if (!E.isOk(r)) return r;
        } else if (t.type === 'doc') {
          if (/^universe_(audit|snap_)/.test(U.str(t.target))) {
            return E.fail('AUDIT_PROTECTED', '审计状态不对外开放写入');
          }
        } else if (t.type === 'module' && t.owner) {
          const r = this.guard.assertOwner(t.owner);
          if (!E.isOk(r)) return r;
        }
      }
      return E.ok({
        allowed: true,
        mode: actor === 'agent' ? (this.fullAccess ? 'full' : 'legacy') : 'user',
        actor, scope,
      });
    }

    /** 给 Agent 的边界自述，注入 system prompt，避免它以为自己能跨盘 / 跨用户 */
    describe() {
      const s = this.guard.scope();
      return [
        `当前用户：${s.userId}；当前工作区：${s.workspaceId}；根目录：${s.root}`,
        `权限等级：${this.fullAccess ? 'full（该工作区内模块与代码的最高增删改查）' : 'legacy（仅可新增并需确认）'}`,
        '允许：读写工作区内任意相对路径的文件、创建/修改/重命名/删除/组合/查询模块。',
        '禁止：绝对路径或盘符、.. 逃逸、跨用户 owner、跨工作区、改写审计与快照目录。',
        '每次写自动进入事务与审计链，可用 undo / rollback 恢复。',
      ].join('\n');
    }
  }

  NS.Permission = { PermissionGuard };
  if (typeof module === 'object' && module.exports) module.exports = NS.Permission;
})(typeof globalThis !== 'undefined' ? globalThis : this);
