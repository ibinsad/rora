import { expect, test } from 'bun:test';
import { normalizeProviderPayload as normalize } from '../src/core/3-router/param-normalizer';

const original = Object.freeze({ model: 'example', messages: Object.freeze([]), tools: [], tool_choice: 'auto', response_format: { type: 'json_object' }, stream: true, reasoning_effort: 'high', reasoning: Object.freeze({ exclude: true }), temperature: 0.4, top_p: 0.9, max_tokens: 128 });
const principal = { tier: 'T0', providerKind: 'openai', effectiveEffort: 'high' } as const;
test('strict OpenAI and OpenRouter start from the same frozen input', () => {
  const { max_tokens, reasoning, temperature, top_p, ...strict } = original;
  expect(normalize(original, principal).payload).toEqual({ ...strict, max_completion_tokens: 2048 });
  const { reasoning_effort, ...rest } = original;
  expect(normalize(rest, { ...principal, providerKind: 'openrouter' }).payload).toEqual({ ...rest, reasoning: { exclude: true, effort: 'high' }, max_tokens: 2048 });
  expect(normalize(original, { ...principal, providerKind: 'anthropic' }).payload).not.toHaveProperty('reasoning_effort');
});
for (const tier of ['T1','T2','T3'] as const) test(`${tier} strips reasoning and preserves sampling`, () => {
  const { reasoning, reasoning_effort, max_tokens, ...rest } = original;
  const result = normalize({ ...original, max_tokens: undefined, max_completion_tokens: 128 }, { ...principal, tier });
  expect(result.payload).toEqual({ ...rest, max_tokens });
  expect(result.appliedEffort).toBe('none');
});
for (const [effectiveEffort, floor] of [['medium',1024],['high',2048],['xhigh',2048]] as const) test(`explicit budget only: ${effectiveEffort}`, () => {
  const ctx = { ...principal, effectiveEffort };
  expect(normalize({}, ctx).payload).not.toHaveProperty('max_completion_tokens');
  for (const n of [floor-1, floor, floor+1]) {
    const result = normalize({ max_completion_tokens: n }, ctx);
    expect(result.payload.max_completion_tokens).toBe(Math.max(n, floor));
    expect(result.adjustments.some(a => a.includes('floor'))).toBe(n < floor);
  }
});
