'use strict';
/* 模块定义 · 随手备忘：轻量兜底存储，不属于记账/导航/琐事的零碎内容都记这里 */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const def = {
    metadata: {
      id: 'memo',
      name: '随手备忘',
      description: '轻量兜底存储：一句话、一个想法、一段资料，说「存一下」就记在这里，随时可检索',
      version: '1.0.0',
      icon: 'grid',
      seedOnce: true,   // 默认播种一次的普通模块：可停用、可卸载、卸载后不复活
      capabilities: ['search', 'tagFilter', 'import', 'export'],
      keywords: ['备忘', '笔记', '记一下', '存一下', '保存一下', '记住', 'memo'],
      ui: 'generic',
    },
    schema: {
      primary: 'title', dateField: 'createdAt', tagField: 'tags', title: '备忘',
      fields: [
        { key: 'title', label: '标题', type: 'text', required: true, placeholder: '一句话说清这是什么', agentHint: '给这条备忘起个短标题' },
        { key: 'content', label: '内容', type: 'textarea', required: true, placeholder: '要保存的完整内容', agentHint: '用户要存的原文，尽量保留细节' },
        { key: 'tags', label: '标签', type: 'tags', placeholder: '想法, 资料', agentHint: '用于分类筛选' },
        { key: 'source', label: '来源', type: 'text', placeholder: '用户原话 / 出处链接', agentHint: '用户原话或内容出处，便于回溯' },
        { key: 'createdAt', label: '创建时间', type: 'datetime', autoNow: true, agentHint: '自动填充为当前时间' },
      ],
    },
    sample: (now) => ([
      { title: '工作台使用提示', content: '对 Agent 说「存一下这个：……」就会记到随手备忘；说「查一下备忘里的 X」就能找回来。', tags: ['提示'], source: '系统示例', createdAt: now - 86400000 },
    ]),
    intents: {
      query: ['备忘', '笔记', '存了什么', '记过什么'],
    },
  };
  (NS.ModuleDefs = NS.ModuleDefs || []).push(def);
  if (typeof module === 'object' && module.exports) module.exports = def;
})(typeof globalThis !== 'undefined' ? globalThis : this);