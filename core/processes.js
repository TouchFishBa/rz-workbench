'use strict';
/**
 * 本地进程管理与实时日志捕获。
 * - shell:true 让 `npm run dev` / `python main.py` 等复合命令可直接执行
 * - stdout / stderr 按行切分，带时间戳与流类型推送
 * - Windows 下用 taskkill /T 结束整棵进程树
 */
const { spawn, spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');

let seq = 0;

function childEnvironment() {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^WORKBENCH_ENGINEERING_RUNNER_(?:URL|TOKEN)$/i.test(name)) delete env[name];
  }
  return env;
}

class ProcessManager extends EventEmitter {
  constructor({ bufferSize = 2000 } = {}) {
    super();
    this.bufferSize = bufferSize;
    this.running = new Map(); // projectId -> { child, pid, startedAt, intentionalStop }
    this.logs = new Map();    // projectId -> line[]
    this.pending = new Map(); // projectId -> 未闭合的半行
  }

  isRunning(id) { return this.running.has(id); }

  runningIds() { return [...this.running.keys()]; }

  getLogs(id) { return this.logs.get(id) || []; }

  clearLogs(id) {
    this.logs.set(id, []);
    this.pending.delete(id);
    this.emit('logs-cleared', { projectId: id });
  }

  _push(id, stream, text) {
    const line = { id: ++seq, projectId: id, ts: Date.now(), stream, text };
    const buf = this.logs.get(id) || [];
    buf.push(line);
    if (buf.length > this.bufferSize) buf.splice(0, buf.length - this.bufferSize);
    this.logs.set(id, buf);
    this.emit('log', line);
  }

  _consume(id, stream, chunk) {
    const prev = this.pending.get(id) || '';
    const parts = (prev + chunk.toString('utf8')).split(/\r?\n/);
    this.pending.set(id, parts.pop() || '');
    for (const text of parts) this._push(id, stream, text);
  }

  _flush(id) {
    const rest = this.pending.get(id);
    if (rest) this._push(id, 'stdout', rest);
    this.pending.delete(id);
  }

  start(project) {
    if (this.running.has(project.id)) {
      return { ok: true, pid: this.running.get(project.id).pid, already: true };
    }
    this._push(project.id, 'system', `$ ${project.command}`);
    this._push(project.id, 'system', `cwd: ${project.path}`);
    this.emit('state', { projectId: project.id, status: 'starting' });

    let child;
    try {
      child = spawn(project.command, {
        cwd: project.path,
        shell: true,
        windowsHide: true,
        env: { ...childEnvironment(), FORCE_COLOR: '0', NO_COLOR: '1', PYTHONUNBUFFERED: '1' },
      });
    } catch (err) {
      this._push(project.id, 'system', `启动失败：${err.message}`);
      this.emit('state', { projectId: project.id, status: 'failed', error: err.message });
      return { ok: false, error: err.message };
    }

    const entry = { child, pid: child.pid, startedAt: Date.now(), intentionalStop: false };
    this.running.set(project.id, entry);

    child.stdout.on('data', (c) => this._consume(project.id, 'stdout', c));
    child.stderr.on('data', (c) => this._consume(project.id, 'stderr', c));

    child.on('error', (err) => {
      this._push(project.id, 'system', `进程错误：${err.message}`);
      this.emit('state', { projectId: project.id, status: 'failed', error: err.message });
    });

    child.on('spawn', () => {
      this.emit('state', { projectId: project.id, status: 'running' });
    });

    child.on('close', (code, signal) => {
      this._flush(project.id);
      const wasStoppedByUser = this.running.get(project.id)?.intentionalStop;
      this.running.delete(project.id);
      const status = wasStoppedByUser || code === 0 ? 'stopped' : 'failed';
      const summary = `进程已退出（code=${code === null ? 'null' : code}${signal ? `, signal=${signal}` : ''}）`;
      this._push(project.id, 'system', status === 'failed' ? `⚠ ${summary}` : summary);
      this.emit('state', { projectId: project.id, status, exitCode: code, signal, error: status === 'failed' ? summary : '' });
    });

    return { ok: true, pid: child.pid };
  }

  stop(id) {
    const entry = this.running.get(id);
    if (!entry) return { ok: false, error: '进程未在运行' };
    entry.intentionalStop = true;
    this._push(id, 'system', '收到停止指令，正在结束进程…');
    try {
      if (process.platform === 'win32' && entry.pid) {
        // shell:true 时 child.kill() 只结束 cmd.exe，必须连子进程树一起结束
        const killer = spawn('taskkill', ['/pid', String(entry.pid), '/t', '/f'], { windowsHide: true, env: childEnvironment() });
        killer.on('error', () => { try { entry.child.kill(); } catch { /* noop */ } });
      } else {
        entry.child.kill('SIGTERM');
        setTimeout(() => { if (this.running.has(id)) entry.child.kill('SIGKILL'); }, 3000).unref?.();
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * 等待所有运行中的子进程真正退出（监听 close），而不是只把 taskkill 发出去就返回。
   * 应用退出时若不等这一步，主进程先退出会把 taskkill 一起带走，项目与终端窗口就会残留。
   */
  drain(timeoutMs = 4000) {
    const entries = [...this.running.values()];
    if (!entries.length) return Promise.resolve({ stopped: 0, remaining: 0 });
    return Promise.all(entries.map((entry) => new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        entry.child.removeListener('close', finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      entry.child.once('close', finish);
    }))).then(() => ({ stopped: entries.length, remaining: this.running.size }));
  }

  /** 同步兜底：Node 即将退出、来不及走异步流程时，再同步杀一次整棵进程树 */
  killAllSync() {
    for (const entry of this.running.values()) {
      try {
        if (process.platform === 'win32' && entry.pid) {
          spawnSync('taskkill', ['/pid', String(entry.pid), '/t', '/f'], { windowsHide: true, timeout: 1500, stdio: 'ignore', env: childEnvironment() });
        } else {
          entry.child.kill('SIGKILL');
        }
      } catch { /* 退出兜底不允许抛错 */ }
    }
  }

  /** 返回等待 Promise：调用方（应用退出流程）必须 await，确保进程树清理完成 */
  stopAll() {
    const ids = this.runningIds();
    for (const id of ids) this.stop(id);
    return this.drain();
  }
}

module.exports = { ProcessManager };
