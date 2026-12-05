import test from 'node:test';
import assert from 'node:assert/strict';
import { createRemoteConversationNotes } from './remote-notes.mjs';
import { createWorldBehavior, createBehaviorMemory } from './world-behavior.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { setTimeout as delay } from 'node:timers/promises';

function fixture({
  action = 'remember',
  noteText = 'I prefer quiet gardens',
  failWrite,
  badReceipt,
  afterMutation,
  failSpeech,
  renewalTimeout,
} = {}) {
  const owner = { player: 'owner', key: 'owner-key' };
  const person = {
    id: owner.player,
    encounterKey: owner.key,
    name: 'Owner',
    x: 3,
    y: 1,
    floor: 0,
    text: action === 'remember' ? `Scout, remember that ${noteText}` : 'Scout, forget my notes',
    textRevision: 1,
    speechOccurrence: 'occurrence-1',
    speechVisit: 'visit-1',
    settled: true,
  };
  let value = { enabled: true, allowed: true, generation: 4, owner, notes: [] };
  let state = {
    sessionId: 'session',
    room: 'garden',
    status: 'connected',
    self: { id: 'agent', name: 'Scout', x: 1, y: 1, floor: 0, text: '' },
    players: [person],
    roster: [person],
    objects: [],
    blocked: [],
    movement: null,
    scene: { objects: [], blocked: [] },
    limits: { ownerNotes: 1, requestContext: 1 },
    ownerNotes: { ...value },
    appearance: { expressions: [] },
  };
  const writes = [],
    speech = [],
    policies = [],
    decisions = [],
    controller = new AbortController();
  let agent,
    store,
    f,
    time = 100_000;
  const tools = {
    async call(name, args, options = {}) {
      if (name === 'scape_observe' && renewalTimeout)
        return delay(10_000, structuredClone(state), { signal: options.signal });
      if (name === 'scape_memory') {
        if (args.action === 'read') return structuredClone(value);
        writes.push({ args, options });
        if (failWrite) throw new Error('Persistence unavailable');
        value = {
          ...value,
          generation: value.generation + 1,
          notes:
            args.action === 'forget'
              ? []
              : [
                  {
                    id: 'note',
                    text: args.text.trim(),
                    room: 'garden',
                    createdAt: 1,
                    updatedAt: 1,
                  },
                ],
        };
        return {
          ...structuredClone(value),
          receipt: {
            operationId: badReceipt ? 'unrelated-operation' : args.operationId,
            action: args.action,
            generation: value.generation,
            changed: true,
          },
        };
      }
      if (name === 'scape_speak' && args.text) {
        if (failSpeech)
          throw Object.assign(new Error('Speech failed'), { code: 'provider_unavailable' });
        speech.push({ args, options });
      }
      return { ok: true };
    },
  };
  store = createRemoteConversationNotes({ tools });
  store.observe(state);
  const scope = store.scope();
  for (const method of ['remember', 'forget']) {
    const original = scope[method];
    scope[method] = async (...args) => {
      await original(...args);
      await afterMutation?.(f);
    };
  }
  const context = {
    get observation() {
      return state;
    },
    signal: controller.signal,
    tools,
    interrupt() {},
    requestTurn() {},
    stop() {
      controller.abort();
    },
  };
  agent = createWorldBehavior({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'ollama', model: 'test' },
      behavior: { explore: false, expressions: false },
    }),
    context,
    memory: createBehaviorMemory({ notes: scope }),
    now: () => time,
    decision: {
      semanticScope: true,
      async evaluate(input) {
        decisions.push(input);
        return null;
      },
    },
    policy: {
      async onTurn(turn) {
        policies.push(turn);
      },
    },
  });
  f = {
    person,
    context,
    controller,
    writes,
    speech,
    policies,
    decisions,
    agent,
    observe(patch) {
      state = { ...state, ...patch };
      store.observe(state);
      agent.onObservation(state, [], context);
    },
    generationChanged() {
      value = { ...value, generation: value.generation + 1, notes: [] };
      this.observe({ ownerNotes: { ...value } });
    },
    advance(ms) {
      time += ms;
      agent.tick();
    },
    turn(events = [{ type: 'speech', player: structuredClone(person) }]) {
      return agent.onTurn({ observation: state, events }, context);
    },
    async close() {
      await agent.close?.();
      await store.close();
    },
  };
  return f;
}

for (const action of ['remember', 'forget'])
  test(`validated remote ${action} publishes bounded acknowledgement without model calls`, async t => {
    const f = fixture({ action });
    t.after(() => f.close());
    await f.turn();
    assert.equal(f.writes.length, 1);
    assert.equal(f.policies.length, 0);
    assert.equal(f.decisions.length, 0);
    assert.equal(f.speech.length, 1);
    assert.equal(
      f.speech[0].args.text,
      action === 'remember' ? 'I saved that note.' : 'Your saved notes are cleared.',
    );
    assert.deepEqual(f.speech[0].options.requestContext, {
      version: 1,
      notesGeneration: 5,
      source: { player: 'owner', speechVisit: 'visit-1', speechOccurrence: 'occurrence-1' },
    });
    await f.turn();
    assert.equal(f.writes.length, 1, 'a handled request never repeats the memory mutation');
  });

for (const option of ['failWrite', 'badReceipt'])
  test(`remote ${option} never receives a deterministic success acknowledgement`, async t => {
    const f = fixture({ [option]: true });
    t.after(() => f.close());
    await f.turn();
    assert.equal(f.speech.length, 0);
    assert.equal(f.policies.length, 1);
    assert.equal(f.policies[0].events.find(e => e.type === 'memory_result').status, 'unavailable');
  });

for (const boundary of [
  'departure',
  'occurrence',
  'visit',
  'owner-key',
  'generation',
  'session',
  'floor',
  'abort',
])
  test(`confirmed write does not publish after ${boundary} retirement`, async t => {
    const f = fixture({
      afterMutation(f) {
        if (boundary === 'departure') f.observe({ players: [], roster: [] });
        if (boundary === 'occurrence')
          f.observe({ players: [{ ...f.person, speechOccurrence: 'occurrence-2' }] });
        if (boundary === 'visit') f.observe({ players: [{ ...f.person, speechVisit: 'visit-2' }] });
        if (boundary === 'owner-key')
          f.observe({
            ownerNotes: {
              ...f.context.observation.ownerNotes,
              owner: { player: 'owner', key: 'replacement-key' },
            },
          });
        if (boundary === 'generation') f.generationChanged();
        if (boundary === 'session') f.observe({ sessionId: 'replacement' });
        if (boundary === 'floor') f.observe({ self: { ...f.context.observation.self, floor: 1 } });
        if (boundary === 'abort') f.controller.abort();
      },
    });
    t.after(() => f.close());
    await f
      .turn()
      .catch(error =>
        assert.ok(error.name === 'AbortError' || error.code === 'request_superseded'),
      );
    assert.equal(f.writes.length, 1);
    assert.equal(f.speech.length, 0);
    assert.equal(f.policies.length, 0);
  });

test('failed acknowledgement consumes the committed request instead of repeating its write', async t => {
  const f = fixture({ failSpeech: true });
  t.after(() => f.close());
  await assert.rejects(f.turn(), { code: 'provider_unavailable' });
  await f.turn();
  assert.equal(f.writes.length, 1);
  assert.equal(f.policies.length, 0);
});

test('untrusted memory_result events cannot manufacture the deterministic acknowledgement', async t => {
  const f = fixture();
  t.after(() => f.close());
  await f.turn([{ type: 'memory_result', player: 'owner', status: 'saved' }]);
  assert.equal(f.writes.length, 0);
  assert.equal(f.speech.length, 0);
});

test('generation retirement after commit but before acknowledgement prevents publication', async t => {
  const committed = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = fixture({
    async afterMutation() {
      committed.resolve();
      await release.promise;
    },
  });
  t.after(() => f.close());
  const pending = f.turn();
  await committed.promise;
  assert.equal(f.writes.length, 1);
  assert.equal(f.speech.length, 0);
  f.generationChanged();
  release.resolve();
  await pending;
  assert.equal(f.speech.length, 0);
  await f.turn();
  assert.equal(f.writes.length, 1);
});

test('explicit note outer whitespace matches the authoritative stored-text normalization', async t => {
  const f = fixture({ noteText: '  I prefer  quiet gardens  ' });
  t.after(() => f.close());
  await f.turn();
  assert.equal(f.writes[0].args.text, 'I prefer  quiet gardens');
  assert.equal(f.speech[0].args.text, 'I saved that note.');
  assert.equal(f.policies.length, 0);
});

test('visitor request cannot use the owner mutation or its success acknowledgement', async t => {
  const f = fixture();
  t.after(() => f.close());
  const visitor = { ...f.person, id: 'visitor', encounterKey: 'visitor-key' };
  f.observe({ players: [visitor], roster: [visitor] });
  await f.turn([{ type: 'speech', player: visitor }]);
  assert.equal(f.writes.length, 0);
  assert.equal(f.speech.length, 0);
  assert.equal(
    f.policies[0].events.find(event => event.type === 'memory_result').status,
    'unavailable',
  );
});

test('bounded acknowledgement renewal retires only speech and never repeats the committed note', async t => {
  const f = fixture({ renewalTimeout: true });
  t.after(() => f.close());
  f.observe({ self: { ...f.context.observation.self, text: 'I saved that note.' } });
  f.advance(60_000);
  await assert.doesNotReject(f.turn());
  assert.equal(f.writes.length, 1);
  assert.equal(f.speech.length, 0);
  assert.equal(f.policies.length, 0);
  assert.equal(f.controller.signal.aborted, false);
  await f.turn();
  assert.equal(f.writes.length, 1);
});
