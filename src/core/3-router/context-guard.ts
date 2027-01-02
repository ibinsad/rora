// #18 Context Cliff Guard: pre-dispatch token estimate (cl100k_base reference encoding).
// The tokenizer is loaded on first use only, so an unconfigured gateway pays nothing.
let encoder: Promise<typeof import("gpt-tokenizer/encoding/cl100k_base")> | undefined;

export async function estimateTokens(messages: { role: string; content?: unknown }[], tools?: unknown[]): Promise<number> {
  const { countTokens } = await (encoder ??= import("gpt-tokenizer/encoding/cl100k_base"));
  const count = (text: string) => countTokens(text, { allowedSpecial: "all" });
  let total = tools?.length ? count(JSON.stringify(tools)) : 0;
  for (const { content } of messages) {
    // Per-message framing; non-text parts (images, audio) are not estimated.
    total += 4;
    if (typeof content === "string") total += count(content);
    else if (Array.isArray(content)) for (const part of content) if (typeof part?.text === "string") total += count(part.text);
  }
  return total;
}
