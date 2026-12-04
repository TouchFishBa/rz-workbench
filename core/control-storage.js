'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeTempDir } = require('./native-path');

const FORMAT = '.control-v1';
const INSTALL_OWNER = '.local-bench-storage-v1';
const oldHostRoot = () => path.join(os.homedir(), '.local-bench', 'host-control');

function defaultHostRoot() {
  return process.platform === 'win32' && fs.existsSync('D:\\') ? 'D:\\My-IP-Host-Control' : oldHostRoot();
}

function installationDirectory(installDir, storageRoot = defaultHostRoot()) {
  const identity = [installDir, os.homedir()].map((dir) => path.resolve(dir).toLowerCase()).join('\n');
  return path.join(storageRoot, 'installations', createHash('sha256').update(identity).digest('hex'));
}

function ensureInstallationDirectory(dir) {
  if (location(dir).toLowerCase() !== path.resolve(dir).toLowerCase()) throw new Error('安装版存储不能使用链接目录');
  const marker = path.join(dir, INSTALL_OWNER);
  const id = path.basename(dir);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { mode: 0o700 });
    try { fs.writeFileSync(marker, id, { flag: 'wx', mode: 0o600 }); }
    catch (err) {
      try { fs.rmdirSync(dir); } catch { /* 已生成的内容保留供排查 */ }
      throw err;
    }
    return;
  }
  if (!fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile() || fs.readFileSync(marker, 'utf8') !== id) {
    throw new Error('安装版存储目录归属无法确认');
  }
}

function location(file) {
  const absolute = path.resolve(file);
  try { return fs.realpathSync.native(absolute); }
  catch (err) {
    const parent = path.dirname(absolute);
    if (err.code !== 'ENOENT' || parent === absolute) throw err;
    if (fs.lstatSync(absolute, { throwIfNoEntry: false })) throw err;
    return path.join(location(parent), path.basename(absolute));
  }
}

function contains(root, child) {
  const rel = path.relative(root, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function controlDirectory(modulesDir, workspaceRoot, controlRoot) {
  const requested = path.resolve(controlRoot || process.env.WORKBENCH_CONTROL_DIR || defaultHostRoot());
  const base = location(requested);
  const workspace = location(workspaceRoot);
  const modulesPath = location(modulesDir);
  if (contains(path.resolve(workspaceRoot), requested) || contains(workspace, base) || contains(modulesPath, base)) {
    throw new Error('宿主控制目录必须位于工作区和模块数据目录之外');
  }
  const identity = process.platform === 'win32' ? modulesPath.toLowerCase() : modulesPath;
  const dir = path.join(base, createHash('sha256').update(identity).digest('hex'));
  if (location(dir) !== dir || fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('宿主控制存储不能使用链接目录');
  }
  return dir;
}

function published(dir) {
  const entry = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!entry) return false;
  const marker = entry.isDirectory() && fs.lstatSync(path.join(dir, FORMAT), { throwIfNoEntry: false });
  if (!marker?.isFile()) throw new Error('宿主控制存储不完整');
  return true;
}

function entries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch (err) { if (err.code === 'ENOENT') return []; throw err; }
}

function copyMatching(source, target, filter) {
  for (const entry of entries(source)) {
    const name = filter(entry.name);
    if (!name) continue;
    if (!entry.isFile()) throw new Error(`宿主控制迁移需要普通文件：${entry.name}`);
    try { fs.copyFileSync(path.join(source, entry.name), path.join(target, name), fs.constants.COPYFILE_EXCL); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
}

function settingsBackup(name) { return /^settings-[\w-]+\.json$/.test(name) ? name : null; }

/** 完整暂存后再发布。旧存储保留，后续启动仅使用已发布的宿主数据。 */
function initializeControl({ modulesDir, dataDir, workspaceRoot, controlRoot, isControlKey, fromControl, legacyModulesDir, migrateLegacyControl = true }) {
  const dir = controlDirectory(modulesDir, workspaceRoot, controlRoot);
  if (published(dir)) return dir;
  if (!fromControl && migrateLegacyControl) {
    const previous = controlDirectory(legacyModulesDir || modulesDir, workspaceRoot, oldHostRoot());
    if (previous !== dir && published(previous)) fromControl = previous;
  }
  const parent = path.dirname(dir);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stage = makeTempDir(path.join(parent, '.migrate-'));
  try {
    const backups = path.join(stage, 'backups');
    fs.mkdirSync(backups, { mode: 0o700 });
    copyMatching(path.join(fromControl || dataDir, 'backups'), backups, settingsBackup);
    copyMatching(fromControl || modulesDir, stage, (name) => {
      const key = path.basename(name, '.json');
      if (!name.endsWith('.json') || !isControlKey(key) || key.startsWith('settings_snap_')) return null;
      return !fromControl && key === 'agent_dev_mode' ? null : name;
    });
    if (!fromControl) {
      copyMatching(modulesDir, backups, (name) => name.startsWith('settings_snap_') && settingsBackup(name.slice('settings_snap_'.length)));
      let settings;
      try { settings = JSON.parse(fs.readFileSync(path.join(modulesDir, 'workbench_settings.json'), 'utf8')); }
      catch (err) { if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err; }
      fs.writeFileSync(path.join(stage, 'agent_dev_mode.json'), JSON.stringify({ enabled: settings?.['agent.devMode'] === true }), { mode: 0o600 });
    }
    const auditFile = path.join(stage, 'universe_audit.json');
    if (fs.existsSync(auditFile)) {
      const audit = JSON.parse(fs.readFileSync(auditFile, 'utf8'));
      if (!Array.isArray(audit?.events) || !Array.isArray(audit?.stables)) throw new Error('宿主控制迁移发现审计内容损坏');
    }
    fs.writeFileSync(path.join(stage, FORMAT), '1', { mode: 0o600 });
    try { fs.renameSync(stage, dir); }
    catch (err) { if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(err.code) || !published(dir)) throw err; }
  } finally {
    const remaining = fs.lstatSync(stage, { throwIfNoEntry: false });
    if (remaining?.isDirectory() && location(stage) === stage && path.dirname(stage) === parent) {
      fs.rmSync(stage, { recursive: true });
    }
  }
  return dir;
}

module.exports = { defaultHostRoot, installationDirectory, ensureInstallationDirectory, controlDirectory, initializeControl, published };
