'use strict';
/* 模块定义 · 个人网站导航 */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const U = NS.Util;
  const def = {
    metadata: {
      id: 'navigation',
      name: '个人网站导航',
      description: '管理自己的公网网址列表，点击卡片即可在新标签页打开',
      version: '1.0.0',
      icon: 'link',
      capabilities: ['search', 'tagFilter', 'import', 'export', 'cards'],
      keywords: ['网站', '网址', '导航', '链接', '收藏', '书签', '站点', 'url', 'URL', '是做什么的', '干嘛的'],
      ui: 'navigation',
    },
    schema: {
      primary: 'name', dateField: 'addedAt', tagField: 'tags', title: '网址',
      fields: [
        { key: 'name', label: '名称', type: 'text', required: true, placeholder: '例如 MDN Web Docs', agentHint: '网站或页面的名称' },
        { key: 'url', label: '网址 URL', type: 'url', required: true, placeholder: 'https://example.com', agentHint: '完整公网地址，必须 http(s) 开头' },
        { key: 'description', label: '一句话用途说明', type: 'textarea', required: true, placeholder: '这个网站用来做什么', agentHint: '回答「某个网站是做什么的」时读取此字段' },
        { key: 'tags', label: '标签', type: 'tags', placeholder: '开发, 文档', agentHint: '用于分类筛选' },
        { key: 'addedAt', label: '添加时间', type: 'datetime', autoNow: true, agentHint: '自动填充为当前时间' },
      ],
    },
    sample: (now) => ([
      { name: 'MDN Web Docs', url: 'https://developer.mozilla.org', description: '查 Web API、CSS 与前端标准的权威文档', tags: ['开发', '文档'], addedAt: now - 12 * 86400000 },
      { name: 'GitHub', url: 'https://github.com', description: '托管自己的仓库、浏览开源项目与 Issue', tags: ['开发', '代码'], addedAt: now - 7 * 86400000 },
      { name: 'WorkBuddy', url: 'https://www.workbuddy.cn', description: '个人 AI 工作台的官网与产品文档', tags: ['工具', 'AI'], addedAt: now - 3 * 86400000 },
      { name: '少数派', url: 'https://sspai.com', description: '数码产品、效率工具与生活方式的资讯', tags: ['阅读', '资讯'], addedAt: now - 86400000 },
    ]),
    intents: {
      describe: ['是做什么的', '干嘛的', '什么用途', '用来干嘛'],
      query: ['有哪些网站', '网址', '导航', '找一下网站'],
    },
  };
  (NS.ModuleDefs = NS.ModuleDefs || []).push(def);
  if (typeof module === 'object' && module.exports) module.exports = def;
})(typeof globalThis !== 'undefined' ? globalThis : this);
