import test from 'node:test';
import assert from 'node:assert/strict';
import { readModelUsage, readDecisionUsage, sanitizeModelUsage } from './model-usage.mjs';

test('decision usage follows its endpoint fields and never treats unknown native schemas as charged dollars', () => {
  assert.deepEqual(
    readDecisionUsage('openrouter', {
      usage: {
        input_tokens: 20,
        output_tokens: 0,
        cost: 0,
        prompt_tokens: 999,
        private: 'SECRET',
      },
    }),
    { inputTokens: 20, outputTokens: 0, costUsd: 0, inputTokenScope: 'total' },
  );
  assert.deepEqual(
    readDecisionUsage('openai-compatible', { usage: { prompt_tokens: 20, cost: 100 } }),
    { inputTokens: 20, inputTokenScope: 'total' },
  );
  for (const provider of ['typesafe', 'cloudflare', 'system-one', 'custom'])
    assert.equal(
      readDecisionUsage(provider, { usage: { input_tokens: 20, cost: 0.1 } }),
      undefined,
    );
  for (const usage of [
    undefined,
    {},
    { input_tokens: -1 },
    { cost: '0' },
    { cost: Infinity },
    { input_tokens: Number.MAX_SAFE_INTEGER + 1 },
    { prompt_tokens: 20 },
  ])
    assert.equal(readDecisionUsage('openrouter', { usage }), undefined);
});

test('usage preserves only reported OpenRouter counts and charged USD, including explicit zero', () => {
  assert.deepEqual(
    readModelUsage('openrouter', {
      usage: {
        prompt_tokens: 40,
        completion_tokens: 10,
        total_tokens: 50,
        prompt_tokens_details: { cached_tokens: 12, cache_write_tokens: 5 },
        completion_tokens_details: { reasoning_tokens: 3 },
        cost: 0.012,
        secret: 'private',
      },
    }),
    {
      inputTokens: 40,
      outputTokens: 10,
      totalTokens: 50,
      cachedInputTokens: 12,
      cacheCreationInputTokens: 5,
      reasoningTokens: 3,
      costUsd: 0.012,
      inputTokenScope: 'total',
    },
  );
  assert.deepEqual(readModelUsage('openrouter', { usage: { cost: 0 } }), {
    costUsd: 0,
    inputTokenScope: 'total',
  });
  assert.equal(readModelUsage('openrouter', {}), undefined);
  assert.equal(readModelUsage('openrouter', { usage: {} }), undefined);
});
test('Anthropic native input counts retain their uncached meaning and do not invent totals or cost', () => {
  assert.deepEqual(
    readModelUsage('anthropic', {
      usage: {
        input_tokens: 20,
        output_tokens: 7,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 300,
        cost: 5,
      },
    }),
    {
      inputTokens: 20,
      outputTokens: 7,
      cachedInputTokens: 300,
      cacheCreationInputTokens: 100,
      inputTokenScope: 'uncached',
    },
  );
  assert.deepEqual(
    readModelUsage('lmstudio', { usage: { prompt_tokens: 20, completion_tokens: 7, cost: 5 } }),
    { inputTokens: 20, outputTokens: 7, inputTokenScope: 'total' },
  );
});
for (const provider of ['openai', 'xai']) {
  test(`${provider} Responses usage preserves actual token fields without accepting Chat aliases or inventing cost`, () => {
    assert.deepEqual(
      readModelUsage(provider, {
        usage: {
          input_tokens: 40,
          output_tokens: 10,
          total_tokens: 50,
          input_tokens_details: { cached_tokens: 12, cache_write_tokens: 5 },
          output_tokens_details: { reasoning_tokens: 3 },
          prompt_tokens: 999,
          completion_tokens: 999,
          cost: 99,
        },
      }),
      {
        inputTokens: 40,
        outputTokens: 10,
        totalTokens: 50,
        cachedInputTokens: 12,
        cacheCreationInputTokens: 5,
        reasoningTokens: 3,
        inputTokenScope: 'total',
      },
    );
    assert.deepEqual(readModelUsage(provider, { usage: { input_tokens: 0, output_tokens: 0 } }), {
      inputTokens: 0,
      outputTokens: 0,
      inputTokenScope: 'total',
    });
    for (const usage of [
      null,
      {},
      { prompt_tokens: 20, completion_tokens: 7 },
      { input_tokens: -1, output_tokens: '7' },
      {
        input_tokens_details: { cached_tokens: Infinity },
        output_tokens_details: { reasoning_tokens: 0.5 },
      },
      { input_tokens: Number.MAX_SAFE_INTEGER + 1 },
    ])
      assert.equal(readModelUsage(provider, { usage }), undefined);
  });
}
test('malformed and unrecognized usage never leaks content or turns missing data into zero', () => {
  for (const usage of [
    null,
    [],
    'secret',
    { cost: '0.5' },
    { cost: Infinity },
    { prompt_tokens: -1 },
    { prompt_tokens: 0.5 },
    { total_tokens: Number.MAX_SAFE_INTEGER + 1 },
  ])
    assert.equal(readModelUsage('openrouter', { usage }), undefined);
  assert.deepEqual(
    sanitizeModelUsage({
      inputTokens: 5,
      costUsd: NaN,
      prompt: 'private',
      apiKey: 'private',
      inputTokenScope: 'private',
    }),
    { inputTokens: 5 },
  );
});

test('request summaries retain failed-call charges and disclose incomplete usage instead of inventing total cost', async () => {
  const { summarizeModelRequests } = await import('./model-usage.mjs');
  const identity = {
    request: 1,
    event: 'conversation_request',
    model: 'planner',
    provider: 'openrouter',
    modelRole: 'planning',
  };
  const events = [
    { ...identity, phase: 'start' },
    {
      ...identity,
      phase: 'failed',
      durationMs: 50,
      usage: { costUsd: 0.01, inputTokens: 100, inputTokenScope: 'total' },
    },
  ];
  const complete = summarizeModelRequests(events);
  assert.equal(complete.costUsd, 0.01);
  assert.equal(complete.byModel[0].durationMsKnownSubtotal, 50);
  const partial = summarizeModelRequests([
    ...events,
    { ...identity, request: 2, phase: 'start' },
    { ...identity, request: 2, phase: 'complete', durationMs: 20 },
    { event: 'decision_request', phase: 'complete', usage: { costUsd: 99 } },
  ]);
  assert.equal(partial.costUsdKnownSubtotal, 0.01);
  assert.equal(partial.costUsd, null);
  assert.equal(partial.costReportedCalls, 1);
  assert.equal(partial.requestsFinished, 2);
  assert.deepEqual(partial.byModel[0].tokens.inputTokens, { knownSubtotal: 100, reportedCalls: 1 });
  assert.equal(summarizeModelRequests([]).costUsd, null);
  assert.equal(
    summarizeModelRequests([{ ...identity, phase: 'complete', usage: { costUsd: 0 } }]).costUsd,
    null,
    'missing start evidence is incomplete coverage',
  );
});

test('shared request IDs deduplicate provider completion and later plan-validation failure', async () => {
  const { summarizeModelRequests } = await import('./model-usage.mjs');
  const event = {
    event: 'world_work_plan',
    request: 4,
    model: 'planner',
    modelRole: 'planning',
    provider: 'openrouter',
  };
  const result = summarizeModelRequests([
    { ...event, phase: 'start' },
    { ...event, phase: 'complete', durationMs: 40, usage: { costUsd: 0.1, outputTokens: 20 } },
    { ...event, phase: 'failed', durationMs: 80, usage: { costUsd: 0.1, outputTokens: 20 } },
  ]);
  assert.equal(result.requestsStarted, 1);
  assert.equal(result.requestsFinished, 1);
  assert.equal(result.costReportedCalls, 1);
  assert.equal(result.costUsd, 0.1);
  assert.equal(result.byModel[0].durationMsKnownSubtotal, 40);
  assert.equal(result.byModel[0].tokens.outputTokens.knownSubtotal, 20);
});

test('aggregation overflow is explicit and cannot produce a claimed full cost or rounded token total', async () => {
  const { summarizeModelRequests } = await import('./model-usage.mjs');
  const events = [1, 2].flatMap(request => [
    { event: 'conversation_request', request, phase: 'start' },
    {
      event: 'conversation_request',
      request,
      phase: 'complete',
      usage: { costUsd: 1e308, inputTokens: Number.MAX_SAFE_INTEGER },
    },
  ]);
  const result = summarizeModelRequests(events);
  assert.equal(result.costUsd, null);
  assert.equal(result.costUsdKnownSubtotal, null);
  assert.equal(result.byModel[0].tokens.inputTokens.knownSubtotal, null);
  assert.ok(result.byModel[0].overflow.includes('inputTokens'));
});
