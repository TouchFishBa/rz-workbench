export type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
export type ModelMessage = { role: string; content: unknown; tool_calls?: ToolCall[]; tool_call_id?: string };
export type AgentProgress = (phase: string, data?: Record<string, unknown>) => void;

export function estimateTokens(value: unknown) {
  if (value == null || value === '') return 0;
  let images = 0;
  const text = typeof value === 'string' ? value : JSON.stringify(value, (_key, item) => {
    if (typeof item !== 'string' || !item.startsWith('data:image/')) return item;
    images++;
    return '[图像]';
  });
  const wide = (text.match(/[^\x00-\x7F]/gu) || []).length;
  return Math.ceil((text.length - wide) / 4 + wide + images * 1024);
}

export async function readProviderStream(response: Response, secret: string, publish: AgentProgress) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const calls: ToolCall[] = [];
  let content = '', pending = '', usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
  let firstTokenAt: number | null = null;
  let buffer = '', finished = false, thinking = false, inToolRound = false, first = 0, last = 0, lastReport = 0;
  const sendText = (flush = false) => {
    // Hold the suffix that could complete a credential split between chunks.
    pending = pending.replaceAll(secret, '[已隐藏]');
    let keep = flush ? 0 : Math.min(pending.length, secret.length - 1);
    while (keep && !secret.startsWith(pending.slice(-keep))) keep--;
    const text = pending.slice(0, pending.length - keep);
    pending = keep ? pending.slice(-keep) : '';
    if (text && !inToolRound) publish('delta', { text });
  };
  const feed = (line: string) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') { finished = true; return; }
    const event = JSON.parse(data);
    if (event.error) throw Error('Provider stream interrupted');
    usage = event.usage ?? usage;
    const choice = event.choices?.[0];
    finished ||= Boolean(choice?.finish_reason);
    const delta = choice?.delta;
    if (!delta) return;
    if (delta.content || delta.reasoning_content || delta.tool_calls?.length) firstTokenAt ??= Date.now();
    if (delta.reasoning_content && !thinking) { thinking = true; publish('reasoning'); }
    for (const call of delta.tool_calls ?? []) {
      const i = call.index ?? 0;
      if (!Number.isInteger(i) || i < 0 || i >= 8) throw Error('Invalid tool call index');
      if (!inToolRound) { inToolRound = true; publish('reset'); }
      const current = calls[i] ??= { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (call.id) current.id = call.id;
      if (call.function?.name && !current.function.name) current.function.name = call.function.name;
      if (call.function?.arguments) current.function.arguments += call.function.arguments;
    }
    if (typeof delta.content === 'string' && delta.content) {
      first ||= Date.now();
      last = Date.now();
      content += delta.content;
      pending += delta.content;
      sendText();
      if (!inToolRound && last - lastReport >= 200) {
        lastReport = last;
        publish('output', { completionTokens: estimateTokens(content), elapsedMs: last - first });
      }
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) feed(line.trimEnd());
      if (done) { feed(buffer.trimEnd()); break; }
    }
    if (!finished) throw Error('Incomplete provider stream');
    sendText(true);
    return { message: { role: 'assistant', content, tool_calls: calls.filter(Boolean) }, usage, generationMs: last - first, firstTokenAt };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
