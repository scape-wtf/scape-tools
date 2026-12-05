import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelPolicy } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { createTaskQueue } from './tasks.mjs';
import { replyFallback } from './reply-review.mjs';
import { createObjectGoals } from './world-goals.mjs';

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
function fixture() {
  let now = 0;
  const person = {
    id: 'owner',
    text: 'Wait two seconds.',
    floor: 0,
    x: 0,
    y: 3,
    encounterKey: 'current-admission',
  };
  const controller = new AbortController();
  const context = {
    signal: controller.signal,
    requestTurn() {},
    stop() {},
    observation: {
      status: 'connected',
      sessionId: 'one',
      room: 'fixture-room',
      self: { id: 'agent', floor: 0, x: 1, y: 1 },
      players: [person],
      roster: [person],
      blocked: [],
      scene: {
        floor: 0,
        objects: [{ id: 'belt', emoji: '➡️', x: 2, y: 1, floor: 0 }],
        blocked: [],
      },
    },
    tools: {
      async call() {
        return { ok: true };
      },
    },
  };
  const call = (name, args, tools) => tools.call(name, args);
  const goals = createObjectGoals({ context, now: () => now, call, canStand: () => true });
  const queue = createTaskQueue({ context, goals, call, now: () => now });
  context.executionFacts = (player, current) => queue.executionFacts(player, current);
  return {
    context,
    queue,
    controller,
    person,
    tick(ms) {
      now += ms;
    },
    async wait() {
      queue.start([{ action: 'wait', milliseconds: 2000 }], 'owner');
      await queue.advance(context.tools);
      now += 2000;
      return queue.advance(context.tools);
    },
  };
}

const completedReply = 'I reached the conveyor’s exit.';
async function run({ change, during, invalidFirst = false, maxModelCalls = 4 } = {}) {
  const f = fixture();
  f.person.text = 'Ride the conveyor.';
  f.queue.start([{ action: 'use', target: 'belt' }], 'owner');
  await f.queue.advance(f.context.tools);
  f.context.observation.self.x = 4;
  f.context.observation.interacting = false;
  const outcome = await f.queue.advance(f.context.tools);
  assert.equal(outcome.status, 'complete');
  const events = [outcome, { type: 'social' }];
  change?.(f, outcome, events);
  const published = [],
    requests = [],
    reviews = [],
    diagnostics = [];
  f.context.tools.call = async (name, args) => {
    published.push({ name, args });
    return { ok: true };
  };
  const policy = createModelPolicy({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'conversation' },
      limits: { minTurnIntervalMs: 500, maxModelCalls, maxToolRounds: 4 },
    }),
    toolDefinitions: [{ name: 'scape_speak', inputSchema: { type: 'object' } }],
    onEvent: event => diagnostics.push(event),
    decision: {
      async evaluate(input) {
        reviews.push(input);
        return {
          grounding: {
            choice: 'unsupported',
            probabilities: { supported: 0.02, unsupported: 0.98 },
          },
          relevance: { choice: 'relevant', probabilities: { relevant: 0.99, irrelevant: 0.01 } },
        };
      },
    },
    async fetchImpl(_, init) {
      requests.push(JSON.parse(init.body));
      if (requests.length === 2) during?.(f, outcome, events);
      return response('scape_speak', {
        text:
          invalidFirst && requests.length === 1 ? 'x'.repeat(1000) : 'Everybody heard every note.',
      });
    },
  });
  let error;
  try {
    await policy.onTurn({ events }, f.context);
  } catch (cause) {
    error = cause;
  }
  return { published, requests, reviews, diagnostics, error };
}
for (const invalidFirst of [false, true])
  test(`current completed conveyor receipt supplies useful bounded fallback (invalid first ${invalidFirst})`, async () => {
    const r = await run({ invalidFirst });
    assert.equal(r.error, undefined);
    assert.equal(r.requests.length, 2);
    assert.equal(r.reviews.length, invalidFirst ? 1 : 2);
    assert.deepEqual(r.published, [{ name: 'scape_speak', args: { text: completedReply } }]);
    assert.ok(r.diagnostics.some(d => d.event === 'reply_fallback' && d.outcome === 'success'));
  });
const invalid = {
  historical: (_f, o) => o.task++,
  request: (_f, o) => (o.request = 'A different request.'),
  target: (_f, o) => (o.steps[0].target = 'other'),
  failed: (_f, o) => (o.status = 'failed'),
  cancelled: (_f, o) => (o.status = 'cancelled'),
  pending: (_f, o) => (o.status = 'running'),
  truncated: (_f, o) => (o.truncated = true),
  partial: (_f, o) => (o.total = 2),
  missing: f => delete f.context.executionFacts,
  effect: (_f, o) => (o.steps[0].effect = { ...o.steps[0].effect, kind: 'surface_entry' }),
  foreign: (_f, o) => (o.player = 'visitor'),
  freshSpeech: (f, _o, e) => e.push({ type: 'speech', player: { ...f.person } }),
  smallBubble: f => (f.context.observation.limits = { maxSpeechLength: 20 }),
};
for (const [label, change] of Object.entries(invalid))
  test(`receipt fallback never promotes ${label} evidence`, async () => {
    const r = await run({ change });
    assert.equal(r.error, undefined);
    assert.equal(r.published.length, 1);
    assert.ok(!r.published[0].args.text.includes('exit'));
    assert.ok([replyFallback, 'Please try again.', '?'].includes(r.published[0].args.text));
    assert.ok(r.requests.length <= 2);
  });
for (const [label, during] of Object.entries({
  session: f => (f.context.observation.sessionId = 'replacement'),
  room: f => (f.context.observation.room = 'replacement'),
  encounter: f => (f.person.encounterKey = 'replacement'),
  request: f => {
    f.person.text = 'Stop, a different request.';
    f.person.textRevision = 2;
  },
  event: (_f, o) => (o.request = 'Replaced event request.'),
  cancel: f => f.controller.abort(),
}))
  test(`receipt fallback retires ${label} replacement during repair`, async () => {
    const r = await run({ during });
    assert.deepEqual(r.published, []);
    if (label === 'cancel') assert.equal(r.error?.name, 'AbortError');
    else assert.equal(r.error, undefined);
    assert.equal(r.requests.length, 2);
  });
test('receipt fallback does not increase exhausted provider budget', async () => {
  const r = await run({ maxModelCalls: 1 });
  assert.equal(r.requests.length, 1);
  assert.deepEqual(r.published, []);
});

test('receipt fallback tolerates expired bubble and later physical position without claiming current position', async () => {
  const r = await run({
    during: f => {
      f.person.text = '';
      f.context.observation.self.x = 9;
    },
  });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.published, [{ name: 'scape_speak', args: { text: completedReply } }]);
});
