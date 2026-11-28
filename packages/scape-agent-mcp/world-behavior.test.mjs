import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorldBehavior, createBehaviorMemory } from './world-behavior.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { createDecisionClient } from './decision.mjs';
import { runAgentPresence } from './presence.mjs';
import { taskTool } from './tasks.mjs';
import { AGENT_BUILDING_ENABLED } from './contracts.mjs';

test('parked building is not advertised and rejects forged creative plans even against an older server', async () => {
  assert.equal(AGENT_BUILDING_ENABLED, false);
  assert.deepEqual(taskTool.inputSchema.properties.steps.items.properties.action.enum, [
    'visit',
    'use',
    'approach',
    'express',
    'wait',
    'melody',
  ]);
  let reached = false;
  const f = fixture({
    buildingEnabled: false,
    decision: decisionFixture('edit'),
    policy: {
      async onTurn(_turn, context) {
        reached = true;
        await assert.rejects(context.tools.call('agent_task', { steps: [{ action: 'maze' }] }), {
          code: 'editing_not_granted',
        });
        await assert.rejects(
          context.tools.call('scape_place_object', { emoji: '🌲', x: 1, y: 1, floor: 0 }),
          { code: 'editing_not_granted' },
        );
      },
    },
  });
  f.observe({ scene: { objects: [], editCapabilities: { canPlace: true } } });
  await f.turn([{ type: 'speech', player: f.speech('Scout, build a maze') }]);
  assert.equal(reached, true);
  assert.ok(
    !f.calls.some(call => ['scape_place_object', 'scape_object_catalog'].includes(call.name)),
  );
});
const player = {
  id: 'human',
  name: 'Human',
  x: 3,
  y: 1,
  floor: 0,
  text: '',
  settled: true,
  textRevision: 1,
};
test('a conversationally phrased music request classified as perform reaches the score planner', async () => {
  const turns = [];
  const f = fixture({
    decision: decisionFixture('perform'),
    policy: {
      async onTurn(t) {
        turns.push(t);
      },
    },
  });
  f.observe({ scene: { objects: [{ id: 'piano', x: 4, y: 1, floor: 0, emoji: '🎹' }] } });
  await f.turn([
    {
      type: 'speech',
      player: f.speech(
        'Our village needs a theme! Make up eight notes and bring the opening two back at the end.',
      ),
    },
  ]);
  assert.equal(turns.at(-1).events.at(-1).performanceRequested, true);
  await f.turn([
    { type: 'speech', player: f.speech('Play a piano theme only if the lamp is on.') },
  ]);
  assert.equal(turns.at(-1).events.at(-1).performanceRequested, undefined);
});
function fixture({
  name = 'Scout',
  memory = createBehaviorMemory(),
  policy = { async onTurn() {} },
  behavior = {},
  buildingEnabled = true,
  onDiagnostic,
  decision,
} = {}) {
  let time = 100000,
    state = {
      sessionId: 'one',
      status: 'connected',
      self: { id: 'agent', name, x: 1, y: 1, floor: 0, text: '' },
      players: [{ ...player }],
      roster: [{ ...player, encounterKey: 'stable' }],
      objects: [],
      blocked: [],
      movement: null,
      appearance: { expressions: ['neutral', 'happy', 'curious'] },
    };
  const calls = [];
  let interrupted = 0,
    scheduled = 0;
  const shutdown = new AbortController();
  const context = {
    get observation() {
      return state;
    },
    signal: shutdown.signal,
    tools: {
      async call(name, args) {
        calls.push({ name, args });
        return { ok: true };
      },
    },
    interrupt() {
      interrupted++;
    },
    requestTurn() {
      scheduled++;
    },
    stop() {
      shutdown.abort();
    },
  };
  const config = parseAgentConfig({ name, provider: { type: 'ollama', model: 'test' }, behavior });
  const agent = createWorldBehavior({
    config,
    context,
    policy,
    memory,
    decision,
    buildingEnabled,
    onDiagnostic,
    now: () => time,
  });
  return {
    agent,
    context,
    calls,
    memory,
    get interrupted() {
      return interrupted;
    },
    get scheduled() {
      return scheduled;
    },
    advance(ms) {
      time += ms;
    },
    observe(patch = {}, events = []) {
      state = { ...state, ...patch };
      agent.onObservation(state, events, context);
    },
    turn(events = [{ type: 'idle' }]) {
      return agent.onTurn({ observation: state, events }, context);
    },
    speech(text) {
      const p = { ...player, text };
      state = { ...state, players: [p] };
      agent.onObservation(state, [{ type: 'speech', player: p }], context);
      return p;
    },
  };
}

test('BUG-155: a slow speech publication does not consume the five-second reading window', async () => {
  let release,
    publishing = false;
  const sent = new Promise(resolve => {
    release = resolve;
  });
  const f = fixture({
    policy: {
      async onTurn(_, context) {
        await context.tools.call('scape_speak', { text: 'Hello!' });
      },
    },
  });
  const call = f.context.tools.call;
  f.context.tools.call = async (name, args) => {
    if (name === 'scape_speak' && args.text) {
      publishing = true;
      await sent;
    }
    return call(name, args);
  };
  f.observe();
  f.advance(2300);
  const turn = f.turn();
  await new Promise(setImmediate);
  assert.equal(publishing, true);
  f.advance(2000);
  release();
  await turn;
  f.advance(1000);
  f.observe({ self: { ...f.context.observation.self, text: 'Hello!' } });
  f.advance(4999);
  f.agent.tick();
  await new Promise(setImmediate);
  assert.equal(f.calls.filter(c => c.name === 'scape_speak' && c.args.text === '').length, 0);
  f.advance(1);
  f.agent.tick();
  await new Promise(setImmediate);
  assert.equal(f.calls.filter(c => c.name === 'scape_speak' && c.args.text === '').length, 1);
});

test('BUG-155: long replies keep the fifteen-second cap and a queued expiry cannot clear a replacement', async () => {
  const f = fixture();
  f.observe({ self: { ...f.context.observation.self, text: 'A'.repeat(300) } });
  f.advance(14999);
  f.agent.tick();
  await new Promise(setImmediate);
  const clears = () => f.calls.filter(c => c.name === 'scape_speak' && c.args.text === '');
  assert.equal(clears().length, 0);
  f.advance(1);
  f.agent.tick();
  f.observe({ self: { ...f.context.observation.self, text: 'New reply' } });
  await new Promise(setImmediate);
  assert.equal(clears().length, 0);
  f.advance(4999);
  f.agent.tick();
  await new Promise(setImmediate);
  assert.equal(clears().length, 0);
  f.advance(1);
  f.agent.tick();
  await new Promise(setImmediate);
  assert.equal(clears().length, 1);
});

test('processing dots are not a timed reply and quiet still clears speech immediately', async () => {
  const f = fixture();
  f.observe({ self: { ...f.context.observation.self, text: '…' } });
  f.advance(16000);
  f.agent.tick();
  await new Promise(setImmediate);
  assert.equal(f.calls.filter(c => c.name === 'scape_speak').length, 0);
  f.speech('Scout, be quiet');
  await new Promise(setImmediate);
  assert.equal(f.calls.filter(c => c.name === 'scape_stop').length, 1);
});

test('FR-577: a follow-up drafts while the old bubble is readable and publishes once after both finish', async () => {
  for (const draftMs of [2000, 7000]) {
    const stages = [];
    let drafting = false;
    const draft = Promise.withResolvers();
    const f = fixture({
      onDiagnostic: (event, fields) => stages.push({ event, ...fields }),
      policy: {
        async onTurn(_, context) {
          drafting = true;
          await draft.promise;
          await context.tools.call('scape_speak', { text: 'Next answer' });
        },
      },
    });
    f.observe({ self: { ...f.context.observation.self, text: 'Hello!' } });
    const p = f.speech('Scout, next question');
    const turn = f.turn([{ type: 'speech', player: p }]);
    await new Promise(setImmediate);
    assert.equal(drafting, true);
    f.advance(draftMs);
    draft.resolve();
    await new Promise(setImmediate);
    const spoken = () => f.calls.filter(c => c.name === 'scape_speak' && c.args.text);
    if (draftMs < 5000) {
      assert.equal(spoken().length, 0);
      f.advance(5000 - draftMs);
      f.agent.tick();
    }
    await turn;
    assert.deepEqual(
      spoken().map(c => c.args.text),
      ['Next answer'],
    );
    assert.deepEqual(
      stages.find(e => e.event === 'reply_latency'),
      {
        event: 'reply_latency',
        replyId: 1,
        queueMs: 0,
        readyMs: draftMs,
        holdMs: Math.max(0, 5000 - draftMs),
        publishMs: 0,
        durationMs: Math.max(5000, draftMs),
      },
    );
  }
});

test('FR-577: a held reply is dropped on cancellation, a revised message or a departed speaker', async () => {
  for (const mode of ['cancelled', 'revised', 'departed']) {
    const f = fixture({
      policy: {
        async onTurn(_, context) {
          await context.tools.call('scape_speak', { text: 'Obsolete answer' });
        },
      },
    });
    f.observe({ self: { ...f.context.observation.self, text: 'Previous answer' } });
    const current = f.speech('Scout, another question');
    const turn = f.turn([{ type: 'speech', player: current }]);
    await new Promise(setImmediate);
    if (mode === 'cancelled') f.context.stop();
    else {
      f.observe({ players: mode === 'departed' ? [] : [{ ...current, textRevision: 4 }] });
      f.advance(6000);
      f.agent.tick();
    }
    await assert.rejects(turn, { name: 'AbortError' });
    assert.ok(!f.calls.some(c => c.args?.text === 'Obsolete answer'));
  }
});

test('a custom identity gets proactive greetings with in-process cooldowns, not Moss-specific recognition', async () => {
  const turns = [],
    f = fixture({
      name: 'Nova',
      policy: {
        async onTurn(t, c) {
          turns.push(t);
          await c.tools.call('scape_speak', { text: 'Hi' });
        },
      },
    });
  f.observe();
  await f.turn([{ type: 'ready' }]);
  assert.equal(turns.length, 0);
  f.advance(2300);
  f.agent.tick();
  assert.equal(f.scheduled, 1);
  await f.turn();
  assert.equal(turns.length, 1);
  assert.equal(turns[0].events.at(-1).greeting, 'human');
  f.advance(31000);
  f.agent.tick();
  await f.turn();
  assert.equal(turns.length, 1, 'no repeated greeting');
  const again = fixture({
    name: 'Nova',
    memory: f.memory,
    policy: {
      async onTurn() {
        assert.fail('must not greet again');
      },
    },
  });
  again.observe();
  again.advance(2300);
  await again.turn();
  const p = f.speech('Nova, hello');
  await f.turn([{ type: 'speech', player: p }]);
  assert.equal(turns.length, 2);
});

test('explicit quiet, space and wait requests stop immediately and gate future model actions', async () => {
  let decisions = 0;
  const f = fixture({
    name: 'Nova',
    policy: {
      async onTurn() {
        decisions++;
      },
    },
  });
  f.observe();
  let p = f.speech('Nova, give me space!');
  await f.turn([{ type: 'speech', player: p }]);
  assert.equal(decisions, 0);
  assert.equal(f.interrupted, 1);
  assert.equal(f.calls[0].name, 'scape_stop');
  const move = f.calls.find(c => c.name === 'scape_move_to');
  assert.ok(move);
  assert.ok(Math.abs(move.args.x - player.x) + Math.abs(move.args.y - player.y) > 2);
  p = f.speech('Nova, tell me a joke');
  await f.turn([{ type: 'speech', player: p }]);
  assert.equal(decisions, 0);
  p = f.speech('Nova, resume');
  await f.turn([{ type: 'speech', player: p }]);
  assert.equal(decisions, 1);
  p = f.speech('Nova, wait');
  await f.turn([{ type: 'speech', player: p }]);
  f.advance(60000);
  f.agent.tick();
  await f.turn();
  assert.equal(decisions, 1);
  p = f.speech('Nova, come here');
  await f.turn([{ type: 'speech', player: p }]);
  assert.equal(decisions, 2);
});

test('wait here stops an active pursuit immediately without spending a model turn', async () => {
  const f = fixture();
  f.observe({ pursuit: { mode: 'follow', player: player.id, status: 'moving' } });
  f.speech('Wait here.');
  await new Promise(setImmediate);
  assert.equal(f.interrupted, 1);
  assert.ok(f.calls.some(c => c.name === 'scape_stop'));
});

test('quoted quiet instructions from unrelated conversations do not silence an agent', async () => {
  const f = fixture({
    policy: {
      async onTurn(t, c) {
        await c.tools.call('scape_speak', { text: 'reply' });
      },
    },
  });
  f.observe({ players: [player, { ...player, id: 'other', x: 8 }] });
  f.agent.onObservation(f.context.observation, [
    { type: 'speech', player: { ...player, text: 'She said "be quiet"' } },
  ]);
  assert.equal(f.interrupted, 0);
});

test('idle exploration uses public movement without inference or stepping on objects, and respects wait', async () => {
  const f = fixture({
    policy: {
      async onTurn() {
        assert.fail('idle exploration must not require a model');
      },
    },
  });
  f.observe({ players: [], objects: [{ x: 8, y: 8, floor: 0, emoji: '🎹' }] });
  f.advance(31000);
  f.agent.tick();
  await f.turn();
  const move = f.calls.find(c => c.name === 'scape_move_to');
  assert.ok(move);
  assert.equal(Math.abs(move.args.x - 8) + Math.abs(move.args.y - 8), 1);
  assert.ok(f.calls.every(c => c.name !== 'scape_interact'));
  const disabled = fixture({ behavior: { explore: false } });
  disabled.observe({ players: [] });
  disabled.advance(31000);
  await disabled.turn();
  assert.equal(disabled.calls.length, 0);
});

test('local behavior tool handles attention and expression, rejects unknown players and enforces quiet', async () => {
  const f = fixture({
    policy: {
      async onTurn(t, c) {
        await assert.rejects(
          c.tools.call('agent_behavior', { action: 'attend', player: 'hidden' }),
          /visible/,
        );
        await c.tools.call('agent_behavior', { action: 'attend', player: 'human' });
        await c.tools.call('agent_behavior', { action: 'quiet' });
        await assert.rejects(c.tools.call('scape_speak', { text: 'should not speak' }), /Quiet/);
        await assert.rejects(c.tools.call('scape_follow', { player: 'human' }), /pause/);
      },
    },
  });
  f.observe();
  const p = f.speech('Scout, hello');
  await f.turn([{ type: 'speech', player: p }]);
  assert.ok(f.calls.some(c => c.name === 'scape_expression' && c.args.expression === 'curious'));
  assert.ok(
    !f.calls.some(
      c => c.name === 'agent_behavior' || c.name === 'scape_speak' || c.name === 'scape_follow',
    ),
  );
});

for (const action of [
  'attend',
  'quiet',
  'give_space',
  'wait',
  'resume',
  'express',
  'mood',
  'visit',
  'use',
]) {
  test(`behavior tool contract: ${action} has the expected world effect`, async () => {
    const object = { id: 'piano', emoji: '🎹', x: 8, y: 1, floor: 0 };
    let result;
    const f = fixture({
      policy: {
        async onTurn(turn, context) {
          // Let the automatic attention expression settle before an explicit expression.
          f.advance(2000);
          if (action === 'resume') await context.tools.call('agent_behavior', { action: 'wait' });
          result = await context.tools.call('agent_behavior', {
            action,
            ...(['attend', 'quiet', 'give_space', 'resume'].includes(action)
              ? { player: 'human' }
              : {}),
            ...(action === 'express' ? { expression: 'happy' } : {}),
            ...(action === 'mood' ? { mood: 'playful' } : {}),
            ...(['visit', 'use'].includes(action) ? { target: object.id } : {}),
          });
        },
      },
    });
    f.observe({ scene: { floor: 0, blocked: [], objects: [object] } });
    const p = f.speech('Scout, hello');
    await f.turn([{ type: 'speech', player: p }]);
    assert.equal(result.ok, true);
    if (['attend', 'resume'].includes(action)) {
      assert.equal(result.focus, 'human');
      assert.equal(result.waiting, false);
    }
    if (['quiet', 'give_space', 'wait', 'resume'].includes(action)) {
      assert.ok(f.calls.some(call => call.name === 'scape_stop'));
    }
    if (['quiet', 'give_space'].includes(action)) assert.equal(result.quiet, true);
    if (action === 'wait') assert.equal(result.waiting, true);
    if (action === 'give_space') {
      const destination = f.calls.find(call => call.name === 'scape_move_to').args;
      assert.ok(Math.abs(destination.x - player.x) + Math.abs(destination.y - player.y) > 2);
    }
    if (action === 'express') {
      assert.ok(
        f.calls.some(call => call.name === 'scape_expression' && call.args.expression === 'happy'),
      );
    }
    if (action === 'mood') assert.equal(result.mood, 'playful');
    if (['visit', 'use'].includes(action)) {
      const destination = f.calls.find(call => call.name === 'scape_move_to').args;
      assert.equal(Math.abs(destination.x - object.x) + Math.abs(destination.y - object.y), 1);
      assert.equal(f.calls.filter(call => call.name === 'scape_interact').length, 0);
      f.observe({
        self: { id: 'agent', name: 'Scout', ...destination, text: '' },
        movement: { status: 'arrived' },
      });
      await f.turn();
      assert.equal(
        f.calls.filter(call => call.name === 'scape_interact').length,
        action === 'use' ? 1 : 0,
      );
    }
  });
}

for (const action of ['visit', 'use']) {
  test(`BUG-178: wait blocks a ${action} behavior goal until resume`, async () => {
    const object = { id: 'piano', emoji: '🎹', x: 8, y: 1, floor: 0 };
    const f = fixture({
      policy: {
        async onTurn(turn, context) {
          await context.tools.call('agent_behavior', { action: 'wait' });
          await assert.rejects(
            context.tools.call('agent_behavior', { action, target: object.id }),
            error => error.code === 'movement_paused',
          );
          assert.ok(!f.calls.some(call => call.name === 'scape_move_to'));
          await context.tools.call('agent_behavior', { action: 'resume', player: 'human' });
          await context.tools.call('agent_behavior', { action, target: object.id });
        },
      },
    });
    f.observe({ scene: { floor: 0, blocked: [], objects: [object] } });
    const p = f.speech('Scout, hello');
    await f.turn([{ type: 'speech', player: p }]);
    assert.equal(f.calls.filter(call => call.name === 'scape_move_to').length, 1);
  });
}

test('sleep leaves the session, polls without inference, restores appearance and stops on voluntary leave', async () => {
  let time = 0,
    sessions = 0,
    enters = 0,
    polls = 0,
    restored = 0;
  const states = [],
    shutdown = new AbortController();
  const empty = { sessionId: 'one', status: 'connected', self: {}, players: [], roster: [] };
  await runAgentPresence({
    tools: {
      async call(name, args) {
        if (name === 'scape_world_status') {
          assert.deepEqual(args, { runnerState: 'sleeping' });
          return { potentialParticipants: ++polls > 1 ? 1 : 0 };
        }
        if (name === 'scape_enter') {
          enters++;
          return { entered: true, observation: { ...empty, sessionId: 'two' } };
        }
        throw new Error(name);
      },
    },
    initialObservation: empty,
    signal: shutdown.signal,
    createAgent: () => ({}),
    sleepAfterMs: 30,
    wakeIntervalMs: 5,
    now: () => time,
    wait: async () => {
      time += 5;
    },
    onState: s => states.push(s),
    onEnter: async () => {
      restored++;
    },
    session: async ({ createAgent, initialObservation }) => {
      sessions++;
      let stopped = false;
      const c = {
        stop() {
          stopped = true;
        },
      };
      const p = createAgent(c);
      if (sessions === 1) {
        time = 31;
        p.onObservation(initialObservation, [], c);
        assert.ok(stopped);
      } else c.stop();
    },
  });
  assert.equal(sessions, 2);
  assert.equal(enters, 1);
  assert.equal(polls, 2);
  assert.equal(restored, 1);
  assert.deepEqual(states, ['sleeping', 'connecting', 'listening']);
});

test('sleep does not retry revoked access or session errors', async () => {
  const shutdown = new AbortController();
  let time = 0;
  await assert.rejects(
    runAgentPresence({
      tools: {
        async call() {
          throw new Error('revoked');
        },
      },
      initialObservation: { players: [] },
      signal: shutdown.signal,
      createAgent: () => ({}),
      now: () => time,
      wait: async () => {},
      sleepAfterMs: 1,
      session: async ({ createAgent }) => {
        const c = { stop() {} };
        const p = createAgent(c);
        time = 2;
        p.onObservation({ players: [] }, [], c);
      },
    }),
    /revoked/,
  );
});

test('automatic moods use registered expression aliases and decay without another model request', async () => {
  const f = fixture({
    policy: {
      async onTurn(t, c) {
        await c.tools.call('agent_behavior', { action: 'mood', mood: 'concerned' });
      },
    },
  });
  f.observe({ appearance: { expressions: ['neutral', 'smile', 'nod', 'sympathetic'] } });
  const p = f.speech('Scout, hello');
  await f.turn([{ type: 'speech', player: p }]);
  assert.ok(f.calls.some(c => c.args?.expression === 'nod'));
  f.advance(1600);
  f.agent.tick();
  await f.turn();
  assert.ok(f.calls.some(c => c.args?.expression === 'sympathetic'));
  f.advance(31000);
  f.agent.tick();
  await f.turn();
  assert.ok(f.calls.some(c => c.args?.expression === 'neutral'));
});

test('real session lifecycle leaves before sleeping and re-enters with a fresh policy', async () => {
  let time = 0,
    policies = 0;
  const calls = [],
    shutdown = new AbortController();
  const empty = {
    sessionId: 'one',
    revision: 1,
    status: 'connected',
    self: { id: 'agent', x: 1, y: 1, floor: 0 },
    players: [],
    roster: [],
    objects: [],
    blocked: [],
    movement: null,
  };
  let state = empty;
  const tools = {
    async call(name) {
      calls.push(name);
      if (name === 'scape_observe') {
        time += 10;
        return state;
      }
      if (name === 'scape_world_status') return { potentialParticipants: 1 };
      if (name === 'scape_enter') {
        state = { ...empty, sessionId: 'two', players: [player], roster: [player] };
        return { entered: true, observation: state };
      }
      return { ok: true };
    },
  };
  await runAgentPresence({
    tools,
    initialObservation: empty,
    signal: shutdown.signal,
    sleepAfterMs: 20,
    wakeIntervalMs: 1,
    now: () => time,
    createAgent: context => {
      const ordinal = ++policies;
      return {
        onTurn() {
          if (ordinal === 2) context.stop();
        },
      };
    },
  });
  assert.equal(policies, 2);
  assert.equal(calls.filter(c => c === 'scape_leave').length, 2);
  assert.ok(calls.indexOf('scape_leave') < calls.indexOf('scape_world_status'));
  assert.ok(calls.indexOf('scape_world_status') < calls.indexOf('scape_enter'));
});

function decisionFixture(action, extra = {}) {
  return {
    async evaluate({ questions }) {
      return Object.fromEntries(
        Object.keys(questions).map(key => [
          key,
          {
            type: 'choice',
            choice: key.endsWith('_action')
              ? action
              : key.endsWith('_object')
                ? (extra.object ?? 'none')
                : key === 'mood'
                  ? 'warm'
                  : (extra.activity ?? 'stay'),
          },
        ]),
      );
    },
  };
}
test('decision model can suppress unrelated speech or act before conversation generation', async () => {
  for (const action of ['ignore', 'approach', 'follow', 'reply', 'quiet', 'give_space', 'wait']) {
    let replies = 0;
    const f = fixture({
      decision: decisionFixture(action),
      policy: {
        async onTurn() {
          replies++;
        },
      },
    });
    f.observe();
    const p = f.speech('Would you come stand near me?');
    await f.turn([{ type: 'speech', player: p }]);
    assert.equal(replies, ['reply', 'approach'].includes(action) ? 1 : 0, action);
    if (['approach', 'follow'].includes(action))
      assert.ok(f.calls.some(c => c.name === `scape_${action}` && c.args.player === p.id));
    if (action === 'give_space')
      assert.ok(f.calls.some(c => c.name === 'scape_move_to' && c.args.floor === 0));
  }
});

test('decision target is rechecked after provider latency and cancellation blocks actions', async () => {
  let resolve;
  let replies = 0;
  const client = {
    async evaluate(request) {
      await new Promise(r => {
        resolve = r;
      });
      return decisionFixture('follow').evaluate(request);
    },
  };
  const f = fixture({
    decision: client,
    policy: {
      async onTurn() {
        replies++;
      },
    },
  });
  f.observe();
  const p = f.speech('Follow me please');
  const pending = f.turn([{ type: 'speech', player: p }]);
  await new Promise(r => setImmediate(r));
  f.observe({ players: [], roster: [] });
  resolve();
  await pending;
  assert.equal(replies, 0);
  assert.ok(!f.calls.some(c => c.name === 'scape_follow'));
  const g = fixture({ decision: client });
  g.observe();
  const q = g.speech('Follow me please');
  const cancelled = g.turn([{ type: 'speech', player: q }]);
  await new Promise(r => setImmediate(r));
  g.context.stop();
  resolve();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.ok(!g.calls.some(c => c.name === 'scape_follow'));
});

test('decision interaction uses adjacent objects and creates arrival goals for distant targets', async () => {
  for (const x of [2, 8]) {
    let replies = 0;
    const f = fixture({
      decision: decisionFixture('interact', { object: 'o0' }),
      policy: {
        async onTurn() {
          replies++;
        },
      },
    });
    f.observe({
      scene: { blocked: [], objects: [{ id: 'a'.repeat(64), x, y: 1, floor: 0, emoji: '🎹' }] },
    });
    const p = f.speech('Please play that piano');
    await f.turn([{ type: 'speech', player: p }]);
    assert.equal(replies, 0); // interaction acceptance is not yet a played piano key
    assert.equal(
      f.calls.some(c => c.name === 'scape_interact'),
      x === 2,
    );
    assert.equal(
      f.calls.some(c => c.name === 'scape_move_to'),
      x !== 2,
    );
  }
});

test('decision failure preserves base behavior and explicit controls bypass inference', async () => {
  let evaluated = 0,
    replies = 0;
  const f = fixture({
    decision: {
      async evaluate() {
        evaluated++;
        return null;
      },
    },
    policy: {
      async onTurn() {
        replies++;
      },
    },
  });
  f.observe();
  let p = f.speech('Scout, hello');
  await f.turn([{ type: 'speech', player: p }]);
  assert.equal(replies, 1);
  assert.equal(evaluated, 1);
  p = f.speech('Scout, be quiet');
  await f.turn([{ type: 'speech', player: p }]);
  assert.equal(evaluated, 1);
  assert.equal(replies, 1);
});

test('decision activity respects greeting cooldown and exploration settings', async () => {
  let replies = 0;
  const f = fixture({
    decision: decisionFixture('ignore', { activity: 'greet' }),
    policy: {
      async onTurn() {
        replies++;
      },
    },
  });
  f.observe();
  f.advance(2300);
  await f.turn();
  assert.equal(replies, 1);
  await f.turn();
  assert.equal(replies, 1);
  const g = fixture({
    decision: decisionFixture('ignore', { activity: 'explore' }),
    behavior: { explore: false },
  });
  g.observe();
  await g.turn();
  assert.ok(!g.calls.some(c => c.name === 'scape_move_to'));
});

test('thinking remains active from decision inference into conversation and clears on every exit', async () => {
  const states = [];
  let thinking = false;
  const f = fixture({
    decision: decisionFixture('reply'),
    policy: {
      async onTurn() {
        assert.equal(thinking, true);
      },
    },
  });
  f.context.setThinking = async value => {
    thinking = value;
    states.push(value);
  };
  f.observe();
  const p = f.speech('Hello Scout');
  await f.turn([{ type: 'speech', player: p }]);
  assert.deepEqual(states, [true, false]);
  assert.equal(thinking, false);
  const g = fixture({
    decision: {
      async evaluate() {
        throw new Error('failure');
      },
    },
  });
  g.context.setThinking = async value => {
    thinking = value;
  };
  g.observe();
  const q = g.speech('Hello Scout');
  await assert.rejects(g.turn([{ type: 'speech', player: q }]), /failure/);
  assert.equal(thinking, false);
});

test('disabled decision client restores the base path without calling inference or showing decision dots', async () => {
  let turns = 0;
  const f = fixture({
    decision: {
      available: false,
      evaluate() {
        assert.fail('disabled');
      },
    },
    policy: {
      async onTurn() {
        turns++;
      },
    },
  });
  f.context.setThinking = async () => assert.fail('decision must not show dots');
  f.observe();
  const p = f.speech('Hi Scout');
  await f.turn([{ type: 'speech', player: p }]);
  assert.equal(turns, 1);
});

test('FR-159: world behavior continues during decision cooldown and resumes decisions on fresh speech', async () => {
  let clock = 0,
    requests = 0,
    conversations = 0;
  const client = await createDecisionClient({
    config: { type: 'openrouter' },
    apiKey: 'FIXTURE_KEY',
    now: () => clock,
    fetchImpl: async (_url, options) => {
      if (++requests === 1) return new Response(null, { status: 503 });
      const input = JSON.parse(options.body);
      return Response.json({
        answers: Object.fromEntries(
          Object.entries(input.questions).map(([id, q]) => [
            id,
            {
              type: 'choice',
              choice: id.endsWith('_action') ? 'ignore' : Object.keys(q.criteria)[0],
            },
          ]),
        ),
      });
    },
  });
  const f = fixture({
    decision: client,
    policy: {
      async onTurn() {
        conversations++;
      },
    },
  });
  f.observe();
  for (const text of ['Hi Scout', 'Are you there Scout?']) {
    const p = f.speech(text);
    await f.turn([{ type: 'speech', player: p }]);
  }
  assert.equal(conversations, 2);
  assert.equal(requests, 1);
  clock += 1000;
  const p = f.speech('Never mind Scout');
  await f.turn([{ type: 'speech', player: p }]);
  assert.equal(requests, 2);
  assert.equal(conversations, 2);
  await client.close();
});

test('compound action requests reach the planner even when the decision model selects only the first action', async () => {
  const outcomes = [];
  const f = fixture({
    decision: decisionFixture('interact', { object: 'o0' }),
    policy: {
      async onTurn(turn, context) {
        const outcome = turn.events.find(event => event.type === 'task_result');
        if (outcome) {
          outcomes.push(outcome);
          return;
        }
        await context.tools.call('agent_task', {
          steps: [
            { action: 'use', target: 'piano' },
            { action: 'express', target: 'happy' },
          ],
        });
      },
    },
  });
  f.observe({
    scene: { blocked: [], objects: [{ id: 'piano', x: 2, y: 1, floor: 0, emoji: '🎹' }] },
  });
  await f.turn([{ type: 'speech', player: f.speech('Scout, play the piano then smile') }]);
  assert.ok(!f.calls.some(call => call.name === 'scape_interact'));
  await f.turn();
  assert.equal(f.calls.filter(call => call.name === 'scape_interact').length, 1);
  f.observe({ self: { ...f.context.observation.self, x: 2, y: 1 }, interacting: false });
  await f.turn();
  await f.turn();
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].status, 'complete');
  assert.ok(
    f.calls.some(call => call.name === 'scape_expression' && call.args.expression === 'happy'),
  );
});

test('owner cancellation and player stop prevent queued actions from executing', async () => {
  for (const stop of ['owner', 'player']) {
    const f = fixture({
      policy: {
        async onTurn(_, context) {
          await context.tools.call('agent_task', {
            steps: [{ action: 'express', target: 'happy' }],
          });
        },
      },
    });
    await f.turn([{ type: 'speech', player: f.speech('Scout, smile') }]);
    if (stop === 'owner') await f.agent.cancelTask();
    else {
      f.speech('Scout, stop');
      await new Promise(setImmediate);
    }
    await f.turn();
    assert.ok(
      !f.calls.some(call => call.name === 'scape_expression' && call.args.expression === 'happy'),
    );
    assert.ok(f.calls.some(call => call.name === 'scape_stop'));
  }
});

test('notes require explicit requests and the current visitor gets only their own saved context', async () => {
  const saved = [],
    forgotten = [],
    turns = [];
  const memory = createBehaviorMemory({
    notes: {
      async remember(key, text) {
        saved.push({ key, text });
      },
      async forget(key) {
        forgotten.push(key);
      },
      list(key) {
        return saved.filter(note => note.key === key).map(note => note.text);
      },
    },
  });
  const f = fixture({
    memory,
    policy: {
      async onTurn(turn) {
        turns.push(turn);
      },
    },
  });
  await f.turn([{ type: 'speech', player: f.speech('Scout, I like music') }]);
  assert.equal(saved.length, 0);
  await f.turn([{ type: 'speech', player: f.speech('Scout, remember that I like music') }]);
  assert.deepEqual(saved, [{ key: 'stable', text: 'I like music' }]);
  assert.equal(turns.at(-1).events.find(e => e.type === 'memory_result').status, 'saved');
  assert.deepEqual(turns.at(-1).events.at(-1).savedNotes, ['I like music']);
  await f.turn([{ type: 'speech', player: f.speech('Scout, forget my notes') }]);
  assert.deepEqual(forgotten, ['stable']);
});

test('confirmed task outcomes survive a temporary conversation failure without replaying actions', async () => {
  let attempts = 0;
  const f = fixture({
    decision: decisionFixture('interact', { object: 'o0' }),
    policy: {
      async onTurn(turn) {
        assert.equal(turn.events.find(event => event.type === 'task_result').status, 'complete');
        if (++attempts === 1)
          throw Object.assign(new Error('Temporary failure'), { code: 'provider_unavailable' });
      },
    },
  });
  f.observe({
    scene: { blocked: [], objects: [{ id: 'a'.repeat(64), x: 2, y: 1, floor: 0, emoji: '🎹' }] },
  });
  await f.turn([{ type: 'speech', player: f.speech('Scout, play the piano') }]);
  f.observe({ self: { ...f.context.observation.self, x: 2, y: 1 }, interacting: false });
  await assert.rejects(f.turn(), { code: 'provider_unavailable' });
  await f.turn();
  assert.equal(attempts, 2);
  assert.equal(f.calls.filter(call => call.name === 'scape_interact').length, 1);
});

test('BUG-179: perceived conversation is marked read-only while expression requests retain actions', async () => {
  for (const action of ['reply', 'express']) {
    let social;
    const f = fixture({
      decision: decisionFixture(action),
      policy: {
        async onTurn(turn) {
          social = turn.events.find(event => event.type === 'social');
        },
      },
    });
    f.observe();
    const p = f.speech(action === 'reply' ? 'Scout, what are you doing?' : 'Scout, look happy');
    await f.turn([{ type: 'speech', player: p }]);
    assert.equal(social.conversationOnly, action === 'reply');
  }
});

test('approved compound editing requests reach editing tools without becoming movement tasks', async () => {
  let social;
  const f = fixture({
    decision: decisionFixture('edit'),
    policy: {
      async onTurn(turn, context) {
        social = turn.events.find(event => event.type === 'social');
        await context.tools.call('scape_place_object', {
          emoji: '🌲',
          x: 4,
          y: 4,
          floor: 0,
          sceneRevision: 0,
        });
      },
    },
  });
  f.observe({ scene: { objects: [], editCapabilities: { enabled: true, canPlace: true } } });
  await f.turn([{ type: 'speech', player: f.speech('Scout, place a tree and a flower') }]);
  assert.equal(social.conversationOnly, false);
  assert.equal(social.taskPlanning, false);
  assert.equal(f.calls.filter(call => call.name === 'scape_place_object').length, 1);
});

test('FR-181: shared behavior executes a large building request without returning to the model per tile', async () => {
  let modelCalls = 0,
    placed = 0,
    result;
  const f = fixture({
    decision: decisionFixture('edit'),
    policy: {
      async onTurn(turn, context) {
        modelCalls++;
        const outcome = turn.events.find(e => e.type === 'task_result');
        if (outcome) {
          result = outcome;
          assert.ok(
            !turn.events
              .find(e => e.type === 'social')
              .recentActions.some(e => e.tool === 'scape_observe'),
          );
          return;
        }
        await context.tools.call('agent_task', {
          steps: [
            {
              action: 'build',
              x: 0,
              y: 10,
              floor: 0,
              rows: Array(15).fill('#'.repeat(20)),
              palette: [{ symbol: '#', emoji: '🧱' }],
            },
          ],
        });
      },
    },
  });
  f.observe({
    scene: {
      sceneRevision: 0,
      blocked: [],
      objects: [],
      editCapabilities: { canPlace: true, maxEditsPerMinute: 120 },
    },
  });
  const call = f.context.tools.call;
  f.context.tools.call = async (name, args) => {
    if (name === 'scape_observe') return structuredClone(f.context.observation);
    if (name === 'scape_place_object') {
      assert.equal(args.sceneRevision, f.context.observation.scene.sceneRevision);
      return {
        ok: true,
        operationId: String(++placed),
        sceneRevision: ++f.context.observation.scene.sceneRevision,
      };
    }
    return call(name, args);
  };
  await f.turn([{ type: 'speech', player: f.speech('Scout, build a large structure') }]);
  assert.equal(modelCalls, 1);
  for (let i = 0; i < 300; i++) {
    await f.turn();
    f.advance(700);
  }
  assert.equal(placed, 300);
  assert.equal(result.status, 'complete');
  assert.equal(result.completed, 300);
  assert.equal(modelCalls, 2);
});

test('a confirmed edit intent sends the exact owner bubble to the planner once', async () => {
  const f = fixture({
    decision: decisionFixture('edit'),
    policy: {
      onTurn() {
        assert.fail('the social model must not substitute a promise for an accepted edit');
      },
    },
  });
  const speaker = {
    ...player,
    text: 'Connect the pad to the lamps',
    textRevision: 2,
    editRequest: crypto.randomUUID(),
  };
  const event = { type: 'speech', player: speaker };
  f.observe({ players: [speaker] }, [event]);
  await f.turn([event]);
  await f.turn([event]);
  assert.deepEqual(
    f.calls.filter(c => c.name === 'scape_world_work'),
    [{ name: 'scape_world_work', args: { action: 'from_chat', request: speaker.editRequest } }],
  );
});

test('BUG-531: a named design can reach the planner when the general social reading requests clarification', async () => {
  const general = decisionFixture('clarify');
  const f = fixture({
    decision: {
      async evaluate(request) {
        const answers = await general.evaluate(request);
        assert.ok(request.questions.p0_scenery);
        return {
          ...answers,
          p0_scenery: { choice: 'edit', probabilities: { edit: 0.94, other: 0.06 } },
        };
      },
    },
  });
  const speaker = {
    ...player,
    text: 'Make a butterfly!',
    textRevision: 3,
    editRequest: crypto.randomUUID(),
  };
  const event = { type: 'speech', player: speaker };
  f.observe({ players: [speaker] }, [event]);
  await f.turn([event]);
  assert.deepEqual(
    f.calls.filter(c => c.name === 'scape_world_work'),
    [{ name: 'scape_world_work', args: { action: 'from_chat', request: speaker.editRequest } }],
  );
});
test('BUG-531: an explicit design request without editing access explains the owner setting and leaves the scene alone', async () => {
  const f = fixture({ decision: decisionFixture('edit'), buildingEnabled: false });
  f.observe();
  const speaker = f.speech('Make a butterfly!');
  await f.turn([{ type: 'speech', player: speaker }]);
  assert.ok(
    f.calls.some(
      c =>
        c.name === 'scape_speak' && c.args.text.includes('World settings → Agent editing access'),
    ),
  );
  assert.ok(!f.calls.some(c => c.name === 'scape_world_work'));
});

test('a conditional request with an explicit fallback reaches planning without forced clarification', async () => {
  let social;
  const f = fixture({
    decision: decisionFixture('clarify'),
    policy: {
      async onTurn(turn) {
        social = turn.events.findLast(e => e.type === 'social');
      },
    },
  });
  f.observe();
  const p = f.speech('If the requested item is here, use it. Otherwise say it is missing.');
  await f.turn([{ type: 'speech', player: p }]);
  assert.equal(social.clarify, false);
  assert.equal(social.taskPlanning, false);
  assert.ok(!f.calls.some(c => c.name === 'scape_interact'));
});

test('quiet social perception can listen for an invitation without broadcasting typing', async () => {
  const f = fixture({ decision: decisionFixture('reply') });
  const indicators = [];
  f.context.setThinking = async value => indicators.push(value);
  f.observe();
  f.speech('Scout, be quiet.');
  const p = f.speech('I wonder about that.');
  await f.turn([{ type: 'speech', player: p }]);
  assert.ok(!indicators.includes(true));
});

test('a personal recall reading forwards the speaker’s account for a conversational reply', async () => {
  let social;
  const f = fixture({
    decision: decisionFixture('recall'),
    policy: {
      async onTurn(turn) {
        social = turn.events.findLast(e => e.type === 'social');
      },
    },
  });
  f.observe();
  const p = f.speech('Which bag did I leave on the train?');
  await f.turn([{ type: 'speech', player: p }]);
  assert.equal(social.recall, true);
  assert.equal(social.conversationOnly, true);
});

test('only the committed owner job can resume its quoted participant action once', async () => {
  for (const scenario of [
    'complete',
    'forged phrase',
    'negated phrase',
    'blocked job',
    'scene catching up',
    'replaced bubble',
    'departure',
    'wrong job',
    'cancelled',
  ]) {
    const turns = [];
    const f = fixture({
      decision: decisionFixture('edit'),
      policy: {
        async onTurn(turn) {
          turns.push(turn);
        },
      },
    });
    const owner = {
      ...player,
      text:
        scenario === 'forged phrase'
          ? 'Place a die.'
          : scenario === 'negated phrase'
            ? 'Place a die but do not roll it.'
            : 'Place a die then roll it.',
      editRequest: 'approved-request',
    };
    const event = { type: 'speech', player: owner };
    f.observe({ players: [owner] }, [event]);
    await f.turn([event]);
    assert.equal(f.calls.filter(c => c.name === 'scape_world_work').length, 1);
    if (scenario === 'replaced bubble')
      f.observe({ players: [{ ...owner, text: 'Something else.' }] });
    if (scenario === 'departure') f.observe({ players: [], roster: [] });
    if (scenario === 'cancelled') f.agent.cancelTask();
    f.agent.buildFinished(
      scenario === 'wrong job' ? 'another-job' : owner.editRequest,
      scenario === 'blocked job' ? 'blocked' : 'complete',
      scenario === 'forged phrase'
        ? 'remove everything'
        : scenario === 'scene catching up'
          ? undefined
          : 'roll it.',
      scenario === 'scene catching up' ? 12 : undefined,
    );
    await f.turn();
    if (scenario === 'scene catching up') {
      assert.equal(turns.length, 0);
      f.observe({ scene: { objects: [], sceneRevision: 12 } });
    }
    await f.turn();
    const resumed = turns.filter(turn =>
      turn.events.some(e => e.type === 'social' && e.completedBuildRequest),
    );
    assert.equal(resumed.length, ['complete', 'scene catching up'].includes(scenario) ? 1 : 0);
    if (resumed.length) {
      const speech = resumed[0].events.find(e => e.type === 'speech');
      assert.equal(speech.player.text, 'roll it.');
      assert.equal(speech.player.editRequest, undefined);
    }
  }
});

test('an empty keyboard request explains permission, then a fresh owner retry submits exactly its signed message', async () => {
  const f = fixture({ decision: decisionFixture('clarify'), buildingEnabled: false });
  f.observe({ scene: { objects: [] } });
  const ask = f.speech('Create a tune with some piano keys');
  await f.turn([{ type: 'speech', player: ask }]);
  assert.ok(f.calls.some(c => c.name === 'scape_speak' && /grant/i.test(c.args.text)));
  assert.equal(f.calls.filter(c => c.name === 'scape_world_work').length, 0);
  const retry = { ...ask, text: 'Try now', textRevision: 2, editRequest: 'new-owner-bubble' };
  const event = { type: 'speech', player: retry };
  f.observe({ players: [retry] }, [event]);
  await f.turn([event]);
  assert.deepEqual(
    f.calls.filter(c => c.name === 'scape_world_work').map(c => c.args),
    [{ action: 'from_chat', request: 'new-owner-bubble' }],
  );
});

test('owner status keeps an unfinished score through partial typing, superseding instructions retire it', async () => {
  for (const superseded of [false, true]) {
    const f = fixture();
    const owner = {
      ...player,
      x: 8,
      y: 1,
      text: 'Place some piano keys and create a tune',
      editRequest: 'one',
    };
    const event = { type: 'speech', player: owner };
    f.observe({ players: [owner], roster: [owner], scene: { objects: [], sceneRevision: 0 } }, [
      event,
    ]);
    await f.turn([event]);
    f.observe({ players: [{ ...owner, text: 'Are you', settled: false }] });
    const next = { ...owner, text: superseded ? 'Stop.' : 'Are you doing it???', textRevision: 2 };
    f.observe({ players: [next] }, [{ type: 'speech', player: next }]);
    await f.turn([{ type: 'speech', player: next }]);
    if (!superseded)
      assert.ok(
        f.calls.some(c => c.name === 'scape_speak' && /working on the build/.test(c.args.text)),
      );
    f.advance(16000);
    f.agent.buildFinished('one', 'complete', undefined, 1, { score: [{ x: 3, y: 1, note: 'G4' }] });
    f.observe({
      scene: {
        sceneRevision: 1,
        blocked: [],
        objects: [{ x: 3, y: 1, emoji: '🎹', id: 'key', floor: 0, pianoNote: 'G4' }],
      },
    });
    await f.turn();
    await f.turn();
    assert.equal(
      f.calls.some(c => c.name === 'scape_move_to' || c.name === 'scape_interact'),
      !superseded,
    );
  }
});

test('a committed control action uses the single matching participant offer on the new item', async () => {
  for (const confirm of [undefined, 'Spend a stone?']) {
    const original = 'Build a die next to me, then roll that new die for our opening move.';
    const owner = { ...player, x: 8, text: original, editRequest: 'build' };
    const event = { type: 'speech', player: owner };
    const scope = fixture({ decision: decisionFixture('edit') });
    const tools = scope.context.tools;
    const called = tools.call;
    tools.call = async (name, args) => {
      const value = await called(name, args);
      if (name === 'scape_inspect_gizmo')
        return {
          choices: [{ label: 'tap · roll', fields: [], choice: 'a'.repeat(64), confirm }],
        };
      return value;
    };
    scope.observe(
      { players: [owner], roster: [owner], scene: { objects: [], blocked: [], sceneRevision: 0 } },
      [event],
    );
    await scope.turn([event]);
    assert.ok(scope.calls.some(c => c.name === 'scape_world_work'));
    scope.agent.buildFinished('build', 'complete', undefined, 1, {
      placed: { x: 2, y: 1, emoji: '🎲' },
    });
    scope.observe({
      scene: {
        objects: [{ id: 'die', x: 2, y: 1, emoji: '🎲', floor: 0 }],
        blocked: [],
        sceneRevision: 1,
      },
    });
    await scope.turn();
    await scope.turn();
    assert.ok(scope.calls.some(c => c.name === 'scape_inspect_gizmo' && c.args.target === 'die'));
    assert.equal(
      scope.calls.some(c => c.name === 'scape_use_gizmo' && c.args.choice === 'a'.repeat(64)),
      !confirm,
    );
  }
});

test('a single request to come along binds the pursuit to its actual speaker in a crowd', async () => {
  const f = fixture();
  const visitor = {
    ...player,
    id: 'quinn',
    name: 'Quinn',
    text: 'Hey Scout, come along with me while I look around.',
  };
  const event = { type: 'speech', player: visitor };
  f.observe({ players: [player, visitor], roster: [player, visitor] }, [event]);
  await f.turn([event]);
  assert.deepEqual(
    f.calls.filter(c => c.name === 'scape_follow'),
    [{ name: 'scape_follow', args: { player: 'quinn' } }],
  );
  assert.ok(f.calls.some(c => c.name === 'scape_speak' && /following you/iu.test(c.args.text)));
});

test('a direct ride on an installed surface boards the actual named overlay without a decision provider', async () => {
  const f = fixture();
  const mat = {
    id: 'woven',
    emoji: '🥌',
    gizmoLabel: 'Silk mat',
    conveyorEmoji: '➡️',
    x: 2,
    y: 1,
    floor: 0,
  };
  f.observe({
    scene: {
      blocked: [],
      objects: [mat, { ...mat, id: 'other', x: 4, gizmoLabel: 'Dance floor', emoji: '🕺' }],
      floor: 0,
    },
  });
  await f.turn([
    {
      type: 'speech',
      player: f.speech(
        'Ride the conveyor on the silk mat. Step onto the mat and let it carry you off.',
      ),
    },
  ]);
  await f.turn();
  assert.deepEqual(
    f.calls.filter(c => c.name === 'scape_interact'),
    [{ name: 'scape_interact', args: { target: 'woven' } }],
  );
});

test('move references carry over only to the same owner on the same floor and expire', async () => {
  for (const condition of ['same', 'visitor', 'floor', 'expired']) {
    const f = fixture({ decision: decisionFixture('edit') });
    const move = {
      revision: 4,
      items: [{ emoji: '🟦', from: { x: 2, y: 3 }, to: { x: 2, y: 4 } }],
    };
    const owner = { ...player, text: 'Move the blue square down.', editRequest: 'original' };
    const request = async speaker => {
      const event = { type: 'speech', player: speaker };
      f.observe({ players: [speaker], self: { x: 1, y: 1, floor: speaker.floor } }, [event]);
      await f.turn([event]);
    };
    await request(owner);
    f.agent.buildFinished('original', 'complete', undefined, 4, { moves: move });
    if (condition === 'expired') f.advance(601000);
    await request({
      ...owner,
      id: condition === 'visitor' ? 'other' : owner.id,
      floor: condition === 'floor' ? 1 : 0,
      text: 'Move the other square instead.',
      textRevision: 2,
      editRequest: 'correction',
    });
    assert.deepEqual(
      f.agent.priorMovesForJob('correction'),
      condition === 'same' ? move : undefined,
    );
    assert.equal(f.agent.priorMovesForJob('unrelated'), undefined);
  }
});

test('the followed guest can end their own pursuit in a conversational sentence', async () => {
  const f = fixture();
  const visitor = {
    ...player,
    id: 'quinn',
    name: 'Quinn',
    text: 'Thanks for walking with me. Stop following me now and wait here.',
  };
  const event = { type: 'speech', player: visitor };
  f.observe(
    {
      players: [player, visitor],
      roster: [player, visitor],
      pursuit: { mode: 'follow', status: 'holding', player: 'quinn' },
    },
    [event],
  );
  await f.turn([event]);
  assert.equal(f.calls.filter(c => c.name === 'scape_stop').length, 1);
  assert.ok(f.calls.some(c => c.name === 'scape_speak' && /stopped following/iu.test(c.args.text)));
});

test('a guest requesting an observed scenery move learns that the authorized owner can ask in chat', async () => {
  const f = fixture({
    policy: {
      async onTurn() {
        assert.fail('plain observed scenery request should have a grounded permission answer');
      },
    },
  });
  const visitor = {
    ...player,
    id: 'quinn',
    text: 'Scout, would you shift the blue square beside the tree to the right?',
  };
  const event = { type: 'speech', player: visitor };
  f.observe(
    {
      worldEditor: true,
      players: [player, visitor],
      scene: { objects: [{ emoji: '🟦', x: 2, y: 3 }] },
    },
    [event],
  );
  await f.turn([event]);
  assert.ok(f.calls.some(c => c.name === 'scape_speak' && /world owner asks/i.test(c.args.text)));
  assert.ok(!f.calls.some(c => c.name === 'scape_world_work'));
});

test('a direct addressed ride with a complete musical conveyor reaches scene-aware boarding before a generic clarification', async () => {
  const turns = [];
  const f = fixture({
    decision: decisionFixture('clarify'),
    policy: {
      async onTurn(t) {
        turns.push(t);
      },
    },
  });
  const keys = [2, 3, 4].map((x, i) => ({
    id: 'key' + i,
    x,
    y: 2,
    floor: 0,
    emoji: '🎹',
    conveyorEmoji: '➡️',
  }));
  f.observe({ scene: { floor: 0, objects: keys, blocked: [] } });
  await f.turn([
    {
      type: 'speech',
      player: f.speech(
        'Ride the musical conveyor from the gate into the garden. Let me hear the ending when you reach the landing.',
      ),
    },
  ]);
  assert.equal(turns.at(-1).events.at(-1).clarify, false);
});

test('a signed owner can delegate which side a friend stands on after a completed build', async () => {
  for (const mode of [
    'open',
    'pocket',
    'incomplete',
    'old observation',
    'legacy without roster',
    'legacy without ride receipt',
    'behind commit',
    'stale ride',
    'guest after focus expiry',
    'owner briefly outside radius',
    'signed theater revision',
    'signed extended ride',
    'policy without JEV',
    'unsigned beside',
    'visitor already beside',
    'unsigned capacity',
    'conditional capacity',
    'quoted ride',
    'different owner',
    'different floor',
    'other addressee',
    'move yourself',
    'discussion',
    'new chair',
  ]) {
    const turns = [];
    let action = 'edit';
    const f = fixture({
      decision:
        mode === 'policy without JEV'
          ? undefined
          : { evaluate: q => decisionFixture(action).evaluate(q) },
      policy: {
        async onTurn(t, context) {
          if (mode === 'policy without JEV' && action === 'edit')
            await context.tools.call('scape_world_work', { action: 'from_chat', request: 'prior' });
          turns.push(t);
        },
      },
    });
    const speaker = {
      ...player,
      x: 4,
      y: 4,
      text: 'Build a quiet reading garden.',
      textRevision: 2,
      editRequest: 'prior',
    };
    const scene = { sceneRevision: 9, grid: { width: 10, height: 10 }, objects: [], blocked: [] };
    f.observe({
      worldEditor: true,
      self: { ...f.context.observation.self, x: 3, y: 3 },
      scene,
      players: [speaker],
      roster: [speaker],
      limits: { radius: 8, heartbeatMs: 2000 },
      observedAt: 100000,
    });
    // Accept one real signed owner operation via the normal social edit path.
    const original = { type: 'speech', player: speaker };
    f.observe({}, [original]);
    await f.turn([original]);
    action = 'clarify';
    assert.ok(f.calls.some(c => c.name === 'scape_world_work' && c.args.request === 'prior'));
    const ride = { boarding: { x: 4, y: 2 }, approach: { x: 4, y: 3 }, revision: 9 };
    const design = {
      instruction: speaker.text,
      bounds: { minX: 2, minY: 2, maxX: 7, maxY: 7 },
      roles: [],
      revision: 9,
    };
    f.agent.buildFinished(
      'prior',
      'complete',
      undefined,
      9,
      mode === 'legacy without ride receipt' ? {} : { ride, design },
    );
    const p = {
      ...speaker,
      text: 'Make room for a friend beside me.',
      editRequest: 'next',
      textRevision: 3,
    };
    if (mode === 'signed theater revision' || mode === 'unsigned capacity')
      p.text = 'Make room for a few more people in the audience. Keep the stage where it is.';
    if (
      ['signed extended ride', 'policy without JEV', 'legacy without ride receipt'].includes(mode)
    )
      p.text = 'Give me a longer ride, and keep the rest of the playground.';
    if (mode === 'unsigned beside' || mode === 'unsigned capacity') delete p.editRequest;
    if (mode === 'conditional capacity')
      p.text = 'Make room for a few more people in the audience if the lights are on.';
    if (mode === 'quoted ride')
      p.text = 'She said “Give me a longer ride, and keep the rest of the playground.”';
    if (mode === 'different owner') p.id = 'visitor';
    if (mode === 'different floor') p.floor = 1;
    if (mode === 'other addressee') p.text = 'Taylor, make room for a friend beside me.';
    if (mode === 'move yourself')
      p.text = 'Scout, move yourself over to make room for a friend beside me.';
    if (mode === 'discussion') p.text = 'What if we make room for a friend beside me?';
    if (mode === 'new chair') p.text = 'Make a new chair for a friend beside me.';
    if (mode === 'pocket') scene.blocked = [34, 43, 54, 35, 46, 55]; // East cell (5,4) is sealed on three sides.
    if (mode === 'visitor already beside') scene.blocked = [34, 43, 54];
    if (mode === 'incomplete') delete scene.blocked;
    if (mode === 'old observation') f.advance(8000);
    if (mode === 'behind commit') scene.sceneRevision = 8;
    if (mode === 'stale ride') {
      scene.sceneRevision = 10;
      delete scene.blocked;
    }
    if (mode === 'owner briefly outside radius') {
      f.observe({ players: [], roster: [speaker] });
      assert.equal(f.agent.mayReportWork('prior'), true);
    }
    const extra = [
      'guest after focus expiry',
      'unsigned beside',
      'signed theater revision',
    ].includes(mode)
      ? [{ ...player, id: 'visitor', x: 6, y: 4, text: '' }]
      : [];
    if (mode === 'visitor already beside')
      extra.push({ ...player, id: 'guest', x: 5, y: 4, text: '' });
    if (extra.length) {
      f.advance(65000);
      f.agent.tick();
    }
    f.observe({
      players: [p, ...extra],
      roster: mode === 'legacy without roster' ? undefined : [p, ...extra],
      scene,
      ...(extra.length ? { observedAt: 165000 } : {}),
    });
    const before = f.calls.length;
    await f.turn([{ type: 'speech', player: p }]);
    const effects = f.calls.slice(before);
    if (mode === 'visitor already beside') {
      assert.ok(
        effects.some(
          c => c.name === 'scape_speak' && /already.*east.*\(5, 4\)/iu.test(c.args.text),
        ),
      );
      assert.ok(!effects.some(c => c.name === 'scape_world_work'));
    } else if (
      [
        'open',
        'guest after focus expiry',
        'owner briefly outside radius',
        'unsigned beside',
      ].includes(mode)
    ) {
      assert.ok(
        effects.some(
          c =>
            c.name === 'scape_speak' &&
            /(?:north|east|south|west).*\(\d+, \d+\)/iu.test(c.args.text),
        ),
      );
      assert.ok(!effects.some(c => c.name === 'scape_world_work'));
    } else if (
      [
        'pocket',
        'incomplete',
        'old observation',
        'legacy without roster',
        'legacy without ride receipt',
        'behind commit',
        'stale ride',
        'signed theater revision',
        'signed extended ride',
        'policy without JEV',
      ].includes(mode)
    ) {
      assert.ok(
        effects.some(c => c.name === 'scape_world_work' && c.args.request === 'next'),
        mode,
      );
      assert.deepEqual(
        f.agent.priorRideForJob('next'),
        ['stale ride', 'behind commit', 'legacy without ride receipt'].includes(mode)
          ? undefined
          : ride,
      );
      assert.deepEqual(
        f.agent.priorDesignForJob('next', 9),
        mode === 'legacy without ride receipt' ? undefined : design,
      );
      assert.equal(f.agent.priorDesignForJob('next', 10), undefined);
      assert.equal(f.agent.priorDesignForJob('previous', 9), undefined);
      assert.equal(f.agent.priorRideForJob('previous'), undefined);
      assert.equal(f.agent.priorRideForJob('next', 10), undefined);
    } else {
      assert.ok(
        !effects.some(c => c.name === 'scape_speak' && /\(\d+, \d+\)/u.test(c.args.text)),
        mode,
      );
      assert.equal(f.agent.priorRideForJob('next'), undefined, mode);
    }
  }
});

test('a directed chat reaches the conversation policy in a crowd and acknowledges only after the turn finishes', async () => {
  let finish;
  const gate = new Promise(resolve => {
    finish = resolve;
  });
  const spoken = [];
  const f = fixture({
    decision: decisionFixture('reply'),
    policy: {
      async onTurn(turn) {
        spoken.push(turn.events.find(e => e.type === 'speech').player.text);
        await gate;
      },
    },
  });
  const message = {
    ...player,
    text: 'How was your day?',
    directedMessage: crypto.randomUUID(),
    textRevision: 3,
  };
  const visitor = { ...player, id: 'visitor' };
  const events = [{ type: 'speech', player: message }];
  f.observe({ players: [visitor, message], roster: [visitor, message] }, events);
  const running = f.turn(events);
  await Promise.resolve();
  assert.ok(!f.calls.some(c => c.name === 'scape_acknowledge_chat'));
  finish();
  await running;
  assert.deepEqual(spoken, [message.text]);
  assert.equal(
    f.calls.find(c => c.name === 'scape_acknowledge_chat')?.args.message,
    message.directedMessage,
  );
});

test('assignment history uses signed owner speech and guests receive an explanation', async () => {
  for (const [message, granted, choice] of [
    ['Undo your last build', true, false],
    ['What did you change in the garden?', true, false],
    ['the second one, please', true, true],
    ['Undo your last build', false, false],
  ]) {
    const f = fixture({ decision: decisionFixture('other') });
    const speaker = {
      ...player,
      text: message,
      textRevision: 2,
      ...(granted ? { editRequest: crypto.randomUUID() } : {}),
      ...(choice ? { projectSelection: true } : {}),
    };
    const event = { type: 'speech', player: speaker };
    f.observe({ players: [speaker] }, [event]);
    await f.turn([event]);
    const edits = f.calls.filter(c => c.name === 'scape_world_work');
    if (granted)
      assert.deepEqual(
        edits.map(c => c.args),
        [{ action: 'from_chat', request: speaker.editRequest }],
      );
    else {
      assert.equal(edits.length, 0);
      assert.match(f.calls.find(c => c.name === 'scape_speak').args.text, /world owner/);
    }
  }
});

test('BUG-558: a returning owner gets the saved build outcome without a model call or another edit', async () => {
  const message = 'Looks like you couldn’t build anything';
  const results = [
    [{ status: 'blocked', step: 0 }, 'I couldn’t finish the last build. No edits were saved.'],
    [
      { status: 'blocked', step: 1, changed: true },
      'I saved part of the last build before it stopped.',
    ],
    [{ status: 'complete', step: 1 }, 'I finished the last build.'],
    [{ status: 'complete', step: 1, undone: true }, 'The changes from the last build were undone.'],
  ];
  for (const [lastBuildResult, expected] of results) {
    const turns = [];
    const f = fixture({
      policy: {
        async onTurn(turn) {
          turns.push(turn);
        },
      },
    });
    const owner = {
      ...player,
      id: 'returning-owner',
      directedMessage: 'delivery',
      editRequest: 'fresh',
      text: message,
      lastBuildResult,
    };
    const event = { type: 'speech', player: owner };
    f.observe({ players: [owner], roster: [owner] }, [event]);
    await f.turn([event]);
    assert.deepEqual(
      f.calls.filter(c => c.name === 'scape_speak').map(c => c.args.text),
      [expected],
    );
    assert.equal(
      f.calls.some(c => c.name === 'scape_world_work'),
      false,
    );
    assert.equal(turns.length, 0);
  }
});

test('BUG-558: a new build request following feedback stays with the ordinary planner', async () => {
  const turns = [];
  const f = fixture({
    policy: {
      async onTurn(turn) {
        turns.push(turn);
      },
    },
  });
  const owner = {
    ...player,
    text: 'Looks like you couldn’t build anything. Try building a garden.',
    directedMessage: 'delivery',
    lastBuildResult: { status: 'blocked', step: 0, changed: false, undone: false },
  };
  const event = { type: 'speech', player: owner };
  f.observe({ players: [owner], roster: [owner] }, [event]);
  await f.turn([event]);
  assert.ok(
    turns.some(turn => turn.events.some(e => e.type === 'speech' && e.player.text === owner.text)),
  );
  assert.equal(
    f.calls.some(c => c.name === 'scape_speak'),
    false,
  );
});
