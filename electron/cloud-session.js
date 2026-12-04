'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function privateStore(directory, safeStorage, name, validate) {
  const filename = path.join(directory, name);
  return {
    read() {
      if (!safeStorage.isEncryptionAvailable()) return null;
      try { return JSON.parse(safeStorage.decryptString(fs.readFileSync(filename))); }
      catch { return null; }
    },
    write(record) {
      if (record === null) {
        try { fs.unlinkSync(filename); } catch (err) { if (err.code !== 'ENOENT') throw err; }
        return true;
      }
      if (!safeStorage.isEncryptionAvailable()) return false;
      validate(record);
      const serialized = JSON.stringify(record);
      if (serialized.length > 64000) throw new Error('加密资料过大');
      const temp = filename + '.' + randomUUID() + '.tmp';
      try {
        fs.writeFileSync(temp, safeStorage.encryptString(serialized), { flag: 'wx', mode: 0o600 });
        fs.renameSync(temp, filename);
      } finally {
        try { fs.unlinkSync(temp); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      }
      return true;
    },
  };
}

function createCloudSessionStore(directory, safeStorage) {
  return privateStore(directory, safeStorage, 'mydesk-cloud-session', record => {
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(record?.url) ||
      typeof record?.session?.access_token !== 'string' || typeof record?.session?.refresh_token !== 'string' ||
      typeof record?.session?.user?.id !== 'string') throw new Error('无效的云端会话');
  });
}

function createBalanceKeyStore(directory, safeStorage) {
  return privateStore(directory, safeStorage, 'mydesk-openrouter-management', record => {
    if (!record || Array.isArray(record) || typeof record !== 'object' || Object.values(record).some(key => typeof key !== 'string')) {
      throw new Error('管理 Key 存储格式无效');
    }
  });
}

module.exports = { createCloudSessionStore, createBalanceKeyStore };
