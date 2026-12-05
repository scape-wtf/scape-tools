import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentActivity, mcpTools, runAgentSession } from './runtime.mjs';

const state = (revision = 1, text = '', settled = true) => ({
  protocol: 1,
  sessionId: 'one',
  revision,
  observedAt: Date.now(),
  room: 'world',
  status: 'connected',
  self: { id: 'scout', name: 'Scout', x: 1, y: 1, floor: 0, text: '' },
  players: [
    { id: 'visitor', name: 'Visitor', x: 2, y: 1, floor: 0, text, textRevision: revision, settled },
  ],
  objects: [],
  blocked: [],
  movement: null,
  limits: { radius: 10, heartbeatMs: 250, idleTimeoutMs: 15000, maxSpeechLength: 320 },
});
const until = async check => {
  for (let n = 0; n < 200; n++) {
    if (check()) return;
    await delay(5);
  }
  throw new Error('Condition did not become true');
};
const deferred = () => {
  let resolve;
  const promise = new Promise(r => {
    resolve = r;
  });
  return { promise, resolve };
};

test('accepted travel ends the old session: CLI requests re-entry and hosted yields reassignment', async () => {
  for (const hosted of [false, true]) {
    const f = fixture();
    let ran = false,
      closed = false;
    const tools = {
      async call(name, args, options) {
        if (name === 'scape_travel') {
          assert.match(args.commandId, /^t\d+_/);
          return { accepted: true, requiresReassignment: hosted };
        }
        return f.tools.call(name, args, options);
      },
    };
    const running = runAgentSession({
      tools,
      initialObservation: state(),
      createAgent: context => ({
        async onTurn() {
          if (ran) return;
          ran = true;
          await context.tools.call('scape_travel', { room: 'beach' });
        },
        close() {
          closed = true;
        },
      }),
    });
    if (hosted) await running;
    else await assert.rejects(running, { code: 'world_changed' });
    assert.equal(ran, true);
    assert.equal(closed, true);
  }
});

test('authority distinguishes identical new speech from a reconnect baseline and an unchanged retry', () => {
  const tracker = new AgentActivity();
  const poll = (visit, occurrence, settled = true, directedMessage) => {
    const snapshot = state(1, 'Come here', settled);
    snapshot.limits.speechOccurrences = 1;
    Object.assign(snapshot.players[0], {
      speechVisit: visit,
      speechOccurrence: occurrence,
      directedMessage,
    });
    return tracker.update(snapshot).filter(event => event.type === 'speech');
  };
  assert.equal(poll('visit-a', 'first').length, 0);
  assert.equal(poll('visit-a', 'first').length, 0);
  assert.equal(poll('visit-a', 'second', false).length, 0);
  assert.equal(
    poll('visit-a', 'second').length,
    1,
    'coalesced clear and same text is a new request',
  );
  assert.equal(poll('visit-a', 'second').length, 0);
  assert.equal(poll('visit-b', 'third', false).length, 0);
  assert.equal(
    poll('visit-b', 'third').length,
    0,
    'reauthentication must not replay retained text',
  );
  assert.equal(poll('visit-b', 'fourth').length, 1);
  assert.equal(
    poll('visit-c', 'fifth', true, 'delivery').length,
    1,
    'directed delivery retains independent identity',
  );
});

test('witnessed gizmo events keep their order across polls without replaying arrival or retired observations', () => {
  const tracker = new AgentActivity();
  const interaction = sequence => ({
    sequence,
    at: 1000 + sequence,
    actor: 'visitor',
    kind: 'step',
    x: 2,
    y: 1,
    floor: 0,
    emoji: '🎹',
    note: ['C4', 'G4', 'B3'][sequence - 1],
  });
  const poll = (...ids) =>
    tracker
      .update({ ...state(), gizmoActivity: ids.map(interaction) })
      .filter(e => e.type === 'gizmo');
  assert.deepEqual(poll(1), []);
  assert.deepEqual(
    poll(1, 2, 3).map(e => e.interaction.note),
    ['G4', 'B3'],
  );
  assert.deepEqual(poll(2, 3), []);
  assert.deepEqual(poll(), []);
  assert.deepEqual(poll(3), []);
});

test('thinking dots survive processing, preserve replies and clear only when no reply was published', async () => {
  for (const published of [false, true]) {
    const f = fixture(),
      started = deferred(),
      finish = deferred();
    const running = runAgentSession({
      tools: f.tools,
      initialObservation: state(),
      createAgent: () => ({
        async onTurn(_, context) {
          await context.setThinking(true);
          started.resolve();
          await finish.promise;
          if (published) await context.tools.call('scape_speak', { text: 'A readable reply' });
          await context.setThinking(false);
          context.stop();
        },
      }),
    });
    await started.promise;
    assert.deepEqual(
      f.calls.filter(c => c.name === 'scape_speak').map(c => c.args.text),
      ['…'],
    );
    finish.resolve();
    await running;
    assert.deepEqual(
      f.calls.filter(c => c.name === 'scape_speak').map(c => c.args.text),
      published ? ['…', 'A readable reply'] : ['…', ''],
    );
  }
});

test('FR-606: a new thinking turn replaces the previous reply and ignores stale snapshots', async () => {
  const initial = state();
  initial.self.text = 'Previous reply';
  const f = fixture(),
    started = deferred(),
    publish = deferred(),
    published = deferred(),
    finish = deferred();
  f.observation = initial;
  let ctx;
  const running = runAgentSession({
    tools: f.tools,
    initialObservation: initial,
    createAgent: () => ({
      async onTurn(_, context) {
        ctx = context;
        await context.setThinking(true);
        started.resolve();
        await publish.promise;
        await context.tools.call('scape_speak', { text: 'New reply' });
        published.resolve();
        await finish.promise;
        await context.setThinking(false);
        context.stop();
      },
    }),
  });
  await started.promise;
  assert.deepEqual(
    f.calls.filter(c => c.name === 'scape_speak').map(c => c.args.text),
    ['…'],
  );
  await ctx.setThinking(true);
  assert.equal(f.calls.find(c => c.name === 'scape_speak').args.text, '…');
  publish.resolve();
  await published.promise;
  const reads = f.reads;
  await until(() => f.reads > reads + 1);
  finish.resolve();
  await running;
  assert.deepEqual(
    f.calls.filter(c => c.name === 'scape_speak').map(c => c.args.text),
    ['…', 'New reply'],
  );
});
function fixture() {
  let observation = state(),
    reads = 0;
  const calls = [];
  return {
    calls,
    get reads() {
      return reads;
    },
    set observation(value) {
      observation = value;
    },
    tools: {
      async call(name, args, options = {}) {
        calls.push({ name, args });
        if (name === 'scape_observe') {
          reads++;
          await delay(5, undefined, { signal: options.signal });
          return observation;
        }
        return { ok: true };
      },
    },
  };
}

test('settled speech is delivered once per observed change, with session/visibility baselines', () => {
  const tracker = new AgentActivity();
  assert.deepEqual(tracker.update(state(1, 'old bubble')), [{ type: 'ready' }]);
  assert.deepEqual(tracker.update(state(1, 'old bubble')), []);
  assert.deepEqual(tracker.update(state(2, 'hello', false)), []);
  assert.equal(tracker.update({ ...state(2, 'hello'), revision: 3 })[0].type, 'speech');
  assert.deepEqual(tracker.update({ ...state(2, 'hello'), revision: 4 }), []);
  tracker.update({ ...state(5), players: [] });
  assert.equal(
    tracker.update(state(1, 'hello')).some(event => event.type === 'speech'),
    false,
  );
  assert.throws(() => tracker.update({ ...state(), sessionId: 'replacement' }), /session changed/);
});

test('thinking placeholders do not trigger conversation but a subsequent reply does', () => {
  const activity = new AgentActivity();
  activity.update(state());
  assert.equal(
    activity.update(state(2, '…')).some(e => e.type === 'speech'),
    false,
  );
  assert.equal(
    activity.update(state(3, '...')).some(e => e.type === 'speech'),
    false,
  );
  assert.equal(
    activity.update(state(4, 'A real reply')).filter(e => e.type === 'speech').length,
    1,
  );
});

test('interrupted thinking clears its indicator before the next decision without leaving', async () => {
  const f = fixture(),
    shutdown = new AbortController(),
    started = deferred(),
    second = deferred();
  let outer,
    turns = 0;
  const running = runAgentSession({
    tools: f.tools,
    initialObservation: state(),
    signal: shutdown.signal,
    createAgent: context => {
      outer = context;
      return {
        async onTurn(_, turn) {
          if (++turns === 1) {
            await turn.setThinking(true);
            started.resolve();
            try {
              await delay(10000, undefined, { signal: turn.signal });
            } finally {
              await turn.setThinking(false);
            }
          } else {
            assert.equal(turn.thinking, false);
            second.resolve();
          }
        },
      };
    },
  });
  try {
    await started.promise;
    outer.interrupt();
    outer.requestTurn();
    await second.promise;
    assert.deepEqual(
      f.calls.filter(c => c.name === 'scape_speak').map(c => c.args.text),
      ['…', ''],
    );
    assert.equal(f.calls.filter(c => c.name === 'scape_leave').length, 0);
  } finally {
    shutdown.abort();
    await running;
  }
});

test('external agent listens during slow reasoning and handles later speech without overlapping turns', async () => {
  const f = fixture(),
    gate = deferred(),
    turns = [],
    seen = [],
    stop = new AbortController();
  let active = 0,
    maximum = 0;
  const running = runAgentSession({
    tools: f.tools,
    initialObservation: state(),
    signal: stop.signal,
    createAgent: () => ({
      onObservation(s) {
        seen.push(s.revision);
      },
      async onTurn({ events }, context) {
        active++;
        maximum = Math.max(maximum, active);
        turns.push(events);
        if (turns.length === 1) await gate.promise;
        for (const event of events)
          if (event.type === 'speech')
            await context.tools.call('scape_speak', { text: event.player.text });
        active--;
      },
    }),
  });
  try {
    await until(() => turns.length === 1);
    f.observation = state(2, 'First');
    await until(() => seen.includes(2));
    f.observation = state(3, 'Second');
    await until(() => seen.includes(3));
    const reads = f.reads;
    await until(() => f.reads > reads + 2);
    assert.equal(turns.length, 1, 'no concurrent model calls');
    gate.resolve();
    await until(() => f.calls.filter(c => c.name === 'scape_speak').length === 1);
    assert.deepEqual(
      f.calls.filter(c => c.name === 'scape_speak').map(c => c.args.text),
      ['Second'],
    );
    assert.equal(maximum, 1);
    assert.match(f.calls.find(c => c.name === 'scape_speak').args.commandId, /^t\d{13}_/);
    const count = turns.length;
    await delay(80);
    assert.equal(turns.length, count, 'unchanged observations do not invoke the model');
  } finally {
    stop.abort();
    gate.resolve();
    await running;
  }
  assert.equal(f.calls.filter(c => c.name === 'scape_leave').length, 1);
});

test('stop leaves promptly without awaiting a model and rejects its late actions', async () => {
  const f = fixture(),
    gate = deferred(),
    late = deferred(),
    stop = new AbortController();
  let context;
  const running = runAgentSession({
    tools: f.tools,
    initialObservation: state(),
    signal: stop.signal,
    createAgent: c => {
      context = c;
      return {
        async onTurn() {
          await gate.promise;
          try {
            await c.tools.call('scape_speak', { text: 'too late' });
            late.resolve(false);
          } catch {
            late.resolve(true);
          }
        },
      };
    },
  });
  await delay(0);
  stop.abort();
  await running;
  assert.equal(context.signal.aborted, true);
  assert.equal(f.calls.at(-1).name, 'scape_leave');
  gate.resolve();
  assert.equal(await late.promise, true);
  assert.ok(!f.calls.some(c => c.name === 'scape_speak'));
});

for (const fault of ['replacement', 'disconnect', 'provider'])
  test(`${fault} ends the session and leaves`, async () => {
    const f = fixture();
    const running = runAgentSession({
      tools: f.tools,
      initialObservation: state(),
      createAgent: () => ({
        onTurn() {
          if (fault === 'provider') throw new Error('provider failed');
        },
      }),
    });
    const rejected = assert.rejects(
      running,
      fault === 'replacement'
        ? /session changed/
        : fault === 'disconnect'
          ? /disconnected/
          : /provider failed/,
    );
    if (fault === 'replacement') f.observation = { ...state(2), sessionId: 'two' };
    if (fault === 'disconnect') f.observation = { ...state(2), status: 'reconnecting' };
    await rejected;
    assert.equal(f.calls.filter(c => c.name === 'scape_leave').length, 1);
  });

test('hidden-player queued speech is removed before the next turn', async () => {
  const f = fixture(),
    gate = deferred(),
    stop = new AbortController(),
    turns = [];
  let revision;
  const running = runAgentSession({
    tools: f.tools,
    initialObservation: state(),
    signal: stop.signal,
    createAgent: () => ({
      onObservation(s) {
        revision = s.revision;
      },
      async onTurn({ events }) {
        turns.push(events);
        if (turns.length === 1) await gate.promise;
      },
    }),
  });
  try {
    await until(() => turns.length === 1);
    f.observation = state(2, 'private now');
    await until(() => revision === 2);
    f.observation = { ...state(3), players: [] };
    await until(() => revision === 3);
    gate.resolve();
    await until(() => turns.length === 2);
    assert.equal(
      turns.flat().some(e => e.type === 'speech'),
      false,
    );
  } finally {
    gate.resolve();
    stop.abort();
    await running;
  }
});

test('a full event queue fails visibly instead of dropping conversation silently', async () => {
  const f = fixture(),
    gate = deferred();
  let revision;
  const initial = state();
  initial.players.push({ ...initial.players[0], id: 'second' });
  f.observation = initial;
  const running = runAgentSession({
    tools: f.tools,
    initialObservation: initial,
    maxPendingEvents: 1,
    createAgent: () => ({
      onObservation(s) {
        revision = s.revision;
      },
      onTurn: () => gate.promise,
    }),
  });
  const rejected = assert.rejects(running, /queue is full/);
  await delay(0);
  f.observation = { ...state(2, 'one'), players: [state(2, 'one').players[0], initial.players[1]] };
  await until(() => revision === 2);
  f.observation = {
    ...state(3),
    players: [state(2, 'one').players[0], { ...state(3, 'two').players[0], id: 'second' }],
  };
  await rejected;
  gate.resolve();
  assert.equal(f.calls.at(-1).name, 'scape_leave');
});

test('connected readiness gates actions, owner lifecycle cannot be replaced by model tools', async () => {
  const f = fixture();
  let context;
  const running = runAgentSession({
    tools: f.tools,
    initialObservation: { ...state(), status: 'connecting', self: null },
    createAgent: c => {
      context = c;
      return {};
    },
  });
  await assert.rejects(context.tools.call('scape_speak', { text: 'too early' }), /connected/);
  await until(() => context.observation.status === 'connected');
  await assert.rejects(context.tools.call('scape_enter'), /lifecycle/);
  context.stop();
  await running;
});

test('MCP adapter passes cancellation and preserves structured tool errors', async () => {
  const signal = new AbortController().signal;
  const tools = mcpTools({
    async callTool(request, schema, options) {
      assert.equal(options.signal, signal);
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: 'revoked', code: 'forbidden' }) }],
      };
    },
  });
  await assert.rejects(
    tools.call('scape_observe', {}, { signal }),
    error => error.code === 'forbidden',
  );
});

test('interrupting a decision preserves presence, serializes its replacement and rejects late tools', async () => {
  const f = fixture(),
    stop = new AbortController(),
    gate = deferred();
  let started = 0,
    lateRejected = false;
  const running = runAgentSession({
    tools: f.tools,
    initialObservation: state(),
    signal: stop.signal,
    createAgent: c => ({
      onObservation(s, events) {
        if (events.some(e => e.type === 'speech')) c.interrupt();
      },
      async onTurn(turn, context) {
        if (++started === 1) {
          await gate.promise;
          try {
            await context.tools.call('scape_speak', { text: 'stale' });
          } catch {
            lateRejected = true;
          }
          return;
        }
        await context.tools.call('scape_speak', { text: 'current' });
      },
    }),
  });
  try {
    await until(() => started === 1);
    f.observation = state(2, 'changed request');
    await until(() => f.reads > 2);
    gate.resolve();
    await until(() => started === 2 && f.calls.some(c => c.args?.text === 'current'));
    assert.ok(lateRejected);
    assert.ok(!f.calls.some(c => c.args?.text === 'stale' || c.name === 'scape_leave'));
  } finally {
    gate.resolve();
    stop.abort();
    await running;
  }
});

test('editing denials keep presence alive while revoked access still stops it', async () => {
  for (const [tool, code] of [
    ['scape_remove_object', 'edit_forbidden'],
    ['scape_remove_object', 'editing_not_granted'],
    ['scape_world_work', 'editing_not_granted'],
    ['scape_world_work', 'access_revoked'],
  ]) {
    const f = fixture();
    const call = f.tools.call;
    f.tools.call = async (name, args, options) => {
      if (name === tool) throw Object.assign(new Error(code), { code, status: 403 });
      return call(name, args, options);
    };
    let after;
    const running = runAgentSession({
      tools: f.tools,
      initialObservation: state(),
      createAgent: () => ({
        async onTurn(_, context) {
          await assert.rejects(context.tools.call(tool, { target: 'a'.repeat(64) }), { code });
          after = context.signal.aborted;
          context.stop();
        },
      }),
    });
    if (code === 'access_revoked') await assert.rejects(running, { code });
    else await running;
    assert.equal(after, code === 'access_revoked');
  }
});

test('new thinking clears old speech; activity updates and stale completions preserve current replies', async () => {
  const f = fixture(),
    initial = state();
  initial.limits.agentActivity = true;
  f.observation = initial;
  const finished = deferred();
  const session = runAgentSession({
    tools: f.tools,
    initialObservation: initial,
    createAgent: () => ({
      async onTurn(_, ctx) {
        try {
          await ctx.tools.call('scape_speak', { text: 'Previous reply' });
          await ctx.setThinking(true);
          await ctx.tools.call('scape_speak', { text: 'Current reply' });
          await ctx.setThinking(true);
          const work = ctx.openActivity('work');
          await work.update('commons');
          await ctx.setThinking(false);
          const next = ctx.openActivity('work');
          await next.update('inspecting');
          await work.close();
          await next.update('mosaic');
          await ctx.clearActivities();
          await next.update('building');
          assert.deepEqual(
            f.calls.filter(c => c.name === 'scape_activity').map(c => c.args.activity),
            ['thinking', 'commons', 'inspecting', 'mosaic', ''],
          );
          assert.deepEqual(
            f.calls.filter(c => c.name === 'scape_speak').map(c => c.args.text),
            ['Previous reply', '', 'Current reply'],
          );
          finished.resolve();
        } finally {
          ctx.stop();
        }
      },
    }),
  });
  await session;
  await finished.promise;
});

test('addressed messages survive the initial snapshot and repeat text has independent delivery identity', () => {
  const activity = new AgentActivity();
  const first = state(1, 'How are you?');
  const observed = value => activity.update(value).filter(event => event.type === 'speech');
  first.players[0].directedMessage = 'one';
  assert.equal(observed(first).length, 1);
  assert.equal(observed(first).length, 0);
  assert.equal(observed({ ...first, players: [] }).length, 0);
  assert.equal(observed(first).length, 0);
  assert.equal(
    observed({ ...first, players: [{ ...first.players[0], directedMessage: 'two' }] }).length,
    1,
  );
});

for (const replacement of ['typing', 'cleared', 'same text new revision', 'directed replacement']) {
  test(`BUG-581: queued live speech retires on ${replacement} before the next turn`, async () => {
    const f = fixture(),
      gate = deferred(),
      shutdown = new AbortController();
    const turns = [];
    let revision;
    const running = runAgentSession({
      tools: f.tools,
      initialObservation: state(),
      signal: shutdown.signal,
      createAgent: () => ({
        onObservation(snapshot) {
          revision = snapshot.revision;
        },
        async onTurn(turn) {
          turns.push(turn.events);
          if (turns.length === 1) await gate.promise;
        },
      }),
    });
    try {
      await until(() => turns.length === 1);
      const first = state(2, 'Come here');
      if (replacement === 'directed replacement') first.players[0].directedMessage = 'delivery-one';
      f.observation = first;
      await until(() => revision === 2);
      const next = state(3, replacement === 'cleared' ? '' : 'Come here', replacement !== 'typing');
      if (replacement === 'directed replacement') next.players[0].directedMessage = 'delivery-two';
      f.observation = next;
      await until(() => revision === 3);
      gate.resolve();
      await delay(30);
      const speech = turns.flat().filter(event => event.type === 'speech');
      if (['typing', 'cleared'].includes(replacement)) assert.deepEqual(speech, []);
      else {
        assert.equal(speech.length, 1);
        assert.equal(speech[0].player.textRevision, 3);
        if (replacement === 'directed replacement')
          assert.equal(speech[0].player.directedMessage, 'delivery-two');
      }
    } finally {
      gate.resolve();
      shutdown.abort();
      await running;
    }
  });
}

test(
  'BUG-636: snapshot churn stays bounded while current speech and ordered gizmo events wait',
  { timeout: 10000 },
  async () => {
    const shutdown = new AbortController(),
      gate = deferred(),
      calls = [],
      turns = [];
    let polls = 0,
      observedParticipantChanges = 0;
    const person = id => ({
      id,
      name: id,
      x: 2,
      y: 1,
      floor: 0,
      text: '',
      textRevision: 1,
      settled: true,
    });
    const initial = {
      ...state(),
      players: [person('speaker-one'), person('speaker-two')],
      roster: ['speaker-one', 'speaker-two', 'leave-one', 'leave-two', 'returner'].map(person),
      gizmoActivity: [],
    };
    const observed = count => {
      const roster = ['speaker-one', 'speaker-two', 'join-one'];
      if (count < 2) roster.push('leave-two');
      else roster.push('join-two');
      if (count >= 3) roster.push('returner');
      if (count % 2) roster.push('temporary');
      return {
        ...initial,
        revision: count + 1,
        players: [
          { ...person('speaker-one'), text: 'First current message', textRevision: 2 },
          count >= 2
            ? { ...person('speaker-two'), text: 'Second current message', textRevision: 2 }
            : person('speaker-two'),
        ],
        roster: roster.map(person),
        movement: { id: 'move-' + count, status: 'moving', x: (count % 2) + 1, y: 1, floor: 0 },
        pursuit: {
          id: 'follow-one',
          player: 'speaker-one',
          mode: 'follow',
          status: count % 2 ? 'moving' : 'holding',
        },
        gizmoActivity: [3, 7, 11]
          .filter(sequence => sequence <= count)
          .map(sequence => ({
            sequence,
            actor: 'speaker-one',
            kind: 'step',
            x: 2,
            y: 1,
            floor: 0,
            emoji: '🎹',
            note: 'C4',
          })),
      };
    };
    const tools = {
      async call(name, args = {}) {
        calls.push({ name, args });
        if (name === 'scape_observe') return observed(++polls);
        return { ok: true };
      },
    };
    try {
      await runAgentSession({
        tools,
        initialObservation: initial,
        signal: shutdown.signal,
        createAgent: context => ({
          onObservation(_, changes) {
            observedParticipantChanges += changes.filter(
              event => event.type === 'participants',
            ).length;
            if (polls === 130) gate.resolve();
          },
          async onTurn({ events }) {
            turns.push(events);
            if (turns.length === 1) {
              await context.tools.call('scape_step', { x: 1, y: 0 });
              await gate.promise;
            } else {
              await context.tools.call('scape_speak', { text: 'Still here.' });
              context.stop();
            }
          },
        }),
      });
      assert.equal(polls, 130, 'all 130 changing snapshots were accepted without leaving');
      assert.equal(
        observedParticipantChanges,
        130,
        'observation consumers still receive every change',
      );
      assert.equal(turns.length, 2);
      const queued = turns[1];
      assert.deepEqual(
        queued.filter(event => event.type === 'speech').map(event => event.player.id),
        ['speaker-one', 'speaker-two'],
      );
      assert.deepEqual(
        queued.filter(event => event.type === 'gizmo').map(event => event.interaction.sequence),
        [3, 7, 11],
      );
      assert.deepEqual(
        queued
          .filter(event => ['speech', 'gizmo'].includes(event.type))
          .map(event => (event.type === 'speech' ? event.player.id : event.interaction.sequence)),
        ['speaker-one', 'speaker-two', 3, 7, 11],
        'speech and gizmo chronology is unchanged by snapshot replacement',
      );
      const participants = queued.filter(event => event.type === 'participants');
      assert.equal(participants.length, 1);
      assert.deepEqual(participants[0].joined.sort(), ['join-one', 'join-two']);
      assert.deepEqual(participants[0].left.sort(), ['leave-one', 'leave-two']);
      assert.deepEqual(
        queued.filter(event => event.type === 'movement').map(event => event.operation.id),
        ['move-130'],
      );
      assert.deepEqual(
        queued.filter(event => event.type === 'pursuit').map(event => event.operation.status),
        ['holding'],
      );
      assert.equal(queued.length, 8, 'only replaceable snapshots are coalesced');
      assert.equal(
        calls.filter(call => call.name === 'scape_step').length,
        1,
        'an acknowledged action is not replayed',
      );
      assert.equal(calls.filter(call => call.name === 'scape_speak').length, 1);
      assert.equal(
        calls.filter(call => call.name === 'scape_leave').length,
        1,
        'only the explicit stop leaves',
      );
    } finally {
      shutdown.abort();
      gate.resolve();
    }
  },
);

test('BUG-636: distinct witnessed gizmo events still fail visibly when the event bound is exhausted', async () => {
  const f = fixture(),
    gate = deferred(),
    initial = state();
  const running = runAgentSession({
    tools: f.tools,
    initialObservation: initial,
    maxPendingEvents: 1,
    createAgent: () => ({ onTurn: () => gate.promise }),
  });
  const rejected = assert.rejects(running, {
    code: 'event_queue_full',
    message: 'Agent event queue is full; runner stopped',
  });
  try {
    await delay(0);
    f.observation = {
      ...state(2),
      gizmoActivity: [1, 2].map(sequence => ({
        sequence,
        actor: 'visitor',
        kind: 'step',
        x: 2,
        y: 1,
        floor: 0,
        emoji: '🎹',
        note: 'C4',
      })),
    };
    await rejected;
    assert.equal(f.calls.filter(call => call.name === 'scape_leave').length, 1);
  } finally {
    gate.resolve();
  }
});

for (const settledOnArrival of [false, true])
  test(`BUG-648: fresh distant call is delivered once, settled on arrival=${settledOnArrival}`, () => {
    const tracker = new AgentActivity();
    const snapshot = (visible, occurrence, settled = true) => {
      const view = state(1, 'Come here chucky', settled);
      view.limits.speechOccurrences = 1;
      Object.assign(view.players[0], { speechVisit: 'visit', speechOccurrence: occurrence });
      view.roster = [
        { id: 'visitor', floor: 0, speechVisit: 'visit', speechOccurrence: occurrence },
      ];
      if (!visible) view.players = [];
      return view;
    };
    tracker.update(snapshot(false, 'before'));
    const first = tracker.update(snapshot(true, 'call', settledOnArrival));
    const second = tracker.update(snapshot(true, 'call'));
    assert.equal([...first, ...second].filter(e => e.type === 'speech').length, 1);
    assert.equal(tracker.update(snapshot(true, 'call')).filter(e => e.type === 'speech').length, 0);
  });

for (const mode of [
  'retained bubble',
  'reconnected speaker',
  'new observer',
  'changed floor',
  'agent floor changed',
  'absent identity',
  'legacy roster',
  'departed speaker',
])
  test(`BUG-648: roster identities do not replay ${mode}`, () => {
    const tracker = new AgentActivity();
    const before = state(1, '', true);
    before.limits.speechOccurrences = 1;
    before.players = [];
    before.roster = [{ id: 'visitor', floor: 0, speechVisit: 'visit', speechOccurrence: 'before' }];
    if (mode === 'absent identity') delete before.roster[0].speechOccurrence;
    if (mode === 'legacy roster') delete before.limits.speechOccurrences;
    if (mode !== 'new observer') tracker.update(before);
    if (mode === 'departed speaker') tracker.update({ ...before, roster: [] });
    const next = state(1, 'Come here chucky', false);
    next.limits.speechOccurrences = 1;
    Object.assign(next.players[0], {
      speechVisit: mode === 'reconnected speaker' ? 'new-visit' : 'visit',
      speechOccurrence: mode === 'retained bubble' ? 'before' : 'call',
    });
    if (mode === 'legacy roster') {
      delete before.roster[0].speechVisit;
      delete next.limits.speechOccurrences;
      next.players[0].settled = true;
    }
    if (mode === 'changed floor') next.players[0].floor = 1;
    if (mode === 'agent floor changed') next.self.floor = 1;
    next.roster = next.players.map(({ id, floor, speechVisit, speechOccurrence }) => ({
      id,
      floor,
      speechVisit,
      speechOccurrence,
    }));
    const events = tracker.update(next);
    next.players[0].settled = true;
    events.push(...tracker.update(next));
    assert.equal(events.filter(e => e.type === 'speech').length, 0);
  });

test('BUG-648: walking into range does not replay speech already observed as a distant occurrence', () => {
  const tracker = new AgentActivity();
  const view = state(1, '', true);
  view.limits.speechOccurrences = 1;
  view.players = [];
  view.roster = [{ id: 'visitor', floor: 0, speechVisit: 'visit', speechOccurrence: 'before' }];
  tracker.update(view);
  view.roster[0].speechOccurrence = 'distant-conversation';
  tracker.update(view);
  view.players = [
    {
      id: 'visitor',
      floor: 0,
      text: 'Build something',
      settled: false,
      textRevision: 1,
      speechVisit: 'visit',
      speechOccurrence: 'distant-conversation',
    },
  ];
  assert.equal(tracker.update(view).filter(e => e.type === 'speech').length, 0);
  view.players[0].settled = true;
  assert.equal(tracker.update(view).filter(e => e.type === 'speech').length, 0);
});

for (const interruption of ['floor', 'connection'])
  test(`BUG-648: an unsettled distant call retires across ${interruption} changes`, () => {
    const tracker = new AgentActivity();
    const view = state(1, '', true);
    view.limits.speechOccurrences = 1;
    view.players = [];
    view.roster = [{ id: 'visitor', floor: 0, speechVisit: 'visit', speechOccurrence: 'before' }];
    tracker.update(view);
    view.players = [
      {
        id: 'visitor',
        floor: 0,
        text: 'Come here chucky',
        settled: false,
        textRevision: 1,
        speechVisit: 'visit',
        speechOccurrence: 'call',
      },
    ];
    view.roster[0].speechOccurrence = 'call';
    tracker.update(view);
    if (interruption === 'floor') {
      view.self = { ...view.self, floor: 1 };
      view.players[0].floor = 1;
      view.roster[0].floor = 1;
    } else view.status = 'connecting';
    assert.equal(tracker.update(view).filter(e => e.type === 'speech').length, 0);
    view.status = 'connected';
    view.players[0].settled = true;
    assert.equal(tracker.update(view).filter(e => e.type === 'speech').length, 0);
    view.players[0].speechOccurrence = 'fresh-after-interruption';
    view.roster[0].speechOccurrence = 'fresh-after-interruption';
    assert.equal(tracker.update(view).filter(e => e.type === 'speech').length, 1);
  });

test('BUG-650: thinking binds its current speaker even behind an existing work activity', async () => {
  const f = fixture(),
    initial = state();
  initial.limits.agentActivity = true;
  f.observation = initial;
  const source = {
    version: 1,
    source: { player: 'owner', speechVisit: 'visit', speechOccurrence: 'question' },
  };
  const publications = [];
  const tools = {
    async call(name, args, options) {
      if (name === 'scape_activity')
        publications.push({ activity: args.activity, context: options?.requestContext });
      return f.tools.call(name, args, options);
    },
  };
  await runAgentSession({
    tools,
    initialObservation: initial,
    createAgent: () => ({
      async onTurn(_, ctx) {
        try {
          const work = ctx.openActivity('work');
          await work.update('building');
          await ctx.setThinking(true, source);
          await ctx.setThinking(true, source);
          assert.deepEqual(publications, [
            { activity: 'building', context: undefined },
            { activity: 'building', context: source },
          ]);
          await ctx.setThinking(false);
          assert.deepEqual(publications.at(-1), { activity: 'building', context: undefined });
          await work.close();
        } finally {
          ctx.stop();
        }
      },
    }),
  });
});
