import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorldBehavior, createBehaviorMemory } from './world-behavior.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { createDecisionClient } from './decision.mjs';
import { createModelPolicy } from './model-policy.mjs';
import { runAgentPresence } from './presence.mjs';
import { taskTool } from './tasks.mjs';
import { AGENT_BUILDING_ENABLED } from './contracts.mjs';

test('routing diagnostics retain settled authority and bounded semantic scope without request content', async () => {
  const events = [];
  const decision = {
    semanticScope: true,
    async evaluate({ questions }) {
      return Object.fromEntries(
        Object.entries(questions).map(([key, q]) => [
          key,
          {
            type: 'choice',
            choice: key.endsWith('_action')
              ? 'reply'
              : key.endsWith('_scope')
                ? 'conversation'
                : key.endsWith('_scenery')
                  ? 'other'
                  : key === 'mood'
                    ? 'warm'
                    : key === 'activity'
                      ? 'stay'
                      : Object.keys(q.criteria)[0],
          },
        ]),
      );
    },
  };
  const f = fixture({
    decision,
    onDiagnostic: (event, fields) => events.push({ event, ...fields }),
  });
  const speaker = f.speech('PRIVATE_OWNER_TEXT');
  speaker.editRequest = 'PRIVATE_SIGNED_REQUEST';
  f.observe({
    players: [speaker],
    worldEditor: true,
    worldWorkPending: false,
    scene: { objects: [], editCapabilities: { canPlace: false } },
  });
  await f.turn([{ type: 'speech', player: speaker }]);
  const scope = events.find(e => e.event === 'request_scope');
  assert.ok(scope);
  assert.ok(Number.isSafeInteger(scope.replyId) && scope.replyId > 0);
  assert.deepEqual(Object.fromEntries(Object.entries(scope).filter(([key]) => key !== 'replyId')), {
    event: 'request_scope',
    settled: true,
    editRequestPresent: true,
    worldEditor: true,
    worldWorkPending: false,
    canPlace: false,
    afterBuild: false,
  });
  const route = events.find(e => e.event === 'social_decision');
  assert.equal(route.action, 'reply');
  assert.equal(route.actionScope, 'conversation');
  assert.equal(route.sceneryIntent, 'other');
  assert.equal(route.source, 'decision');
  assert.equal(route.uncertain, false);
  assert.equal(route.replyId, scope.replyId);
  assert.ok(!JSON.stringify(events).includes('PRIVATE_'));
});

test('parked building is not advertised and rejects forged creative plans even against an older server', async () => {
  assert.equal(AGENT_BUILDING_ENABLED, false);
  assert.deepEqual(taskTool.inputSchema.properties.steps.items.properties.action.enum, [
    'visit',
    'use',
    'approach',
    'follow',
    'stop',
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
// Receipt/lifecycle tests simulate a completed policy adjudication explicitly.
// Real provider routing and permission outcomes are covered in capability-routing.test.mjs.
function approvedOwnerEditPolicy(policy) {
  return {
    ...policy,
    async onTurn(turn, context) {
      const social = turn.events.find(event => event.type === 'social');
      const speech = turn.events.find(event => event.type === 'speech');
      if (
        social?.routing === 'capabilities' &&
        !social.completedBuildRequest &&
        speech?.player.editRequest
      ) {
        const owner = speech.player;
        const current = context.observation.players.find(person => person.id === owner.id);
        assert.equal(context.observation.worldEditor, true);
        assert.ok(current, 'approved owner must still be observed');
        assert.equal(current.settled, true);
        assert.equal(current.text, owner.text);
        assert.equal(current.textRevision, owner.textRevision);
        assert.equal(current.editRequest, owner.editRequest);
        assert.equal(current.floor, context.observation.self.floor);
        await context.tools.call('scape_world_work', {
          action: 'from_chat',
          request: owner.editRequest,
        });
        return;
      }
      return policy.onTurn(turn, context);
    },
  };
}

function fixture({
  name = 'Scout',
  memory = createBehaviorMemory(),
  policy = { async onTurn() {} },
  behavior = {},
  buildingEnabled = true,
  approvedOwnerEdits = false,
  onDiagnostic,
  decision,
} = {}) {
  let time = 100000,
    state = {
      sessionId: 'one',
      status: 'connected',
      ...(approvedOwnerEdits ? { worldEditor: true } : {}),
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
    policy: approvedOwnerEdits ? approvedOwnerEditPolicy(policy) : policy,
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

test('explicit owner travel uses the shared tools immediately with private source authority', async () => {
  let modelCalls = 0;
  const f = fixture({
    policy: {
      async onTurn() {
        modelCalls++;
      },
    },
  });
  const speaker = f.speech('Scout, go to Beach');
  Object.assign(speaker, { speechVisit: 'visit', speechOccurrence: 'occurrence' });
  f.observe({
    room: 'garden',
    limits: { requestContext: 1 },
    ownerNotes: { generation: 3, owner: { player: speaker.id, key: 'stable' } },
    players: [speaker],
  });
  const calls = [];
  f.context.tools.call = async (name, args, options) => {
    calls.push({ name, args, options });
    return name === 'scape_worlds'
      ? { worlds: [{ id: 'beach', name: 'Beach' }] }
      : { accepted: true, requiresReassignment: false };
  };
  await f.turn([{ type: 'speech', player: speaker }]);
  assert.equal(modelCalls, 0);
  assert.deepEqual(
    calls.map(call => call.name),
    ['scape_worlds', 'scape_travel'],
  );
  assert.equal(calls[1].args.room, 'beach');
  assert.deepEqual(calls[1].options.requestContext, {
    version: 1,
    notesGeneration: 3,
    source: { player: speaker.id, speechVisit: 'visit', speechOccurrence: 'occurrence' },
  });
});

test('ambiguous travel asks for a world code without moving', async () => {
  const f = fixture();
  const speaker = f.speech('Scout, travel to Beach');
  f.observe({
    room: 'garden',
    limits: { requestContext: 1 },
    ownerNotes: { generation: 0, owner: { player: speaker.id } },
    players: [speaker],
  });
  const calls = [];
  f.context.tools.call = async (name, args) => {
    calls.push({ name, args });
    return name === 'scape_worlds'
      ? {
          worlds: [
            { id: 'one', name: 'Beach' },
            { id: 'two', name: 'Beach' },
          ],
        }
      : { ok: true };
  };
  await f.turn([{ type: 'speech', player: speaker }]);
  assert.equal(
    calls.some(call => call.name === 'scape_travel'),
    false,
  );
  assert.match(calls.find(call => call.name === 'scape_speak').args.text, /world code/);
});

test('FR-606: a confirmed reply remains after its reading window', async () => {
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
  assert.equal(f.calls.filter(c => c.name === 'scape_speak' && c.args.text === '').length, 0);
});

test('FR-606: long replies and replacements remain visible after their reading windows', async () => {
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
  assert.equal(clears().length, 0);
  f.advance(60000);
  f.agent.tick();
  await new Promise(setImmediate);
  assert.equal(clears().length, 0);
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

test('BUG-638 / FR-577: genuine follow-up speech publishes as soon as its draft is ready', async () => {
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
    assert.equal(spoken().length, 1, 'new user speech must not wait for the old bubble');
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
        holdMs: 0,
        publishMs: 0,
        durationMs: draftMs,
      },
    );
    if (draftMs < 5000) {
      f.observe({ self: { ...f.context.observation.self, text: 'Next answer' } });
      f.advance(5000 - draftMs);
      f.agent.tick();
      await new Promise(setImmediate);
      assert.equal(
        f.calls.some(c => c.name === 'scape_speak' && c.args.text === ''),
        false,
        'the old expiry must not clear the newly published answer',
      );
    }
  }
});

test('BUG-638 / FR-577: a ready follow-up is dropped on cancellation, revision, departure or unsettled speech', async () => {
  for (const mode of ['cancelled', 'revised', 'departed', 'unsettled', 'occurrence']) {
    const draft = Promise.withResolvers();
    const f = fixture({
      policy: {
        async onTurn(_, context) {
          await draft.promise;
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
      f.observe({
        players:
          mode === 'departed'
            ? []
            : [
                {
                  ...current,
                  ...(mode === 'unsettled'
                    ? { settled: false }
                    : mode === 'occurrence'
                      ? { speechOccurrence: 'replacement-occurrence' }
                      : { textRevision: 4 }),
                },
              ],
      });
    }
    draft.resolve();
    await assert.rejects(turn, { name: 'AbortError' });
    assert.ok(!f.calls.some(c => c.args?.text === 'Obsolete answer'));
  }
});

test('BUG-638 / FR-577: queued visitors can each answer without extending the previous visitor’s reading window', async () => {
  const f = fixture({
    policy: {
      async onTurn(turn, context) {
        const speaker = turn.events.find(event => event.type === 'speech').player;
        await context.tools.call('scape_speak', { text: `Answer for ${speaker.id}` });
      },
    },
  });
  const first = { ...player, text: 'Scout, first question' };
  const second = { ...player, id: 'visitor', name: 'Visitor', text: 'Scout, second question' };
  f.observe(
    {
      players: [first, second],
      roster: [first, second],
      self: { ...f.context.observation.self, text: 'Earlier answer' },
    },
    [first, second].map(p => ({ type: 'speech', player: p })),
  );
  const firstTurn = f.turn();
  await new Promise(setImmediate);
  assert.equal(f.calls.filter(c => c.name === 'scape_speak' && c.args.text).length, 1);
  await firstTurn;
  f.observe({ self: { ...f.context.observation.self, text: 'Answer for human' } });
  const secondTurn = f.turn();
  await new Promise(setImmediate);
  assert.deepEqual(
    f.calls.filter(c => c.name === 'scape_speak' && c.args.text).map(c => c.args.text),
    ['Answer for human', 'Answer for visitor'],
  );
  await secondTurn;
});

test('BUG-638 / FR-577: autonomous turns still preserve the old bubble’s reading window', async () => {
  let turns = 0;
  const f = fixture({
    policy: {
      async onTurn() {
        turns++;
      },
    },
  });
  f.observe({ self: { ...f.context.observation.self, text: 'Earlier answer' } });
  await f.turn();
  assert.equal(turns, 0);
  f.advance(5000);
  await f.turn();
  assert.equal(turns, 1);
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
  assert.equal(decisions, 1, 'direct approach needs no model turn');
  assert.ok(f.calls.some(c => c.name === 'scape_approach'));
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

async function participantContinuationFixture({ plan = true, onTurn } = {}) {
  const turns = [];
  let statusRevision = 10;
  const f = fixture({
    approvedOwnerEdits: true,
    behavior: { explore: false },
    decision: decisionFixture('edit'),
    policy: {
      async onTurn(turn, context) {
        turns.push(turn);
        if (onTurn) return onTurn(turn, context);
        if (plan && turn.events.some(event => event.completedBuildRequest))
          await context.tools.call('agent_task', {
            steps: [{ action: 'use', target: 'surface' }],
          });
      },
    },
  });
  const owner = {
    ...player,
    text: 'Configure the surface. Then step onto the surface.',
    editRequest: 'continuation-job',
  };
  const surface = { id: 'surface', x: 2, y: 1, floor: 0, emoji: '🪶', stepTarget: true };
  const event = { type: 'speech', player: owner };
  f.observe(
    { players: [owner], scene: { floor: 0, sceneRevision: 1, blocked: [], objects: [surface] } },
    [event],
  );
  await f.turn([event]);
  f.agent.buildFinished(owner.editRequest, 'complete', 'step onto the surface.', 1, {
    detail: 'Configured the surface.',
  });
  return {
    ...f,
    owner,
    surface,
    turns,
    async status() {
      f.advance(16000);
      const question = {
        ...owner,
        editRequest: undefined,
        text: 'Are you done?',
        textRevision: statusRevision++,
      };
      const event = { type: 'speech', player: question };
      f.observe({ players: [question] }, [event]);
      await f.turn([event]);
      return f.calls.filter(call => call.name === 'scape_speak').at(-1)?.args.text;
    },
  };
}

test('committed edits do not hide a failed participant continuation', async () => {
  const f = await participantContinuationFixture();
  await f.turn();
  f.observe({ scene: { floor: 0, sceneRevision: 2, objects: [] } });
  await f.turn();
  const outcome = f.turns.flatMap(turn => turn.events).find(event => event.type === 'task_result');
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.steps[0].error, 'stale_target');
  const social = f.turns.at(-1).events.find(event => event.type === 'social');
  assert.equal(social.recentOwnerBuild?.job, f.owner.editRequest);
  assert.equal(social.recentOwnerBuild?.instruction, f.owner.text);
  assert.equal(social.recentOwnerBuild?.status, 'complete');
  assert.equal(social.recentOwnerBuild?.detail, 'Configured the surface.');
  assert.equal(social.recentOwnerBuild?.participant.phase, 'failed');
  assert.equal(
    social.completedBuildRequest,
    undefined,
    'an outcome must not request another handoff',
  );
  assert.match(await f.status(), /edits.*saved.*requested action.*failed/i);
});

test('a retried participant outcome cannot attach an edit receipt to a replaced source', async () => {
  for (const change of ['job', 'request', 'visitor', 'floor']) {
    let attempts = 0;
    const f = await participantContinuationFixture({
      async onTurn(turn, context) {
        if (turn.events.some(event => event.completedBuildRequest))
          await context.tools.call('agent_task', { steps: [{ action: 'use', target: 'surface' }] });
        if (turn.events.some(event => event.type === 'task_result') && attempts++ === 0)
          throw new Error('Retry outcome delivery');
      },
    });
    await f.turn();
    f.observe({ scene: { floor: 0, sceneRevision: 2, objects: [] } });
    await assert.rejects(f.turn(), /Retry outcome delivery/);
    const owner = {
      ...f.owner,
      ...(change === 'job' ? { editRequest: 'replacement-job' } : {}),
      ...(change === 'request' ? { text: 'A different request.' } : {}),
      ...(change === 'visitor' ? { id: 'another-visitor' } : {}),
      ...(change === 'floor' ? { floor: 1 } : {}),
    };
    f.observe({ players: [owner] });
    await f.turn();
    const outcome = f.turns.at(-1);
    assert.ok(
      outcome.events.some(event => event.type === 'task_result'),
      change,
    );
    assert.equal(
      outcome.events.find(event => event.type === 'social').recentOwnerBuild,
      undefined,
      change,
    );
  }
});

test('a delayed participant outcome reply cannot publish an old job receipt', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await participantContinuationFixture({
    async onTurn(turn, context) {
      if (turn.events.some(event => event.completedBuildRequest))
        await context.tools.call('agent_task', { steps: [{ action: 'use', target: 'surface' }] });
      if (turn.events.some(event => event.type === 'task_result')) {
        assert.equal(
          turn.events.find(event => event.type === 'social').recentOwnerBuild.job,
          'continuation-job',
        );
        entered.resolve();
        await release.promise;
        await context.tools.call('scape_speak', { text: 'The old configuration was saved.' });
      }
    },
  });
  await f.turn();
  f.observe({ scene: { floor: 0, sceneRevision: 2, objects: [] } });
  const pending = f.turn();
  await entered.promise;
  f.observe({ players: [{ ...f.owner, editRequest: 'replacement-job' }] });
  release.resolve();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(
    f.calls.some(call => call.args.text === 'The old configuration was saved.'),
    false,
  );
});

test('a participant reply waits for an edit receipt observed after handoff planning began', async () => {
  const entered = Promise.withResolvers();
  const draft = Promise.withResolvers();
  const f = await participantContinuationFixture({
    async onTurn(turn, context) {
      if (!turn.events.some(event => event.completedBuildRequest)) return;
      entered.resolve();
      await draft.promise;
      await context.tools.call('scape_speak', {
        text: 'I couldn’t make a complete plan for that request.',
      });
    },
  });
  let settled;
  const turn = f.turn().then(
    () => {
      settled = { complete: true };
    },
    error => {
      settled = { error };
    },
  );
  await entered.promise;
  f.observe({ self: { ...f.context.observation.self, text: 'The changes are saved.' } });
  draft.resolve();
  await new Promise(setImmediate);
  assert.equal(settled, undefined, 'the reply must wait, not fail the runtime with speech_reading');
  assert.equal(
    f.calls.some(call => call.name === 'scape_speak' && call.args.text),
    false,
  );
  f.advance(16000);
  f.agent.tick();
  await turn;
  assert.deepEqual(settled, { complete: true });
  assert.deepEqual(
    f.calls
      .filter(call => call.name === 'scape_speak' && call.args.text)
      .map(call => call.args.text),
    ['I couldn’t make a complete plan for that request.'],
  );
  assert.match(await f.status(), /couldn.t plan the requested action/i);
});

test('a handoff task can be accepted while the edit receipt is still readable', async () => {
  const entered = Promise.withResolvers();
  const draft = Promise.withResolvers();
  let accepted;
  const f = await participantContinuationFixture({
    async onTurn(turn, context) {
      if (!turn.events.some(event => event.completedBuildRequest)) return;
      entered.resolve();
      await draft.promise;
      accepted = await context.tools.call('agent_task', {
        steps: [{ action: 'use', target: 'surface' }],
      });
    },
  });
  const turn = f.turn();
  await entered.promise;
  f.observe({ self: { ...f.context.observation.self, text: 'The changes are saved.' } });
  draft.resolve();
  await turn;
  assert.equal(accepted.accepted, true);
});

test('a held participant reply cannot outlive its source request or cancellation', async () => {
  for (const mode of ['cancelled', 'tool deadline', 'revised', 'new job', 'departed']) {
    const entered = Promise.withResolvers();
    const draft = Promise.withResolvers();
    const toolDeadline = new AbortController();
    const f = await participantContinuationFixture({
      async onTurn(turn, context) {
        if (!turn.events.some(event => event.completedBuildRequest)) return;
        entered.resolve();
        await draft.promise;
        await context.tools.call(
          'scape_speak',
          { text: 'Obsolete participant reply' },
          { signal: toolDeadline.signal },
        );
      },
    });
    const result = f.turn().then(
      () => ({}),
      error => ({ error }),
    );
    await entered.promise;
    f.observe({ self: { ...f.context.observation.self, text: 'The changes are saved.' } });
    draft.resolve();
    await new Promise(setImmediate);
    if (mode === 'cancelled') f.context.stop();
    else if (mode === 'tool deadline') toolDeadline.abort();
    else {
      f.observe({
        players:
          mode === 'departed'
            ? []
            : [
                {
                  ...f.owner,
                  ...(mode === 'new job'
                    ? { editRequest: 'new-job' }
                    : { textRevision: 9, text: 'A different request.' }),
                },
              ],
      });
      f.advance(16000);
      f.agent.tick();
    }
    assert.equal((await result).error?.name, 'AbortError', mode);
    assert.equal(
      f.calls.some(call => call.args?.text === 'Obsolete participant reply'),
      false,
      mode,
    );
  }
});

test('participant continuation status distinguishes pending, unplanned, running and cancelled', async () => {
  const pending = await participantContinuationFixture();
  assert.match(await pending.status(), /edits.*saved.*still need/i);

  const unplanned = await participantContinuationFixture({ plan: false });
  await unplanned.turn();
  assert.match(await unplanned.status(), /edits.*saved.*couldn.t plan/i);

  const running = await participantContinuationFixture();
  await running.turn();
  assert.match(await running.status(), /edits.*saved.*completed 0 of 1 steps/i);
  await running.agent.cancelTask();
  assert.match(await running.status(), /edits.*saved.*requested action.*cancelled/i);

  const cancelled = await participantContinuationFixture();
  await cancelled.agent.cancelTask();
  assert.match(await cancelled.status(), /edits.*saved.*requested action.*cancelled/i);
});

test('participant completion requires the accepted task outcome', async () => {
  const f = await participantContinuationFixture();
  await f.turn();
  await f.turn();
  assert.ok(f.calls.some(call => call.name === 'scape_interact'));
  f.observe({ self: { ...f.context.observation.self, x: 2, y: 1 }, interacting: false });
  await f.turn();
  const social = f.turns.at(-1).events.find(event => event.type === 'social');
  assert.equal(social.recentOwnerBuild?.status, 'complete');
  assert.equal(social.recentOwnerBuild?.participant.phase, 'complete');
  assert.match(await f.status(), /finished the edits and the requested action/i);
});

test('a superseded pending continuation stays cancelled without executing or claiming completion', async () => {
  const f = await participantContinuationFixture();
  f.speech('Forget that demonstration.');
  assert.match(await f.status(), /requested action.*cancelled/i);
  await f.turn();
  assert.equal(
    f.calls.some(call => call.name === 'scape_interact'),
    false,
  );
  assert.equal(
    f.turns.some(turn => turn.events.some(event => event.completedBuildRequest)),
    false,
  );
});

test('an old continuation planner cannot attach a task to a new job with identical wording', async () => {
  let release, entered;
  const waiting = new Promise(resolve => {
    release = resolve;
  });
  const started = new Promise(resolve => {
    entered = resolve;
  });
  const f = await participantContinuationFixture({
    async onTurn(turn, context) {
      if (!turn.events.some(event => event.completedBuildRequest)) return;
      entered();
      await waiting;
      await context.tools.call('agent_task', { steps: [{ action: 'use', target: 'surface' }] });
    },
  });
  const oldPlanning = f.turn();
  await started;
  const owner = { ...f.owner, editRequest: 'new-job', textRevision: 2 };
  const event = { type: 'speech', player: owner };
  f.observe({ players: [owner] }, [event]);
  await f.turn([event]);
  f.agent.buildFinished('new-job', 'complete', 'step onto the surface.', 1);
  release();
  await assert.rejects(oldPlanning, { name: 'AbortError' });
  assert.match(await f.status(), /edits.*saved.*still need/i);
  assert.equal(
    f.calls.some(call => call.name === 'scape_interact'),
    false,
  );
});

test('late cancelled task work cannot complete the next build continuation', async () => {
  const f = await participantContinuationFixture();
  await f.turn();
  let release, entered;
  const waiting = new Promise(resolve => {
    release = resolve;
  });
  const started = new Promise(resolve => {
    entered = resolve;
  });
  const call = f.context.tools.call;
  f.context.tools.call = async (name, args) => {
    if (name === 'scape_interact') {
      entered();
      await waiting;
    }
    return call(name, args);
  };
  const oldExecution = f.turn();
  await started;
  await f.agent.cancelTask();
  const owner = { ...f.owner, editRequest: 'next-job', textRevision: 2 };
  const event = { type: 'speech', player: owner };
  f.observe({ players: [owner] }, [event]);
  await f.turn([event]);
  f.agent.buildFinished('next-job', 'complete', 'step onto the surface.', 1);
  release();
  await oldExecution;
  // A delayed receipt from the old editor is also powerless over the new job.
  f.agent.buildFinished(f.owner.editRequest, 'complete', 'step onto the surface.', 1);
  assert.match(await f.status(), /edits.*saved.*still need/i);
});

test('continuation ownership includes job identity even when the source text and revision stay identical', async () => {
  let release, entered;
  const waiting = new Promise(resolve => {
    release = resolve;
  });
  const started = new Promise(resolve => {
    entered = resolve;
  });
  const f = await participantContinuationFixture({
    async onTurn(turn, context) {
      if (!turn.events.some(event => event.completedBuildRequest)) return;
      entered();
      await waiting;
      await context.tools.call('agent_task', { steps: [{ action: 'use', target: 'surface' }] });
    },
  });
  const planning = f.turn();
  await started;
  f.observe({ players: [{ ...f.owner, editRequest: 'replacement-job' }] });
  release();
  await assert.rejects(planning, { name: 'AbortError' });
  assert.match(await f.status(), /requested action.*cancelled/i);
  assert.equal(
    f.calls.some(call => call.name === 'scape_interact'),
    false,
  );
});

test('a cancelled planning turn retains the edit receipt without claiming or retrying the action', async () => {
  const controller = new AbortController();
  const f = await participantContinuationFixture({
    async onTurn(turn) {
      if (turn.events.some(event => event.completedBuildRequest)) controller.abort();
    },
  });
  await f.agent.onTurn(
    { observation: f.context.observation, events: [{ type: 'idle' }] },
    {
      ...f.context,
      signal: controller.signal,
    },
  );
  assert.match(await f.status(), /requested action.*cancelled/i);
  await f.turn();
  assert.equal(
    f.calls.some(call => call.name === 'scape_interact'),
    false,
  );
});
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
  const p = f.speech('Could you keep alongside as I explore?');
  const pending = f.turn([{ type: 'speech', player: p }]);
  await new Promise(r => setImmediate(r));
  f.observe({ players: [], roster: [] });
  resolve();
  await pending;
  assert.equal(replies, 0);
  assert.ok(!f.calls.some(c => c.name === 'scape_follow'));
  const g = fixture({ decision: client });
  g.observe();
  const q = g.speech('Could you keep alongside as I explore?');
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
  let noteGeneration = new AbortController();
  const memory = createBehaviorMemory({
    notes: {
      watch() {
        return {
          get signal() {
            return noteGeneration.signal;
          },
          pending: false,
          close() {},
        };
      },
      async remember(key, text) {
        saved.push({ key, text });
      },
      async forget(key) {
        forgotten.push(key);
        const previous = noteGeneration;
        noteGeneration = new AbortController();
        previous.abort();
        for (let i = saved.length - 1; i >= 0; i--) if (saved[i].key === key) saved.splice(i, 1);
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
  assert.equal(social.routing, 'capabilities');
  assert.equal(social.taskPlanning, true);
  assert.equal(f.calls.filter(call => call.name === 'agent_task').length, 0);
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
    approvedOwnerEdits: true,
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
test('BUG-531: an explicit design request without editing access reaches capability resolution before any access response', async () => {
  const turns = [];
  const f = fixture({
    decision: decisionFixture('edit'),
    buildingEnabled: false,
    policy: {
      async onTurn(turn) {
        turns.push(turn);
      },
    },
  });
  f.observe();
  const speaker = f.speech('Make a butterfly!');
  await f.turn([{ type: 'speech', player: speaker }]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].events.find(event => event.type === 'social').routing, 'capabilities');
  // The real policy's genuine-edit permission explanation has integration coverage;
  // behavior must not infer missing editing access from an unadjudicated label.
  assert.ok(
    !f.calls.some(c =>
      ['scape_speak', 'scape_world_work', 'scape_place_object', 'agent_task'].includes(c.name),
    ),
  );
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
      approvedOwnerEdits: true,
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
    const scope = fixture({ approvedOwnerEdits: true, decision: decisionFixture('edit') });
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

test('BUG-581: replacing a build handoff during gizmo inspection retires its control action', async () => {
  let release;
  const held = new Promise(resolve => {
    release = resolve;
  });
  const owner = {
    ...player,
    text: 'Build a die next to me, then roll that new die.',
    editRequest: 'build',
  };
  const event = { type: 'speech', player: owner };
  const scope = fixture({ approvedOwnerEdits: true, decision: decisionFixture('edit') });
  const called = scope.context.tools.call;
  scope.context.tools.call = async (name, args) => {
    const result = await called(name, args);
    if (name === 'scape_inspect_gizmo') {
      await held;
      return { choices: [{ label: 'tap · roll', fields: [], choice: 'a'.repeat(64) }] };
    }
    return result;
  };
  scope.observe(
    { players: [owner], roster: [owner], scene: { objects: [], blocked: [], sceneRevision: 0 } },
    [event],
  );
  await scope.turn([event]);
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
  const pending = scope.turn();
  await new Promise(setImmediate);
  assert.ok(scope.calls.some(c => c.name === 'scape_inspect_gizmo'));
  const replacement = { ...owner, text: 'Actually', textRevision: 2, settled: false };
  scope.observe({ players: [replacement], roster: [replacement] });
  release();
  await assert.rejects(pending, { name: 'AbortError' });
  await scope.turn();
  assert.equal(
    scope.calls.some(c => c.name === 'scape_use_gizmo'),
    false,
  );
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
    const f = fixture({ approvedOwnerEdits: true, decision: decisionFixture('edit') });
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
    conveyorComponentComplete: true,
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
      approvedOwnerEdits: true,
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

for (const text of [
  'Come here Chucky.',
  'Come here, Chucky, please.',
  'Chucky, come here.',
  'Hey Chucky, could you come closer?',
  'Please come over here, Chucky!',
  'Come to me Chucky please.',
  '@Chucky come here',
  'Follow me Chucky.',
  'Chucky, follow me.',
  'Please follow me, Chucky!',
  'Chucky, walk with me.',
]) {
  test(`BUG-580: hosted direct movement acts before inference: ${text}`, async () => {
    let inferred = 0;
    const f = fixture({
      name: 'Chucky',
      policy: {
        async onTurn() {
          inferred++;
        },
      },
    });
    const speaker = { ...player, x: 1, y: 5, text };
    const event = { type: 'speech', player: speaker };
    f.observe({ players: [speaker, { ...player, id: 'other', x: 8 }], roster: [speaker] }, [event]);
    await f.turn([event]);
    const expected = /follow|walk with/i.test(text) ? 'scape_follow' : 'scape_approach';
    assert.deepEqual(
      f.calls.filter(c => c.name === expected),
      [{ name: expected, args: { player: speaker.id } }],
    );
    assert.equal(inferred, 0);
    assert.equal(
      f.calls.some(c => c.name === 'scape_move_to'),
      false,
    );
    f.observe({}, [event]);
    await f.turn([event]);
    assert.equal(
      f.calls.filter(c => c.name === expected).length,
      1,
      'duplicate observation does not restart movement',
    );
  });
}

for (const text of [
  'Bob, come here.',
  'Come here Bob.',
  'Chucky said "come here".',
  'Do not come here Chucky.',
  'If I wave, come here Chucky.',
  'Can you tell me how to come here, Chucky?',
  'Come here Chucky and play C4.',
  'Chucky, follow me then smile.',
  'Come here Chuckysaurus.',
]) {
  test(`BUG-580: ambiguous or compound dialogue does not take direct movement shortcut: ${text}`, async () => {
    const f = fixture({ name: 'Chucky' });
    await f.turn([{ type: 'speech', player: f.speech(text) }]);
    assert.equal(
      f.calls.some(c => ['scape_approach', 'scape_follow', 'scape_move_to'].includes(c.name)),
      false,
    );
  });
}

test('BUG-580: suffix-name stop cancels pursuit and suffix-name quiet gates later movement', async () => {
  const f = fixture({ name: 'Chucky' });
  f.observe({ pursuit: { mode: 'follow', player: player.id, status: 'moving' } });
  await f.turn([{ type: 'speech', player: f.speech('Stop, Chucky, please.') }]);
  assert.ok(f.calls.some(c => c.name === 'scape_stop'));
  await f.turn([{ type: 'speech', player: f.speech('Be quiet Chucky.') }]);
  await f.turn([{ type: 'speech', player: f.speech('Come here Chucky.') }]);
  assert.equal(
    f.calls.some(c => c.name === 'scape_approach'),
    false,
  );
  await f.turn([{ type: 'speech', player: f.speech('Resume Chucky.') }]);
  await f.turn([{ type: 'speech', player: f.speech('Come here Chucky.') }]);
  assert.equal(f.calls.filter(c => c.name === 'scape_approach').length, 1);
});

test('BUG-585: identical addressed deliveries retain their separate delivery identities', async () => {
  let turns = 0;
  const f = fixture({
    policy: {
      async onTurn() {
        turns++;
      },
    },
  });
  for (const directedMessage of ['first', 'first', 'second', 'second']) {
    const speaker = { ...player, text: 'Hello Scout', directedMessage };
    const event = { type: 'speech', player: speaker };
    f.observe({ players: [speaker] }, [event]);
    await f.turn([event]);
  }
  assert.equal(turns, 2);
});

for (const tool of ['scape_speak', 'scape_approach', 'agent_task']) {
  test(`BUG-581: custom policy cannot dispatch stale ${tool} while its speaker is typing`, async () => {
    let release;
    const held = new Promise(resolve => {
      release = resolve;
    });
    const args =
      tool === 'scape_speak'
        ? { text: 'On my way.' }
        : tool === 'agent_task'
          ? { steps: [{ action: 'approach', target: player.id }] }
          : { player: player.id };
    const f = fixture({
      policy: {
        async onTurn(_turn, context) {
          await held;
          await context.tools.call(tool, args);
        },
      },
    });
    const speaker = f.speech('Could you join me by the piano?');
    const pending = f.turn([{ type: 'speech', player: speaker }]);
    await new Promise(setImmediate);
    f.observe({ players: [{ ...speaker, text: 'Actually', textRevision: 2, settled: false }] });
    release();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(
      f.calls.some(c => c.name === tool),
      false,
    );
  });
}

test('BUG-580: unfinished typing cannot dispatch a direct movement or stop', async () => {
  const f = fixture({ name: 'Chucky' });
  for (const text of ['Come here Chucky.', 'Stop Chucky.']) {
    const speaker = { ...player, text, settled: false };
    const event = { type: 'speech', player: speaker };
    f.observe({ players: [speaker] }, [event]);
    await f.turn([event]);
  }
  assert.equal(
    f.calls.some(c => ['scape_stop', 'scape_approach'].includes(c.name)),
    false,
  );
});

for (const name of ['Zoë', 'C++', 'A.B']) {
  test(`BUG-580: literal Unicode and punctuation names bind movement for ${name}`, async () => {
    const f = fixture({ name });
    const speaker = { ...player, x: 1, y: 5, text: `Come here ${name}.` };
    const event = { type: 'speech', player: speaker };
    f.observe({ players: [speaker, { ...player, id: 'other' }], roster: [speaker] }, [event]);
    await f.turn([event]);
    assert.ok(f.calls.some(c => c.name === 'scape_approach' && c.args.player === speaker.id));
  });
}

test('BUG-580: approach reports confirmed outcome rather than claiming arrival at dispatch', async () => {
  const turns = [];
  const f = fixture({
    name: 'Chucky',
    policy: {
      async onTurn(turn) {
        turns.push(turn);
      },
    },
  });
  const speaker = { ...player, x: 1, y: 5, text: 'Come here Chucky.' };
  const event = { type: 'speech', player: speaker };
  f.observe({ players: [speaker], roster: [speaker] }, [event]);
  await f.turn([event]);
  f.observe({ pursuit: { mode: 'approach', player: speaker.id, status: 'moving' } });
  await f.turn();
  assert.equal(turns.length, 0);
  f.observe({
    self: { id: 'agent', x: 1, y: 3, floor: 0 },
    pursuit: { mode: 'approach', player: speaker.id, status: 'arrived' },
  });
  await f.turn();
  const result = turns.at(-1)?.events.find(e => e.type === 'task_result');
  assert.equal(result?.status, 'complete');
  assert.equal(result?.request, speaker.text);
  assert.equal(result?.steps[0].action, 'approach');
});

for (const original of [true, false]) {
  test(`BUG-581: build handoff captures ${original ? 'original' : 'status'} bubble identity and retires replacement`, async () => {
    let release;
    const held = new Promise(resolve => {
      release = resolve;
    });
    let captured;
    const f = fixture({
      approvedOwnerEdits: true,
      decision: decisionFixture('edit'),
      policy: {
        async onTurn(turn, context) {
          captured = turn.events.find(e => e.type === 'speech');
          await held;
          await context.tools.call('scape_speak', { text: 'Done.' });
        },
      },
    });
    const owner = { ...player, text: 'Place a die then roll it.', editRequest: 'approved-request' };
    const event = { type: 'speech', player: owner };
    f.observe({ players: [owner] }, [event]);
    await f.turn([event]);
    const source = original ? owner : { ...owner, text: 'Are you done?', textRevision: 2 };
    f.observe({ players: [source] });
    f.agent.buildFinished(owner.editRequest, 'complete', 'roll it.');
    const pending = f.turn();
    await new Promise(setImmediate);
    assert.equal(captured?.sourcePlayer?.text, source.text);
    assert.equal(captured?.sourcePlayer?.textRevision, source.textRevision);
    assert.equal(captured?.sourcePlayer?.editRequest, undefined);
    assert.equal(captured?.player.text, 'roll it.');
    f.observe({ players: [{ ...source, text: 'Actually', textRevision: 3, settled: false }] });
    release();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(
      f.calls.some(c => c.name === 'scape_speak'),
      false,
    );
  });
}

function semanticPolicy(action, scope, turns, matchedChoice = 'use') {
  return {
    socialDecision: {
      semanticScope: true,
      async evaluate({ questions }) {
        return Object.fromEntries(
          Object.entries(questions).map(([key, question]) => [
            key,
            {
              type: 'choice',
              choice:
                key === 'choice'
                  ? matchedChoice
                  : key.endsWith('_action')
                    ? action
                    : key.endsWith('_scope')
                      ? scope
                      : key.endsWith('_object')
                        ? 'o0'
                        : key === 'activity'
                          ? 'stay'
                          : Object.keys(question.criteria)[0],
            },
          ]),
        );
      },
    },
    async onTurn(turn) {
      turns.push(turn);
    },
  };
}

for (const scenario of [
  {
    text: 'Chucky, come here, then roll the die.',
    action: 'gizmo',
    scope: 'sequence',
    expected: undefined,
  },
  {
    text: 'Chucky, roll the die, then come here.',
    action: 'gizmo',
    scope: 'sequence',
    expected: undefined,
  },
  {
    text: 'Chucky, come here, then roll the die.',
    action: 'follow',
    scope: 'sequence',
    expected: undefined,
  },
  {
    text: 'Chucky, stop moving then follow me.',
    action: 'follow',
    scope: 'sequence',
    compiled: true,
    expected: [{ action: 'stop' }, { action: 'follow', target: 'human' }],
  },
  {
    text: 'Chucky, explain "come here then roll the die".',
    action: 'gizmo',
    scope: 'conversation',
    expected: undefined,
  },
  {
    text: "Chucky, say 'foo then stop then bar'.",
    action: 'gizmo',
    scope: 'sequence',
    expected: undefined,
  },
  ...[
    'Why do people say come here and follow me?',
    'Tell Bob to come here and follow me.',
    'No need to come here and follow me.',
    'Come here and follow me is what people say.',
    'After my signal, come here and follow me.',
  ].map(text => ({ text, action: 'follow', scope: 'sequence', expected: undefined })),
]) {
  test(`BUG-583: literal native intent remains a hard plan requirement (${scenario.action}: ${scenario.text})`, async () => {
    const turns = [];
    const f = fixture({
      name: 'Chucky',
      policy: semanticPolicy(scenario.action, scenario.scope, turns),
    });
    f.observe({
      scene: { objects: [{ id: 'die', emoji: '🎲', x: 2, y: 1, floor: 0 }], blocked: [] },
    });
    await f.turn([{ type: 'speech', player: f.speech(scenario.text) }]);
    if (scenario.compiled) {
      assert.equal(turns.length, 0);
      assert.ok(f.calls.some(call => call.name === 'scape_stop'));
      await f.turn();
      assert.ok(f.calls.some(call => call.name === 'scape_follow'));
      return;
    }
    assert.deepEqual(
      turns.at(-1).events.find(e => e.type === 'social').requiredActions,
      scenario.expected,
    );
    assert.equal(
      f.calls.some(c => c.name === 'scape_use_gizmo'),
      false,
    );
  });
}

test('BUG-583: unavailable semantic routing preserves compound plan review', async () => {
  const turns = [];
  const policy = {
    socialDecision: {
      semanticScope: true,
      async evaluate() {
        return null;
      },
    },
    async onTurn(turn) {
      turns.push(turn);
    },
  };
  const f = fixture({ name: 'Chucky', policy });
  await f.turn([{ type: 'speech', player: f.speech('Chucky, approach me then roll the die.') }]);
  const social = turns.at(-1).events.find(e => e.type === 'social');
  assert.equal(social.taskPlanning, true);
  assert.equal(social.actionScope, 'sequence');
});

for (const scope of ['single', 'sequence', 'conversation']) {
  test(`BUG-580: semantic ${scope} scope controls movement independent of commas`, async () => {
    const turns = [];
    const f = fixture({ name: 'Chucky', policy: semanticPolicy('approach', scope, turns) });
    const speaker = {
      ...player,
      x: 1,
      y: 5,
      text: "I'd like some company, Chucky. Walk over to me.",
    };
    const event = { type: 'speech', player: speaker };
    f.observe({ players: [speaker], roster: [speaker] }, [event]);
    await f.turn([event]);
    assert.equal(
      f.calls.some(c => c.name === 'scape_approach'),
      scope === 'single',
    );
    if (scope !== 'single') {
      const social = turns.at(-1).events.find(e => e.type === 'social');
      assert.equal(social.taskPlanning, scope === 'sequence');
      if (scope === 'conversation') assert.equal(social.conversationOnly, true);
    }
  });
}

for (const match of ['use', 'none']) {
  test(`BUG-580: a sole gizmo control needs a matching requested effect (${match})`, async () => {
    const turns = [];
    const f = fixture({ name: 'Chucky', policy: semanticPolicy('gizmo', 'single', turns, match) });
    const call = f.context.tools.call;
    f.context.tools.call = async (name, args) => {
      await call(name, args);
      if (name === 'scape_inspect_gizmo')
        return { choices: [{ label: 'tap · roll', choice: 'a'.repeat(64), fields: [] }] };
      return { ok: true };
    };
    f.observe({
      scene: { objects: [{ id: 'die', emoji: '🎲', x: 2, y: 1, floor: 0 }], blocked: [] },
    });
    await f.turn([
      {
        type: 'speech',
        player: f.speech(match === 'use' ? 'Chucky, roll that die.' : 'Chucky, reset that die.'),
      },
    ]);
    if (match === 'use') await f.turn();
    assert.equal(
      f.calls.some(c => c.name === 'scape_use_gizmo'),
      match === 'use',
    );
    assert.equal(
      f.calls.some(c => c.name === 'scape_interact'),
      false,
    );
    if (match === 'none')
      assert.equal(turns.at(-1).events.find(e => e.type === 'social').conversationOnly, true);
  });
}

for (const action of ['wait', 'quiet', 'give_space', 'resume']) {
  test(`BUG-580: semantic sequence cannot finish after only its ${action} control`, async () => {
    const turns = [];
    const f = fixture({ name: 'Chucky', policy: semanticPolicy(action, 'sequence', turns) });
    await f.turn([{ type: 'speech', player: f.speech('Chucky, stop moving, then follow me.') }]);
    if (action === 'wait') {
      assert.equal(turns.length, 0);
      assert.ok(f.calls.some(call => call.name === 'scape_stop'));
      await f.turn();
      assert.ok(f.calls.some(call => call.name === 'scape_follow'));
      return;
    }
    assert.equal(turns.length, 1);
    const social = turns[0].events.find(e => e.type === 'social');
    assert.equal(social.taskPlanning, true);
    assert.equal(social.actionScope, 'sequence');
    assert.equal(
      f.calls.some(c => c.name === 'scape_stop'),
      false,
    );
  });
}

test('BUG-583: a mistaken single-action verdict cannot erase an explicit then sequence', async () => {
  const turns = [];
  const f = fixture({ name: 'Chucky', policy: semanticPolicy('gizmo', 'single', turns) });
  const call = f.context.tools.call;
  f.context.tools.call = async (name, args) => {
    await call(name, args);
    if (name === 'scape_inspect_gizmo')
      return { choices: [{ choice: 'a'.repeat(64), fields: [] }] };
    return { ok: true };
  };
  f.observe({
    scene: { objects: [{ id: 'die', emoji: '🎲', x: 2, y: 1, floor: 0 }], blocked: [] },
  });
  await f.turn([{ type: 'speech', player: f.speech('Chucky, come here, then roll the die.') }]);
  assert.equal(
    f.calls.some(c => c.name === 'scape_use_gizmo'),
    false,
  );
  assert.equal(turns.length, 1);
  const social = turns[0].events.find(e => e.type === 'social');
  assert.equal(social.taskPlanning, true);
  assert.equal(social.actionScope, 'sequence');
});

for (const availability of ['unavailable', 'null result']) {
  test(`external routing ${availability} uses the shared model fallback once for a fresh request`, async () => {
    let primaryCalls = 0,
      fallbackCalls = 0;
    const turns = [];
    const policy = semanticPolicy('approach', 'single', turns);
    const evaluate = policy.socialDecision.evaluate;
    policy.socialDecision.evaluate = async request => {
      fallbackCalls++;
      return evaluate(request);
    };
    const decision = {
      available: availability !== 'unavailable',
      semanticScope: true,
      async evaluate() {
        primaryCalls++;
        return null;
      },
    };
    const f = fixture({ name: 'Chucky', decision, policy });
    await f.turn([
      { type: 'speech', player: f.speech("I'd like some company, Chucky. Walk over to me.") },
    ]);
    assert.equal(primaryCalls, availability === 'unavailable' ? 0 : 1);
    assert.equal(fallbackCalls, 1);
    assert.ok(f.calls.some(call => call.name === 'scape_approach'));
  });
}

for (const cancellation of ['replacement', 'abort']) {
  test(`external routing cannot start fallback after ${cancellation}`, async () => {
    let release;
    const held = new Promise(resolve => {
      release = resolve;
    });
    let fallbackCalls = 0;
    const policy = semanticPolicy('approach', 'single', []);
    policy.socialDecision.evaluate = async () => {
      fallbackCalls++;
      return null;
    };
    const f = fixture({
      name: 'Chucky',
      policy,
      decision: {
        semanticScope: true,
        async evaluate() {
          return held;
        },
      },
    });
    const speaker = f.speech("I'd like some company, Chucky. Walk over to me.");
    const pending = f.turn([{ type: 'speech', player: speaker }]);
    await new Promise(setImmediate);
    if (cancellation === 'abort') f.context.stop();
    else
      f.observe({ players: [{ ...speaker, text: 'Actually', textRevision: 2, settled: false }] });
    release(null);
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(fallbackCalls, 0);
    assert.equal(
      f.calls.some(call => call.name === 'scape_approach'),
      false,
    );
  });
}

test('unavailable external routing never starts background model inference', async () => {
  let calls = 0;
  const f = fixture({
    decision: {
      available: false,
      async evaluate() {
        calls++;
        return null;
      },
    },
    policy: {
      socialDecision: {
        async evaluate() {
          calls++;
          return null;
        },
      },
      async onTurn() {},
    },
  });
  f.advance(3000);
  await f.turn();
  assert.equal(calls, 0);
});

for (const scenario of [
  {
    action: 'approach',
    scope: 'single',
    text: "I'd like some company, Chucky. Walk over to me.",
    calls: 1,
  },
  { action: 'gizmo', scope: 'single', text: 'Chucky, roll the die.', calls: 1 },
  {
    action: 'gizmo',
    scope: 'conversation',
    text: 'Can you tell me how the die works, Chucky?',
    calls: 1,
  },
]) {
  test(`real external decision client shares native ${scenario.action}/${scenario.scope} routing`, async () => {
    let externalCalls = 0,
      fallbackCalls = 0;
    const scripted = semanticPolicy(scenario.action, scenario.scope, []);
    const decision = await createDecisionClient({
      config: {
        type: 'system-one',
        baseUrl: 'http://127.0.0.1:1234/decide',
        model: 'jev-fixture',
        apiKeyEnv: null,
        minIntervalMs: 250,
      },
      fetchImpl: async (_, options) => {
        externalCalls++;
        const request = JSON.parse(options.body);
        if (request.questions.p0_action) assert.ok(request.questions.p0_scope);
        const answers = await scripted.socialDecision.evaluate(request);
        return new Response(JSON.stringify({ answers }), {
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    const turns = [];
    const f = fixture({
      name: 'Chucky',
      decision,
      policy: {
        socialDecision: {
          async evaluate() {
            fallbackCalls++;
            return null;
          },
        },
        async onTurn(turn) {
          turns.push(turn);
        },
      },
    });
    const call = f.context.tools.call;
    f.context.tools.call = async (name, args) => {
      await call(name, args);
      if (name === 'scape_inspect_gizmo')
        return { choices: [{ label: 'tap · roll', choice: 'a'.repeat(64), fields: [] }] };
      return { ok: true };
    };
    f.observe({
      scene: {
        objects: [{ id: 'die', emoji: '🎲', gizmoLabel: 'Dice', x: 2, y: 1, floor: 0 }],
        blocked: [],
      },
    });
    try {
      await f.turn([{ type: 'speech', player: f.speech(scenario.text) }]);
      if (scenario.action === 'gizmo' && scenario.scope === 'single') await f.turn();
      assert.equal(externalCalls, scenario.calls);
      assert.equal(fallbackCalls, 0);
      assert.equal(
        f.calls.some(call => call.name === 'scape_approach'),
        scenario.action === 'approach',
      );
      assert.equal(
        f.calls.some(call => call.name === 'scape_use_gizmo'),
        scenario.action === 'gizmo' && scenario.scope === 'single',
      );
      if (scenario.scope === 'conversation')
        assert.equal(
          turns.at(-1).events.find(event => event.type === 'social').conversationOnly,
          true,
        );
    } finally {
      await decision.close();
    }
  });
}

for (const scenario of [
  { text: 'Chucky, roll the die.', choice: 'tap · roll', expected: true, matched: 0 },
  { text: 'Chucky, reset the die.', choice: 'tap · roll', expected: false, matched: 1 },
  { text: 'Chucky, say "roll the die".', choice: 'tap · roll', expected: false, matched: 1 },
  {
    text: 'Why do people say die, Chucky?',
    choice: 'Why do people say',
    expected: false,
    matched: 1,
  },
  {
    text: 'Chucky, roll the die.',
    choice: 'tap · roll',
    expected: false,
    matched: 0,
    ambiguous: true,
  },
  {
    text: 'Chucky, roll the die.',
    choice: 'tap · roll',
    expected: false,
    matched: 0,
    fields: [{ id: 'count', kind: 'number' }],
  },
  {
    text: 'Chucky, roll the die.',
    choice: 'tap · roll',
    expected: false,
    matched: 0,
    confirm: 'Spend one stone?',
  },
  {
    text: 'Chucky, roll the die.',
    choice: 'tap · roll',
    expected: false,
    matched: 0,
    disabled: true,
  },
]) {
  test(`exact observed native control avoids a redundant classifier without broadening authorization (${JSON.stringify(scenario)})`, async () => {
    const turns = [];
    const policy = semanticPolicy('gizmo', 'single', turns, 'none');
    const evaluate = policy.socialDecision.evaluate;
    let matches = 0;
    policy.socialDecision.evaluate = async request => {
      if (request.questions.choice) matches++;
      return evaluate(request);
    };
    const f = fixture({ name: 'Chucky', policy });
    const call = f.context.tools.call;
    f.context.tools.call = async (name, args) => {
      await call(name, args);
      if (name === 'scape_inspect_gizmo')
        return {
          choices: [
            {
              label: scenario.choice,
              choice: 'a'.repeat(64),
              fields: scenario.fields ?? [],
              confirm: scenario.confirm,
              disabled: scenario.disabled,
            },
          ],
        };
      return { ok: true };
    };
    const die = { id: 'die', emoji: '🎲', gizmoLabel: 'Dice', x: 2, y: 1, floor: 0 };
    f.observe({
      scene: {
        objects: [die, ...(scenario.ambiguous ? [{ ...die, id: 'other-die', x: 3 }] : [])],
        blocked: [],
      },
    });
    await f.turn([{ type: 'speech', player: f.speech(scenario.text) }]);
    if (scenario.expected) await f.turn();
    assert.equal(matches, scenario.matched);
    assert.equal(
      f.calls.some(call => call.name === 'scape_use_gizmo'),
      scenario.expected,
    );
  });
}

for (const availability of ['null result', 'unavailable']) {
  test(`external control match ${availability} falls back once with the existing inspection`, async () => {
    const turns = [];
    const policy = semanticPolicy('gizmo', 'single', turns);
    const evaluate = policy.socialDecision.evaluate;
    let fallbackCalls = 0,
      externalCalls = 0;
    policy.socialDecision.evaluate = async request => {
      fallbackCalls++;
      assert.ok(request.questions.choice);
      assert.equal(request.state.inspection.choices[0].label, 'tap · roll');
      return evaluate(request);
    };
    const decision = {
      available: true,
      semanticScope: true,
      async evaluate(request) {
        externalCalls++;
        return request.questions.choice ? null : evaluate(request);
      },
    };
    const f = fixture({ name: 'Chucky', decision, policy });
    const call = f.context.tools.call;
    f.context.tools.call = async (name, args) => {
      await call(name, args);
      if (name === 'scape_inspect_gizmo') {
        if (availability === 'unavailable') decision.available = false;
        return { choices: [{ label: 'tap · roll', choice: 'a'.repeat(64), fields: [] }] };
      }
      return { ok: true };
    };
    f.observe({
      scene: {
        objects: [{ id: 'die', emoji: '🎲', gizmoLabel: 'Dice', x: 2, y: 1, floor: 0 }],
        blocked: [],
      },
    });
    await f.turn([{ type: 'speech', player: f.speech('Chucky, would you give that die a roll?') }]);
    await f.turn();
    assert.equal(externalCalls, availability === 'unavailable' ? 1 : 2);
    assert.equal(fallbackCalls, 1);
    assert.equal(f.calls.filter(call => call.name === 'scape_inspect_gizmo').length, 1);
    assert.ok(f.calls.some(call => call.name === 'scape_use_gizmo'));
  });
}

for (const result of ['replacement', 'abort', 'unresolved']) {
  test(`control-match fallback preserves request ownership and inspection after ${result}`, async () => {
    let release;
    const held = new Promise(resolve => {
      release = resolve;
    });
    const turns = [];
    let fallbackCalls = 0;
    const scripted = semanticPolicy('gizmo', 'single', turns);
    const policy = {
      socialDecision: {
        async evaluate(request) {
          fallbackCalls++;
          assert.ok(request.questions.choice);
          return null;
        },
      },
      async onTurn(turn) {
        turns.push(turn);
      },
    };
    const decision = {
      semanticScope: true,
      async evaluate(request) {
        return request.questions.choice ? held : scripted.socialDecision.evaluate(request);
      },
    };
    const f = fixture({ name: 'Chucky', decision, policy });
    const call = f.context.tools.call;
    const inspection = { choices: [{ label: 'tap · roll', choice: 'a'.repeat(64), fields: [] }] };
    f.context.tools.call = async (name, args) => {
      await call(name, args);
      return name === 'scape_inspect_gizmo' ? inspection : { ok: true };
    };
    f.observe({
      scene: {
        objects: [{ id: 'die', emoji: '🎲', gizmoLabel: 'Dice', x: 2, y: 1, floor: 0 }],
        blocked: [],
      },
    });
    const speaker = f.speech('Chucky, would you give that die a roll?');
    const pending = f.turn([{ type: 'speech', player: speaker }]);
    await new Promise(setImmediate);
    assert.ok(f.calls.some(call => call.name === 'scape_inspect_gizmo'));
    if (result === 'replacement')
      f.observe({ players: [{ ...speaker, text: 'Actually', textRevision: 2, settled: false }] });
    if (result === 'abort') f.context.stop();
    release(null);
    if (result === 'unresolved') {
      await pending;
      assert.equal(fallbackCalls, 1);
      assert.deepEqual(
        turns.at(-1).events.find(event => event.type === 'social').gizmoInspection,
        inspection,
      );
    } else {
      await assert.rejects(pending, { name: 'AbortError' });
      assert.equal(fallbackCalls, 0);
    }
    assert.equal(f.calls.filter(call => call.name === 'scape_inspect_gizmo').length, 1);
    assert.equal(
      f.calls.some(call => call.name === 'scape_use_gizmo'),
      false,
    );
  });
}

for (const scenario of [
  {
    text: 'Chucky, come here, then roll the die.',
    action: 'approach',
    probabilities: { approach: 0.56, gizmo: 0.42, clarify: 0.02 },
  },
  {
    text: 'Chucky, stop, then stay close while I walk around.',
    action: 'follow',
    probabilities: { follow: 0.52, wait: 0.42, clarify: 0.06 },
  },
]) {
  test(`real external split action confidence preserves the whole ordered plan (${scenario.action})`, async () => {
    const turns = [];
    let classifications = 0;
    const scripted = semanticPolicy(scenario.action, 'sequence', []);
    const decision = await createDecisionClient({
      config: {
        type: 'system-one',
        baseUrl: 'http://127.0.0.1:1234/decide',
        model: 'jev-fixture',
        apiKeyEnv: null,
        minIntervalMs: 250,
      },
      fetchImpl: async (_, options) => {
        classifications++;
        const request = JSON.parse(options.body);
        const answers = await scripted.socialDecision.evaluate(request);
        answers.p0_action.probabilities = Object.fromEntries(
          Object.keys(request.questions.p0_action.criteria).map(key => [
            key,
            scenario.probabilities[key] ?? 0,
          ]),
        );
        answers.p0_scope.probabilities = { sequence: 0.99, single: 0.005, conversation: 0.005 };
        return new Response(JSON.stringify({ answers }), {
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    const f = fixture({
      name: 'Chucky',
      decision,
      policy: {
        async onTurn(turn) {
          turns.push(turn);
        },
      },
    });
    f.observe({
      scene: {
        objects: [{ id: 'die', emoji: '🎲', gizmoLabel: 'Dice', x: 2, y: 1, floor: 0 }],
        blocked: [],
      },
    });
    try {
      await f.turn([{ type: 'speech', player: f.speech(scenario.text) }]);
      assert.equal(classifications, 1);
      assert.equal(turns.length, 1);
      const social = turns[0].events.find(event => event.type === 'social');
      assert.equal(social.taskPlanning, true);
      assert.equal(social.actionScope, 'sequence');
      assert.equal(social.clarify, false);
      assert.equal(
        f.calls.some(call =>
          ['scape_approach', 'scape_follow', 'scape_stop', 'scape_use_gizmo'].includes(call.name),
        ),
        false,
      );
    } finally {
      await decision.close();
    }
  });
}

for (const scenario of [
  { name: 'exact sequence', expected: true },
  { name: 'fields', fields: [{ id: 'amount', kind: 'number' }] },
  { name: 'confirmation', confirm: 'Spend one stone?' },
  { name: 'disabled', disabled: true },
  { name: 'multiple controls', multiple: true },
  { name: 'missing control', missing: true },
  { name: 'ambiguous target', ambiguous: true },
  { name: 'partial clause', text: 'Chucky, come here then roll the die twice.' },
  { name: 'quoted sequence', text: 'Chucky, say "come here then roll the die".' },
  { name: 'explicit clarify', action: 'clarify' },
  { name: 'uncertain sequence scope', scopeProbability: 0.5 },
]) {
  test(`fully grounded literal native sequences queue atomically (${scenario.name})`, async () => {
    const turns = [];
    const policy = semanticPolicy(scenario.action ?? 'gizmo', 'sequence', turns);
    const evaluate = policy.socialDecision.evaluate;
    policy.socialDecision.evaluate = async request => {
      const answers = await evaluate(request);
      if (scenario.scopeProbability !== undefined)
        answers.p0_scope.probabilities = { sequence: scenario.scopeProbability };
      return answers;
    };
    const f = fixture({ name: 'Chucky', policy });
    const call = f.context.tools.call;
    f.context.tools.call = async (name, args) => {
      await call(name, args);
      if (name === 'scape_inspect_gizmo')
        return {
          choices: scenario.missing
            ? []
            : [
                {
                  label: 'tap · roll',
                  choice: 'a'.repeat(64),
                  fields: scenario.fields ?? [],
                  confirm: scenario.confirm,
                  disabled: scenario.disabled,
                },
                ...(scenario.multiple
                  ? [{ label: 'Reset', choice: 'b'.repeat(64), fields: [] }]
                  : []),
              ],
        };
      return { ok: true };
    };
    const die = { id: 'die', emoji: '🎲', gizmoLabel: 'Dice', x: 2, y: 1, floor: 0 };
    f.observe({
      scene: {
        objects: [die, ...(scenario.ambiguous ? [{ ...die, id: 'other-die', x: 3 }] : [])],
        blocked: [],
      },
    });
    await f.turn([
      { type: 'speech', player: f.speech(scenario.text ?? 'Chucky, come here then roll the die.') },
    ]);
    assert.equal(turns.length, scenario.expected ? 0 : 1);
    assert.equal(
      f.calls.some(call => call.name === 'scape_approach'),
      !!scenario.expected,
    );
    assert.equal(
      f.calls.some(call => call.name === 'scape_use_gizmo'),
      false,
      'no operation happens before the preceding approach step',
    );
  });
}

for (const change of [
  'revision',
  'identity without revision',
  'label without revision',
  'object floor without revision',
  'unchanged',
]) {
  test(`native sequence preflight uses a fresh scene before any effect (${change})`, async () => {
    const turns = [];
    let plannerObservation;
    const policy = semanticPolicy('gizmo', 'sequence', turns);
    const onTurn = policy.onTurn;
    policy.onTurn = async (turn, context) => {
      plannerObservation = context.observation;
      await onTurn(turn, context);
    };
    const f = fixture({ name: 'Chucky', policy });
    const die = { id: 'die', emoji: '🎲', gizmoLabel: 'Dice', x: 2, y: 1, floor: 0 };
    const initial = {
      objects: [die],
      blocked: [],
      ...(change === 'revision' ? { sceneRevision: 1 } : {}),
    };
    const next = {
      ...initial,
      ...(change === 'revision' ? { sceneRevision: 2 } : {}),
      objects: [
        {
          ...die,
          ...(change === 'identity without revision' ? { id: 'new-die' } : {}),
          ...(change === 'label without revision' ? { gizmoLabel: 'Locked Dice' } : {}),
          ...(change === 'object floor without revision' ? { floor: 1 } : {}),
        },
      ],
    };
    f.observe({ scene: initial });
    const call = f.context.tools.call;
    f.context.tools.call = async (name, args) => {
      await call(name, args);
      if (name === 'scape_inspect_gizmo') {
        f.observe({ scene: next });
        return { choices: [{ label: 'tap · roll', choice: 'a'.repeat(64), fields: [] }] };
      }
      return { ok: true };
    };
    await f.turn([{ type: 'speech', player: f.speech('Chucky, come here then roll the die.') }]);
    if (change === 'unchanged') {
      assert.equal(turns.length, 0);
      assert.equal(f.calls.filter(call => call.name === 'scape_approach').length, 1);
    } else {
      assert.equal(turns.length, 1, 'the current request falls through to the ordinary planner');
      assert.equal(plannerObservation.scene, next);
      const social = turns[0].events.find(event => event.type === 'social');
      assert.equal(social.taskPlanning, true);
      assert.equal(social.gizmoInspection, undefined, 'stale capability views are not handed off');
      assert.equal(social.taskProgress, undefined, 'no partial task was queued');
      assert.equal(
        f.calls.some(call => ['scape_approach', 'scape_use_gizmo'].includes(call.name)),
        false,
      );
    }
  });
}

for (const change of ['replacement', 'abort', 'floor']) {
  test(`native sequence preflight retires before queueing after ${change}`, async () => {
    let release;
    const held = new Promise(resolve => {
      release = resolve;
    });
    const turns = [];
    const f = fixture({ name: 'Chucky', policy: semanticPolicy('gizmo', 'sequence', turns) });
    const call = f.context.tools.call;
    f.context.tools.call = async (name, args) => {
      await call(name, args);
      return name === 'scape_inspect_gizmo' ? held : { ok: true };
    };
    f.observe({
      scene: {
        objects: [{ id: 'die', emoji: '🎲', gizmoLabel: 'Dice', x: 2, y: 1, floor: 0 }],
        blocked: [],
      },
    });
    const speaker = f.speech('Chucky, come here then roll the die.');
    const pending = f.turn([{ type: 'speech', player: speaker }]);
    await new Promise(setImmediate);
    assert.ok(f.calls.some(call => call.name === 'scape_inspect_gizmo'));
    if (change === 'replacement')
      f.observe({ players: [{ ...speaker, text: 'Actually', textRevision: 2, settled: false }] });
    if (change === 'abort') f.context.stop();
    if (change === 'floor') f.observe({ self: { ...f.context.observation.self, floor: 1 } });
    release({ choices: [{ label: 'tap · roll', choice: 'a'.repeat(64), fields: [] }] });
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(turns.length, 0);
    assert.equal(
      f.calls.some(call => ['scape_approach', 'scape_use_gizmo'].includes(call.name)),
      false,
    );
  });
}

// Contradictory advice is delegated to the actual capability-informed policy.
// The signed request still needs its current grant; classification cannot grant it.
for (const conflict of ['scenery', 'scope']) {
  test(`contradictory external owner-edit routing reaches capability adjudication (${conflict})`, async () => {
    const f = editAdjudicationFixture(async (_request, answers) => answers(), { conflict });
    await f.run();
    assert.equal(f.externalCalls, 1);
    assert.equal(f.adjudications, 1);
    assert.deepEqual(
      f.calls.filter(call => call.name === 'scape_world_work').map(call => call.args),
      [{ action: 'from_chat', request: f.owner.editRequest }],
    );
  });
}

for (const scenario of [
  {
    name: 'owner question',
    text: 'Describe how lowering the fountain spray would look.',
    signed: true,
  },
  {
    name: 'owner quotation',
    text: 'Explain the instruction “lower the fountain spray height”.',
    signed: true,
  },
  {
    name: 'guest command',
    text: 'Lower the fountain spray height to one, preserving its colour.',
    signed: false,
  },
]) {
  test(`contradictory edit adjudication preserves authority and conversational intent (${scenario.name})`, async () => {
    const classify = ({ questions }, action, scenery, scope) =>
      Object.fromEntries(
        Object.entries(questions).map(([key, question]) => [
          key,
          {
            type: 'choice',
            choice: key.endsWith('_action')
              ? action
              : key.endsWith('_scenery')
                ? scenery
                : key.endsWith('_scope')
                  ? scope
                  : key === 'activity'
                    ? 'stay'
                    : Object.keys(question.criteria)[0],
          },
        ]),
      );
    let adjudications = 0;
    const turns = [];
    const f = fixture({
      decision: {
        available: true,
        semanticScope: true,
        evaluate: async request => classify(request, 'edit', 'edit', 'conversation'),
      },
      policy: {
        socialDecision: {
          available: true,
          semanticScope: true,
          async evaluate(request) {
            adjudications++;
            return classify(request, 'reply', 'other', 'conversation');
          },
        },
        async onTurn(turn) {
          turns.push(turn);
        },
      },
    });
    const speaker = {
      ...player,
      text: scenario.text,
      ...(scenario.signed ? { editRequest: 'current-question-request' } : {}),
    };
    f.observe({ players: [speaker], worldEditor: scenario.signed });
    await f.turn([{ type: 'speech', player: speaker }]);
    assert.equal(
      f.calls.some(call => call.name === 'scape_world_work'),
      false,
    );
    assert.ok(adjudications <= 1, 'semantic disagreement must not trigger an unbounded loop');
    if (!scenario.signed)
      assert.equal(adjudications, 0, 'a guest has no owner capability to recover');
    assert.equal(
      turns.at(-1)?.events.find(event => event.type === 'social')?.conversationOnly,
      true,
    );
  });
}

function editAdjudicationFixture(
  adjudicate,
  { contradictory = true, conflict = 'scenery', beforeExternalResult } = {},
) {
  const turns = [];
  const scripted = semanticPolicy('edit', 'single', []);
  let externalCalls = 0,
    adjudications = 0,
    semanticAdjudications = 0;
  const decision = {
    available: true,
    semanticScope: true,
    async evaluate(request) {
      if (request.questions?.grounding)
        return {
          grounding: { choice: 'supported', probabilities: { supported: 1 } },
          relevance: { choice: 'relevant', probabilities: { relevant: 1 } },
        };
      externalCalls++;
      const result = await scripted.socialDecision.evaluate(request);
      if (contradictory) {
        if (conflict === 'scope') result.p0_scope = { type: 'choice', choice: 'conversation' };
        else result.p0_scenery = { type: 'choice', choice: 'other' };
      }
      await beforeExternalResult?.();
      return result;
    },
  };
  const actualPolicy = createModelPolicy({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'fixture-conversation' },
      models: { planning: 'fixture-planning' },
    }),
    decision,
    toolDefinitions: ['scape_world_work', 'scape_speak'].map(name => ({
      name,
      inputSchema: { type: 'object' },
    })),
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      if (body.tools[0].function.name === 'scape_speak') {
        assert.deepEqual(
          body.tools.map(tool => tool.function.name),
          ['scape_speak'],
        );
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
                      name: 'scape_speak',
                      arguments: JSON.stringify({ text: 'Which fountain should I change?' }),
                    },
                  },
                ],
              },
            },
          ],
        });
      }
      assert.equal(body.model, 'fixture-planning');
      assert.deepEqual(
        body.tools.map(tool => tool.function.name),
        ['classify_scenery_request'],
      );
      const input = JSON.parse(body.messages.at(-1).content);
      assert.equal(input.message, owner.text);
      assert.equal(input.capabilities.ownerChatEdit, true);
      assert.equal(input.editRequest, undefined, 'signed token is not a classifier argument');
      adjudications++;
      const args = await adjudicate(input, () => ({ intent: 'edit' }));
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls:
                args === null
                  ? []
                  : [
                      {
                        id: 'route',
                        type: 'function',
                        function: {
                          name: 'classify_scenery_request',
                          arguments: JSON.stringify(args),
                        },
                      },
                    ],
            },
          },
        ],
      });
    },
  });
  const f = fixture({
    decision,
    policy: {
      ...actualPolicy,
      // A contradictory conversation scope still receives the existing bounded
      // semantic check; its edit result must then reach capability adjudication.
      socialDecision: {
        semanticScope: true,
        available: true,
        async evaluate(request) {
          semanticAdjudications++;
          return scripted.socialDecision.evaluate(request);
        },
      },
      async onTurn(turn, context) {
        const social = turn.events.find(event => event.type === 'social');
        assert.equal(social.routing, 'capabilities');
        await actualPolicy.onTurn(turn, context);
        turns.push(turn);
      },
    },
  });
  const owner = {
    ...player,
    text: 'Lower the fountain spray height to one, preserving its colour.',
    editRequest: 'signed-fountain-request',
  };
  f.observe({ players: [owner], worldEditor: true });
  return {
    ...f,
    owner,
    turns,
    get externalCalls() {
      return externalCalls;
    },
    get adjudications() {
      return adjudications;
    },
    get semanticAdjudications() {
      return semanticAdjudications;
    },
    run: () => f.turn([{ type: 'speech', player: owner }]),
  };
}

test('coherent external edits deliberately receive one capability-informed planning call', async () => {
  const f = editAdjudicationFixture(async (_request, answers) => answers(), {
    contradictory: false,
  });
  await f.run();
  assert.equal(f.externalCalls, 1);
  assert.equal(f.semanticAdjudications, 0);
  assert.equal(f.adjudications, 1);
  assert.deepEqual(
    f.calls.filter(call => call.name === 'scape_world_work').map(call => call.args),
    [{ action: 'from_chat', request: f.owner.editRequest }],
  );
});

for (const route of ['selected object', 'model selected object']) {
  test(`duplicate unqualified gizmos cannot be chosen by the ${route} lane`, async () => {
    const turns = [];
    const policy = semanticPolicy('gizmo', 'single', turns, 'use');
    const evaluate = policy.socialDecision.evaluate;
    policy.socialDecision.evaluate = async request => {
      const answer = await evaluate(request);
      if (route === 'model selected object' && answer.p0_object) answer.p0_object.choice = 'none';
      return answer;
    };
    if (route === 'model selected object')
      policy.onTurn = async (turn, context) => {
        turns.push(turn);
        for (const [name, args] of [
          [
            'agent_task',
            { steps: [{ action: 'use', target: 'switch-a', choice: 'a'.repeat(64) }] },
          ],
          ['scape_use_gizmo', { target: 'switch-a', choice: 'a'.repeat(64) }],
        ])
          await assert.rejects(context.tools.call(name, args), error =>
            ['clarification_required', 'movement_paused'].includes(error.code),
          );
      };
    const f = fixture({ policy });
    const call = f.context.tools.call;
    f.context.tools.call = async (name, args) => {
      await call(name, args);
      return name === 'scape_inspect_gizmo'
        ? { choices: [{ choice: 'a'.repeat(64), label: 'Activate', fields: [] }] }
        : { ok: true };
    };
    f.observe({
      scene: {
        blocked: [],
        objects: [
          { id: 'switch-a', emoji: '🔘', gizmoLabel: 'Beacon switch', x: 8, y: 3, floor: 0 },
          { id: 'switch-b', emoji: '🔘', gizmoLabel: 'Beacon switch', x: 12, y: 3, floor: 0 },
        ],
      },
    });
    await f.turn([{ type: 'speech', player: f.speech('Activate the Beacon switch.') }]);
    assert.equal(turns.length, 1);
    assert.equal(turns[0].events.find(event => event.type === 'social').clarify, true);
    assert.equal(
      f.calls.some(call =>
        ['scape_move_to', 'scape_use_gizmo', 'scape_interact'].includes(call.name),
      ),
      false,
    );
  });
}

test('revoked owner scope cannot begin independent edit adjudication', async () => {
  const f = editAdjudicationFixture(
    () => {
      throw new Error('A revoked request cannot be adjudicated');
    },
    {
      beforeExternalResult() {
        f.observe({ players: [{ ...f.owner, editRequest: undefined }] });
      },
    },
  );
  await f.run();
  assert.equal(f.adjudications, 0);
  assert.equal(
    f.calls.some(call => call.name === 'scape_world_work'),
    false,
  );
});

for (const change of ['replacement', 'revocation', 'grant loss', 'abort', 'floor']) {
  test(`owner edit adjudication cannot outlive its scoped request (${change})`, async () => {
    let release;
    const held = new Promise(resolve => {
      release = resolve;
    });
    let result;
    const f = editAdjudicationFixture(async (request, answers) => {
      result = await answers(request);
      return held;
    });
    const pending = f.run();
    await new Promise(setImmediate);
    assert.equal(f.adjudications, 1);
    if (change === 'replacement')
      f.observe({ players: [{ ...f.owner, text: 'Never mind.', textRevision: 2 }] });
    if (change === 'revocation') f.observe({ players: [{ ...f.owner, editRequest: undefined }] });
    if (change === 'grant loss') f.observe({ worldEditor: false });
    if (change === 'abort') f.context.stop();
    if (change === 'floor') f.observe({ self: { ...f.context.observation.self, floor: 1 } });
    release(result);
    if (change === 'abort') await assert.rejects(pending, { name: 'AbortError' });
    else await pending; // Superseded requests retire normally at the actual policy boundary.
    assert.equal(
      f.calls.some(call => call.name === 'scape_world_work'),
      false,
    );
    assert.ok(
      f.turns.every(
        turn => turn.events.find(event => event.type === 'social').routing === 'capabilities',
      ),
    );
    assert.equal(f.adjudications, 1, 'stale completion cannot restart adjudication');
  });
}

for (const outcome of ['unavailable', 'invalid typed route', 'provider failure']) {
  test(`owner capability adjudication stays bounded and fails closed (${outcome})`, async () => {
    const f = editAdjudicationFixture(async () => {
      if (outcome === 'provider failure')
        throw Object.assign(new Error('Fixture provider unavailable'), {
          code: 'provider_unavailable',
        });
      return outcome === 'unavailable' ? null : { intent: 'edit', untrustedOverride: true };
    });
    if (outcome === 'provider failure')
      await assert.rejects(f.run(), { code: 'provider_unavailable' });
    else {
      await f.run();
      assert.ok(
        f.calls.some(
          call =>
            call.name === 'scape_speak' && call.args.text === 'Which fountain should I change?',
        ),
      );
    }
    assert.equal(f.externalCalls, 1);
    assert.equal(f.adjudications, 1);
    assert.equal(f.turns.length, outcome === 'provider failure' ? 0 : 1);
    assert.equal(
      f.calls.some(call => call.name === 'scape_world_work'),
      false,
    );
  });
}

test('a duplicate appearing during single-control inspection prevents the shortcut from queuing any action', async () => {
  const f = fixture({ policy: semanticPolicy('gizmo', 'single', [], 'use') });
  const objects = [
    { id: 'switch-a', emoji: '🔘', gizmoLabel: 'Beacon switch', x: 8, y: 3, floor: 0 },
  ];
  f.observe({ scene: { blocked: [], objects } });
  const call = f.context.tools.call;
  f.context.tools.call = async (name, args) => {
    await call(name, args);
    if (name === 'scape_inspect_gizmo') {
      f.observe({
        scene: { blocked: [], objects: [...objects, { ...objects[0], id: 'switch-b', x: 12 }] },
      });
      return { choices: [{ choice: 'a'.repeat(64), label: 'Activate', fields: [] }] };
    }
    return { ok: true };
  };
  await assert.rejects(
    f.turn([{ type: 'speech', player: f.speech('Activate the Beacon switch.') }]),
    { code: 'clarification_required' },
  );
  assert.equal(
    f.calls.some(call =>
      ['scape_move_to', 'scape_use_gizmo', 'scape_interact'].includes(call.name),
    ),
    false,
  );
});

test('a collective target request cannot collapse into the selected single control shortcut', async () => {
  const turns = [];
  const f = fixture({ policy: semanticPolicy('gizmo', 'single', turns, 'use') });
  f.observe({
    scene: {
      blocked: [],
      objects: [
        { id: 'switch-a', emoji: '🔘', gizmoLabel: 'Beacon switch', x: 8, y: 3, floor: 0 },
        { id: 'switch-b', emoji: '🔘', gizmoLabel: 'Beacon switch', x: 12, y: 3, floor: 0 },
      ],
    },
  });
  await f.turn([{ type: 'speech', player: f.speech('Activate every Beacon switch.') }]);
  assert.equal(turns.length, 1);
  assert.equal(
    turns[0].events.find(event => event.type === 'social').targetResolutionRequired,
    true,
  );
  assert.equal(
    f.calls.some(call =>
      ['scape_move_to', 'scape_use_gizmo', 'scape_interact', 'scape_inspect_gizmo'].includes(
        call.name,
      ),
    ),
    false,
  );
});

for (const scenario of [
  { action: 'visit', scope: 'sequence', probability: 0.9, clarify: false },
  { action: 'interact', scope: 'sequence', probability: 0.9, clarify: false },
  { action: 'visit', scope: 'single', probability: 0.9, clarify: true },
  { action: 'interact', scope: 'single', probability: 0.9, clarify: true },
  { action: 'visit', scope: 'sequence', probability: 0.5, clarify: true },
  { action: 'clarify', scope: 'sequence', probability: 0.9, clarify: true },
  { action: 'interact', scope: 'sequence', probability: 0.9, duplicate: true, clarify: true },
]) {
  test(`BUG-635: whole-plan routing does not require a single selected object (${JSON.stringify(scenario)})`, async () => {
    const turns = [];
    const policy = semanticPolicy(scenario.action, scenario.scope, turns);
    const evaluate = policy.socialDecision.evaluate;
    policy.socialDecision.evaluate = async request => {
      const answers = await evaluate(request);
      answers.p0_object = { type: 'choice', choice: 'none' };
      answers.p0_scope.probabilities = { [scenario.scope]: scenario.probability };
      return answers;
    };
    let queued;
    policy.onTurn = async (turn, context) => {
      turns.push(turn);
      const social = turn.events.find(event => event.type === 'social');
      if (!social.clarify)
        queued = await context.tools.call('agent_task', {
          steps: [
            { action: 'visit', target: 'beacon' },
            { action: 'visit', target: 'arch' },
          ],
        });
    };
    const f = fixture({ policy });
    f.observe({
      scene: {
        floor: 0,
        blocked: [],
        objects: [
          { id: 'beacon', emoji: '🏮', gizmoLabel: 'Beacon', x: 4, y: 1, floor: 0 },
          {
            id: 'arch',
            emoji: '⛩️',
            gizmoLabel: scenario.duplicate ? 'Beacon' : 'Arch',
            x: 8,
            y: 1,
            floor: 0,
          },
        ],
      },
    });
    const text = scenario.duplicate
      ? 'Use the Beacon, then return here.'
      : 'Visit Beacon, then visit Arch.';
    await f.turn([{ type: 'speech', player: f.speech(text) }]);
    assert.equal(turns.length, 1);
    const social = turns[0].events.find(event => event.type === 'social');
    assert.equal(social.clarify, scenario.clarify);
    if (!scenario.clarify) {
      assert.equal(social.taskPlanning, true);
      assert.equal(social.actionScope, 'sequence');
      assert.equal(queued.accepted, true);
      assert.equal(queued.status, 'queued');
      assert.equal(queued.steps, 2, 'both requested targets enter the same bounded task');
    } else {
      assert.equal(queued, undefined);
      assert.equal(
        f.calls.some(call => ['scape_move_to', 'scape_use_gizmo'].includes(call.name)),
        false,
      );
    }
  });
}

test('task execution facts are selected from the live queue for the current policy participant', async () => {
  const facts = [];
  let requested = false;
  const f = fixture({
    policy: {
      async onTurn({ events }, context) {
        assert.equal(typeof context.executionFacts, 'function');
        if (!requested) {
          requested = true;
          await context.tools.call('agent_task', {
            steps: [{ action: 'wait', milliseconds: 2000 }],
          });
          return;
        }
        const outcome = events.find(event => event.type === 'task_result');
        if (outcome) facts.push(context.executionFacts(outcome.player, outcome.task));
      },
    },
  });
  const p = f.speech('Please perform the little routine.');
  await f.turn([{ type: 'speech', player: p }]);
  await f.turn();
  f.advance(2000);
  await f.turn();
  assert.equal(facts.length, 1);
  assert.deepEqual(facts[0].tasks[0].steps, [
    { index: 0, action: 'wait', effect: { kind: 'wait_elapsed', milliseconds: 2000 } },
  ]);
});

test('BUG-646: pending admission gives a recovery option without claiming the old build is progressing', async () => {
  const f = fixture({ approvedOwnerEdits: true, decision: decisionFixture('edit') });
  const call = f.context.tools.call;
  f.context.tools.call = async (name, args) => {
    if (name === 'scape_world_work')
      throw Object.assign(new Error('Unfinished work'), { code: 'work_pending' });
    return call(name, args);
  };
  const owner = { ...player, text: "Let's build something here.", editRequest: 'fresh-request' };
  const event = { type: 'speech', player: owner };
  f.observe({ players: [owner], worldWorkPending: true }, [event]);
  await f.turn([event]);
  const speech = f.calls.find(c => c.name === 'scape_speak');
  assert.match(speech?.args.text ?? '', /unfinished build/);
  assert.match(speech.args.text, /stop/);
  assert.doesNotMatch(speech.args.text, /still working|when it finishes/);
});

test('BUG-650: an accepted reply carries immutable speaker identity into thinking activity', async () => {
  const contexts = [];
  const f = fixture({
    policy: {
      async onTurn(_, context) {
        await context.setThinking(true);
      },
    },
  });
  f.context.setThinking = async (value, authority) => {
    if (value) contexts.push(authority);
  };
  f.observe({ limits: { requestContext: 1 }, ownerNotes: { generation: 4 } });
  const current = f.speech('What should we build here?');
  current.speechVisit = 'current-visit';
  current.speechOccurrence = 'current-question';
  await f.turn([{ type: 'speech', player: current }]);
  assert.deepEqual(contexts, [
    {
      version: 1,
      notesGeneration: 4,
      source: {
        player: current.id,
        speechVisit: 'current-visit',
        speechOccurrence: 'current-question',
      },
    },
  ]);
});
