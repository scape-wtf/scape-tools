import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelPolicy } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { reviewQuestions, replyFallback } from './reply-review.mjs';

const response = (name, args) =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'fixture',
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
      },
    ],
  });
const request = 'Set the lamp amber. Then activate it twice.';
const draft = 'The lamp is set to amber, and I activated it twice.';
for (const kind of [
  'matching',
  'missing',
  'stale-owner',
  'stale-job',
  'stale-continuation',
  'failed-edit',
  'failed-task',
  'cancelled-task',
]) {
  test(`two-phase reply evidence: ${kind}`, async () => {
    const receipt = {
      job: 'current-job',
      player: 'owner',
      floor: 0,
      sourceRevision: 4,
      instruction: request,
      status: 'complete',
      detail: 'Configured lamp to amber.',
      participant: { phase: 'complete', action: 'activate it twice.', task: 7, request },
    };
    const outcome = {
      type: 'task_result',
      player: 'owner',
      request,
      status: 'complete',
      completed: 2,
      total: 2,
      steps: [
        { action: 'use', target: 'lamp', status: 'complete' },
        { action: 'use', target: 'lamp', status: 'complete' },
      ],
    };
    if (kind === 'stale-owner') receipt.player = 'other-owner';
    if (kind === 'stale-job') receipt.job = 'superseded-job';
    if (kind === 'stale-continuation') receipt.participant.request = 'Activate another lamp.';
    if (kind === 'failed-edit') receipt.status = 'failed';
    if (['failed-task', 'cancelled-task'].includes(kind)) {
      receipt.participant.phase = outcome.status = kind === 'failed-task' ? 'failed' : 'cancelled';
      outcome.completed = 1;
      outcome.steps[1].status = outcome.status;
    }
    const published = [],
      decisionInputs = [],
      reviewInputs = [],
      modelCalls = [];
    const context = {
      signal: new AbortController().signal,
      observation: {
        status: 'connected',
        self: { id: 'agent', floor: 0 },
        players: [{ id: 'owner', text: request, floor: 0, editRequest: 'current-job' }],
        scene: { floor: 0, objects: [{ id: 'lamp', emoji: '🏮', x: 2, y: 1, floor: 0 }] },
      },
      tools: {
        async call(name, args) {
          published.push({ name, args });
          return { ok: true };
        },
      },
      stop() {},
    };
    const config = parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'fixture-conversation' },
      models: { review: 'fixture-review' },
      limits: { minTurnIntervalMs: 500, maxModelCalls: 6 },
    });
    const policy = createModelPolicy({
      config,
      toolDefinitions: [{ name: 'scape_speak', inputSchema: { type: 'object' } }],
      decision: {
        async evaluate(input) {
          decisionInputs.push(structuredClone(input));
          assert.deepEqual(input.state.target.outcome, outcome);
          assert.ok(input.questions.grounding.instructions.length <= 4000);
          assert.equal(
            input.questions.grounding.instructions,
            reviewQuestions.grounding.instructions,
          );
          if (['matching', 'failed-task', 'cancelled-task'].includes(kind))
            assert.deepEqual(input.state.completedBuild, receipt);
          else
            assert.equal(
              input.state.completedBuild,
              undefined,
              'unmatched/unsaved editing is not confirmed current-build evidence',
            );
          // Replay the approved diagnostic's uncertain-positive shape. It cannot
          // bypass the existing independent review, even for a complete task.
          return {
            grounding: {
              choice: 'supported',
              probabilities: { supported: 0.52, unsupported: 0.48 },
            },
            relevance: { choice: 'relevant', probabilities: { relevant: 0.98, irrelevant: 0.02 } },
          };
        },
      },
      fetchImpl: async (_url, options) => {
        const body = JSON.parse(options.body);
        modelCalls.push(body.model);
        if (body.tools[0].function.name === 'agent_review_reply') {
          assert.equal(body.model, 'fixture-review');
          const input = JSON.parse(body.messages.at(-1).content);
          reviewInputs.push(input);
          assert.deepEqual(
            input,
            JSON.parse(JSON.stringify(decisionInputs.at(-1).state)),
            'independent reviewer receives the same compact receipts and outcomes',
          );
          return response('agent_review_reply', { grounded: kind === 'matching', relevant: true });
        }
        assert.equal(body.model, 'fixture-conversation');
        return response('scape_speak', { text: draft });
      },
    });
    await policy.onTurn(
      {
        events: [
          outcome,
          { type: 'social', ...(kind === 'missing' ? {} : { recentOwnerBuild: receipt }) },
        ],
      },
      context,
    );
    assert.equal(decisionInputs.length, kind === 'matching' ? 1 : 2);
    assert.equal(
      reviewInputs.length,
      decisionInputs.length,
      'uncertain JEV never settles completion itself',
    );
    assert.equal(
      modelCalls.filter(model => model === 'fixture-review').length,
      reviewInputs.length,
    );
    assert.deepEqual(published, [
      { name: 'scape_speak', args: { text: kind === 'matching' ? draft : replyFallback } },
    ]);
  });
}
