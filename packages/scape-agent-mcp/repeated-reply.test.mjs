import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createWorldBehavior } from './world-behavior.mjs';
import { parseAgentConfig } from './runner-config.mjs';

function fixture({ boundary } = {}) {
  let clock = 100_000;
  const controller = new AbortController(),
    calls = [];
  const player = {
    id: 'owner',
    name: 'Owner',
    encounterKey: 'stable',
    x: 2,
    y: 1,
    floor: 0,
    text: 'Scout, acknowledge this request.',
    settled: true,
    textRevision: 1,
    speechVisit: 'visit',
    speechOccurrence: 'request',
  };
  let state = {
    status: 'connected',
    sessionId: 'session',
    revision: 1,
    room: 'room',
    self: { id: 'agent', x: 1, y: 1, floor: 0, text: 'Request received.' },
    players: [player],
    roster: [player],
    objects: [],
    blocked: [],
    appearance: { expressions: [] },
  };
  let reads = 0;
  const context = {
    get observation() {
      return state;
    },
    signal: controller.signal,
    interrupt() {},
    requestTurn() {},
    stop() {
      controller.abort();
    },
    tools: {
      async call(name, args, options = {}) {
        calls.push({ name, args });
        if (name !== 'scape_observe') return { ok: true };
        reads++;
        if (boundary === 'connection')
          throw Object.assign(new Error('Connection lost'), {
            code: 'connection_lost',
            status: 503,
          });
        if (boundary === 'foreign-timeout')
          throw new DOMException('Independent request timed out', 'TimeoutError');
        assert.ok(
          calls.some(call => call.name === 'scape_speak' && call.args.text === ''),
          'observe only after clear',
        );
        if (boundary === 'timeout') await delay(10_000, undefined, { signal: options.signal });
        if (boundary === 'abort') {
          controller.abort();
          options.signal.throwIfAborted();
        }
        const next = structuredClone(state);
        if (boundary === 'session') next.sessionId = 'replacement';
        if (boundary === 'self') next.self.id = 'replacement';
        if (boundary === 'source') next.players[0].speechOccurrence = 'replacement';
        if (boundary === 'visit') next.players[0].speechVisit = 'replacement';
        if (boundary === 'departure') next.players = [];
        // The first snapshot still has the previous bubble: its accepted clear
        // is not publication evidence. Only the second snapshot confirms blank.
        if (reads > 1 || boundary) next.self.text = '';
        return next;
      },
    },
  };
  const behavior = createWorldBehavior({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'ollama', model: 'fixture' },
      behavior: { explore: false, expressions: false },
    }),
    context,
    now: () => clock,
    policy: {
      async onTurn(_turn, guarded) {
        await guarded.tools.call('scape_speak', { text: 'Request received.' });
      },
    },
  });
  behavior.onObservation(state, [], context);
  clock += 20_000;
  behavior.tick();
  return {
    calls,
    controller,
    behavior,
    turn() {
      return behavior.onTurn({ observation: state, events: [{ type: 'speech', player }] }, context);
    },
    get reads() {
      return reads;
    },
    close() {
      controller.abort();
      behavior.close();
    },
  };
}

test('repeated reply waits for exact authority-observed clear before identical publication', async t => {
  const f = fixture();
  t.after(() => f.close());
  await f.turn();
  assert.equal(f.reads, 2);
  assert.deepEqual(
    f.calls.filter(c => c.name === 'scape_speak' && c.args.text),
    [{ name: 'scape_speak', args: { text: 'Request received.' } }],
  );
  assert.equal(f.calls.at(-1).name, 'scape_speak');
});

for (const boundary of ['source', 'visit', 'departure', 'session', 'self', 'abort', 'timeout'])
  test(`repeated publication fails closed when observed clear encounters ${boundary}`, async t => {
    const f = fixture({ boundary });
    t.after(() => f.close());
    const started = Date.now();
    if (boundary === 'timeout') {
      await assert.doesNotReject(
        f.turn(),
        'publication-only deadline must not fail the runner turn',
      );
      const reads = f.reads;
      await f.turn();
      assert.equal(f.reads, reads, 'retired request cannot repeat renewal');
      assert.equal(f.controller.signal.aborted, false);
    } else if (boundary === 'abort') await assert.rejects(f.turn(), { name: 'AbortError' });
    else
      await f
        .turn()
        .catch(error =>
          assert.ok(
            ['AbortError', 'TimeoutError'].includes(error.name) ||
              error.code === 'request_superseded',
          ),
        );
    assert.deepEqual(
      f.calls.filter(c => c.name === 'scape_speak' && c.args.text),
      [],
    );
    assert.ok(Date.now() - started < 5000, 'renewal must remain bounded');
  });

for (const boundary of ['connection', 'foreign-timeout'])
  test(`renewal preserves real ${boundary} failures for the existing runtime recovery path`, async t => {
    const f = fixture({ boundary });
    t.after(() => f.close());
    await assert.rejects(
      f.turn(),
      boundary === 'connection'
        ? { code: 'connection_lost', status: 503 }
        : { name: 'TimeoutError' },
    );
    assert.deepEqual(
      f.calls.filter(c => c.name === 'scape_speak' && c.args.text),
      [],
    );
  });
