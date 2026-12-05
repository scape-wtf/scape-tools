import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelPolicy } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { replyFallback } from './reply-review.mjs';

const response = (name, args) =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          tool_calls: [{ id: 'fixture', function: { name, arguments: JSON.stringify(args) } }],
        },
      },
    ],
  });

// Scripted judgments exercise evidence transport and publication enforcement,
// not semantic accuracy of either live reviewer.
for (const kind of [
  'partial',
  'ack-only',
  'missing',
  'unrelated',
  'failed-effect',
  'cancelled',
  'abort-review',
  'rejected-repair',
]) {
  test(`failed outcome preserves only confirmed effects: ${kind}`, async () => {
    const controller = new AbortController();
    const request = 'Use the moving platform.';
    const outcome = {
      type: 'task_result',
      player: 'owner',
      request,
      status: kind === 'cancelled' ? 'cancelled' : 'failed',
      completed: 0,
      total: 1,
      steps: [
        {
          action: 'use',
          target: 'platform',
          status: kind === 'cancelled' ? 'cancelled' : 'failed',
          error: 'stale_target',
        },
      ],
    };
    const action = {
      tool: 'scape_interact',
      args: { target: kind === 'unrelated' ? 'other-platform' : 'platform' },
      targetObject: {
        id: kind === 'unrelated' ? 'other-platform' : 'platform',
        emoji: '➡️',
        x: 2,
        y: 2,
        floor: 0,
      },
      result: kind === 'failed-effect' ? { error: 'stale_target' } : { ok: true },
      at: Date.now(),
    };
    const actions = kind === 'missing' ? [] : [action];
    const bad = ['partial', 'cancelled'].includes(kind)
      ? 'Nothing happened because the task failed.'
      : 'I completed the entire ride.';
    const safe = ['partial', 'ack-only', 'cancelled'].includes(kind)
      ? 'I activated the platform, but I could not confirm the complete ride.'
      : 'I could not confirm that the ride completed.';
    const published = [],
      decisions = [],
      semantic = [],
      drafts = [];
    const context = {
      signal: controller.signal,
      observation: {
        status: 'connected',
        self: { id: 'agent', x: kind === 'partial' ? 7 : 2, y: 2, floor: 0 },
        players: [{ id: 'owner', text: request, floor: 0 }],
        scene: { floor: 0, objects: [{ id: 'platform', emoji: '➡️', x: 2, y: 2, floor: 0 }] },
      },
      tools: {
        async call(name, args) {
          published.push({ name, args });
          return { ok: true };
        },
      },
      stop() {},
    };
    const policy = createModelPolicy({
      config: parseAgentConfig({
        name: 'Scout',
        provider: { type: 'openrouter', model: 'fixture-conversation' },
        models: { review: 'fixture-review' },
        limits: { maxModelCalls: 6, minTurnIntervalMs: 500 },
      }),
      toolDefinitions: [{ name: 'scape_speak', inputSchema: { type: 'object' } }],
      decision: {
        async evaluate(input) {
          decisions.push(structuredClone(input));
          assert.match(
            input.questions.grounding.instructions,
            /not proof of zero effects or rollback/,
          );
          assert.match(
            input.questions.grounding.instructions,
            /errors alone do not prove no movement or a missing object/,
          );
          assert.match(
            input.questions.grounding.instructions,
            /activation, not travel or a finished ride/,
          );
          assert.ok(input.questions.grounding.instructions.length <= 4000);
          assert.deepEqual(input.state.target.outcome, outcome);
          assert.deepEqual(input.state.recentActions, actions);
          // An uncertain first decision must use the configured semantic reviewer.
          const accepted = decisions.length > 1 && kind !== 'rejected-repair';
          return {
            grounding: {
              choice: 'supported',
              probabilities: {
                supported: accepted ? 0.99 : 0.52,
                unsupported: accepted ? 0.01 : 0.48,
              },
            },
            relevance: { choice: 'relevant', probabilities: { relevant: 0.99, irrelevant: 0.01 } },
          };
        },
      },
      async fetchImpl(_url, init) {
        const wire = JSON.parse(init.body);
        if (wire.tools[0].function.name === 'agent_review_reply') {
          assert.equal(wire.model, 'fixture-review');
          assert.match(wire.messages[0].content, /not proof of zero effects or rollback/);
          const input = JSON.parse(wire.messages.at(-1).content);
          semantic.push(input);
          assert.deepEqual(input, JSON.parse(JSON.stringify(decisions.at(-1).state)));
          if (kind === 'abort-review') controller.abort();
          return response('agent_review_reply', { grounded: false, relevant: true });
        }
        drafts.push(wire);
        if (drafts.length > 1) {
          assert.match(
            wire.messages[0].content,
            /Failure does not erase confirmed partial effects/,
          );
          assert.match(
            wire.messages[0].content,
            /do not infer zero effects or a missing target from an error alone/,
          );
        }
        return response('scape_speak', { text: drafts.length === 1 ? bad : safe });
      },
    });
    const turn = policy.onTurn(
      { events: [outcome, { type: 'social', recentActions: actions }] },
      context,
    );
    if (kind === 'abort-review') await assert.rejects(turn, { name: 'AbortError' });
    else await turn;
    assert.ok(semantic.length > 0, 'uncertain judgment reaches the configured reviewer');
    if (kind === 'abort-review') assert.deepEqual(published, []);
    else {
      assert.equal(drafts.length, 2);
      assert.equal(decisions.length, 2);
      assert.deepEqual(published, [
        { name: 'scape_speak', args: { text: kind === 'rejected-repair' ? replyFallback : safe } },
      ]);
    }
    assert.equal(semantic.length, kind === 'rejected-repair' ? 2 : 1);
  });
}
