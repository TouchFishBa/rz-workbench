'use strict';
/**
 * 统一数据文件位置：桌面版 / Web 版 / 打包后的 exe 都读写同一份 workbench.json。
 * 放在用户主目录而非项目目录，打包后 resources/app.asar 只读也能正常写入。
 * 首次启动会自动迁移旧版本遗留的数据文件。
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function defaultDataFile() {
  return path.join(os.homedir(), '.local-bench', 'workbench.json');
}

function legacyCandidates() {
  return [path.join(__dirname, '..', 'data', 'workbench.json')];
}

/** @param {string[]} extra 调用方提供的额外旧位置（如 Electron userData） */
function resolveDataFile(extra = []) {
  const target = defaultDataFile();
  if (fs.existsSync(target)) return target;
  for (const src of [...extra, ...legacyCandidates()]) {
    if (!src || !fs.existsSync(src)) continue;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(src, target);
      console.log(`[workbench] 已迁移旧数据：${src} → ${target}`);
    } catch (err) {
      console.error('[workbench] 数据迁移失败：', err.message);
    }
    break;
  }
  return target;
}

module.exports = { defaultDataFile, resolveDataFile };
