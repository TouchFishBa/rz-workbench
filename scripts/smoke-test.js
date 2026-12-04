'use strict';
/**
 * 核心逻辑冒烟测试（纯 Node，无需 Electron / 网络）
 * 覆盖：数据层 CRUD 与路径校验 · 项目解析 · 进程启停与 stdout/stderr 捕获 · 批量登记 · 分析归类
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { Store, StoreError } = require('../core/store');
const { inspectFolder, browse } = require('../core/parser');
const { ProcessManager } = require('../core/processes');
const { Workbench } = require('../core');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-smoke-'));
const dataFile = path.join(tmp, 'data', 'workbench.json');
const childFile = path.join(tmp, 'smoke-child.js');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
function ok(label) { passed++; console.log(`  ✓ ${label}`); }

function makeProjectDir(name, files) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files || {})) fs.writeFileSync(path.join(dir, file), content);
  return dir;
}

async function run() {
  // ---- 1. 数据层 ----
  const store = new Store(dataFile);
  assert.equal(store.listProjects().length, 0);
  assert.equal(store.listCategories().length, 3);
  const nodeDir = makeProjectDir('node-app', {
    'package.json': JSON.stringify({ name: '@scope/my-app', description: '测试前端项目', scripts: { dev: 'vite' }, devDependencies: { vite: '^6' } }),
    'README.md': '# My App\n说明文字',
  });
  const p = store.createProject({ name: 'my-app', description: 'x', command: 'npm run dev', path: nodeDir, categoryId: null });
  assert.equal(p.status, 'stopped');
  assert.ok(fs.existsSync(dataFile), '数据文件应已原子写入');
  assert.equal(JSON.parse(fs.readFileSync(dataFile, 'utf8')).projects.length, 1);
  store.updateProject(p.id, { name: 'my-app-2', command: 'npm start' });
  assert.equal(store.getProject(p.id).name, 'my-app-2');
  assert.throws(() => store.createProject({ name: 'x', command: 'x', path: path.join(nodeDir, 'package.json') }),
    (e) => e instanceof StoreError && e.code === 'PATH_NOT_DIR', '文件不能作为项目路径');
  assert.throws(() => store.createProject({ name: 'x', command: 'x', path: path.join(tmp, 'nope') }),
    (e) => e.code === 'PATH_MISSING');
  const cat = store.createCategory({ name: '测试分类', tone: 'clay' });
  assert.equal(store.listCategories().length, 4);
  store.updateProject(p.id, { categoryId: cat.id });
  store.deleteCategory(cat.id);
  assert.equal(store.getProject(p.id).categoryId, null, '删除分类后项目应归入未分类');
  store.deleteProject(p.id);
  assert.equal(store.listProjects().length, 0);
  ok('数据层：CRUD / 原子写入 / 目录校验 / 分类级联');

  // ---- 2. 项目解析 ----
  const info = inspectFolder(nodeDir);
  assert.equal(info.name, 'my-app');
  assert.equal(info.command, 'npm run dev');
  assert.equal(info.categoryHint, 'Web 应用');
  assert.equal(info.stack, 'Node · 前端');
  const pyDir = makeProjectDir('py-svc', { 'requirements.txt': 'fastapi\nuvicorn\n', 'main.py': 'print(1)\n' });
  const pyInfo = inspectFolder(pyDir);
  assert.equal(pyInfo.command, 'python main.py');
  assert.equal(pyInfo.stack, 'Python');
  const goDir = makeProjectDir('go-svc', { 'go.mod': 'module x\n' });
  assert.equal(inspectFolder(goDir).command, 'go run .');
  const listing = browse(tmp);
  assert.ok(listing.entries.some((e) => e.name === 'node-app'), '目录浏览应列出子目录');
  assert.ok(!listing.entries.some((e) => e.name === 'smoke-child.js'), '目录浏览应过滤文件');
  ok('项目解析：package.json / Python / Go / 目录浏览');

  // ---- 3. 进程与日志 ----
  fs.writeFileSync(childFile, [
    "console.log('[child] stdout line 1');",
    "console.log('[child] runner credentials absent:', !Object.keys(process.env).some((name) => /^WORKBENCH_ENGINEERING_RUNNER_(URL|TOKEN)$/i.test(name)));",
    "console.error('[child] stderr line 1');",
    "setInterval(() => console.log('[child] tick'), 200);",
    "process.on('SIGTERM', () => process.exit(0));",
  ].join('\n'));
  const pm = new ProcessManager({ bufferSize: 500 });
  const states = [];
  pm.on('state', (s) => states.push(s.status));
  const childProject = { id: 'prj_child', name: 'child', command: `node "${childFile}"`, path: tmp };
  const fixtureKeys = ['WORKBENCH_ENGINEERING_RUNNER_URL', 'WORKBENCH_ENGINEERING_RUNNER_TOKEN'];
  const previous = fixtureKeys.map((key) => process.env[key]);
  let started;
  try {
    for (const key of fixtureKeys) process.env[key] = 'test-value';
    started = pm.start(childProject);
  } finally {
    fixtureKeys.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
  }
  assert.equal(started.ok, true);
  await wait(700);
  const lines = pm.getLogs('prj_child');
  assert.ok(lines.some((l) => l.stream === 'stdout' && l.text.includes('stdout line 1')), '应捕获 stdout');
  assert.ok(lines.some((l) => l.stream === 'stderr' && l.text.includes('stderr line 1')), '应捕获 stderr');
  assert.ok(lines.some((l) => l.text.includes('runner credentials absent: true')), '项目进程不得继承隔离运行器凭据');
  assert.ok(lines.every((l) => l.ts && l.id && l.projectId), '日志行结构应完整');
  assert.ok(states.includes('running'), '应进入 running');
  assert.equal(pm.isRunning('prj_child'), true);
  assert.equal(pm.stop('prj_child').ok, true);
  await wait(900);
  assert.equal(pm.isRunning('prj_child'), false, '停止后进程应退出');
  assert.ok(states.includes('stopped'), '应进入 stopped');
  pm.clearLogs('prj_child');
  assert.equal(pm.getLogs('prj_child').length, 0);

  // 退出清理：stopAll 必须等整棵进程树真的退出，而不是只把 taskkill 发出去就返回
  pm.start({ ...childProject, id: 'prj_shutdown_a' });
  pm.start({ ...childProject, id: 'prj_shutdown_b' });
  await wait(350);
  assert.equal(pm.runningIds().length, 2, '关闭前应有两个运行中项目');
  const drained = await pm.stopAll();
  assert.equal(drained.remaining, 0, 'stopAll 应等待所有进程退出后再返回');
  assert.equal(pm.runningIds().length, 0, '退出后不应残留项目进程');
  assert.ok(states.filter((s) => s === 'stopped').length >= 3, '每个进程都应进入 stopped');
  ok('进程层：spawn / stdout+stderr 按行捕获 / 状态机 / 停止 / 清空日志 / 退出清理');

  // ---- 4. Workbench 门面 ----
  const wb = new Workbench({ dataFile: path.join(tmp, 'data', 'bench.json'), controlRoot: path.join(tmp, 'control'), bufferSize: 300 });
  const changes = [];
  wb.on('change', (s) => changes.push(s.projects.length));
  const batch = wb.batchRegister([nodeDir, pyDir, goDir, nodeDir]);
  assert.equal(batch.created.length, 3);
  assert.equal(batch.skipped.length, 1, '重复路径应跳过');
  assert.equal(wb.getSnapshot().projects.length, 3);
  const created = batch.created[0];
  assert.equal(created.command, 'npm run dev');
  const analysis = wb.analyze();
  assert.equal(analysis.total, 3);
  assert.ok(analysis.byCommand.length >= 2);
  const targetCat = wb.store.listCategories()[0];
  assert.equal(wb.bulkCategorize([created.id], targetCat.id).updated, 1);
  assert.equal(wb.store.getProject(created.id).categoryId, targetCat.id);
  wb.updateProject(created.id, { command: `node "${childFile}"`, path: tmp });
  const startRes = wb.startProject(created.id);
  assert.ok(startRes.ok);
  await wait(400);
  assert.ok(wb.getLogs(created.id).length >= 3, '启动应写入 system + stdout 日志');
  assert.equal(wb.getSnapshot().projects.find((x) => x.id === created.id).status, 'running');
  assert.equal(wb.stopProject(created.id).ok, true);
  await wait(800);
  assert.equal(wb.getSnapshot().projects.find((x) => x.id === created.id).status, 'stopped');
  assert.ok(changes.length > 0, '数据变化应触发 change 事件');
  await wb.shutdown();
  ok('门面：批量登记 / 去重 / 分析 / 批量归类 / 启停 / 事件广播');

  console.log(`\n  冒烟测试：${passed}/4 组全部通过`);
}

run().catch((err) => {
  console.error('\n  ✗ 冒烟测试失败：', err);
  process.exitCode = 1;
}).finally(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows 文件句柄延迟释放，忽略 */ }
});
