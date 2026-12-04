'use strict';

// Adapts DeepSeek Harness dsh-v0.2.2-rc.4 system-prompt's ordered runtime context:
// stable instructions go first, and a runtime snapshot travels with its user turn.
// The MIT notice for DeepSeek Harness is included in deepseek-compaction.js.
;(function (root) {
  const W = (root.WBCore ||= {});
  const runtimeGuidance = '「工作台提供的本轮时间」是所在用户消息的时间快照。理解相对日期和当前时间时，以最新用户消息的快照为准，历史时间仅用于理解当时语境。';

  function withRuntime(content, runtime) {
    if (typeof runtime !== 'string' || !runtime.trim() || runtime.length > 512) return content;
    return '【工作台提供的本轮时间】\n' + runtime + '\n【用户消息】\n' + content;
  }

  function replay(row, runtime) {
    return row.role === 'user' && runtime ? { ...row, content: withRuntime(row.content, runtime) } : row;
  }

  function localClock(now) {
    if (!Number.isSafeInteger(now) || now <= 0) return '';
    const d = new Date(now);
    if (!Number.isFinite(d.getTime())) return '';
    const pad = n => String(n).padStart(2, '0');
    const offset = -d.getTimezoneOffset();
    const tz = 'UTC' + (offset < 0 ? '-' : '+') + pad(Math.floor(Math.abs(offset) / 60)) + ':' + pad(Math.abs(offset) % 60);
    const localNow = d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+' '+pad(d.getHours())+':'+pad(d.getMinutes());
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    const today = midnight.getTime();
    midnight.setDate(midnight.getDate() + 1);
    const tomorrow = midnight.getTime();
    midnight.setDate(midnight.getDate() + 1);
    return `本机当前时间：${localNow}（${tz}）。今天 00:00 = ${today}；明天 00:00 = ${tomorrow}；后天 00:00 = ${midnight.getTime()}。`;
  }

  W.PromptContext = Object.freeze({ runtimeGuidance, withRuntime, replay, localClock });
})(globalThis);
