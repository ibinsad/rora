export function hasUsefulSseDelta(event: unknown): boolean {
  if (!event || typeof event !== 'object' || !('choices' in event) || !Array.isArray(event.choices)) return false;
  return event.choices.some(choice => {
    const delta = choice?.delta;
    return delta && (['content', 'reasoning', 'reasoning_content'].some(key =>
      typeof delta[key] === 'string' && delta[key].length > 0) ||
      (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) ||
      (delta.function_call && (delta.function_call.name || delta.function_call.arguments)));
  });
}

// Buffer the prefix without re-encoding it. A stream is committed only at a complete event.
export async function readSsePrefix(reader: import("node:stream/web").ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal, maxPreTtftBytes = 64 * 1024, usefulOnly = false, onUseful?: () => void) {
  maxPreTtftBytes = Math.min(maxPreTtftBytes, 65536);
  const chunks: Uint8Array[] = [];
  const decoder = new TextDecoder();
  let pending = '', bytes = 0;
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  const stop = () => rejectAbort(signal.reason);
  signal.throwIfAborted();
  signal.addEventListener('abort', stop, { once: true });
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      signal.throwIfAborted();
      if (done) throw new Error('pre_ttft_eof');
      if (!value.byteLength) continue;
      // A transport chunk can contain both the first event and later tokens.
      const remaining = Math.max(0, maxPreTtftBytes - bytes);
      const part = value.subarray(0, remaining);
      bytes += part.byteLength;
      pending += decoder.decode(part, { stream: true });
      let match: RegExpExecArray | null;
      while ((match = /\r?\n\r?\n/.exec(pending))) {
        const lines = pending.slice(0, match.index).split(/\r?\n/);
        pending = pending.slice(match.index + match[0].length);
        if (lines.some(x => /^event:\s*error\s*$/.test(x))) throw new Error('pre_ttft_error');
        const data = lines.filter(x => x.startsWith('data:')).map(x => x.slice(5).trimStart()).join('\n').trim();
        if (!data) continue;
        if (data === '[DONE]') throw new Error('pre_ttft_eof');
        let event;
        try { event = JSON.parse(data); } catch { throw new Error('pre_ttft_invalid'); }
        if (!event || typeof event !== 'object' || event.error || event.type === 'error') throw new Error('pre_ttft_error');
        const useful = hasUsefulSseDelta(event);
        if (useful) onUseful?.();
        if (event.type !== 'ping' && (!usefulOnly || useful)) {
          chunks.push(value);
          return chunks;
        }
      }
      if (part.byteLength < value.byteLength) throw new Error('pre_ttft_limit');
      chunks.push(value);
    }
  } finally { signal.removeEventListener('abort', stop); }
}
