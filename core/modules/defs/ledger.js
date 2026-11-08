'use strict';
/* 模块定义 · 收支记账（含日/周/月/年统计钩子） */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const U = NS.Util;

  const EXPENSE_CATEGORIES = ['餐饮', '交通', '购物', '居住', '娱乐', '医疗', '学习', '人情', '其他'];
  const INCOME_CATEGORIES = ['工资', '奖金', '兼职', '理财', '报销', '其他'];

  const def = {
    metadata: {
      id: 'ledger',
      name: '收支记账',
      description: '记录每日收入与支出，按日/周/月/年统计，图表展示构成与趋势',
      version: '1.0.0',
      icon: 'wallet',
      capabilities: ['search', 'timeFilter', 'amountFilter', 'categoryFilter', 'stats', 'charts', 'import', 'export', 'csv'],
      keywords: ['花了', '花销', '花多少钱', '多少钱', '支出', '消费', '收入', '工资', '记账', '账本', '账目', '收支', '买了', '付了', '赚了', '余额'],
      ui: 'ledger',
    },
    schema: {
      primary: 'category', dateField: 'occurredAt', amountField: 'amount', title: '账目',
      fields: [
        { key: 'amount', label: '金额（¥）', type: 'number', required: true, placeholder: '0.00', agentHint: '正数金额，收入/支出由 type 区分' },
        { key: 'type', label: '类型', type: 'enum', required: true, default: 'expense', options: [{ value: 'expense', label: '支出' }, { value: 'income', label: '收入' }], agentHint: 'expense=支出（红色），income=收入（绿色）' },
        { key: 'category', label: '分类', type: 'text', required: true, placeholder: '餐饮 / 交通 / 工资…可自定义', agentHint: '可自由填写新分类，不局限于预设值' },
        { key: 'occurredAt', label: '发生时间', type: 'datetime', required: true, autoNow: true, agentHint: '不填则默认当前时间' },
        { key: 'note', label: '备注', type: 'textarea', placeholder: '这笔钱的用途或说明' },
      ],
    },
    hooks: {
      /** 统计：日 / 周 / 月 / 年 分组 + 分类构成 + 趋势 */
      decorate(params, items) {
        const period = ['day', 'week', 'month', 'year'].includes(params && params.period) ? params.period : 'month';
        const bucket = new Map(), categories = new Map();
        let income = 0, expense = 0;
        for (const r of items) {
          const amount = U.num(r.amount);
          const isIncome = r.type === 'income';
          if (isIncome) income += amount; else expense += amount;
          const k = U.dayKey(r.occurredAt, period);
          const g = bucket.get(k) || { key: k, label: k, income: 0, expense: 0, count: 0 };
          g[isIncome ? 'income' : 'expense'] += amount;
          g.count++;
          bucket.set(k, g);
          const c = categories.get(U.str(r.category) || '未分类') || { key: U.str(r.category) || '未分类', label: U.str(r.category) || '未分类', income: 0, expense: 0, count: 0 };
          c[isIncome ? 'income' : 'expense'] += amount;
          c.count++;
          categories.set(c.key, c);
        }
        const series = [...bucket.values()].sort((a, b) => a.key.localeCompare(b.key)).map((g) => ({
          ...g, balance: g.income - g.expense,
          label: period === 'day' ? g.key.slice(5) : period === 'month' ? g.key.slice(5) : g.key,
        }));
        return {
          stats: {
            period, income: Math.round(income * 100) / 100, expense: Math.round(expense * 100) / 100,
            balance: Math.round((income - expense) * 100) / 100, count: items.length,
            series,
            categories: [...categories.values()].sort((a, b) => (b.expense + b.income) - (a.expense + a.income)),
            categoriesPreset: { expense: EXPENSE_CATEGORIES, income: INCOME_CATEGORIES },
          },
        };
      },
      beforeCreate(row) {
        row.amount = Math.abs(U.num(row.amount));
        return row;
      },
      beforeUpdate(row) {
        row.amount = Math.abs(U.num(row.amount));
        return row;
      },
    },
    sample: (now) => ([
      { amount: 32, type: 'expense', category: '餐饮', occurredAt: now - 2 * 3600000, note: '公司楼下午餐' },
      { amount: 6, type: 'expense', category: '交通', occurredAt: now - 86400000 - 5 * 3600000, note: '地铁通勤' },
      { amount: 28, type: 'expense', category: '餐饮', occurredAt: now - 86400000 - 2 * 3600000, note: '下午咖啡' },
      { amount: 45, type: 'expense', category: '娱乐', occurredAt: now - 4 * 86400000, note: '电影票' },
      { amount: 12000, type: 'income', category: '工资', occurredAt: now - 6 * 86400000, note: '本月薪资' },
    ]),
    intents: {
      spend: ['花了', '花销', '支出', '消费', '用了多少钱', '买', '付了'],
      income: ['收入', '赚了', '进了多少', '工资发了'],
    },
  };
  (NS.ModuleDefs = NS.ModuleDefs || []).push(def);
  if (typeof module === 'object' && module.exports) module.exports = def;
})(typeof globalThis !== 'undefined' ? globalThis : this);
