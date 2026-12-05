import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelPolicy } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { replyFallback } from './reply-review.mjs';

const speech = text => ({
  id: 'speech',
  type: 'function',
  function: { name: 'scape_speak', arguments: JSON.stringify({ text }) },
});
const providerReply = calls =>
  Response.json({
    choices: [
      {
        finish_reason: calls.length ? 'tool_calls' : 'stop',
        message: {
          role: 'assistant',
          content: calls.length ? null : 'Private prose.',
          tool_calls: calls,
        },
      },
    ],
  });

async function run({ mode = 'accept', maxToolRounds = 8, maxModelCalls = 6, missing = true } = {}) {
  const controller = new AbortController();
  const requests = [],
    reviews = [],
    published = [];
  const instruction = 'Activate the lantern twice.';
  const outcome = {
    type: 'task_result',
    player: 'owner',
    request: instruction,
    status: 'complete',
    completed: 2,
    total: 2,
    steps: [
      { action: 'use', target: 'lantern', status: 'complete' },
      { action: 'use', target: 'lantern', status: 'complete' },
    ],
  };
  const context = {
    signal: controller.signal,
    observation: {
      status: 'connected',
      self: { id: 'agent', floor: 0 },
      players: [{ id: 'owner', text: instruction, floor: 0 }],
      scene: { floor: 0, objects: [{ id: 'lantern', emoji: '🏮', x: 2, y: 1, floor: 0 }] },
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
      provider: { type: 'openrouter', model: 'anthropic/claude-haiku-5.5' },
      limits: { minTurnIntervalMs: 500, maxToolRounds, maxModelCalls },
    }),
    toolDefinitions: [{ name: 'scape_speak', inputSchema: { type: 'object' } }],
    decision: {
      async evaluate(input) {
        reviews.push(structuredClone(input.state));
        assert.deepEqual(input.state.target.outcome, outcome);
        const accepted = mode !== 'reject' && reviews.length === 2;
        return {
          grounding: {
            choice: accepted ? 'supported' : 'unsupported',
            probabilities: {
              supported: accepted ? 0.98 : 0.24,
              unsupported: accepted ? 0.02 : 0.76,
            },
          },
          relevance: { choice: 'relevant', probabilities: { relevant: 0.95, irrelevant: 0.05 } },
        };
      },
    },
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      assert.deepEqual(
        body.tools.map(tool => tool.function.name),
        ['scape_speak'],
      );
      assert.equal(body.model, 'anthropic/claude-haiku-5.5');
      const draftIndex = requests.length - Number(missing);
      if (draftIndex === 0) return providerReply([]);
      if (mode === 'malformed') return providerReply([]);
      if (draftIndex === 2 && mode === 'abort') controller.abort();
      if (draftIndex === 2 && mode === 'replace') context.observation.players[0].text = 'Stop.';
      return providerReply([
        speech(draftIndex === 1 ? 'I also moved the lantern.' : 'I activated the lantern twice.'),
      ]);
    },
  });
  let error;
  try {
    await policy.onTurn(
      {
        events: [
          outcome,
          ...(mode === 'replace'
            ? [{ type: 'speech', player: structuredClone(context.observation.players[0]) }]
            : []),
        ],
      },
      context,
    );
  } catch (cause) {
    error = cause;
  }
  return { requests, reviews, published, error };
}

test('BUG618: missing speech shape repair leaves one grounded reply correction', async () => {
  const result = await run();
  assert.equal(result.error, undefined);
  assert.equal(result.requests.length, 3);
  assert.equal(result.reviews.length, 2);
  assert.deepEqual(result.published, [
    { name: 'scape_speak', args: { text: 'I activated the lantern twice.' } },
  ]);
  assert.equal(
    result.requests[1].tool_choice,
    'auto',
    'Anthropic adapter compatibility remains unchanged',
  );
  assert.equal(JSON.parse(result.requests[1].messages.at(-1).content).repairKind, 'shape');
  assert.equal(JSON.parse(result.requests[2].messages.at(-1).content).repairKind, 'grounding');
});

test('BUG618: two rejected real drafts still produce only a truthful fallback', async () => {
  const result = await run({ mode: 'reject' });
  assert.equal(result.requests.length, 3);
  assert.equal(result.reviews.length, 2);
  assert.deepEqual(result.published, [{ name: 'scape_speak', args: { text: replyFallback } }]);
});

test('BUG618: ordinary draft correction retains its existing two-draft bound', async () => {
  const result = await run({ missing: false });
  assert.equal(result.requests.length, 2);
  assert.equal(result.reviews.length, 2);
  assert.equal(result.published[0].args.text, 'I activated the lantern twice.');
});

test('BUG618: malformed shape repair is terminal without any semantic review', async () => {
  const result = await run({ mode: 'malformed' });
  assert.equal(result.requests.length, 2);
  assert.equal(result.reviews.length, 0);
  assert.equal(result.published[0].args.text, replyFallback);
});

test('BUG618: independent repairs never increase configured round or request limits', async () => {
  const rounds = await run({ maxToolRounds: 2 });
  assert.equal(rounds.requests.length, 2);
  assert.equal(rounds.reviews.length, 1);
  assert.equal(rounds.published[0].args.text, replyFallback);
  const budget = await run({ maxModelCalls: 2 });
  assert.equal(budget.requests.length, 2);
  assert.match(budget.error?.message ?? '', /model-call budget reached/);
  assert.deepEqual(budget.published, []);
});

for (const mode of ['abort', 'replace'])
  test(`BUG618: ${mode} retires the second repair before review or publication`, async () => {
    const result = await run({ mode });
    assert.equal(result.requests.length, 3);
    assert.equal(result.reviews.length, 1);
    assert.deepEqual(result.published, []);
  });
