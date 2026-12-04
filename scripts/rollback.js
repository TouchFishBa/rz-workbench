#!/usr/bin/env node
'use strict';
/* ============================================================
 * 独立回滚 CLI · 应用起不来时的逃生舱
 *
 * 只加载路径解析工具，可在工作台内核无法启动时运行。
 * 即使 Agent 把项目源码改到 Electron 窗口打不开，也能用这个脚本
 * 读审计链与写前快照，把文件与模块目录恢复到任意一步 / 上一稳定点。
 *
 * 用法：
 *   node scripts/rollback.js list [--limit 30]
 *   node scripts/rollback.js verify
 *   node scripts/rollback.js undo <changeId>
 *   node scripts/rollback.js steps <N>        # 撤销最近 N 步
 *   node scripts/rollback.js stable           # 回到上一个稳定点
 *   node scripts/rollback.js to <seq>         # 回滚到指定 seq 之后的状态
 * ============================================================ */
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { defaultModulesDir } = require('../core/paths');
const { controlDirectory, published } = require('../core/control-storage');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = defaultModulesDir();
const controlDir = controlDirectory(DATA_DIR, PROJECT_ROOT);
const STATE_DIR = published(controlDir) ? controlDir : DATA_DIR;
const AUDIT_FILE = path.join(STATE_DIR, 'universe_audit.json');
const GENESIS = '00000000';

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return fallback; throw err; }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}
function fnv(text) {
  let h = 0x811c9dc5;
  const s = String(text);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i) & 0xff; h = Math.imul(h, 0x01000193) >>> 0; }
  return ('00000000' + h.toString(16)).slice(-8);
}
/** 恢复路径也必须留在项目内：防止快照被篡改后写到项目外 */
function safeAbs(rel) {
  const parts = String(rel).replace(/\\/g, '/').split('/');
  if (!parts.some((part) => part !== '.') || parts.some((part) => part !== '.' &&
      (!part || /[\x00-\x1f<>:"|?*]|[. ]$/.test(part)))) throw new Error(`路径越界：${rel}`);
  let current = fs.realpathSync.native(PROJECT_ROOT);
  for (const part of parts) {
    if (part === '.') continue;
    current = path.join(current, part);
    const entry = fs.lstatSync(current, { throwIfNoEntry: false });
    if (entry?.isSymbolicLink() || (entry && fs.realpathSync.native(current).toLowerCase() !== current.toLowerCase())) {
      throw new Error(`恢复目标包含链接或路径别名：${rel}`);
    }
  }
  return current;
}
function docFile(key) { return path.join(DATA_DIR, String(key).replace(/[^a-zA-Z0-9_.-]/g, '_') + '.json'); }

function state() {
  const s = readJson(AUDIT_FILE, null);
  if (!s || !Array.isArray(s.events)) {
    console.error(`未找到审计链：${AUDIT_FILE}\n请先启动一次工作台，让它完成模块宇宙初始化。`);
    process.exit(2);
  }
  return s;
}
function snapshot(changeId) {
  const snap = readJson(path.join(STATE_DIR, 'universe_snap_' + String(changeId).replace(/[^a-zA-Z0-9_.-]/g, '_') + '.json'), null);
  if (!snap || !Array.isArray(snap.ops)) throw new Error(`快照缺失：${changeId}`);
  return snap;
}
function restoreOp(op) {
  const before = op.before;
  if (op.type === 'doc') {
    const file = docFile(op.key);
    if (before === null || before === undefined) { try { fs.unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; } }
    else writeJson(file, before);
  } else if (op.type === 'file') {
    const file = safeAbs(op.rel);
    if (before === null || before === undefined) { try { fs.unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; } }
    else { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, String(before), 'utf8'); }
  } else throw new Error(`未知变更类型：${op.type}`);
}
function appendUndo(s, targetChangeId, restored, reason) {
  const seq = s.seq + 1;
  const core = {
    seq, kind: 'undo', at: Date.now(), actor: 'cli', userId: 'local-user',
    workspaceId: 'default', tool: 'rollback-cli', reason,
    targets: [], status: 'applied', targetChangeId, restored,
  };
  const coreJson = JSON.stringify(core);
  const prev = s.head;
  s.events.push(Object.assign({}, core, { prevHash: prev, hash: fnv(prev + '|' + coreJson), core: coreJson }));
  s.seq = seq;
  s.head = s.events[s.events.length - 1].hash;
  writeJson(AUDIT_FILE, s);
}
function undoOne(changeId, reason) {
  const s = state();
  const ev = s.events.find((e) => e.kind === 'change' && e.changeId === changeId);
  if (!ev) throw new Error(`找不到变更：${changeId}`);
  if (s.events.some((e) => e.kind === 'undo' && e.targetChangeId === changeId)) return { skipped: true, changeId };
  const snap = snapshot(changeId);
  const targets = snap.ops.map((op) => ({ type: op.type, target: op.type === 'doc' ? op.key : op.rel, action: op.after == null ? 'delete' : 'write' }));
  if (snap.changeId !== changeId || snap.seq !== ev.seq || JSON.stringify(targets) !== JSON.stringify(ev.targets)) {
    throw new Error(`快照与审计事件不匹配：${changeId}`);
  }
  const recordedDigest = JSON.parse(ev.core).snapshotDigest;
  if (recordedDigest || ev.snapshotDigest) {
    const text = JSON.stringify(snap);
    const digest = recordedDigest?.startsWith('fnv:') ? `fnv:${fnv(text)}` : `sha256:${createHash('sha256').update(text).digest('hex')}`;
    if (digest !== recordedDigest || digest !== ev.snapshotDigest) throw new Error(`快照内容校验失败：${changeId}`);
  }
  for (let i = snap.ops.length - 1; i >= 0; i--) restoreOp(snap.ops[i]);
  appendUndo(state(), changeId, snap.ops.length, reason);   // 重新读，避免覆盖并发写入
  return { undone: true, changeId, restored: snap.ops.length };
}
function changes(s) {
  const undone = new Set(s.events.filter((e) => e.kind === 'undo').map((e) => e.targetChangeId));
  return s.events.filter((e) => e.kind === 'change' && !undone.has(e.changeId));
}
function verify() {
  const s = state();
  let head = GENESIS;
  for (const e of s.events) {
    if (e.prevHash !== head || fnv(head + '|' + e.core) !== e.hash) {
      console.error(`✗ 审计链在第 ${e.seq} 步断裂（可能被篡改）`);
      process.exitCode = 1;
      return;
    }
    head = e.hash;
  }
  console.log(`✓ 审计链完整：${s.events.length} 条事件，链头 ${head}`);
}

function main() {
  const [cmd, arg, extra] = process.argv.slice(2);
  if (!cmd || cmd === 'list') {
    const limit = Number(extra || arg || 30) || 30;
    const s = state();
    const rows = s.events.slice(-limit).reverse();
    console.log(`审计链 ${s.events.length} 条事件 · 链头 ${s.head} · 稳定点 ${s.stables.length} 个`);
    for (const e of rows) {
      console.log(`  #${String(e.seq).padStart(3)} ${e.kind.padEnd(7)} ${String(e.tool).padEnd(18)} ${String(e.changeId || e.targetChangeId || e.label || '').padEnd(24)} ${String(e.hash).slice(0, 8)}  ${e.reason || ''}`);
    }
    return;
  }
  if (cmd === 'verify') return verify();
  if (cmd === 'undo') {
    if (!arg) { console.error('用法：node scripts/rollback.js undo <changeId>'); process.exit(2); }
    const r = undoOne(arg, '命令行撤销');
    console.log(r.skipped ? `变更 ${arg} 已被撤销，跳过` : `✓ 已撤销 ${arg}，恢复 ${r.restored} 项`);
    return;
  }
  if (cmd === 'steps' || cmd === 'to' || cmd === 'stable') {
    const s = state();
    let targets;
    if (cmd === 'stable') {
      const st = s.stables.slice().sort((a, b) => a.seq - b.seq);
      if (!st.length) { console.error('还没有稳定点'); process.exit(2); }
      targets = changes(s).filter((e) => e.seq > st[st.length - 1].seq);
      console.log(`回到稳定点 #${st[st.length - 1].seq}（${st[st.length - 1].label}）`);
    } else if (cmd === 'to') {
      const seq = Number(arg);
      if (!Number.isFinite(seq)) { console.error('用法：node scripts/rollback.js to <seq>'); process.exit(2); }
      targets = changes(s).filter((e) => e.seq > seq);
    } else {
      const n = Math.max(1, Number(arg) || 1);
      targets = changes(s).slice(-n);
    }
    targets.sort((a, b) => b.seq - a.seq);   // LIFO
    for (const e of targets) {
      const r = undoOne(e.changeId, `命令行批量回滚（${cmd}）`);
      console.log(`  ✓ #${e.seq} ${e.changeId} ${r.skipped ? '(已撤销)' : `恢复 ${r.restored} 项`}`);
    }
    console.log(`完成：共处理 ${targets.length} 条变更。`);
    return;
  }
  console.error(`未知命令：${cmd}\n可用：list / verify / undo / steps / stable / to`);
  process.exit(2);
}

try { main(); }
catch (err) { console.error(`✗ ${err.message}`); process.exit(1); }
