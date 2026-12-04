'use strict';

// Browser adaptation of the MIT-licensed DeepSeek Harness StatsPills.
// The copyright and license are included in core/modules/agent-metrics.js.
;(function (root) {
  const UI = root.UI;
  const M = root.WBCore.AgentMetrics;
  const full = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
  const decimal = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
  const tokens = (value, exact = false) => Number.isFinite(value) ? (exact ? full : compact).format(value) : '—';
  const speedText = (value, estimated) => value > 0 ? (estimated ? '约 ' : '') + decimal.format(value) + ' tok/s' : '— tok/s';
  const percent = ratio => Number.isFinite(ratio) ? decimal.format(ratio * 100) + '%' : '—';
  const countText = (turns, steps) => turns + ' 轮 ' + steps + ' 步';

  function duration(ms) {
    if (!Number.isFinite(ms)) return '—';
    if (ms < 1000) return Math.round(ms) + ' ms';
    if (ms < 60000) return decimal.format(ms / 1000) + ' 秒';
    const seconds = Math.round(ms / 1000);
    return Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒';
  }

  function row(label, value, swatch = '') {
    return `<div><dt>${swatch ? '<i class="chat-stat-swatch ' + swatch + '"></i>' : ''}${label}</dt><dd>${UI.esc(value)}</dd></div>`;
  }

  function setup(host) {
    const panel = host.querySelector('.chat-stat-panel');
    const title = panel.querySelector('#chatStatTitle');
    const topValue = panel.querySelector('[data-stat-value]');
    const content = panel.querySelector('[data-stat-content]');
    const actions = panel.querySelector('.chat-stat-actions');
    const buttons = Object.fromEntries([...host.querySelectorAll('[data-chat-stat]')].map(el => [el.dataset.chatStat, el]));
    let state, openKey, events;

    function close(restoreFocus = false) {
      if (!openKey) return;
      const trigger = buttons[openKey];
      trigger.setAttribute('aria-expanded', 'false');
      panel.hidden = true;
      events?.abort();
      openKey = null;
      if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
    }

    function position() {
      if (!openKey) return;
      if (!host.isConnected) { close(); return; }
      const bar = host.getBoundingClientRect();
      const trigger = buttons[openKey].getBoundingClientRect();
      panel.style.setProperty('--stat-left', Math.max(0, Math.min(bar.width - panel.offsetWidth, trigger.left - bar.left)) + 'px');
      panel.style.setProperty('--stat-height', Math.max(96, bar.top - (root.visualViewport?.offsetTop || 0) - 62) + 'px');
    }

    function updatePanel() {
      if (!openKey || !state) return;
      const { totals, turns, reading, hit, ratio } = state;
      const contextValue = Number.isFinite(reading.contextTokens)
        ? '≈ ' + tokens(reading.contextTokens) + ' / ' + tokens(reading.contextLimit) : '—';
      let fields;
      if (openKey === 'activity') {
        title.textContent = '会话统计';
        topValue.textContent = countText(turns, totals.calls);
        const velocity = totals.generationMs ? totals.completionTokens * 1000 / totals.generationMs : null;
        fields = row('模型用时', duration(totals.modelMs || null)) + row('工具调用用时', duration(totals.calls ? totals.toolMs : null))
          + row('平均首 Token（TTFT）', duration(totals.ttftSamples ? totals.ttftMs / totals.ttftSamples : null))
          + row('平均输出速度（TPS）', speedText(velocity, totals.speedEstimated));
      } else if (openKey === 'usage') {
        title.textContent = 'Token 用量';
        topValue.textContent = (totals.estimated ? '≈ ' : '') + (totals.calls ? tokens(totals.totalTokens, true) + ' tok' : '—');
        fields = row('缓存命中', percent(hit?.rate))
          + (hit ? row('未缓存输入', tokens(hit.uncached, true) + ' tok') + row('缓存读取', tokens(totals.cacheReadTokens, true) + ' tok')
            + (totals.cacheWriteTokens ? row('缓存写入', tokens(totals.cacheWriteTokens, true) + ' tok') : '')
            : row('输入', totals.calls ? tokens(totals.promptTokens, true) + ' tok' : '—'))
          + row('输出', totals.calls ? tokens(totals.completionTokens, true) + ' tok' : '—');
      } else {
        title.textContent = '上下文已用' + (ratio === null ? '' : ' ' + percent(ratio));
        topValue.textContent = contextValue;
        const parts = reading.contextBreakdown;
        const breakdown = [['系统提示词', 'system'], ['工具定义', 'tools'], ['对话消息', 'messages']];
        fields = parts ? breakdown.map(([label, key]) => row(label, '≈ ' + tokens(parts[key]), 'is-' + key)).join('') : '';
        const bar = parts && reading.contextLimit > 0
          ? breakdown.map(([, key]) => `<i class="is-${key}" style="width:${Math.max(0, Math.min(100, parts[key] / reading.contextLimit * 100))}%"></i>`).join('')
          : '<i class="is-messages" style="width:' + Math.max(0, Math.min(100, ratio * 100)) + '%"></i>';
        content.innerHTML = `<div class="chat-context-bar" aria-hidden="true">${bar}</div><dl>${fields}</dl>`
          + (reading.compaction ? '<p class="chat-stat-note">已压缩 ' + tokens(reading.compaction.before) + ' → ' + tokens(reading.compaction.after) + ' tok</p>' : '');
      }
      if (openKey !== 'context') {
        const lastHit = openKey === 'usage' ? M.cacheDetails(M.add(M.meter(), reading)) : null;
        const lastTurn = openKey === 'usage' && Number.isFinite(reading.promptTokens)
          ? '<p class="chat-stat-note">本轮输入 ' + tokens(reading.promptTokens, true) + ' / 输出 ' + tokens(reading.completionTokens, true) + ' tok'
            + (lastHit?.rate != null ? ' · 缓存命中 ' + percent(lastHit.rate) : '') + '</p>' : '';
        content.innerHTML = '<dl>' + fields + '</dl>' + lastTurn + '<p class="chat-stat-note">自本次打开工作台累计</p>';
      }
      actions.hidden = openKey !== 'context';
      position();
    }

    host.addEventListener('click', event => {
      const name = event.target.closest('[data-chat-stat]')?.dataset.chatStat;
      if (!Object.hasOwn(buttons, name)) return;
      if (openKey === name) { close(); return; }
      close();
      openKey = name;
      buttons[name].setAttribute('aria-expanded', 'true');
      panel.hidden = false;
      updatePanel();
      if (event.detail === 0) panel.focus({ preventScroll: true });
      events = new AbortController();
      const options = { signal: events.signal };
      document.addEventListener('pointerdown', e => { if (!panel.contains(e.target) && !e.target.closest?.('[data-chat-stat]')) close(); }, options);
      document.addEventListener('keydown', e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
      }, { ...options, capture: true });
      root.addEventListener('resize', position, options);
      root.visualViewport?.addEventListener('resize', position, options);
    });

    return {
      close,
      paint(records, reading, pending) {
        const totals = [...records.values()].reduce(M.add, M.meter());
        if (pending && reading?.calls) M.add(totals, reading);
        const turns = records.size + (pending && reading?.calls ? 1 : 0);
        const hit = M.cacheDetails(totals);
        const ratio = reading?.contextLimit > 0 && Number.isFinite(reading.contextTokens) ? reading.contextTokens / reading.contextLimit : null;
        state = { totals, turns, reading: reading || {}, hit, ratio };
        const velocity = reading?.tokensPerSecond || (totals.generationMs ? totals.completionTokens * 1000 / totals.generationMs : null);
        const readings = [
          countText(turns, totals.calls) + ' · ' + speedText(velocity, reading?.tokensPerSecond ? reading.speedEstimated : totals.speedEstimated),
          (totals.calls ? (totals.estimated ? '≈ ' : '') + tokens(totals.totalTokens) + ' tok' : 'Token 用量') + (hit?.rate != null ? ' · 缓存命中 ' + percent(hit.rate) : ''),
          ratio === null ? '上下文 ' + (Number.isFinite(reading?.contextTokens) ? '≈ ' + tokens(reading.contextTokens) : '—') : percent(ratio),
        ];
        Object.values(buttons).forEach((button, i) => {
          button.querySelector('span:last-child').textContent = readings[i];
          button.title = readings[i];
        });
        buttons.context.style.setProperty('--context-fill', Math.max(0, Math.min(1, ratio || 0)) * 100 + '%');
        updatePanel();
      },
    };
  }

  function markup() {
    const pill = (name, label, icon) => `<button type="button" class="chat-stat-pill" data-chat-stat="${name}" aria-label="${label}" aria-expanded="false" aria-controls="chatStatPanel">${icon}<span></span></button>`;
    return `<div id="chatMetrics" class="chat-stat-strip">
      ${pill('activity', '会话统计', UI.icon('clock', 14))}
      ${pill('usage', 'Token 用量', UI.icon('chart', 14))}
      ${pill('context', '上下文占用', '<i class="chat-context-ring" aria-hidden="true"></i>')}
    </div>
    <section id="chatStatPanel" class="chat-stat-panel" role="dialog" aria-labelledby="chatStatTitle" tabindex="-1" hidden>
      <header><strong id="chatStatTitle"></strong><b data-stat-value></b></header>
      <div data-stat-content></div>
      <div class="chat-stat-actions" hidden><button type="button" class="btn btn-outline" id="chatCompact">立即压缩</button></div>
    </section>`;
  }

  root.AgentStatistics = { markup, setup };
})(globalThis);
