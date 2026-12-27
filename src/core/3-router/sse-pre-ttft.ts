// Buffer the prefix without re-encoding it. A stream is committed only at a complete event.
export async function readSsePrefix(reader: import("node:stream/web").ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal) {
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
      chunks.push(value);
      bytes += value.byteLength;
      pending += decoder.decode(value, { stream: true });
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
        if (event.type !== 'ping') return chunks;
      }
      if (bytes >= 65536) throw new Error('pre_ttft_limit');
    }
  } finally { signal.removeEventListener('abort', stop); }
}
