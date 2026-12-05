import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelPolicy } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { createTaskQueue } from './tasks.mjs';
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

test('actual queue receipts survive more than two ordinary turns and reach both judges unchanged', async () => {
  const f = fixture();
  const wait = await f.wait();
  const published = [],
    wires = [],
    decisions = [],
    reviews = [];
  let final = false;
  let retrospective = false;
  f.context.tools.call = async (name, args) => {
    published.push({ name, args });
    return { ok: true };
  };
  const policy = createModelPolicy({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'conversation' },
      models: { review: 'review' },
      limits: { minTurnIntervalMs: 500, maxModelCalls: 20 },
    }),
    toolDefinitions: [{ name: 'scape_speak', inputSchema: { type: 'object' } }],
    decision: {
      async evaluate(input) {
        decisions.push(structuredClone(input));
        if (final) {
          assert.match(
            input.questions.grounding.instructions,
            /wait_elapsed proves the stated minimum/,
          );
          assert.match(
            input.questions.grounding.instructions,
            /Missing, omitted or truncated historical facts are unknown/,
          );
          assert.ok(input.questions.grounding.instructions.length < 4000);
        }
        return {
          grounding: {
            choice: 'supported',
            probabilities: { supported: final ? 0.52 : 0.99, unsupported: final ? 0.48 : 0.01 },
          },
          relevance: { choice: 'relevant', probabilities: { relevant: 0.99, irrelevant: 0.01 } },
        };
      },
    },
    async fetchImpl(_, init) {
      const wire = JSON.parse(init.body);
      wires.push(wire);
      if (wire.tools[0].function.name === 'agent_review_reply') {
        assert.equal(wire.model, 'review');
        const state = JSON.parse(wire.messages.at(-1).content);
        reviews.push(state);
        assert.deepEqual(state, JSON.parse(JSON.stringify(decisions.at(-1).state)));
        return response('agent_review_reply', { grounded: true, relevant: true });
      }
      return response('scape_speak', {
        text:
          final || retrospective
            ? 'I completed the platform interaction. The earlier wait lasted at least two seconds.'
            : 'Thanks.',
      });
    },
  });
  await policy.onTurn({ events: [wait, { type: 'social' }] }, f.context);
  for (let i = 0; i < 4; i++) {
    f.person.text = 'A brief hello ' + i;
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player: { ...f.person } },
          { type: 'social', focus: 'owner', conversationOnly: true },
        ],
      },
      f.context,
    );
  }
  f.person.text = 'Use the platform.';
  f.queue.start([{ action: 'use', target: 'belt' }], 'owner');
  await f.queue.advance(f.context.tools);
  f.context.observation.self.x = 4;
  f.context.observation.interacting = false;
  const ride = await f.queue.advance(f.context.tools);
  final = true;
  await policy.onTurn({ events: [ride, { type: 'social' }] }, f.context);
  const state = reviews.at(-1);
  assert.ok(
    state.recentTurns.every(turn => turn.target.outcome?.task !== wait.task),
    'ordinary history really evicted old outcome',
  );
  assert.equal(state.executionFacts.tasks[0].task, ride.task);
  assert.equal(state.executionFacts.tasks[1].task, wait.task);
  assert.equal(state.executionFacts.tasks[1].steps[0].effect.milliseconds, 2000);
  const draftWire = wires.findLast(wire => wire.tools[0].function.name !== 'agent_review_reply');
  const draftInput = JSON.parse(draftWire.messages.at(-1).content);
  assert.deepEqual(draftInput.executionFacts, state.executionFacts);
  assert.equal(
    published.at(-1).args.text,
    'I completed the platform interaction. The earlier wait lasted at least two seconds.',
  );
  final = false;
  retrospective = true;
  f.person.text = 'Did you actually wait two seconds earlier?';
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player: { ...f.person } },
        { type: 'social', focus: 'owner', conversationOnly: true },
      ],
    },
    f.context,
  );
  const retrospectiveState = decisions.at(-1).state;
  assert.equal(retrospectiveState.target.kind, 'reply');
  assert.equal(
    retrospectiveState.executionFacts.tasks.find(task => task.task === wait.task).steps[0].effect
      .milliseconds,
    2000,
  );
  assert.equal(
    published.at(-1).args.text,
    'I completed the platform interaction. The earlier wait lasted at least two seconds.',
  );
});

for (const phase of ['draft', 'JEV', 'fallback'])
  for (const boundary of [
    'session',
    'room',
    'participant-floor',
    'admission',
    'absence-return',
    'cancel',
  ])
    test(`execution evidence cannot publish after ${boundary} changes during ${phase}`, async () => {
      const f = fixture(),
        outcome = await f.wait(),
        published = [];
      f.context.tools.call = async (name, args) => {
        published.push({ name, args });
        return { ok: true };
      };
      const retire = () => {
        if (boundary === 'session') f.context.observation.sessionId = 'new';
        else if (boundary === 'room') f.context.observation.room = 'new-room';
        else if (boundary === 'participant-floor') f.person.floor = 1;
        else if (boundary === 'admission') f.person.encounterKey = 'new';
        else if (boundary === 'absence-return')
          f.queue.observe({ ...f.context.observation, roster: [] });
        else f.controller.abort();
      };
      let judgments = 0,
        fallback = 0;
      const policy = createModelPolicy({
        config: parseAgentConfig({
          name: 'Scout',
          provider: { type: 'openrouter', model: 'conversation' },
          models: { review: 'review' },
          limits: { minTurnIntervalMs: 500 },
        }),
        toolDefinitions: [{ name: 'scape_speak', inputSchema: { type: 'object' } }],
        decision: {
          async evaluate() {
            judgments++;
            if (phase === 'JEV') retire();
            return {
              grounding: {
                choice: 'supported',
                probabilities: {
                  supported: phase === 'fallback' ? 0.52 : 0.99,
                  unsupported: phase === 'fallback' ? 0.48 : 0.01,
                },
              },
              relevance: { choice: 'relevant', probabilities: { relevant: 0.99 } },
            };
          },
        },
        fetchImpl: async (_, init) => {
          const wire = JSON.parse(init.body);
          if (wire.model === 'review') {
            fallback++;
            retire();
            return response('agent_review_reply', { grounded: true, relevant: true });
          }
          if (phase === 'draft') retire();
          return response('scape_speak', { text: 'I waited two seconds.' });
        },
      });
      const turn = policy.onTurn({ events: [outcome, { type: 'social' }] }, f.context);
      if (boundary === 'cancel') await assert.rejects(turn, { name: 'AbortError' });
      else await turn;
      assert.deepEqual(published, []);
      assert.equal(judgments, phase === 'draft' ? 0 : 1);
      assert.equal(fallback, phase === 'fallback' ? 1 : 0);
    });
