'use strict';

const { isDeepStrictEqual } = require('node:util');
const { WBCore } = require('./modules');
const { Errors: E, Schema, Storage, Util } = WBCore;

const reservedModules = new Set(['agent', 'projects', 'manager', 'settings', 'universe']);
const reservedKeys = new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype']);
const imageData = /^data:image\/(?:png|jpe?g|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/i;

function object(value) {
  return !!value && Object.getPrototypeOf(value) === Object.prototype;
}

function validId(id) {
  return typeof id === 'string' && id.trim() && !id.includes('\0') && Buffer.byteLength(id) <= 256;
}

function invalid(message) {
  E.raise('INVALID_PARAMS', message);
}

function readDocument(adapter, key, fallback) {
  const raw = adapter.get(key);
  return raw === null ? fallback : JSON.parse(raw);
}

function moduleDefinition(id, value) {
  if (!object(value) || !object(value.metadata) || value.metadata.id !== id ||
      typeof value.metadata.name !== 'string' || !value.metadata.name.trim() ||
      !object(value.schema) || !Array.isArray(value.schema.fields)) invalid('备份模块定义无效');
  const fieldKeys = new Set();
  for (const field of value.schema.fields) {
    if (!object(field) || typeof field.key !== 'string' || field.key.trim() !== field.key ||
        !field.key || reservedKeys.has(field.key) || Schema.SYSTEM_FIELDS.includes(field.key) ||
        !Schema.TYPES.includes(field.type) || fieldKeys.has(field.key)) invalid('备份包含无效或重复的字段');
    fieldKeys.add(field.key);
  }
  const metadata = {
    id,
    name: Util.str(value.metadata.name),
    description: Util.str(value.metadata.description),
    icon: Util.str(value.metadata.icon) || 'grid',
    version: Util.str(value.metadata.version) || '1.0.0',
  };
  const permissions = {
    read: value.permissions?.read !== false,
    write: value.permissions?.write !== false,
    agentWrite: value.permissions?.agentWrite !== false,
    admin: value.permissions?.admin === true,
  };
  const state = ['disabled', 'uninstalled'].includes(value.state) ? 'disabled' : 'enabled';
  return { metadata, schema: Schema.normalize(value.schema, { metadata }), state, permissions };
}

function mergeRows(existing, incoming, conflicts, moduleId, equal) {
  const byId = new Map(existing.map(row => [row.id, row]));
  const additions = [];
  for (const row of incoming) {
    const prior = byId.get(row.id);
    if (prior) {
      if (!equal(prior, row)) conflicts.push({ moduleId, id: row.id, reason: '相同 ID 的内容不同' });
    } else {
      additions.push(row);
      byId.set(row.id, row);
    }
  }
  return additions;
}

function comparableChat({ role, content, occurredAt }) {
  return { role, content, occurredAt: occurredAt ?? null };
}

function restoreCloudBackup(kernel, bundle) {
  return E.attempt(() => {
    if (!object(bundle) || bundle.format !== 'mydesk-cloud-backup' || bundle.version !== 1 ||
        !Array.isArray(bundle.modules) || !Array.isArray(bundle.chat)) invalid('请选择 MYDESK 云端备份 JSON');
    if (kernel.agent.activeOperations) return E.fail('CONFLICT', '请等当前对话操作结束后再恢复备份');

    const { adapter, audit, registry } = kernel;
    const manifest = readDocument(adapter, 'registry', registry.manifest);
    const nextManifest = Util.clone(manifest);
    const ops = [];
    const report = { modules: 0, records: 0, chat: 0, attachments: 0, conflicts: [], changeId: null };
    const visited = new Set();
    const overrides = registry.moduleOverrides();
    const nextOverrides = Util.clone(overrides);
    const storageIds = new Map(registry.store.listIds().map(id => [id.toLowerCase(), id]));
    for (const id of Object.keys(manifest.modules)) storageIds.set(id.toLowerCase(), id);
    const builtins = new Set(WBCore.ModuleDefs.map(def => def.metadata.id));
    const now = Date.now();

    for (const entry of bundle.modules) {
      const id = entry?.id;
      if (!object(entry) || typeof id !== 'string' || !/^[\w.-]{1,200}$/.test(id) ||
          reservedModules.has(id.toLowerCase()) || reservedKeys.has(id) ||
          visited.has(id.toLowerCase()) || !Array.isArray(entry.records)) invalid('备份包含无效或重复的模块 ID');
      visited.add(id.toLowerCase());
      const def = moduleDefinition(id, entry.definition);
      const imageKeys = def.schema.fields.filter(field => field.type === 'image').map(field => field.key);
      for (const row of entry.records) {
        if (!object(row) || !validId(row.id) || Object.keys(row).some(key => reservedKeys.has(key))) {
          invalid('备份记录缺少稳定 ID 或字段无效');
        }
        for (const key of imageKeys) {
          if (row[key] === undefined || row[key] === null || row[key] === '') continue;
          const match = typeof row[key] === 'string' && imageData.exec(row[key]);
          if (!match || match[1].length % 4 !== 0) invalid('备份中的图片格式无效');
        }
      }

      const key = 'data_' + id;
      const collision = storageIds.get(id.toLowerCase());
      if (collision && collision !== id) {
        report.conflicts.push({ moduleId: id, id, reason: '模块 ID 与本地存储文件名冲突' });
        continue;
      }
      const local = registry.modules.get(id);
      const before = readDocument(adapter, key, null);
      if (before !== null && !Array.isArray(before)) E.raise('CONFLICT', '本地记录文件无法合并');
      const conflict = reason => report.conflicts.push({ moduleId: id, id, reason });
      const builtin = WBCore.ModuleDefs.find(def => def.metadata.id === id);
      const pristine = local && !local.adapter && builtin && !before?.length && !overrides[id] && isDeepStrictEqual(
        moduleDefinition(id, { metadata: local.metadata, schema: local.schema, state: manifest.modules[id].state, permissions: local.permissions }),
        moduleDefinition(id, { ...builtin, schema: Schema.normalize(Util.clone(builtin.schema), builtin), permissions: local.permissions, state: 'enabled' }),
      );
      if (entry.definition.state === 'uninstalled') {
        if (entry.records.length || before?.length || (local && !pristine)) {
          conflict('已卸载模块仍有记录或本地配置变更');
          continue;
        }
        if (local) {
          delete nextManifest.modules[id];
          report.modules++;
        }
        if (builtin?.metadata.seedOnce) nextManifest.settings.seededOnce[id] = true;
        continue;
      }
      if (local) {
        if (local.adapter) {
          conflict('本地模块使用外部数据源');
          continue;
        }
        const registered = manifest.modules[id];
        const metadata = { ...local.metadata };
        if (registered.cloudBackupRestored && !builtins.has(id)) {
          metadata.name = overrides[id]?.name || registered.customDef.metadata.name;
          metadata.description = overrides[id]?.description ?? registered.customDef.metadata.description;
        }
        const current = moduleDefinition(id, { metadata, schema: local.schema, state: registered.state,
          permissions: local.permissions });
        // The cloud gives built-in definitions an admin flag. Built-in lifecycle remains local.
        if (builtins.has(id)) current.permissions.admin = def.permissions.admin;
        if (!isDeepStrictEqual(current, def)) {
          const renamed = { ...def, metadata: { ...def.metadata, name: current.metadata.name, description: current.metadata.description },
            state: current.state, permissions: current.permissions };
          if (!pristine || !isDeepStrictEqual(current, renamed)) {
            conflict('模块名称、字段或配置不同');
            continue;
          }
          nextOverrides[id] = { ...nextOverrides[id], name: def.metadata.name, description: def.metadata.description };
          nextManifest.modules[id].state = def.state;
          report.modules++;
        }
      } else {
        if (Object.hasOwn(manifest.modules, id) || (before?.length && !builtins.has(id))) {
          conflict('本地保留了同 ID 的模块或记录');
          continue;
        }
        const { metadata, schema, state, permissions } = def;
        nextManifest.modules[id] = {
          state, version: metadata.version, installedAt: now, updatedAt: now,
          builtin: false, custom: true, permissions, seeded: true, cloudBackupRestored: true,
          customDef: { metadata: { ...metadata, ui: 'generic', builtin: false }, schema, permissions, custom: true },
        };
        report.modules++;
      }
      const additions = mergeRows(before || [], entry.records, report.conflicts, id, isDeepStrictEqual);
      if (additions.length) ops.push({ type: 'doc', key, before, after: (before || []).concat(additions) });
      report.records += additions.length;
      for (const row of additions) report.attachments += imageKeys.filter(key => row[key]).length;
    }

    if (bundle.chat.length) {
      const items = bundle.chat.map(row => {
        const id = row?.sourceId ?? row?.id;
        if (!object(row) || !validId(id) || !['user', 'assistant', 'system'].includes(row.role) ||
            typeof row.content !== 'string' || (row.occurredAt != null &&
            (!Number.isSafeInteger(row.occurredAt) || row.occurredAt < 0))) invalid('备份对话格式无效');
        const chat = comparableChat(row);
        return { id, ...chat, createdAt: chat.occurredAt, updatedAt: chat.occurredAt };
      });
      const before = readDocument(adapter, 'data_agent', null);
      if (before !== null && !Array.isArray(before)) E.raise('CONFLICT', '本地对话文件无法合并');
      const additions = mergeRows(before || [], items, report.conflicts, 'agent', (a, b) =>
        isDeepStrictEqual(comparableChat(a), comparableChat(b)));
      if (additions.length) ops.push({ type: 'doc', key: 'data_agent', before, after: (before || []).concat(additions) });
      report.chat = additions.length;
    }

    if (!isDeepStrictEqual(nextManifest, manifest)) ops.unshift({ type: 'doc', key: 'registry', before: manifest, after: nextManifest });
    if (!isDeepStrictEqual(nextOverrides, overrides)) ops.push({ type: 'doc', key: 'module_overrides', before: readDocument(adapter, 'module_overrides', null), after: nextOverrides });
    if (ops.length) {
      const result = audit.apply({ actor: 'user', tool: 'cloud.backup.restore', reason: '恢复 MYDESK 云端备份' }, ops);
      if (!E.isOk(result)) return result;
      report.changeId = result.data.changeId;
    }
    return report;
  });
}

module.exports = { restoreCloudBackup };
