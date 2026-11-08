'use strict';
/* 模块定义 · 个人 Agent 主控（工作台默认首页 / 中枢） */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const def = {
    metadata: {
      id: 'agent',
      name: '个人 Agent 主控',
      description: '你的私人秘书助理：用日常口语查询与操作工作台里所有已接入模块',
      version: '1.0.0',
      icon: 'spark',
      defaultView: true,
      capabilities: ['chat', 'query-any-module', 'restricted-write', 'preview-confirm', 'llm-config', 'create-module', 'module-ops'],
      keywords: ['助理', '秘书', 'agent', '助手', '帮我', '问一下'],
      ui: 'agent',
    },
    schema: {
      primary: 'content', dateField: 'occurredAt', title: '对话',
      fields: [
        { key: 'role', label: '角色', type: 'enum', required: true, options: [{ value: 'user', label: '用户' }, { value: 'assistant', label: '助理' }, { value: 'system', label: '系统' }] },
        { key: 'content', label: '内容', type: 'textarea', required: true },
        { key: 'intent', label: '意图标记', type: 'text', placeholder: 'query / mutate / unknown' },
        { key: 'occurredAt', label: '时间', type: 'datetime', autoNow: true },
      ],
    },
    sample: (now) => ([
      { role: 'assistant', content: '你好，我是你的私人助理。工作台里的网站导航、记账、生活琐事和项目我都能查、能记。直接像平时说话一样问我就行，比如「今天做了什么」「昨天花了多少钱」。', intent: 'greeting', occurredAt: now - 86400000 },
      { role: 'user', content: '今天做了什么？', intent: 'query', occurredAt: now - 3600000 },
      { role: 'assistant', content: '今天记录了 1 件事：晨跑 5 公里（滨江公园）。要我把详细内容展开吗？', intent: 'query', occurredAt: now - 3500000 },
    ]),
  };
  (NS.ModuleDefs = NS.ModuleDefs || []).push(def);
  if (typeof module === 'object' && module.exports) module.exports = def;
})(typeof globalThis !== 'undefined' ? globalThis : this);
