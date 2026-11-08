'use strict';
/* 模块定义 · 原有「本地项目启动」能力（外部适配器，数据仍存旧 workbench.json） */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const def = {
    external: true, // query / mutate 委托给 Workbench 注入的旧 Store 适配器，保证老数据零迁移
    metadata: {
      id: 'projects',
      name: '本地项目',
      description: '原有项目登记、一键启停与实时日志能力，已按统一接口接入注册中心',
      version: '1.0.0',
      icon: 'terminal',
      capabilities: ['query', 'create', 'update', 'delete', 'process-control', 'logs'],
      keywords: ['项目', '工程', '进程', '启动', '停止', '日志', '服务', '仓库'],
      ui: 'legacy',
    },
    schema: {
      primary: 'name', dateField: 'createdAt', title: '项目',
      fields: [
        { key: 'name', label: '项目名称', type: 'text', required: true, agentHint: '登记的项目名' },
        { key: 'description', label: '描述', type: 'textarea' },
        { key: 'command', label: '启动命令', type: 'text', required: true, agentHint: '例如 npm run dev' },
        { key: 'path', label: '项目路径', type: 'text', required: true, agentHint: '本机文件夹绝对路径' },
        { key: 'categoryId', label: '分类 ID', type: 'text' },
        { key: 'status', label: '运行状态', type: 'enum', options: [{ value: 'stopped', label: '已停止' }, { value: 'running', label: '运行中' }, { value: 'starting', label: '启动中' }, { value: 'failed', label: '异常' }] },
      ],
    },
    permissions: { read: true, write: true, agentWrite: false, admin: false },
    // 适配器在 core/index.js 里通过 registry.attachAdapter('projects', ...) 注入
  };
  (NS.ModuleDefs = NS.ModuleDefs || []).push(def);
  if (typeof module === 'object' && module.exports) module.exports = def;
})(typeof globalThis !== 'undefined' ? globalThis : this);
