'use strict';
/* ============================================================
 * 存储适配器  ·  Node(fs 原子写) / 浏览器(localStorage) / 内存(测试)
 * 模块数据与注册表都通过同一接口存取，保证三种运行形态一致。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});
  const U = NS.Util;

  class MemoryAdapter {
    constructor() { this.map = new Map(); this.kind = 'memory'; }
    get(k) { return this.map.has(k) ? this.map.get(k) : null; }
    set(k, v) { this.map.set(k, String(v)); }
    create(k, v) {
      if (this.map.has(k)) return false;
      this.set(k, v);
      return true;
    }
    remove(k) { this.map.delete(k); }
    keys() { return [...this.map.keys()]; }
  }

  class LocalStorageAdapter {
    constructor(prefix) {
      this.prefix = prefix || 'wb_ws_'; this.kind = 'localStorage';
      this.fallback = new MemoryAdapter(); this.broken = false;
    }
    _k(k) { return this.prefix + k; }
    _fail() { this.broken = true; }
    get(k) {
      if (this.broken) return this.fallback.get(k);
      try { return root.localStorage.getItem(this._k(k)); } catch { this._fail(); return this.fallback.get(k); }
    }
    set(k, v) {
      if (this.broken) return this.fallback.set(k, v);
      try { root.localStorage.setItem(this._k(k), String(v)); }
      catch { this._fail(); this.fallback.set(k, v); }
    }
    remove(k) {
      if (this.broken) return this.fallback.remove(k);
      try { root.localStorage.removeItem(this._k(k)); } catch { this._fail(); this.fallback.remove(k); }
    }
    keys() {
      if (this.broken) return this.fallback.keys();
      const out = [];
      try {
        for (let i = 0; i < root.localStorage.length; i++) {
          const k = root.localStorage.key(i);
          if (k && k.startsWith(this.prefix)) out.push(k.slice(this.prefix.length));
        }
      } catch { this._fail(); return this.fallback.keys(); }
      return out;
    }
  }

  class FsAdapter {
    constructor(dir) {
      if (typeof require !== 'function') throw new Error('FsAdapter 仅可在 Node 环境使用');
      this.fs = require('node:fs');
      this.path = require('node:path');
      this.dir = dir;
      this.kind = 'fs';
      this.fs.mkdirSync(this.dir, { recursive: true });
    }
    _f(k) { return this.path.join(this.dir, String(k).replace(/[^a-zA-Z0-9_.-]/g, '_') + '.json'); }
    get(k) { try { return this.fs.readFileSync(this._f(k), 'utf8'); } catch (err) { if (err.code === 'ENOENT') return null; throw err; } }
    set(k, v) {
      this.fs.mkdirSync(this.dir, { recursive: true });
      const target = this._f(k), tmp = `${target}.${process.pid}.tmp`;
      this.fs.writeFileSync(tmp, String(v), 'utf8');
      for (let attempt = 0; ; attempt++) {
        try { this.fs.renameSync(tmp, target); return; }
        catch (err) {
          // A scanner can briefly open the destination without delete sharing.
          if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code) || attempt === 5) throw err;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (2 ** attempt));
        }
      }
    }
    create(k, v) {
      const target = this._f(k);
      const tmp = `${target}.${require('node:crypto').randomUUID()}.tmp`;
      this.fs.writeFileSync(tmp, String(v), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      try {
        // 先完整写入临时文件，再以独占方式发布，多个宿主只能成功一次。
        this.fs.linkSync(tmp, target);
        return true;
      } catch (err) {
        if (err.code === 'EEXIST') return false;
        throw err;
      } finally { this.fs.unlinkSync(tmp); }
    }
    remove(k) { try { this.fs.unlinkSync(this._f(k)); } catch (err) { if (err.code !== 'ENOENT') throw err; } }
    keys() {
      try {
        return this.fs.readdirSync(this.dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));
      } catch { return []; }
    }
  }

  function autoAdapter(options) {
    const o = options || {};
    if (o.adapter) return o.adapter;
    if (o.dataDir && typeof require === 'function' && typeof process !== 'undefined' && process.versions && process.versions.node) {
      return new FsAdapter(o.dataDir);
    }
    if (typeof root.localStorage !== 'undefined') return new LocalStorageAdapter(o.prefix);
    return new MemoryAdapter();
  }

  /** 读写一份 JSON 文档 */
  function readJson(adapter, key, fallback) {
    const raw = adapter.get(key);
    if (raw === null || raw === undefined || raw === '') return U.clone(fallback);
    try { return JSON.parse(raw); } catch { return U.clone(fallback); }
  }
  function writeJson(adapter, key, value) {
    adapter.set(key, JSON.stringify(value === undefined ? null : value));
  }

  function isControlKey(key) {
    return /^(?:universe_audit$|universe_snap_|chat_ckpt_|settings_snap_|agent_(?:write|dev)_mode$)/i.test(String(key));
  }

  /** 模块集合（记录数组）的读写封装 */
  class CollectionStore {
    constructor(adapter, prefix) { this.adapter = adapter; this.prefix = prefix || 'data_'; }
    _key(id) { return this.prefix + id; }
    read(id) { const v = readJson(this.adapter, this._key(id), []); return Array.isArray(v) ? v : []; }
    write(id, rows) { writeJson(this.adapter, this._key(id), Array.isArray(rows) ? rows : []); }
    remove(id) { this.adapter.remove(this._key(id)); }
    listIds() { return this.adapter.keys().filter((k) => k.startsWith(this.prefix)).map((k) => k.slice(this.prefix.length)); }
  }

  const Storage = { MemoryAdapter, LocalStorageAdapter, FsAdapter, autoAdapter, readJson, writeJson, isControlKey, CollectionStore };
  NS.Storage = Storage;
  if (typeof module === 'object' && module.exports) module.exports = Storage;
})(typeof globalThis !== 'undefined' ? globalThis : this);
