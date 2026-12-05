import assert from 'node:assert/strict';
import test from 'node:test';
import { boundDesignOutput } from './design-review.mjs';
import { ownerWorkHandler } from './world-work.mjs';
import { reviewOwnerRequest } from './world-work-review.mjs';

const sonnet = 'anthropic/claude-sonnet-5.5';

test('BUG635 small-budget Sonnet reasoning preserves total output and tool-selection controls', () => {
  for (const maxOutputTokens of [512, 2048, 4096]) {
    for (const toolChoice of [undefined, 'auto', 'none']) {
      const request = {
        body: {
          model: sonnet,
          max_tokens: maxOutputTokens,
          ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }),
          tools: [{ type: 'function', function: { name: 'finish' } }],
        },
      };
      const original = structuredClone(request);
      boundDesignOutput(request, { type: 'openrouter', model: sonnet }, maxOutputTokens);
      assert.deepEqual(request, {
        ...original,
        body: { ...original.body, reasoning: { effort: 'low' } },
      });
    }
  }
});

test('BUG635 other providers, model identities and large budgets retain their prior policy', () => {
  for (const [type, model, limit] of [
    ['anthropic', 'claude-sonnet-5-5', 2048],
    ['openai-compatible', sonnet, 2048],
    ['openrouter', 'anthropic/claude-sonnet-5.50', 2048],
    ['openrouter', 'anthropic/claude-sonnet-5.5-custom', 2048],
    ['openrouter', 'anthropic/claude-sonnet-4.5', 2048],
    ['openrouter', 'anthropic/claude-opus-5.5', 2048],
    ['openrouter', 'openrouter/auto', 2048],
    ['openrouter', sonnet, 4097],
  ]) {
    const request = { body: { max_tokens: limit, tool_choice: 'auto' } };
    const original = structuredClone(request);
    boundDesignOutput(request, { type, model }, limit);
    assert.deepEqual(request, original);
  }
  for (const model of ['openai/gpt-oss-20b', 'openai/gpt-oss-120b:nitro']) {
    const request = { body: { max_tokens: 2048, tool_choice: 'auto' } };
    boundDesignOutput(request, { type: 'openrouter', model }, 2048);
    assert.deepEqual(request.body, {
      max_tokens: 2048,
      tool_choice: 'required',
      reasoning: { effort: 'low' },
    });
  }
});

test('BUG635 actual owner planner uses its selected role and one unchanged bounded request', async () => {
  const budget = { calls: 0 },
    requests = [],
    submissions = [];
  const config = {
    provider: {
      type: 'openrouter',
      model: 'conversation-fixture',
      baseUrl: 'https://model.invalid',
    },
    models: { planning: sonnet, review: 'separate-reviewer' },
    limits: { maxOutputTokens: 2048, maxModelCalls: 2, turnTimeoutMs: 1000 },
  };
  const original = structuredClone(config);
  const handler = ownerWorkHandler({
    config,
    budget,
    signal: new AbortController().signal,
    log() {},
    tools: {
      async call(name, args) {
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect')
          return {
            job: 'output-budget-fixture',
            step: 0,
            revision: 1,
            chat: true,
            instruction: 'Build a lamp in my preferred color.',
            items: [],
            palette: [],
            area: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
          };
        submissions.push(args);
        return { status: 'blocked', step: 0, revision: 1 };
      },
    },
    async fetchImpl(_url, init) {
      const body = JSON.parse(init.body);
      requests.push(body);
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'question',
                  function: {
                    name: 'blocked',
                    arguments: JSON.stringify({
                      detail: 'Which color should I use?',
                      afterBuild: null,
                    }),
                  },
                },
              ],
            },
          },
        ],
      });
    },
  });
  await handler(true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, sonnet);
  assert.deepEqual(requests[0].reasoning, { effort: 'low' });
  assert.equal(requests[0].tool_choice, undefined);
  assert.equal(requests[0].max_tokens, 2048);
  assert.equal(budget.calls, 1);
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].status, 'blocked');
  assert.deepEqual(config, original);
});

test('BUG635 whole-owner reviewer bounds Sonnet reasoning without changing roles, budgets or tool choice', async () => {
  for (const [type, model, limit, reasoning] of [
    ['openrouter', sonnet, 2048, 'low'],
    ['openrouter', sonnet, 4096, 'medium'],
    ['openrouter', sonnet, 4097, undefined],
    ['openrouter', 'anthropic/claude-sonnet-5.5-custom', 2048, undefined],
    ['openrouter', 'anthropic/claude-sonnet-4.5', 2048, undefined],
    ['openrouter', 'openrouter/auto', 2048, undefined],
    ['openai-compatible', sonnet, 2048, undefined],
    ['anthropic', 'claude-sonnet-5-5', 2048, undefined],
    ['openrouter', 'openai/gpt-oss-20b', 2048, 'low'],
    ['openrouter', 'openai/gpt-oss-120b', 8192, 'low'],
    ['openrouter', 'openai/gpt-oss-20b:nitro', 8192, undefined],
  ]) {
    const requests = [],
      budget = { calls: 0 };
    const config = {
      provider: { type, model: 'conversation-fixture', baseUrl: 'https://model.invalid' },
      models: { planning: 'planning-fixture', review: model },
      limits: { maxOutputTokens: limit, maxModelCalls: 1, turnTimeoutMs: 1000 },
    };
    const original = structuredClone(config);
    const controller = new AbortController();
    const options = {
      view: { revision: 1, floor: 0, items: [], area: { minX: 0, minY: 0, maxX: 5, maxY: 5 } },
      request: 'Place a flower.',
      operations: [{ op: 'place', items: [{ emoji: '🌷', x: 2, y: 3 }] }],
      config,
      budget,
      signal: controller.signal,
      fetchImpl: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return Response.json(
          type === 'anthropic'
            ? {
                content: [
                  {
                    type: 'tool_use',
                    id: 'review',
                    name: 'review_owner_request',
                    input: { verdict: 'complete' },
                  },
                ],
                stop_reason: 'tool_use',
              }
            : {
                choices: [
                  {
                    finish_reason: 'tool_calls',
                    message: {
                      role: 'assistant',
                      tool_calls: [
                        {
                          id: 'review',
                          function: {
                            name: 'review_owner_request',
                            arguments: JSON.stringify({ verdict: 'complete' }),
                          },
                        },
                      ],
                    },
                  },
                ],
              },
        );
      },
    };
    await reviewOwnerRequest(options);
    assert.equal(requests.length, 1, model);
    assert.equal(requests[0].model, model);
    assert.equal(requests[0].max_tokens, limit);
    assert.deepEqual(requests[0].reasoning, reasoning ? { effort: reasoning } : undefined);
    assert.deepEqual(
      requests[0].tool_choice,
      type === 'openrouter'
        ? model.startsWith('anthropic/')
          ? 'auto'
          : 'required'
        : type === 'anthropic'
          ? { type: 'auto', disable_parallel_tool_use: true }
          : undefined,
    );
    assert.equal(budget.calls, 1);
    assert.deepEqual(config, original);
    await assert.rejects(reviewOwnerRequest(options), { code: 'invalid_edit' });
    assert.equal(requests.length, 1, 'no request beyond unchanged budget');
  }
});
