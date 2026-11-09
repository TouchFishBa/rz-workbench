'use strict';
/* 模块定义 · 生活琐事日志（时间线 + 事件模板） */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const U = NS.Util;

  const TEMPLATES = [
    {
      id: 'illness', name: '生病记录', icon: 'heart',
      fields: { title: '身体不舒服', location: '家里', participants: ['自己'], tags: ['健康', '生病'] },
      description: '记录症状、体温、用药与就医情况。',
    },
    {
      id: 'visit', name: '拜访记录', icon: 'users',
      fields: { title: '拜访亲友', location: '', participants: [], tags: ['人情', '拜访'] },
      description: '记录拜访了谁、在哪里、聊了什么。',
    },
    {
      id: 'game', name: '游戏通关记录', icon: 'gamepad',
      fields: { title: '通关了一款游戏', location: '家里', participants: ['自己'], tags: ['游戏', '成就'] },
      description: '记录游戏名、时长、结局与感受。',
    },
    {
      id: 'movie', name: '观影记录', icon: 'film',
      fields: { title: '看了一部电影', location: '', participants: [], tags: ['影视', '观影'] },
      description: '记录片名、一起看的人与观后感。',
    },
    {
      id: 'sport', name: '运动记录', icon: 'activity',
      fields: { title: '运动打卡', location: '', participants: ['自己'], tags: ['运动', '健康'] },
      description: '记录项目、时长、距离与身体状态。',
    },
  ];

  const def = {
    metadata: {
      id: 'life',
      name: '生活琐事日志',
      description: '按时间线记录日常事件，内置生病 / 拜访 / 通关 / 观影 / 运动等模板',
      version: '1.0.0',
      icon: 'clock',
      capabilities: ['search', 'tagFilter', 'timeline', 'templates', 'timeFilter', 'import', 'export'],
      keywords: ['做了什么', '去了哪里', '去过哪儿', '发生', '琐事', '日常', '记录', '日记', '事件', '昨天干嘛', '今天干嘛', '看病', '运动', '电影', '游戏'],
      ui: 'life',
    },
    schema: {
      primary: 'title', dateField: 'occurredAt', tagField: 'tags', title: '事件',
      fields: [
        { key: 'title', label: '标题', type: 'text', required: true, placeholder: '一句话说清发生了什么', agentHint: '事件标题' },
        { key: 'occurredAt', label: '发生时间', type: 'datetime', required: true, autoNow: true, agentHint: '回答「昨天去了哪里」时按此字段筛选' },
        { key: 'location', label: '地点', type: 'text', placeholder: '在哪里发生的', agentHint: '「去了哪里」读取此字段' },
        { key: 'participants', label: '参与人', type: 'tags', placeholder: '自己, 家人, 朋友', agentHint: '参与事件的人，多个用逗号分隔' },
        { key: 'description', label: '详细描述', type: 'textarea', placeholder: '经过、感受、结果…' },
        { key: 'tags', label: '标签', type: 'tags', placeholder: '健康, 运动' },
      ],
    },
    templates: TEMPLATES,
    hooks: {
      decorate(params, items) {
        const groups = new Map();
        for (const r of items) {
          const k = U.dayKey(r.occurredAt, 'day');
          const g = groups.get(k) || { key: k, label: U.fmtDate(r.occurredAt, 'short'), date: k, items: [] };
          g.items.push(r);
          groups.set(k, g);
        }
        return {
          timeline: [...groups.values()].sort((a, b) => b.key.localeCompare(a.key)),
          allTags: U.unique(items.flatMap((r) => U.splitTags(r.tags))).sort(),
        };
      },
    },
    sample: (now) => {
      // 「今天」这条示例必须真的落在今天：now-3h 在 0~3 点会算到昨天，
      // 导致「今天做了什么」查不到、依赖示例数据的回归测试在凌晨必挂。
      const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
      const elapsed = now - dayStart.getTime();
      const todayAgo = Math.min(3 * 3600000, Math.max(60000, Math.floor(elapsed / 2)));
      return [
        { title: '晨跑 5 公里', occurredAt: now - todayAgo, location: '滨江公园', participants: ['自己'], description: '配速 5\'40"，天气很舒服，跑完拉伸了十分钟。', tags: ['运动', '健康'] },
        { title: '拜访张阿姨', occurredAt: now - 86400000 - 6 * 3600000, location: '城西小区', participants: ['我', '张阿姨'], description: '带了点水果，聊了聊近况和老房子装修的事。', tags: ['人情', '拜访'] },
        { title: '感冒去社区医院', occurredAt: now - 3 * 86400000, location: '社区医院', participants: ['自己'], description: '低烧 37.8℃，开了感冒药，医生建议多喝水休息两天。', tags: ['健康', '生病'] },
        { title: '通关《塞尔达：王国之泪》', occurredAt: now - 6 * 86400000, location: '家里', participants: ['自己'], description: '主线通关，约 62 小时，结局很值得。', tags: ['游戏', '成就'] },
        { title: '重看《星际穿越》', occurredAt: now - 9 * 86400000, location: '家里', participants: ['我', '小雨'], description: '第四次看了，依然是那段 docking 最震撼。', tags: ['影视', '观影'] },
      ];
    },
    intents: {
      what: ['做了什么', '干了什么', '发生了什么', '干嘛了', '有啥事'],
      where: ['去了哪里', '去过哪', '在哪儿', '到过哪'],
    },
  };
  (NS.ModuleDefs = NS.ModuleDefs || []).push(def);
  if (typeof module === 'object' && module.exports) module.exports = def;
})(typeof globalThis !== 'undefined' ? globalThis : this);
