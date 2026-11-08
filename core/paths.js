'use strict';
/**
 * 统一数据目录：项目根目录 data/（桌面版 / Web 版 / Demo 共用，不写用户主目录）。
 *   data/workbench.json   旧项目数据（项目登记、分类、设置）
 *   data/modules/         可插拔模块注册表与各模块数据
 *
 * 打包成 exe 后 resources/app.asar 只读，此时退到 exe 同级目录的 data/，
 * 仍然不落在 C 盘用户目录。可用环境变量 WORKBENCH_DATA_DIR 覆盖（测试 / 自定义）。
 *
 * 旧版本把数据放在 ~/.local-bench/ 或 Electron userData 中，启动时一次性
 * 「复制迁移」到新目录；源文件保留作为备份，不会被删除或改写。
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function projectRoot() {
  if (__dirname.includes('app.asar') && process.execPath) {
    return path.dirname(process.execPath);
  }
  return path.resolve(__dirname, '..');
}

/** 数据根目录（不是项目根，单独留出覆盖入口） */
function defaultDataDir() {
  return process.env.WORKBENCH_DATA_DIR
    ? path.resolve(process.env.WORKBENCH_DATA_DIR)
    : path.join(projectRoot(), 'data');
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
  try { fs.mkdirSync(defaultDataDir(), { recursive: true }); } catch (err) {
    console.error(`[workbench] 数据目录创建失败：${err.message}`);
  }
  if (!fs.existsSync(target)) {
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
  migrateModuleData(defaultModulesDir());
  return target;
}

module.exports = {
  projectRoot, defaultDataDir, defaultModulesDir, defaultDataFile,
  legacyCandidates, legacyModuleDirs, migrateModuleData, resolveDataFile,
};
