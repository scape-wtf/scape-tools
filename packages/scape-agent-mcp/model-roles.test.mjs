import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentConfig } from './runner-config.mjs';
import { createModelPolicy } from './model-policy.mjs';
import { taskTool } from './tasks.mjs';
import * as roles from './model-roles.mjs';

const raw = () => ({
  name: 'Scout',
  provider: { type: 'openrouter', model: 'conversation-model' },
});

test('model roles are optional, strict, and retain the single provider credential boundary', () => {
  assert.equal(parseAgentConfig(raw()).models, undefined);
  const models = { planning: 'planner-model', review: 'review-model' };
  const config = parseAgentConfig({ ...raw(), models });
  assert.deepEqual(config.models, models);
  assert.equal(config.provider.model, 'conversation-model');
  for (const invalid of [
    { planning: '' },
    { review: 'bad\nmodel' },
    { planning: 'x'.repeat(201) },
    { provider: 'anthropic' },
    { review: { model: 'review' } },
    { apiKey: 'secret' },
  ])
    assert.throws(() => parseAgentConfig({ ...raw(), models: invalid }));
  assert.throws(() => parseAgentConfig({ ...raw(), models, policy: './custom.mjs' }));
  assert.throws(() => parseAgentConfig({ name: 'Scout', models, policy: './custom.mjs' }));
});

async function sequence(models, maxModelCalls = 0, maxReviewOutputTokens) {
  const config = parseAgentConfig({
    ...raw(),
    ...(models ? { models } : {}),
    limits: {
      maxModelCalls,
      ...(maxReviewOutputTokens === undefined ? {} : { maxReviewOutputTokens }),
    },
  });
  const requests = [],
    accepted = [],
    budget = { calls: 0, nextTurn: 0 };
  const player = { id: 'visitor', text: 'Enter the walkable tile once, then smile.' };
  const ctx = {
    signal: new AbortController().signal,
    observation: {
      status: 'connected',
      self: { id: 'agent', floor: 0 },
      players: [player],
      scene: { floor: 0, objects: [{ id: 'surface', emoji: '🪶', stepTarget: true, floor: 0 }] },
      appearance: { expressions: ['smile'] },
    },
    tools: {
      call: async (name, args) => {
        if (name === 'agent_task') accepted.push(args);
        return { accepted: true };
      },
    },
    stop() {},
  };
  const policy = createModelPolicy({
    config,
    budget,
    toolDefinitions: [taskTool],
    apiKey: 'fixture-key',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
      assert.equal(init.headers.Authorization, 'Bearer fixture-key');
      const request = JSON.parse(init.body);
      requests.push(request);
      const review = request.tools[0].function.name === 'agent_review_task';
      const reviewInput = review ? JSON.parse(request.messages.at(-1).content) : undefined;
      if (review) {
        assert.equal(reviewInput.sourceClauses.length, 2);
        assert.equal(reviewInput.plan.steps.length, 2);
      }
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'call-' + requests.length,
                  function: {
                    name: review ? 'agent_review_task' : 'agent_task',
                    arguments: JSON.stringify(
                      review
                        ? {
                            verdict: 'complete',
                            coverage: reviewInput.sourceClauses.map((clause, index) => ({
                              clause: clause.id,
                              kind: 'action',
                              steps: [index + 1],
                            })),
                          }
                        : {
                            steps: [
                              { action: 'enter_surface', target: 'o0' },
                              { action: 'express', target: 'e0' },
                            ],
                          },
                    ),
                  },
                },
              ],
            },
          },
        ],
      });
    },
  });
  const turn = policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        { type: 'social', taskPlanning: true, actionScope: 'sequence' },
      ],
    },
    ctx,
  );
  if (maxModelCalls === 1) await assert.rejects(turn, /model-call budget reached/);
  else await turn;
  return { requests, accepted, budget };
}

for (const models of [
  undefined,
  { planning: 'planner' },
  { review: 'reviewer' },
  { planning: 'anthropic/claude-sonnet-5.5', review: 'reviewer' },
  { planning: 'planner', review: 'anthropic/claude-sonnet-5.5' },
]) {
  test(`native planning and review select their own models: ${JSON.stringify(models)}`, async () => {
    const { requests, accepted, budget } = await sequence(models);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].model, models?.planning ?? 'conversation-model');
    assert.equal(requests[1].model, models?.review ?? 'conversation-model');
    for (const request of requests)
      assert.equal(
        request.tool_choice,
        request.model.startsWith('anthropic/') ? 'auto' : 'required',
      );
    assert.equal(accepted.length, 1);
    assert.equal(budget.calls, 2);
    assert.equal(accepted[0].steps[0].target, 'surface');
  });
}

test('role overrides cannot reset the shared request budget or bypass review', async () => {
  const { requests, accepted, budget } = await sequence(
    { planning: 'planner', review: 'reviewer' },
    1,
  );
  assert.equal(requests.length, 1);
  assert.equal(accepted.length, 0);
  assert.equal(budget.calls, 1);
});

test('independent semantic routing uses the planning role without world tools or a second budget', async () => {
  const budget = { calls: 0, nextTurn: 0 };
  const requests = [],
    diagnostics = [];
  const policy = createModelPolicy({
    config: parseAgentConfig({
      ...raw(),
      models: { planning: 'anthropic/claude-sonnet-5.5' },
      limits: { maxModelCalls: 1 },
    }),
    apiKey: 'fixture-key',
    budget,
    toolDefinitions: [taskTool],
    onEvent: event => diagnostics.push(event),
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
      assert.equal(init.headers.Authorization, 'Bearer fixture-key');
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
                  id: 'route',
                  function: {
                    name: 'agent_classify_turn',
                    arguments: JSON.stringify({ action: 'edit' }),
                  },
                },
              ],
            },
          },
        ],
      });
    },
  });
  const input = {
    state: { request: 'Lower the fountain spray height.' },
    questions: {
      action: { type: 'choice', criteria: { edit: 'A direct change.', reply: 'Only discussion.' } },
    },
  };
  const result = await policy.socialDecision.evaluate(input, { replyId: 7 });
  assert.equal(result.action.choice, 'edit');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, 'anthropic/claude-sonnet-5.5');
  assert.deepEqual(
    requests[0].tools.map(t => t.function.name),
    ['agent_classify_turn'],
  );
  assert.equal(budget.calls, 1);
  assert.ok(
    diagnostics.some(
      d => d.phase === 'complete' && d.modelRole === 'planning' && d.purpose === 'social_routing',
    ),
  );
  await assert.rejects(
    policy.socialDecision.evaluate(input, { replyId: 7 }),
    /model-call budget reached/,
  );
  assert.equal(requests.length, 1);
});

test('review output cap is optional, bounded, and inherited without changing legacy config shape', () => {
  const config = parseAgentConfig(raw());
  assert.equal(Object.hasOwn(config.limits, 'maxReviewOutputTokens'), false);
  assert.equal(roles.outputTokensForRole(config, 'review'), 2048);
  for (const cap of [128, 4096, 16384]) {
    const next = parseAgentConfig({
      ...raw(),
      limits: { maxOutputTokens: 2048, maxReviewOutputTokens: cap },
    });
    assert.equal(roles.outputTokensForRole(next, 'review'), cap);
    assert.equal(roles.outputTokensForRole(next, 'planning'), 2048);
    assert.equal(roles.outputTokensForRole(next, 'conversation'), 2048);
  }
  for (const cap of [0, 127, 16385, 1.5, '4096', null, NaN, Infinity])
    assert.throws(() => parseAgentConfig({ ...raw(), limits: { maxReviewOutputTokens: cap } }));
});
test('actual native planning keeps2048 while semantic review uses4096 on the same shared budget', async () => {
  const { requests, accepted, budget } = await sequence(
    { planning: 'planner', review: 'anthropic/claude-sonnet-5.5' },
    2,
    4096,
  );
  assert.deepEqual(
    requests.map(x => x.max_tokens),
    [2048, 4096],
  );
  assert.equal(
    requests[1].reasoning,
    undefined,
    'native semantic review keeps its existing effort policy',
  );
  assert.equal(accepted.length, 1);
  assert.equal(budget.calls, 2);
});
