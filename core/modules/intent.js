'use strict';
/* ============================================================
 * IntentEngine · 中文口语意图解析（离线规则引擎，零依赖）
 * 把「昨天花了多少钱」「今天做了什么」「把 MDN 收入导航」解析为
 *   { kind, moduleId, action, params/payload, period, answerStyle }
 * 配置外部模型时由 LLM 自主调用工具；未配置模型才走这里的固定说法。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const U = NS.Util;

  const CREATION_RE = /(我想|我要|帮我|能不能|可以不可以|能不能帮我|给我|需要|新建一个|新建|创建一个|创建|生成|加一个|加个|做一个|做个|整一个|开发一个|整一个|来一个)/;
  // 「待办 / 事项 / 提醒」也算模块宾语：以前「帮我加个待办」会因为缺「模块」二字
  // 掉到写数据分支，变成往生活琐事里记一条。
  const CREATION_OBJ_RE = /(记录|记一记|管理|跟踪|追踪|模块|功能|清单|台账|表|看板|本子|打卡|待办|事项|任务|todo|备忘|提醒)/i;
  const QUERY_RE = /(什么|多少|哪里|哪儿|几|吗|呢|查|看看|列出|有哪些|统计|汇总|总共|一共|是做什么|干嘛|怎么花|查一下|有没有)/;
  // 模块自身管理：「删除 随手备忘 模块」/「把随手备忘模块删掉」两种语序都要认识
  const ADMIN_HEAD_RE = /^(?:请|帮我|麻烦|把|将)?\s*(删除|删掉|移除|去掉|恢复|还原)\s*(?:掉|了)?\s*[「"'']?([^「」"'，。！？\s]{1,20}?)[」"'']?\s*(模块|功能|看板|台账|清单)?\s*[。！!.]?$/;
  const ADMIN_TAIL_RE = /^(?:请|帮我|麻烦|把|将)\s*[「"'']?([^「」"'，。！？\s]{1,20}?)[」"'']?\s*(模块|功能|看板|台账|清单)?\s*(删除|删掉|移除|去掉|恢复|还原)\s*(?:掉|了)?\s*[。！!.]?$/;

  const PREFIX_RE = /^(好的|那|然后|请|麻烦|帮我|我想|我要|给我|能不能|可以|记得|记一下|记一笔|记录一下|记录|新增|添加|加一个|加个|收录|收入|收藏|把|将|把那个|来一条)\s*/;
  const CATEGORY_RULES = [
    ['餐饮', /吃饭|午餐|晚饭|早饭|早餐|外卖|咖啡|奶茶|零食|餐厅|饭钱|面|火锅|买菜|食堂/],
    ['交通', /地铁|公交|打车|滴滴|高铁|火车|机票|加油|油费|停车|单车|车费|路费/],
    ['居住', /房租|水电|物业|宽带|燃气|房贷/],
    ['医疗', /医院|看病|买药|体检|挂号|诊所|药费/],
    ['娱乐', /电影|游戏|演唱会|门票|ktv|会员|视频|桌游|密室/i],
    ['学习', /买书|课程|培训|考试|报名|学费|网课/],
    ['人情', /红包|礼物|随份子|请客|拜访/],
    ['购物', /网购|快递|衣服|鞋|数码|超市|日用品|买了个|买了台/],
    ['工资', /工资|薪资|发薪|月薪/],
    ['奖金', /奖金|年终|绩效/],
    ['兼职', /兼职|外快|接私活/],
    ['理财', /利息|基金|分红|收益/],
  ];
  const LIFE_TAG_RULES = [
    ['运动', /跑步|健身|游泳|打球|爬山|骑行|瑜伽|运动/],
    ['游戏', /游戏|通关|boss|存档|steam|塞尔达/i],
    ['影视', /电影|看剧|观影|电视剧|纪录片/],
    ['健康', /生病|感冒|发烧|医院|体检|吃药|看牙/],
    ['拜访', /拜访|看望|串门|做客/],
    ['人情', /聚会|聚餐|婚礼|生日/],
  ];

  function stripPrefix(s) {
    let out = U.str(s), prev;
    for (let i = 0; i < 4; i++) { prev = out; out = out.replace(PREFIX_RE, ''); if (out === prev) break; }
    return out.trim();
  }
  function tidy(s) { return U.str(s).replace(/[。！？!?，,、；;\s]+$/g, '').trim(); }
  function inferCategory(s) {
    for (const [name, re] of CATEGORY_RULES) if (re.test(s)) return name;
    return '其他';
  }
  function inferTags(s) {
    const out = [];
    for (const [tag, re] of LIFE_TAG_RULES) if (re.test(s)) out.push(tag);
    return out;
  }
  function extractAmountSmart(s) {
    const m = s.match(/(\d+(?:\.\d+)?)\s*(?:元|块钱|块|¥|RMB|rmb)/);
    if (m) return U.num(m[1]);
    const nums = s.match(/\d+(?:\.\d+)?/g);
    return nums && nums.length ? U.num(nums[nums.length - 1]) : null;
  }
  function extractSiteName(s, url) {
    let m = s.match(/把\s*[《"'「]?([^》"'」\s，。]{1,40})[》"'」]?\s*(?:收入|加到|添加到|收录到|加入|放进)/);
    if (!m) m = s.match(/(?:收藏|收录|新增网址|添加网址|加个网站)\s*[《"'「]?([^》"'」\s，。]{1,40})/);
    if (!m && url) {
      const before = s.split(url)[0];
      m = [null, tidy(stripPrefix(before))];
    }
    let name = tidy(m ? m[1] : '');
    if (url && (!name || name === url)) {
      try { name = new URL(url).hostname.replace(/^www\./, ''); } catch { name = '新网址'; }
    }
    return name || '新网址';
  }
  function extractDescription(s) {
    const m = s.match(/(?:用来|用于|是|主要是|方便)([^，。；]{2,60})/);
    return m ? tidy(m[1]) : '';
  }
  function extractLocation(s) {
    const m = s.match(/(?:在|去了|到了|到|前往)\s*([^，。；、\s]{2,20}?)(?:玩|吃饭|见面|看|跑|走|了|，|。|$)/);
    return m ? tidy(m[1]) : '';
  }
  function timeForMutation(period, now, precise) {
    // 精确时间点优先：「明天早上9点」必须写 09:00，而不是「当前时刻」或 UTC+8 后的 17:00
    if (precise && Number.isFinite(precise.ts)) return precise.ts;
    if (!period) return now;
    const tod = now - U.startOfDay(now);
    return Math.min(period.from + tod, period.to);
  }

  class IntentEngine {
    constructor(registry) { this.registry = registry; }

    /** 「删除/恢复 X 模块」：离线兜底也要认识自己的身体；名称容错匹配注册表 */
    _parseModuleAdmin(s) {
      let verb = '', target = '', word = '';
      const head = s.match(ADMIN_HEAD_RE);
      if (head) { verb = head[1]; target = head[2]; word = head[3] || ''; }
      else {
        const tail = s.match(ADMIN_TAIL_RE);
        if (!tail) return null;
        target = tail[1]; word = tail[2] || ''; verb = tail[3];
      }
      // 缓存 / 日志 / 记录不是模块，交给别的分支或模型处理
      if (/缓存|日志|记录|数据|历史|对话|聊天/.test(target)) return null;
      const mod = this._findModuleByName(target, !!word);
      if (!mod) return null;
      const action = /恢复|还原/.test(verb) ? 'restore' : 'delete';
      return {
        kind: 'module-admin', moduleId: mod.id, action, confidence: 0.9,
        target: mod.metadata.name,
        explain: `识别为「${action === 'delete' ? '删除' : '恢复'}模块：${mod.metadata.name}」`,
      };
    }

    _findModuleByName(text, loose) {
      const s = U.str(text).replace(/模块$/, '').trim();
      if (!s) return null;
      const mods = [...this.registry.modules.values()].filter((m) => m.id !== 'agent');
      const exact = mods.find((m) => m.metadata.name === s || m.id === s);
      if (exact) return exact;
      if (!loose) return null;
      const cand = mods.filter((m) => m.metadata.name.includes(s) || s.includes(m.metadata.name));
      return cand.length === 1 ? cand[0] : null;
    }

    /** 找到第一个可修改的自定义模块状态枚举（离线兜底用） */
    _findEnumModule() {
      for (const m of this.registry.modules.values()) {
        if (m.state !== 'enabled' || m.id === 'agent') continue;
        const rec = this.registry.manifest.modules[m.id];
        if (!rec || !rec.custom) continue;
        const field = m.schema.fields.find((f) => f.type === 'enum' && /状态|status/i.test(f.key + ' ' + f.label));
        if (field) return { mod: m, field };
      }
      return null;
    }

    /** @returns Intent（纯数据，可直接序列化给前端 / LLM 回退） */
    parse(text, options) {
      const o = options || {};
      const now = o.now || Date.now();
      const s = U.str(text);
      const period = U.parsePeriod(s, now);
      const precise = U.parseDateTime(s, now);
      const moduleByKeyword = this.registry.findByKeyword(s);
      const empty = (extra) => Object.assign({
        kind: 'unknown', moduleId: null, action: null, params: {}, payload: null,
        period, confidence: 0, answerStyle: 'generic', explain: '', warnings: [],
        source: 'rule', text: s,
      }, extra || {});

      if (!s) return empty({ reply: '想问什么直接说就行，比如「昨天花了多少钱」。' });

      // ---- 寒暄 / 能力介绍 ----
      if (/^(你好|hi|hello|嗨|在吗|早上好|晚上好)/i.test(s) || /你是谁|你能做什么|你会什么|有什么功能/.test(s)) {
        const names = [...this.registry.modules.values()].filter((m) => m.state === 'enabled' && m.id !== 'agent').map((m) => `「${m.metadata.name}」`).join('、');
        return empty({
          kind: 'smalltalk', confidence: 1,
          reply: `我是你的私人助理，工作台里 ${names} 这些模块的数据我都能查，也能帮你记上几笔。想试一句「今天做了什么」吗？`,
        });
      }

      // ---- 模块自身管理：删除 / 恢复（早于创建分支：「帮我删除X模块」也含「帮我」） ----
      const admin = this._parseModuleAdmin(s);
      if (admin) return empty(admin);

      // ---- 自然语言创建新模块（必须早于写数据分支） ----
      const wantsCreate = CREATION_RE.test(s) && CREATION_OBJ_RE.test(s);
      const explicitModule = /模块|功能|看板|台账|清单/.test(s) && /新建|创建|生成|加一个|加个|整一个|做一个|做个|开发一个/.test(s);
      // 只有明确的记账 / 收录动作（或金额 / 网址）才是「写一条数据」。
      // 以前例句里带一句「记一下」就一票否决，导致「帮我加一个待办模块」被当成记事项。
      const concreteWrite = /(记一笔|录一笔|补一笔|花了|花掉|付了|买了|赚了|收入导航|收入网址|把.+收入|把.+加到)/.test(s)
        || /\d+(?:\.\d+)?\s*(?:元|块钱|块|¥)/.test(s) || /https?:\/\//.test(s);
      if ((wantsCreate || explicitModule) && !concreteWrite && !/把.+(收入|加到)/.test(s)) {
        return empty({ kind: 'create-module', confidence: 0.9, explain: '识别为「创建新模块」意图', target: s });
      }

      // ---- 扩展自定义模块的状态枚举：「状态应该新增一个已过期」 ----
      const wantsOption = /(?:状态|选项|枚举)[^。！？]{0,10}(?:新增|增加|添加|加一个|加个|加上|多一个)|(?:新增|增加|添加|加一个|加个|加上|多一个)[^。！？]{0,8}(?:状态|选项|枚举)/.test(s);
      if (wantsOption) {
        const hit = s.match(/(?:新增|增加|添加|加一个|加个|加上|多一个)\s*(?:一个|个|种)?\s*[「"'']?([^「」"'，。！？\s]{1,12})/);
        const target = this._findEnumModule();
        if (target && hit && hit[1]) {
          return empty({
            kind: 'modify-schema', confidence: 0.85,
            explain: `识别为「给${target.mod.metadata.name}新增状态选项」`,
            moduleId: target.mod.id, fieldKey: target.field.key, addOptions: [hit[1]],
          });
        }
      }
      // 疑问句一律走查询，避免「昨天花了多少钱」被当成记账
      const isQuestion = /(多少|哪里|哪儿|什么|几笔|几条|吗|呢|？|\?|查一下|查查|列出|有哪些|统计|汇总|是不是|有没有)/.test(s);

      const range = period ? { from: period.from, to: period.to } : {};

      // ---- 写操作：把网址收入导航 ----
      if (!isQuestion && /(收入导航|加到导航|添加到导航|加入导航|放进导航|收录到导航|收藏.*(网站|网址)|新增网址|添加网址|加个网站|新增网站)/.test(s)) {
        const url = U.extractUrl(s);
        const name = extractSiteName(s, url);
        const description = extractDescription(s) || `由助理从对话收录：${name}`;
        const warnings = [];
        if (!url) warnings.push('未识别到网址，请在确认前补全 URL');
        return empty({
          kind: 'mutate', moduleId: 'navigation', action: 'create', confidence: 0.95,
          explain: '识别为「向网站导航新增一条网址」',
          payload: { name, url, description, tags: [], addedAt: now },
          warnings,
        });
      }

      // ---- 写操作：记账 ----
      if (!isQuestion && /(记一笔|录一笔|补一笔|花了|花掉|付了|买了|消费|支出|赚了|发了工资|收入了|进账|报销|退款)/.test(s) && /(账|花了|元|块|¥|\d)/.test(s)) {
        const isIncome = /收入|赚了|工资|奖金|报销|退款|进账|发了/.test(s) && !/花了|支出|付了|买了/.test(s);
        const occurredAt = timeForMutation(period, now, precise);
        // 一句话里说了多笔（例如「买菜 99，打车 20」）：拆开后各自抽取金额，一次写入多条
        const parts = s.split(/[，,、;；]|还有|另外|再加|以及|顺便/).map((x) => x.trim()).filter(Boolean);
        if (parts.length > 1) {
          const multi = [];
          for (const seg of parts) {
            const a = extractAmountSmart(seg);
            if (a === null) continue;
            const segNote = tidy(seg.replace(/(记一笔|录一笔|补一笔|帮我记|记一下|花了|花掉|付了|赚了)/g, '').replace(/\d+(?:\.\d+)?\s*(?:元|块钱|块|¥)?/g, ''));
            multi.push({
              amount: a, type: isIncome ? 'income' : 'expense',
              category: isIncome ? (/工资|薪资/.test(seg) ? '工资' : '其他') : inferCategory(seg),
              occurredAt, note: segNote || seg,
            });
          }
          if (multi.length > 1) {
            return empty({
              kind: 'mutate', moduleId: 'ledger', action: 'create', confidence: 0.9,
              explain: `识别为「新增 ${multi.length} 条收支记录」`,
              payload: multi[0], payloads: multi, warnings: [],
            });
          }
        }
        const amount = extractAmountSmart(s);
        const note = tidy(s.replace(/(记一笔|录一笔|补一笔|帮我记|记一下|花了|花掉|付了|赚了)/g, '').replace(/\d+(?:\.\d+)?\s*(?:元|块钱|块|¥)?/g, ''));
        const warnings = [];
        if (amount === null) warnings.push('未识别到金额，请在确认前补全');
        return empty({
          kind: 'mutate', moduleId: 'ledger', action: 'create', confidence: 0.9,
          explain: '识别为「新增一条收支记录」',
          payload: {
            amount: amount === null ? 0 : amount,
            type: isIncome ? 'income' : 'expense',
            category: isIncome ? (/工资|薪资/.test(s) ? '工资' : '其他') : inferCategory(s),
            occurredAt,
            note: note || s,
          },
          warnings,
        });
      }

      // ---- 写操作：待办类自定义模块（有具体时间就同时写截止时间与提醒时间） ----
      const todoMod = [...this.registry.modules.values()].find((m) =>
        m.state === 'enabled' && m.id !== 'agent'
        && /待办|任务|todo/i.test(m.metadata.name + ' ' + m.metadata.id)
        && m.schema.fields.some((f) => f.key === 'title' || f.key === 'name'));
      if (!isQuestion && todoMod && /(记一下|记一记|记录一下|记下|帮我记|提醒我|记得|别忘|新增一条|加一条)/.test(s)) {
        const primary = todoMod.schema.primary;
        const title = tidy(stripPrefix(s)
          .replace(/^(今天|明天|后天|大后天)/, '')
          .replace(/(早上|上午|中午|下午|晚上)?\d{1,2}\s*[点时](半|\d{1,2}\s*分?)?/g, '')
          .replace(/提醒我|记得|别忘|开会前/g, '')) || tidy(stripPrefix(s)) || '待办事项';
        const payload = {};
        for (const f of todoMod.schema.fields) {
          if (f.key === primary) payload[f.key] = title;
          else if (f.key === 'remindAt' && precise) payload[f.key] = precise.ts;
          else if (precise && /due|截止|到期|deadline|remind/i.test(f.key + ' ' + f.label)) payload[f.key] = precise.ts;
          else if (f.type === 'enum' && /状态|status/i.test(f.key + ' ' + f.label)) payload[f.key] = U.str((f.options[0] || {}).value || f.options[0] || '待办');
          else if (f.type === 'enum' && /优先级|priority/i.test(f.key + ' ' + f.label)) payload[f.key] = /很急|紧急|着急|重要|优先级很高|高优先级/.test(s) ? '高' : '中';
          else if (f.type === 'tags') payload[f.key] = [];
          else if (f.type === 'boolean') payload[f.key] = false;
          else if (f.required) payload[f.key] = '';
        }
        return empty({ kind: 'mutate', moduleId: todoMod.id, action: 'create', confidence: 0.86, explain: '识别为「新增一条待办」', payload, warnings: [] });
      }

      // ---- 写操作：生活琐事 ----
      if (!isQuestion && /(记一下|记一记|记录一下|记下|帮我记|记录|新增事件|添加事件|加条琐事)/.test(s) && !/记一笔|录一笔/.test(s)) {
        const title = tidy(stripPrefix(s.replace(/^(今天|昨天|前天)/, (m) => m))) || tidy(stripPrefix(s));
        return empty({
          kind: 'mutate', moduleId: 'life', action: 'create', confidence: 0.85,
          explain: '识别为「新增一条生活琐事」',
          payload: {
            title: title || '日常记录', occurredAt: timeForMutation(period, now, precise),
            location: extractLocation(s), participants: ['自己'],
            description: s, tags: inferTags(s),
          },
          warnings: [],
        });
      }

      // ---- 显式「把 XX 加到某模块」 ----
      if (!isQuestion && /把.+(?:加到|添加到|记到|记入|收入)/.test(s) && moduleByKeyword) {
        const m = moduleByKeyword;
        const primary = m.schema.primary;
        const body = tidy(stripPrefix(s).replace(/(?:加到|添加到|记到|记入|收入).*$/, ''));
        const payload = {};
        for (const f of m.schema.fields) {
          if (f.key === primary) payload[f.key] = body || '新记录';
          else if (f.autoNow) payload[f.key] = precise ? precise.ts : now;
          else if (precise && /due|截止|到期|提醒|remind/i.test(f.key + ' ' + f.label)) payload[f.key] = precise.ts;
          else if (f.type === 'tags') payload[f.key] = [];
          else if (f.type === 'number') payload[f.key] = 0;
          else if (f.type === 'enum') payload[f.key] = f.options.length ? U.str(f.options[0].value || f.options[0]) : '';
          else if (f.required) payload[f.key] = '';
        }
        return empty({ kind: 'mutate', moduleId: m.id, action: 'create', confidence: 0.75, explain: `识别为「向${m.metadata.name}新增记录」`, payload, warnings: ['部分字段需要你在确认前补全'] });
      }

      // ---- 查询：金额 / 花费 ----
      const moneyAsk = /(多少钱|花了多少|支出|消费|开销|总共花|一共花|收入多少|赚了多少|账目|记账|余额)/.test(s);
      if (moneyAsk || (moduleByKeyword && moduleByKeyword.id === 'ledger' && QUERY_RE.test(s))) {
        const isIncome = /收入多少|赚了多少|进账|工资/.test(s) && !/花|支出|消费/.test(s);
        return empty({
          kind: 'query', moduleId: 'ledger', confidence: 0.92,
          explain: '识别为「查询收支」',
          answerStyle: isIncome ? 'income' : 'spend',
          params: Object.assign({ type: isIncome ? 'income' : 'expense', sortDir: 'desc', limit: 100, period: (period && period.period) || 'month', aggregate: 'sum' }, range),
        });
      }

      // ---- 查询：生活琐事 ----
      const lifeAsk = /(做了什么|干了什么|发生了什么|去了哪里|去过哪|在哪儿|到过哪|有啥事|干嘛了|琐事|日记|记录过)/.test(s);
      if (lifeAsk || (moduleByKeyword && moduleByKeyword.id === 'life' && QUERY_RE.test(s))) {
        return empty({
          kind: 'query', moduleId: 'life', confidence: 0.9,
          explain: '识别为「查询生活琐事」',
          answerStyle: /哪里|哪儿|在哪|到过/.test(s) ? 'life-where' : 'life-what',
          params: Object.assign({ sortDir: 'desc', limit: 100 }, range),
        });
      }

      // ---- 查询：网站用途 ----
      const navAsk = /(是做什么的|干嘛的|什么用途|用来干嘛|网址|网站|导航)/.test(s);
      if (navAsk || (moduleByKeyword && moduleByKeyword.id === 'navigation' && QUERY_RE.test(s))) {
        const keyword = tidy(s.replace(/(是做什么的|干嘛用的|什么用途|用来干嘛|这个|那个|的|？|\?)/g, '').replace(/网站|网址|导航/g, ''));
        return empty({
          kind: 'query', moduleId: 'navigation', confidence: 0.86,
          explain: '识别为「查询网站导航」',
          answerStyle: /是做什么的|干嘛的|用途|用来干嘛/.test(s) ? 'nav-describe' : 'nav-list',
          params: keyword ? { search: keyword, limit: 20 } : { limit: 50 },
        });
      }

      // ---- 查询：项目 / 全局 ----
      if (moduleByKeyword && QUERY_RE.test(s)) {
        return empty({
          kind: 'query', moduleId: moduleByKeyword.id, confidence: 0.7,
          explain: `按关键词匹配到「${moduleByKeyword.metadata.name}」`,
          answerStyle: 'generic', params: Object.assign({ limit: 50, sortDir: 'desc' }, range),
        });
      }
      if (/(所有|全部|各模块|工作台|总结一下|汇总)/.test(s)) {
        return empty({ kind: 'overview', confidence: 0.8, explain: '工作台总览', params: Object.assign({ limit: 10 }, range) });
      }

      // ---- 兜底 ----
      return empty({
        confidence: 0.1, suggestCreate: true,
        reply: NS.Errors.MESSAGES.AGENT_NO_MODULE,
        explain: '未匹配到任何已接入模块',
      });
    }
  }

  NS.Intent = { IntentEngine, inferCategory, inferTags, extractAmountSmart };
  if (typeof module === 'object' && module.exports) module.exports = NS.Intent;
})(typeof globalThis !== 'undefined' ? globalThis : this);
