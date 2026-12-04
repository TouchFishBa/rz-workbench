'use strict';
/* ============================================================
 * LogLevel · 日志级别判定（纯函数，Node / 浏览器 / Demo 共用）
 *
 * 为什么不能按 stdout / stderr 判级别：
 * llama.cpp、Vite、uvicorn、Python logging、npm 等大量程序默认把普通 INFO 日志
 * 写到标准错误流。若把每个 stderr 行都标成 ERR，正常的 print_timing / 请求日志
 * 会整片变红，真正的报错反而被淹没。这里按「内容」识别级别，stream 只作为来源信息。
 * 渲染层 renderer/log-level.js 只是本模块的别名 shim，真相源在这里。
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});

  // 形如 `12:01:03 INFO ...`、`[WARN] ...`、`npm ERR! ...`、`I slot ...` 的显式级别
  const EXPLICIT = /(?:^|[\s\[|:(])(TRACE|DEBUG|INFO|NOTICE|WARNING|WARN|ERROR|FATAL|CRITICAL|ERR)(?=[\s\]|:.|!]|$)/i;
  // 「0 errors」「no failures」这类统计行不是报错
  const BENIGN = /\b(?:0|zero|no|without)\s+(?:any\s+)?(?:errors?|failures?|failed|warnings?|exceptions?)\b|\b(?:errors?|failures?|warnings?)\s*[:=]\s*0\b|没有错误|无异常/i;
  const ERROR = new RegExp([
    '\\b(?:FATAL|PANIC|CRITICAL|ABORT(?:ED)?|EXCEPTION|TRACEBACK|UNCAUGHT|ERRNO)\\b',
    '\\b(?:FAILED|FAILURE|FAIL)\\b',
    '\\b(?:NOT\\s+FOUND|NO\\s+SUCH\\s+FILE|CANNOT|CAN\'T|COULD\\s+NOT|UNABLE\\s+TO|ACCESS\\s+DENIED|PERMISSION\\s+DENIED|CONNECTION\\s+REFUSED|COMMAND\\s+NOT\\s+FOUND)\\b',
    '\\b(?:ENOENT|EACCES|EADDRINUSE|ECONNREFUSED|MODULE_NOT_FOUND|INVALID)\\b',
    '\\b[A-Za-z_$][\\w$]*(?:Error|Exception)\\b',
    '错误|异常|失败|无法|找不到|不是内部或外部命令|拒绝访问|不存在',
  ].join('|'), 'i');
  const WARN = /\b(?:DEPRECATED|DEPRECATION|CAUTION|RETRYING|TIMED?\s*OUT)\b|警告|已弃用|不推荐|重试/i;
  const STACK_LINE = /^\s+File\s+".+",\s+line\s+\d+/;

  const TAGS = { error: 'ERR', warn: 'WRN', info: 'OUT', sys: 'SYS' };
  const LEVELS = new Set(['error', 'warn', 'info', 'sys']);

  /**
   * @param {{stream?:string,text?:string,level?:string}} line 日志行
   * @param {string} [prevLevel] 上一行的级别，用于把 Python traceback 的缩进续行一并标红
   * @returns {'error'|'warn'|'info'|'sys'}
   */
  function levelOf(line, prevLevel) {
    if (!line) return 'info';
    if (LEVELS.has(line.level)) return line.level; // 后端可显式标注，或已由 decorate 计算过
    const text = String(line.text == null ? '' : line.text);
    const isSystem = line.stream === 'system';

    const token = text.match(EXPLICIT);
    if (token) {
      const t = token[1].toUpperCase();
      if (t === 'ERROR' || t === 'FATAL' || t === 'CRITICAL' || t === 'ERR') return 'error';
      if (t === 'WARN' || t === 'WARNING') return 'warn';
      return 'info';
    }
    if (BENIGN.test(text)) return isSystem ? 'sys' : 'info';
    if (ERROR.test(text) || /^\s*⚠/.test(text)) return 'error';
    if (STACK_LINE.test(text)) return 'error';
    // 上一条是错误且本行是缩进续行：属于同一段堆栈/traceback
    if (prevLevel === 'error' && /^\s{2,}\S/.test(text)) return 'error';
    if (WARN.test(text)) return 'warn';
    return isSystem ? 'sys' : 'info';
  }

  /** 按上下文顺序为整批日志回填 level（会复用已标注的级别，方便增量追加） */
  function decorate(list) {
    let prev = null;
    for (const line of list || []) {
      // 已标注过的行不重算，避免历史行因上下文不同而变色
      const level = LEVELS.has(line.level) ? line.level : levelOf(line, prev);
      line.level = level;
      prev = level;
    }
    return list;
  }

  NS.LogLevel = { levelOf, decorate, TAGS, patterns: { EXPLICIT, BENIGN, ERROR, WARN, STACK_LINE } };
  if (typeof module === 'object' && module.exports) module.exports = NS.LogLevel;
})(typeof globalThis !== 'undefined' ? globalThis : this);