'use strict';
/**
 * 业务数据目录默认在项目根目录 data/（桌面版 / Web 版共用）。
 *   data/workbench.json   旧项目数据（项目登记、分类、设置）
 *   data/modules/         可插拔模块注册表与各模块数据
 *
 * NSIS 安装版将业务数据放在独立的安装存储，免安装版沿用 exe 同级 data/。
 * 可用环境变量 WORKBENCH_DATA_DIR 覆盖。
 *
 * 旧版本把数据放在 ~/.local-bench/ 或 Electron userData 中，启动时一次性
 * 「复制迁移」到新目录；源文件保留作为备份，不会被删除或改写。
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { installationDirectory } = require('./control-storage');

function projectRoot() {
  if (__dirname.includes('app.asar') && process.execPath) {
    return process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(process.execPath);
  }
  return path.resolve(__dirname, '..');
}

function sourceProjectRoot() {
  const candidate = __dirname.includes('app.asar') ? process.env.WORKBENCH_RELEASE_TOOLCHAIN : projectRoot();
  if (!candidate || !path.isAbsolute(candidate)) return null;
  try {
    const root = fs.realpathSync.native(candidate);
    const files = ['package.json', 'core/engineering-jobs.js', 'electron/main.js', 'renderer/index.html'];
    return files.every(file => fs.statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile()) ? root : null;
  } catch { return null; }
}

function installedStorage() {
  if (process.platform !== 'win32' || !__dirname.includes('app.asar') || process.env.PORTABLE_EXECUTABLE_DIR) return null;
  const install = projectRoot();
  return fs.existsSync(path.join(install, '.local-bench-installed')) ? installationDirectory(install) : null;
}

/**
 * 用户可在设置里自选数据目录：路径写在项目根的 workbench.path.json（只存指针，不是业务数据）。
 * 优先级：环境变量 WORKBENCH_DATA_DIR > 用户选择 > 项目根 data/。
 */
function configFile() { return path.join(installedStorage() || projectRoot(), 'workbench.path.json'); }
function configuredDataDir() {
  try {
    const j = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    return j && typeof j.dataDir === 'string' && j.dataDir.trim() ? path.resolve(j.dataDir.trim()) : null;
  } catch { return null; }
}
function defaultDataDir() {
  return process.env.WORKBENCH_DATA_DIR
    ? path.resolve(process.env.WORKBENCH_DATA_DIR)
    : (configuredDataDir() || path.join(installedStorage() || projectRoot(), 'data'));
}
/** 校验目录可写并记录选择；不移动、不删除任何已有数据 */
function setDataDir(dir, prepare) {
  const target = path.resolve(String(dir || '').trim());
  if (!path.isAbsolute(target)) throw new Error('请填写绝对路径，例如 D:\\MyDeskData');
  fs.mkdirSync(target, { recursive: true });
  const probe = path.join(target, '.wb-write-test');
  fs.writeFileSync(probe, 'ok');
  fs.unlinkSync(probe);
  if (prepare) prepare(target);
  fs.writeFileSync(configFile(), JSON.stringify({ dataDir: target }, null, 2), 'utf8');
  return target;
}
/** 把当前数据复制到新目录：只补目标缺失的文件，绝不覆盖或删除 */
function copyDataDir(fromDir, toDir, { modulesDir, skipModule } = {}) {
  const from = path.resolve(fromDir), to = path.resolve(toDir);
  if (from === to) return 0;
  let count = 0;
  fs.mkdirSync(to, { recursive: true });
  const copyIfMissing = (a, b) => {
    if (!fs.existsSync(a) || fs.existsSync(b)) return;
    fs.copyFileSync(a, b); count += 1;
  };
  copyIfMissing(path.join(from, 'workbench.json'), path.join(to, 'workbench.json'));
  const fm = modulesDir || path.join(from, 'modules'), tm = path.join(to, 'modules');
  if (fs.existsSync(fm)) {
    fs.mkdirSync(tm, { recursive: true });
    for (const name of fs.readdirSync(fm).filter((n) => n.endsWith('.json') && (!skipModule || !skipModule(n)))) {
      copyIfMissing(path.join(fm, name), path.join(tm, name));
    }
  }
  return count;
}
function defaultModulesDir() { return path.join(defaultDataDir(), 'modules'); }
function defaultDataFile() { return path.join(defaultDataDir(), 'workbench.json'); }

/** 旧版本可能存放 workbench.json 的位置（只读迁移源） */
function legacyCandidates() {
  const home = os.homedir();
  return [
    path.join(home, '.local-bench', 'workbench.json'),
    path.join(home, 'AppData', 'Roaming', 'local-bench', 'workbench.json'),
    path.join(home, 'AppData', 'Roaming', 'LOCAL BENCH', 'workbench.json'),
  ];
}
/** 旧版本可能存放模块数据的目录（只读迁移源） */
function legacyModuleDirs() {
  return [path.join(os.homedir(), '.local-bench', 'modules')];
}

/** 复制迁移模块数据：只补目标缺失的文件，绝不覆盖、绝不删源文件 */
function migrateModuleData(targetDir) {
  for (const dir of legacyModuleDirs()) {
    if (!fs.existsSync(dir) || path.resolve(dir) === path.resolve(targetDir)) continue;
    let names;
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { continue; }
    if (!names.length) continue;
    try { fs.mkdirSync(targetDir, { recursive: true }); } catch { continue; }
    for (const name of names) {
      const from = path.join(dir, name), to = path.join(targetDir, name);
      if (fs.existsSync(to)) continue;
      try {
        fs.copyFileSync(from, to);
        console.log(`[workbench] 已迁移模块数据：${from} → ${to}`);
      } catch (err) {
        console.error(`[workbench] 模块数据迁移失败：${from} → ${err.message}`);
      }
    }
  }
}

/**
 * 解析数据文件位置，并确保旧数据已迁到项目目录。
 * @param {string[]} extra 调用方提供的额外旧位置（如 Electron userData）
 */
function resolveDataFile(extra = []) {
  const target = defaultDataFile();
  const installed = installedStorage();
  try { fs.mkdirSync(defaultDataDir(), { recursive: true }); } catch (err) {
    console.error(`[workbench] 数据目录创建失败：${err.message}`);
  }
  if (!installed && !fs.existsSync(target)) {
    for (const src of [...extra, ...legacyCandidates()]) {
      if (!src || !fs.existsSync(src)) continue;
      try {
        fs.copyFileSync(src, target);
        console.log(`[workbench] 已迁移旧数据：${src} → ${target}`);
      } catch (err) {
        console.error(`[workbench] 数据迁移失败：${src} → ${err.message}`);
      }
      break;
    }
  }
  if (!installed) migrateModuleData(defaultModulesDir());
  return target;
}

module.exports = {
  projectRoot, sourceProjectRoot, installedStorage, defaultDataDir, defaultModulesDir, defaultDataFile,
  configFile, configuredDataDir, setDataDir, copyDataDir,
  legacyCandidates, legacyModuleDirs, migrateModuleData, resolveDataFile,
};
