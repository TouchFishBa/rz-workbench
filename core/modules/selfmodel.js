'use strict';
/* ============================================================
 * SelfModel · 工作台的动态自我认知（身体地图）
 *
 * Agent 把软件整体当作自己的身体：这里动态聚合五个真实来源——
 * 注册中心（业务模块）、统一配置（键与当前值）、UI 通道（界面状态）、
 * RPC 方法表（能做什么）、宿主运行时（进程/提醒/待确认提案）。
 * 不写死任何清单：模块增减、配置改值、界面离开，下一轮感知立刻反映。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util;

  const FOCUS = ['all', 'modules', 'settings', 'ui', 'rpc', 'runtime', 'brain'];

  class SelfModel {
    constructor(options) {
      const o = options || {};
      this.registry = o.registry;
      this.settings = o.settings || null;
      this.uibridge = o.uibridge || null;
      this.agent = o.agent || null;
      this.universe = o.universe || null;
      this.host = o.host || null;
    }

    /** 动态聚合身体地图；focus 收窄到单个系统，默认全部 */
    build(focus) {
      const f = U.str(focus) || 'all';
      const want = (k) => f === 'all' || f === k;
      const out = { focus: f, at: Date.now() };
      if (want('modules')) {
        out.modules = this.registry.digest().map((m) => ({
          id: m.id, name: m.name, description: m.description,
          capabilities: m.capabilities,
          fields: (m.schema.fields || []).map((x) => x.key),
        }));
      }
      if (want('settings') && this.settings) {
        out.settings = {
          keys: this.settings.describeSchema(),
          current: this.settings.snapshot().settings,
        };
      }
      if (want('ui')) {
        out.ui = this.uibridge ? this.uibridge.state() : { available: false, reason: '当前环境没有界面通道' };
      }
      if (want('rpc')) {
        out.rpc = { methods: NS.RPC && NS.RPC.methodNames ? NS.RPC.methodNames() : [] };
      }
      if (want('runtime')) {
        out.runtime = this.host && typeof this.host.runtimeInfo === 'function'
          ? this.host.runtimeInfo()
          : { supported: false, note: '浏览器 Demo 模式：数据在 localStorage，无宿主进程' };
      }
      if (want('brain') && this.agent) {
        const b = this.agent.brain();
        out.brain = {
          mode: b.mode, provider: b.provider, model: b.model, configured: b.configured,
          toolCount: b.toolCount, writeMode: this.agent.writeMode(),
          identity: (({ name, avatar, avatarColor }) => ({ name, avatar, avatarColor }))(this.agent.identity()),
        };
      }
      if (want('all') && this.universe) out.universe = this.universe.stats();
      return out;
    }

    /** 紧凑版注入 systemPrompt：让模型每轮都知道自己能控制什么 */
    promptSummary() {
      const mods = this.registry.digest();
      const keys = this.settings ? this.settings.describeSchema().map((k) => k.key) : [];
      const methods = NS.RPC && NS.RPC.methodNames ? NS.RPC.methodNames() : [];
      const lines = [
        '',
        '【工作台自我认知 · 软件即身体】',
        `你控制的是这个工作台软件本身，不是操作系统或外部程序。当前身体：${mods.length} 个业务模块（${mods.map((m) => m.id).sort().join('、')}）。`,
        `统一配置 ${keys.length} 键：${keys.join('、')}。读写用 settings 工具。`,
        '用 inspect_self（focus=ui）查看当前界面和在线状态。界面操作用 ui_command，收到工具成功结果后再确认界面已变化。',
        `统一 RPC 方法 ${methods.length} 个；想了解自己的完整状态用 inspect_self。`,
      ];
      return lines.join('\n');
    }

    /**
     * 系统级页面 / 配置 / 能力 / 代码声明：供宇宙 syncSystemDeclarations 幂等 upsert。
     * 只声明真实存在的东西；id 与 seedSystem 的历史种子保持一致，老数据无缝接管。
     */
    declarations() {
      const sys = [
        { id: 'um_sys_page_agent', kind: 'page', name: 'Agent 对话页', description: '默认首页，聊天与变更预览', files: ['renderer/modules/agent.js'], deps: ['um_sys_agent'], tags: ['system', 'page'] },
        { id: 'um_sys_page_manager', kind: 'page', name: '模块管理页', description: '启用 / 停用 / 卸载 / 升级 / 权限，以及一句话创建新模块', files: ['renderer/modules/manager.js'], deps: [], tags: ['system', 'page'] },
        { id: 'um_sys_page_universe', kind: 'page', name: '模块宇宙管理页', description: '模块目录 / 依赖图 / 审计回滚', files: ['renderer/modules/universe.js'], deps: [], tags: ['system', 'page'] },
        { id: 'um_sys_page_settings', kind: 'page', name: '设置页', description: '模型接入、数据备份与工作台偏好', files: ['renderer/modules/settings.js'], deps: [], tags: ['system', 'page'] },
        { id: 'um_sys_config_profiles', kind: 'config', name: '模型接入配置', description: '保存的模型预设与当前大脑', files: ['data/modules/agent_profiles.json'], deps: [], tags: ['system', 'config'] },
        { id: 'um_sys_config_settings', kind: 'config', name: '工作台统一配置', description: '白名单配置键：主题 / 侧边栏 / 日志 / Agent 行为', files: ['data/modules/workbench_settings.json'], deps: [], tags: ['system', 'config'] },
        { id: 'um_sys_cap_rpc', kind: 'capability', name: '统一 RPC 方法表', description: '三端共用的方法白名单', files: ['core/modules/rpc.js'], deps: [], tags: ['system', 'capability'] },
        { id: 'um_sys_cap_ui', kind: 'capability', name: 'UI 命令通道', description: '内核到界面的白名单动作：导航 / 主题 / 侧边栏顺序与宽度 / 字号 / 密度 / 提示', files: ['core/modules/uibridge.js', 'renderer/shell.js'], deps: ['um_sys_cap_rpc'], tags: ['system', 'capability'] },
        { id: 'um_sys_code_registry', kind: 'code', name: '模块注册中心内核', description: '生命周期与权限裁决', files: ['core/modules/registry.js'], deps: ['um_sys_cap_rpc'], tags: ['system', 'code'] },
      ];
      // 业务模块也进声明：首启之后才安装的模块（seedOnce / 自定义）靠这里幂等补建宇宙节点，
      // 否则目录里没有它，Agent 会「不认识自己的身体」（resolveId NOT_FOUND）。
      const biz = [];
      for (const [id, mod] of this.registry.modules) {
        const rec = this.registry.manifest.modules[id] || {};
        biz.push({
          id: 'um_sys_' + id, refId: id, kind: 'data',
          name: mod.metadata.name, description: U.str(mod.metadata.description, 300),
          status: rec.state === 'disabled' ? 'disabled' : 'enabled',
          files: [], deps: [], tags: ['system', 'business'],
        });
      }
      return sys.concat(biz);
    }
  }

  NS.SelfModel = { SelfModel, FOCUS };
  if (typeof module === 'object' && module.exports) module.exports = NS.SelfModel;
})(typeof globalThis !== 'undefined' ? globalThis : this);
