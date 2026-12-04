'use strict';
/* ============================================================
 * SettingsService · 工作台统一配置服务
 *
 * 配置散在多处（legacy store.settings / registry.manifest / agent_*.json），
 * 这里提供唯一的白名单读写入口。原则是「桥接而非搬迁」：
 * 旧配置归属方仍是真相源，本服务负责校验、默认值与统一快照；
 * 没有归属方的新键落在适配器键 workbench_settings。
 * 密钥（apiKey）永远不进本服务；快照里的模型信息只含掩码后的元数据。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const E = NS.Errors, U = NS.Util, St = NS.Storage;

  const STORE_KEY = 'workbench_settings';
  const SNAP_PREFIX = 'settings_snap_';
  const SNAP_KEEP = 20;

  function checkWritePermission(key, actor) {
    if (actor === 'agent' && (key === 'agent.devMode' || key === 'agent.writeMode')) {
      return E.fail('PERMISSION_DENIED', `配置「${key}」只能由用户在界面修改`);
    }
    return null;
  }

  /** 键白名单：type / 默认值 / 归属方。owner=host 的键桥接到 legacy store.settings */
  const KEYS = {
    'ui.theme': { type: 'enum', options: ['light', 'dark', 'kawaii', 'wild'], def: 'light', owner: 'host', description: '界面主题（light 纸墨 / dark 墨夜 / kawaii 糖霜午睡 / wild 荒野之瞳）' },
    'ui.sidebarCollapsed': { type: 'boolean', def: false, owner: 'workbench', description: '侧边栏是否收起' },
    'ui.sidebarOrder': { type: 'idList', def: [], owner: 'workbench', description: '侧边栏模块排序：模块 id 数组，未列出的模块排在后面' },
    'ui.fontSize': { type: 'enum', options: ['small', 'medium', 'large'], def: 'medium', owner: 'workbench', description: '界面字号（small 紧凑 / medium 标准 / large 大字）' },
    'ui.density': { type: 'enum', options: ['compact', 'comfortable'], def: 'comfortable', owner: 'workbench', description: '界面密度（compact 紧凑 / comfortable 舒适）' },
    'ui.sidebarWidth': { type: 'int', min: 200, max: 360, def: 260, owner: 'workbench', description: '侧边栏宽度（像素，200-360）' },
    'data.logBufferSize': { type: 'int', min: 100, max: 20000, def: 2000, owner: 'host', description: '每个项目的内存日志缓冲条数（重启后生效）' },
    'data.seedSamples': { type: 'boolean', def: false, owner: 'registry', description: '新建模块时是否自动注入示例数据' },
    'agent.writeMode': { type: 'enum', options: ['confirm', 'auto'], def: 'confirm', owner: 'agent', description: 'Agent 写入模式：confirm 先预览再确认 / auto 直接执行' },
    'agent.devMode': { type: 'boolean', def: false, owner: 'workbench', description: '开发者模式：向 Agent 开放源码文件读写工具（默认关闭）' },
    'agent.identity': { type: 'identity', def: { name: '小秘', avatar: '秘', avatarColor: 'c1' }, owner: 'agent', description: '助理身份：{name, avatar, avatarColor}，头像图片不走这里' },
    'logs.retentionDays': { type: 'int', min: 1, max: 365, def: 30, owner: 'workbench', description: '持久化日志保留天数' },
    'logs.maxFileBytes': { type: 'int', min: 100000, max: 100000000, def: 1000000, owner: 'workbench', description: '单个日志文件的滚动阈值（字节）' },
  };

  function stripIdentity(v) {
    const src = v && typeof v === 'object' ? v : {};
    return {
      name: U.str(src.name, 24) || '小秘',
      avatar: U.str(src.avatar, 8) || '秘',
      avatarColor: U.str(src.avatarColor, 20) || 'c1',
    };
  }

  /** 边界校验：模型给的字符串 "true"/"42" 也做一次宽容收敛，其余严格拒绝 */
  function normalize(key, value) {
    const def = KEYS[key];
    if (!def) E.raise('INVALID_PARAMS', `未知配置键：${key}。可用键：${Object.keys(KEYS).join('、')}`);
    switch (def.type) {
      case 'enum': {
        const v = U.str(value);
        if (!def.options.includes(v)) E.raise('VALIDATION_ERROR', `「${key}」只能是 ${def.options.join(' / ')}`);
        return v;
      }
      case 'boolean': {
        if (value === 'true') return true;
        if (value === 'false') return false;
        if (typeof value !== 'boolean') E.raise('VALIDATION_ERROR', `「${key}」必须是 true 或 false`);
        return value;
      }
      case 'int': {
        const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
        if (typeof n !== 'number' || !Number.isInteger(n) || n < def.min || n > def.max) {
          E.raise('VALIDATION_ERROR', `「${key}」必须是 ${def.min} ~ ${def.max} 之间的整数`);
        }
        return n;
      }
      case 'idList': {
        if (!Array.isArray(value)) E.raise('VALIDATION_ERROR', `「${key}」必须是模块 id 数组`);
        const out = [];
        for (const x of value) {
          const id = U.str(x, 80);
          if (!id) E.raise('VALIDATION_ERROR', `「${key}」里含有空的模块 id`);
          if (!out.includes(id)) out.push(id);
        }
        if (out.length > 100) E.raise('VALIDATION_ERROR', `「${key}」最多 100 个模块 id`);
        return out;
      }
      case 'identity': {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          E.raise('VALIDATION_ERROR', '「agent.identity」必须是 {name, avatar, avatarColor} 对象');
        }
        const v = stripIdentity(value);
        if (value.name !== undefined && !U.str(value.name, 24)) E.raise('VALIDATION_ERROR', '助理名字不能为空');
        return v;
      }
      default: E.raise('INTERNAL_ERROR', `配置键类型未实现：${def.type}`);
    }
  }

  class SettingsService {
    constructor(options) {
      const o = options || {};
      this.adapter = o.adapter;
      this.control = o.controlAdapter || null;
      this.registry = o.registry || null;
      this.agent = o.agent || null;
      this.host = o.host || null;   // Node 宿主桥：getSettings / updateSettings / backupIO
      this.listeners = new Set();
    }

    _own() { return St.readJson(this.adapter, STORE_KEY, {}); }
    _saveOwn(doc) { St.writeJson(this.adapter, STORE_KEY, doc); }

    /** 归属方读取；宿主 / 注册中心 / Agent 不在线时回落到本服务存储，再落到默认值 */
    _read(key) {
      if (key === 'agent.devMode' && this.control) return St.readJson(this.control, 'agent_dev_mode', null)?.enabled === true;
      const def = KEYS[key];
      const own = this._own();
      if (def.owner === 'host' && this.host && typeof this.host.getSettings === 'function') {
        const s = this.host.getSettings() || {};
        const field = key === 'ui.theme' ? 'theme' : 'logBufferSize';
        if (s[field] !== undefined) return s[field];
      }
      if (def.owner === 'registry' && this.registry && this.registry.manifest) {
        return !!this.registry.manifest.settings.seedSamples;
      }
      if (def.owner === 'agent' && this.agent) {
        if (key === 'agent.writeMode') return this.agent.writeMode();
        if (key === 'agent.identity') return stripIdentity(this.agent.identity());
      }
      if (Object.prototype.hasOwnProperty.call(own, key)) return own[key];
      return U.clone(def.def);
    }

    get(key) {
      return E.attempt(() => {
        const k = U.str(key);
        if (!KEYS[k]) E.raise('INVALID_PARAMS', `未知配置键：${k}。可用键：${Object.keys(KEYS).join('、')}`);
        return E.ok({ key: k, value: this._read(k) });
      });
    }

    set(key, value, options) {
      return E.attempt(() => {
        const k = U.str(key);
        const actor = U.str(options && options.actor) || 'user';
        const denied = checkWritePermission(k, actor);
        if (denied) return denied;
        const v = normalize(k, value);
        const before = this._read(k);
        const def = KEYS[k];
        // 先写归属方（真相源），失败直接抛出，不落统一存储
        if (k === 'agent.devMode' && this.control) {
          St.writeJson(this.control, 'agent_dev_mode', { enabled: v });
        } else if (def.owner === 'host' && this.host && typeof this.host.updateSettings === 'function') {
          this.host.updateSettings(k === 'ui.theme' ? { theme: v } : { logBufferSize: v });
        } else if (def.owner === 'registry' && this.registry) {
          const r = this.registry.setSeedSamples(v);
          if (!E.isOk(r)) return r;
        } else if (def.owner === 'agent' && this.agent) {
          if (k === 'agent.writeMode') this.agent.setWriteMode(v);
          else if (k === 'agent.identity') this.agent.setIdentity(v);
        }
        if (!this.control || (k !== 'agent.devMode' && k !== 'agent.writeMode')) {
          const doc = this._own();
          doc[k] = v;
          this._saveOwn(doc);
        }
        this._fire({ key: k, value: v, before, actor });
        return E.ok({ key: k, value: v, before });
      });
    }

    /** 渲染层一次性播种（如 ui.sidebarCollapsed 来自 localStorage）：只在从未设置过时写入 */
    seed(key, value) {
      return E.attempt(() => {
        const k = U.str(key);
        if (!KEYS[k] || KEYS[k].owner !== 'workbench' || k === 'agent.devMode') E.raise('INVALID_PARAMS', `不能播种配置键：${k}`);
        const doc = this._own();
        if (Object.prototype.hasOwnProperty.call(doc, k)) return E.ok({ key: k, seeded: false, value: doc[k] });
        const v = normalize(k, value);
        doc[k] = v;
        this._saveOwn(doc);
        return E.ok({ key: k, seeded: true, value: v });
      });
    }

    /** 全部配置的当前值（密钥不在此服务内；identity 不含头像 base64） */
    snapshot() {
      const settings = {};
      for (const key of Object.keys(KEYS)) settings[key] = this._read(key);
      return {
        at: Date.now(),
        settings,
        model: this.agent ? this.agent.profiles() : null,
      };
    }

    describeSchema() {
      return Object.entries(KEYS).map(([key, d]) => ({
        key, type: d.type, default: U.clone(d.def), description: d.description, owner: d.owner,
        options: d.options ? d.options.slice() : undefined,
        min: d.min, max: d.max,
      }));
    }

    onChange(fn) {
      if (typeof fn !== 'function') return () => {};
      this.listeners.add(fn);
      return () => this.listeners.delete(fn);
    }
    _fire(evt) {
      for (const fn of [...this.listeners]) { try { fn(evt); } catch { /* 监听器失败不影响设置本身 */ } }
    }

    /** 「把当前设置存起来」：Node 使用宿主备份目录；Demo 使用适配器键。 */
    saveSnapshot(label) {
      return E.attempt(() => {
        const id = `settings-${Date.now()}`;
        const doc = { id, at: Date.now(), label: U.str(label, 60), data: this.snapshot() };
        if (this.host && this.host.backupIO && typeof this.host.backupIO.write === 'function') {
          this.host.backupIO.write(`${id}.json`, JSON.stringify(doc, null, 2));
          return E.ok({ id, at: doc.at, label: doc.label, storage: 'file', path: `backups/${id}.json` });
        }
        St.writeJson(this.adapter, SNAP_PREFIX + id, doc);
        // 适配器兜底只保留最近 SNAP_KEEP 份，避免 localStorage 膨胀
        const keys = this.adapter.keys().filter((k) => k.startsWith(SNAP_PREFIX)).sort();
        for (const k of keys.slice(0, Math.max(0, keys.length - SNAP_KEEP))) this.adapter.remove(k);
        return E.ok({ id, at: doc.at, label: doc.label, storage: 'adapter' });
      });
    }

    listSnapshots() {
      return E.attempt(() => {
        const items = [];
        if (this.host && this.host.backupIO && typeof this.host.backupIO.list === 'function') {
          for (const name of this.host.backupIO.list('settings-')) {
            try {
              const doc = JSON.parse(this.host.backupIO.read(name));
              if (doc && doc.id) items.push({ id: doc.id, at: doc.at, label: U.str(doc.label), storage: 'file' });
            } catch { /* 坏文件跳过 */ }
          }
        } else {
          for (const k of this.adapter.keys().filter((x) => x.startsWith(SNAP_PREFIX))) {
            const doc = St.readJson(this.adapter, k, null);
            if (doc && doc.id) items.push({ id: doc.id, at: doc.at, label: U.str(doc.label), storage: 'adapter' });
          }
        }
        items.sort((a, b) => (b.at || 0) - (a.at || 0));
        return E.ok({ items: items.slice(0, 50) });
      });
    }
  }

  NS.Settings = { SettingsService, KEYS, STORE_KEY, checkWritePermission };
  if (typeof module === 'object' && module.exports) module.exports = NS.Settings;
})(typeof globalThis !== 'undefined' ? globalThis : this);
