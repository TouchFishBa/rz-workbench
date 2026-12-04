'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { build, Platform, Arch } = require('electron-builder');
const { buildInputs } = require('../core/npm-build');
const { EXE, inspectPackage } = require('./versions');

const SAFE_FILE = /^(?:[\w.-]+\/)*[\w.-]+(?:\/\*\*\/\*)?$/;
const HOOK_KEYS = new Set(['afterPack', 'beforePack', 'afterSign', 'beforeBuild', 'afterExtract', 'artifactBuildStarted',
  'artifactBuildCompleted', 'afterAllArtifactBuild', 'electronDist', 'extraFiles', 'extraResources', 'extends']);

function json(file) { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }

async function pack(project, destination, cache, rcedit) {
  const manifestFile = path.join(project, 'package.json');
  const lockFile = path.join(project, 'package-lock.json');
  const manifest = json(manifestFile);
  const lock = json(lockFile);
  buildInputs({ files: [{ path: 'package.json', bytes: fs.readFileSync(manifestFile) },
    { path: 'package-lock.json', bytes: fs.readFileSync(lockFile) }] }, undefined, { installOnly: true });
  const recipe = manifest.build;
  const builderVersion = require('electron-builder/package.json').version;
  const runtime = path.join(__dirname, '..', 'node_modules', 'electron', 'dist');
  const electronVersion = fs.readFileSync(path.join(runtime, 'version'), 'utf8').trim();
  if (manifest.name !== 'local-bench' || !recipe || recipe.appId !== 'com.localbench.desktop' || recipe.productName !== 'LOCAL BENCH' ||
      manifest.version !== lock.packages['']?.version || manifest.version !== lock.version ||
      lock.packages['node_modules/electron']?.version !== electronVersion ||
      lock.packages['node_modules/electron-builder']?.version !== builderVersion) throw new Error('候选与本机 My-IP 构建工具链或锁定版本不匹配');
  if (Object.keys(recipe).some((key) => HOOK_KEYS.has(key)) || Object.keys(recipe.win || {}).some((key) => HOOK_KEYS.has(key))) {
    throw new Error('此发布流程支持声明式 Windows 打包配置，候选构建钩子需使用隔离构建');
  }
  const patterns = recipe.files;
  if (!Array.isArray(patterns) || !patterns.length || !patterns.includes('package.json') || patterns.some((name) =>
    typeof name !== 'string' || !SAFE_FILE.test(name) || name.split('/').some((part) => part.startsWith('.') || /^node_modules$/i.test(part)))) {
    throw new Error('无效的候选打包文件清单');
  }
  const icon = recipe.win?.icon;
  if (typeof icon !== 'string' || !/^build\/[\w.-]+\.ico$/i.test(icon) || !fs.statSync(path.join(project, icon)).isFile()) {
    throw new Error('候选缺少 build 下的 Windows ICO 图标');
  }
  if (typeof manifest.main !== 'string' || !/^(?:[\w-]+\/)+[\w.-]+\.(?:js|cjs|mjs)$/.test(manifest.main) ||
      !fs.statSync(path.join(project, manifest.main)).isFile()) throw new Error('候选缺少有效的 Electron 入口');
  if (!path.isAbsolute(cache) || !fs.statSync(cache).isDirectory()) throw new Error('本机 npm 缓存不可用');
  if (!path.isAbsolute(rcedit) || !fs.statSync(rcedit).isFile()) throw new Error('本机 rcedit 不可用');

  // npm receives the lock and runtime metadata. The packaging driver supplies all
  // build options itself so candidate hooks and executable configuration cannot run.
  for (const key of ['build', 'scripts', 'packageManager', 'pnpm', 'config', 'directories']) delete manifest[key];
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const npm = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const userConfig = path.join(path.dirname(project), 'empty-user.npmrc');
  const globalConfig = path.join(path.dirname(project), 'empty-global.npmrc');
  for (const file of [userConfig, globalConfig]) fs.writeFileSync(file, '', { flag: 'wx' });
  const config = ['--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier',
    `--cache=${cache}`, `--userconfig=${userConfig}`, `--globalconfig=${globalConfig}`];
  execFileSync(process.execPath, [npm, 'ci', '--include=dev', ...config], { cwd: project, windowsHide: true, timeout: 120000, stdio: ['ignore', 2, 2] });
  Object.assign(process.env, { npm_config_cache: cache, npm_config_offline: 'true', npm_config_ignore_scripts: 'true',
    npm_config_userconfig: userConfig, npm_config_globalconfig: globalConfig, CSC_IDENTITY_AUTO_DISCOVERY: 'false' });
  const trustedRecipe = path.join(path.dirname(project), 'release-recipe.json');
  fs.writeFileSync(trustedRecipe, JSON.stringify({
    appId: recipe.appId, productName: recipe.productName, extends: null, asar: true, npmRebuild: false, electronDist: runtime, electronVersion,
    directories: { output: destination, buildResources: 'build' }, files: patterns,
    win: { signAndEditExecutable: false },
  }), { flag: 'wx' });
  await build({ projectDir: project, publish: 'never', targets: Platform.WINDOWS.createTarget(['dir'], Arch.x64), config: trustedRecipe });
  const folder = path.join(destination, 'win-unpacked');
  execFileSync(rcedit, [path.join(folder, EXE), '--set-icon', path.join(project, icon),
    '--set-version-string', 'ProductName', recipe.productName, '--set-file-version', manifest.version,
    '--set-product-version', manifest.version], { windowsHide: true, timeout: 15000 });
  const inspected = inspectPackage(folder, manifest.version);
  return { folder, version: manifest.version, candidateId: inspected.candidateId };
}

const [project, output, cache, rcedit, report] = process.argv.slice(2);
pack(project, output, cache, rcedit).then((result) => {
  fs.writeFileSync(report, JSON.stringify(result), { flag: 'wx' });
}).catch((err) => { console.error(err.message); process.exitCode = 1; });
