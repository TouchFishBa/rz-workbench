'use strict';
/* ============================================================
 * UiBridge · 内核 → 渲染层的白名单 UI 命令通道
 *
 * 下行：command(action,args) → kernel.emit('ui-command',{id,...})
 * 上行：渲染层执行后 rpc('ui.ack',{id,ok,error,state}) 解 Promise；
 *       渲染层定期 ui.report 上报状态（兼作心跳），超过 60s 无报告
 *       视为界面不可用，诚实返回 UI_UNAVAILABLE，绝不假装执行成功。
 * 安全：动作与参数全部白名单校验，绝不 eval 模型给的任何代码。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util;

  const ACTIONS = ['navigate', 'setTheme', 'setSidebarOrder', 'toggleSidebar', 'openModule', 'toast', 'setAppearance'];
  const THEMES = ['light', 'dark', 'kawaii', 'wild'];
  const FONT_SIZES = ['small', 'medium', 'large'];
  const DENSITIES = ['compact', 'comfortable'];
  const SIDEBAR_WIDTH = { min: 200, max: 360 };
  const REPORT_TTL = 60 * 1000;
  const ACK_TIMEOUT = 5 * 1000;

  class UiBridge {
    constructor(options) {
      const o = options || {};
      this.emit = typeof o.emit === 'function' ? o.emit : () => {};
      this.settings = o.settings || null;
      this.pending = new Map();
      this.lastReport = null;
    }

    /** 界面是否在线：60s 内有过 ui.report 心跳 */
    available() {
      return !!(this.lastReport && Date.now() - this.lastReport.at < REPORT_TTL);
    }

    state() {
      return {
        available: this.available(),
        reportAgeMs: this.lastReport ? Date.now() - this.lastReport.at : null,
        report: this.lastReport ? U.clone(this.lastReport) : null,
        actions: ACTIONS.slice(),
        appearance: {
          fontSize: FONT_SIZES.slice(), density: DENSITIES.slice(),
          sidebarWidth: { min: SIDEBAR_WIDTH.min, max: SIDEBAR_WIDTH.max },
        },
      };
    }

    /** 渲染层状态上报（init / 导航 / 主题 / 侧边栏变化 / 30s 心跳） */
    report(input) {
      return E.attempt(() => {
        const p = input && typeof input === 'object' ? input : {};
        const views = Array.isArray(p.views) ? p.views.map((x) => U.str(x, 80)).filter(Boolean).slice(0, 200) : [];
        this.lastReport = {
          views,
          currentView: U.str(p.currentView, 80),
          sidebarOrder: Array.isArray(p.sidebarOrder) ? p.sidebarOrder.map((x) => U.str(x, 80)).filter(Boolean).slice(0, 100) : [],
          sidebarCollapsed: p.sidebarCollapsed === true,
          theme: THEMES.includes(p.theme) ? p.theme : 'light',
          fontSize: FONT_SIZES.includes(p.fontSize) ? p.fontSize : 'medium',
          density: DENSITIES.includes(p.density) ? p.density : 'comfortable',
          sidebarWidth: Number.isFinite(U.num(p.sidebarWidth, NaN)) ? Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, Math.round(U.num(p.sidebarWidth)))) : 260,
          at: Date.now(),
        };
        // 折叠态此前只存在渲染层 localStorage：首次上报时一次性播种进统一配置
        if (this.settings && p.sidebarCollapsed !== undefined) {
          this.settings.seed('ui.sidebarCollapsed', p.sidebarCollapsed === true);
        }
        return E.ok({ received: true });
      });
    }

    _validate(action, args) {
      const a = args && typeof args === 'object' ? args : {};
      switch (action) {
        case 'navigate':
        case 'openModule': {
          const view = U.str(action === 'openModule' ? a.moduleId : a.view, 80);
          if (!view) E.raise('INVALID_PARAMS', '缺少目标视图 id');
          if (this.lastReport && this.lastReport.views.length && !this.lastReport.views.includes(view)) {
            E.raise('INVALID_PARAMS', `界面里没有这个视图：${view}。可用视图：${this.lastReport.views.join('、')}`);
          }
          return action === 'openModule' ? { moduleId: view } : { view };
        }
        case 'setTheme': {
          const t = U.str(a.theme);
          if (!THEMES.includes(t)) E.raise('INVALID_PARAMS', `theme 只能是 ${THEMES.join(' / ')}`);
          return { theme: t };
        }
        case 'setSidebarOrder': {
          if (!Array.isArray(a.order)) E.raise('INVALID_PARAMS', 'order 必须是模块 id 数组');
          const order = [];
          for (const x of a.order) {
            const id = U.str(x, 80);
            if (!id) E.raise('INVALID_PARAMS', 'order 里含有空的模块 id');
            if (!order.includes(id)) order.push(id);
          }
          if (order.length > 100) E.raise('INVALID_PARAMS', 'order 最多 100 个模块 id');
          if (this.lastReport && this.lastReport.views.length) {
            const unknown = order.filter((id) => !this.lastReport.views.includes(id));
            if (unknown.length) E.raise('INVALID_PARAMS', `这些模块不在当前界面里：${unknown.join('、')}`);
          }
          return { order };
        }
        case 'toggleSidebar': {
          if (a.collapsed === undefined) return {};
          if (a.collapsed === 'true') return { collapsed: true };
          if (a.collapsed === 'false') return { collapsed: false };
          if (typeof a.collapsed !== 'boolean') E.raise('INVALID_PARAMS', 'collapsed 必须是 true 或 false');
          return { collapsed: a.collapsed };
        }
        case 'setAppearance': {
          const out = {};
          if (a.fontSize !== undefined) {
            const v = U.str(a.fontSize);
            if (!FONT_SIZES.includes(v)) E.raise('INVALID_PARAMS', `fontSize 只能是 ${FONT_SIZES.join(' / ')}`);
            out.fontSize = v;
          }
          if (a.density !== undefined) {
            const v = U.str(a.density);
            if (!DENSITIES.includes(v)) E.raise('INVALID_PARAMS', `density 只能是 ${DENSITIES.join(' / ')}`);
            out.density = v;
          }
          if (a.sidebarWidth !== undefined) {
            const n = U.num(a.sidebarWidth, NaN);
            if (!Number.isFinite(n) || n < SIDEBAR_WIDTH.min || n > SIDEBAR_WIDTH.max) E.raise('INVALID_PARAMS', `sidebarWidth 必须是 ${SIDEBAR_WIDTH.min}-${SIDEBAR_WIDTH.max} 的整数`);
            out.sidebarWidth = Math.round(n);
          }
          if (!Object.keys(out).length) E.raise('INVALID_PARAMS', 'setAppearance 至少给一个 fontSize/density/sidebarWidth');
          return out;
        }
        case 'toast': {
          const message = U.str(a.message, 300);
          if (!message) E.raise('INVALID_PARAMS', '缺少提示内容 message');
          return { title: U.str(a.title, 60) || '工作台提示', message, kind: ['ok', 'info', 'error'].includes(U.str(a.kind)) ? U.str(a.kind) : 'info' };
        }
        default: E.raise('INVALID_PARAMS', `未知 UI 动作：${action}`);
      }
    }

    /** 下发一条 UI 命令，等待渲染层 ack；5s 无响应判超时 */
    command(action, args) {
      const act = U.str(action);
      if (!ACTIONS.includes(act)) {
        return Promise.resolve(E.fail('INVALID_PARAMS', `未知 UI 动作：${act}。可用：${ACTIONS.join('、')}`));
      }
      if (!this.available()) {
        return Promise.resolve(E.fail('UI_UNAVAILABLE'));
      }
      let validated;
      try { validated = this._validate(act, args); }
      catch (err) { return Promise.resolve(E.fromError(err)); }
      const id = U.uid('uic');
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          resolve(E.fail('UI_TIMEOUT', `界面 5 秒内没有响应「${act}」，可能已关闭或卡死`));
        }, ACK_TIMEOUT);
        this.pending.set(id, { resolve, timer, action: act });
        try {
          this.emit('ui-command', { id, action: act, args: validated, at: Date.now() });
        } catch (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          resolve(E.fail('UI_UNAVAILABLE', `界面通道发送失败：${err && err.message}`));
        }
      });
    }

    /** 渲染层回执：ok=false 时带错误说明；state 顺带刷新心跳 */
    ack(id, ok, error, reportState) {
      const key = U.str(id);
      const rec = this.pending.get(key);
      if (reportState && typeof reportState === 'object') this.report(reportState);
      if (!rec) return { received: false };
      clearTimeout(rec.timer);
      this.pending.delete(key);
      rec.resolve(ok === false
        ? E.fail('UI_EXEC_FAILED', U.str(error, 300) || '界面执行失败')
        : E.ok({ action: rec.action, executed: true }));
      return { received: true };
    }

    destroy() {
      for (const rec of this.pending.values()) {
        clearTimeout(rec.timer);
        rec.resolve(E.fail('UI_UNAVAILABLE', '内核已关闭'));
      }
      this.pending.clear();
    }
  }

  NS.UiBridge = { UiBridge, ACTIONS, THEMES, FONT_SIZES, DENSITIES, SIDEBAR_WIDTH, REPORT_TTL, ACK_TIMEOUT };
  if (typeof module === 'object' && module.exports) module.exports = NS.UiBridge;
})(typeof globalThis !== 'undefined' ? globalThis : this);