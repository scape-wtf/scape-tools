import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentBridge } from './bridge.mjs';
import { connectionFailure } from './recovery.mjs';
const flush = async () => {
  for (let i = 0; i < 25; i++) await Promise.resolve();
};
const snapshot = (revision = 1) => ({
  protocol: 1,
  room: 'garden',
  sessionId: 'session-one',
  revision,
  status: 'connected',
  self: { x: 2, y: 3, floor: 0 },
  players: [],
});
test('accepted travel retires queued old-world actions without leaving the replacement presence', async t => {
  const f = fixture();
  t.after(() => f.bridge.close());
  await f.bridge.enter();
  let release;
  f.client.action = async (action, args, id, metadata) => {
    assert.equal(action, 'travel');
    assert.deepEqual(args, {
      operationId: 'travel-operation-id',
      sourceSession: 'session-one',
      from: 'garden',
      to: 'beach',
    });
    assert.equal(metadata.source.player, 'owner');
    await new Promise(resolve => (release = resolve));
    return { accepted: true, requiresReassignment: false };
  };
  const travel = f.bridge.travel('beach', 'travel-operation-id', undefined, {
    version: 1,
    source: { player: 'owner' },
  });
  await flush();
  const late = assert.rejects(f.bridge.speak('Old plan', 'late'), { code: 'world_changed' });
  release();
  assert.equal((await travel).accepted, true);
  await late;
  await f.bridge.leave();
  assert.equal(f.calls.filter(call => call[0] === 'leave').length, 0);
  assert.equal(f.calls.filter(call => call[0] === 'speak').length, 0);
  assert.equal((await f.bridge.enter()).entered, true);
});

test('rejected travel keeps the source session active', async t => {
  const f = fixture();
  t.after(() => f.bridge.close());
  await f.bridge.enter();
  f.client.action = async () => {
    throw Object.assign(new Error('Denied'), { code: 'travel_owner_only', status: 403 });
  };
  await assert.rejects(f.bridge.travel('beach', 'travel-operation-id'), {
    code: 'travel_owner_only',
  });
  await f.bridge.speak('Still here', 'reply');
  assert.equal(f.calls.filter(call => call[0] === 'speak').length, 1);
});
function fixture(options) {
  const calls = [];
  let publish, fail;
  let approved = true;
  const client = {
    pair: async name => {
      calls.push(['pair', name]);
      return { code: 'ABCD', expiresAt: Date.now() + 300_000 };
    },
    pairingStatus: async () => ({ approved }),
    enter: async () => {
      calls.push(['enter']);
      return snapshot();
    },
    watch: (next, error) => {
      publish = next;
      fail = error;
      return () => calls.push(['unwatch']);
    },
    speak: async (...args) => {
      calls.push(['speak', ...args]);
      return { ok: true };
    },
    moveTo: async (...args) => {
      calls.push(['move', ...args]);
      return { operationId: args[3] };
    },
    stop: async id => {
      calls.push(['stop', id]);
      return { ok: true };
    },
    leave: async () => {
      calls.push(['leave']);
      return { ok: true };
    },
  };
  const bridge = new AgentBridge(client, options);
  return {
    bridge,
    client,
    calls,
    publish: value => publish(value),
    fail: (error = new Error('Offline')) => fail(error),
    approve: value => {
      approved = value;
    },
  };
}
test('pairing requires owner approval and concurrent enters share a single presence', async t => {
  const f = fixture();
  t.after(() => f.bridge.close());
  f.approve(false);
  const first = await f.bridge.pair('Scout');
  assert.deepEqual(await f.bridge.pair('Scout'), first);
  assert.equal(f.calls.filter(c => c[0] === 'pair').length, 1);
  assert.equal((await f.bridge.enter()).entered, false);
  assert.equal(
    f.calls.some(c => c[0] === 'enter'),
    false,
  );
  f.approve(true);
  const results = await Promise.all([f.bridge.enter(), f.bridge.enter()]);
  assert.ok(results.every(r => r.entered));
  assert.equal(f.calls.filter(c => c[0] === 'enter').length, 1);
  await assert.rejects(f.bridge.pair('Other'), /leave/);
});
test('observation waits wake on changes, cancel cleanly and reject after leave', async t => {
  const f = fixture();
  t.after(() => f.bridge.close());
  await f.bridge.enter();
  const waiting = f.bridge.observe({ afterRevision: 1, waitMs: 25_000 });
  f.publish(snapshot(2));
  assert.equal((await waiting).revision, 2);
  const abort = new AbortController();
  const cancelled = f.bridge.observe({ afterRevision: 2, waitMs: 25_000 }, abort.signal);
  abort.abort();
  await assert.rejects(cancelled, /cancelled/);
  const leaving = f.bridge.observe({ afterRevision: 2, waitMs: 25_000 });
  const rejected = assert.rejects(leaving, /Left/);
  await f.bridge.leave();
  await rejected;
});
test('stop invalidates queued intent and runs after the one action already in flight', async t => {
  const f = fixture();
  t.after(() => f.bridge.close());
  await f.bridge.enter();
  let release;
  f.client.moveTo = async () => {
    f.calls.push(['moving']);
    await new Promise(resolve => (release = resolve));
    return { operationId: 'first' };
  };
  const move = f.bridge.moveTo(3, 3, 0, 'first');
  await flush();
  const speech = f.bridge.speak('Late speech', 'second');
  const cancelled = assert.rejects(speech, /cancelled/);
  const stop = f.bridge.stop('third');
  release();
  await move;
  await cancelled;
  await stop;
  assert.equal(
    f.calls.some(c => c[0] === 'speak'),
    false,
  );
  assert.deepEqual(
    f.calls.filter(c => ['moving', 'stop'].includes(c[0])),
    [['moving'], ['stop', 'third']],
  );
});
test('the local idle deadline ends presence even while the MCP process remains alive', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 });
  const f = fixture();
  t.after(() => f.bridge.close());
  await f.bridge.enter();
  t.mock.timers.tick(119_000);
  await flush();
  assert.equal(
    f.calls.some(c => c[0] === 'leave'),
    false,
  );
  f.publish(snapshot(2)); // Background observations must not count as model activity.
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(f.calls.filter(c => c[0] === 'leave').length, 1);
  assert.throws(() => f.bridge.observe(), /two minutes/);
});
test('shutdown during entry leaves the late admitted session instead of leaking a body', async () => {
  const f = fixture();
  let release;
  f.client.enter = () => new Promise(resolve => (release = resolve));
  const entry = f.bridge.enter();
  const rejected = assert.rejects(entry, /cancelled/);
  await flush();
  const closing = f.bridge.close();
  release(snapshot());
  await rejected;
  await closing;
  assert.equal(f.calls.filter(c => c[0] === 'leave').length, 1);
  await assert.rejects(f.bridge.enter(), /closing/);
});
test('connection errors end heartbeat and invalidate waiting observations', async t => {
  const f = fixture();
  t.after(() => f.bridge.close());
  await f.bridge.enter();
  const waiting = f.bridge.observe({ afterRevision: 1, waitMs: 25_000 });
  const rejected = assert.rejects(waiting, /connection ended/);
  f.fail();
  await rejected;
  await flush();
  assert.equal(f.calls.filter(c => c[0] === 'leave').length, 1);
});

test('sleep reports retain the prior room session while ordinary status reads are passive', async t => {
  const f = fixture();
  t.after(() => f.bridge.close());
  f.client.action = async (...args) => f.calls.push(args);
  await f.bridge.enter();
  await f.bridge.leave();
  await f.bridge.worldStatus();
  await f.bridge.worldStatus(undefined, 'sleeping');
  assert.deepEqual(f.calls.slice(-2), [
    ['world-status', {}],
    ['world-status', { runnerState: 'sleeping', runnerSession: 'session-one' }],
  ]);
});

for (const cancellation of ['abort', 'stop', 'leave', 'close']) {
  test(`BUG-574: ${cancellation} during avatar approval polling prevents mutation`, async t => {
    const f = fixture();
    t.after(() => f.bridge.close());
    await f.bridge.enter();
    let approve;
    f.client.pairingStatus = () =>
      new Promise(resolve => {
        approve = resolve;
      });
    f.client.avatar = async args => {
      f.calls.push(['avatar', args]);
      return { ok: true };
    };
    const controller = new AbortController();
    const changing = f.bridge.avatar({ kind: 'emoji', emoji: '🌱' }, controller.signal);
    const rejected = assert.rejects(changing, /cancelled/);
    await flush();
    const finished =
      cancellation === 'abort'
        ? controller.abort()
        : cancellation === 'stop'
          ? f.bridge.stop('stop-avatar')
          : cancellation === 'leave'
            ? f.bridge.leave()
            : f.bridge.close();
    approve({ approved: true });
    await rejected;
    await finished;
    assert.equal(
      f.calls.some(call => call[0] === 'avatar'),
      false,
    );
  });
}

test('BUG-574: approved avatar dispatch remains once-only when cancellation follows dispatch', async t => {
  const f = fixture();
  t.after(() => f.bridge.close());
  let finish;
  f.client.avatar = args => {
    f.calls.push(['avatar', args]);
    return new Promise(resolve => {
      finish = resolve;
    });
  };
  const controller = new AbortController();
  const changing = f.bridge.avatar({ kind: 'emoji', emoji: '🌱' }, controller.signal);
  await flush();
  assert.equal(f.calls.filter(call => call[0] === 'avatar').length, 1);
  controller.abort();
  finish({ ok: true });
  assert.deepEqual(await changing, { ok: true });
});

for (const failure of [
  { code: 'connection_lost', reason: 'connection_reset', retry: true },
  { code: 'session_ended', status: 409, retry: true },
  { code: 'access_revoked', status: 403, retry: false },
  { code: 'stale_session', status: 409, retry: false },
]) {
  test(`BUG-636: queued work preserves ${failure.code} after watcher detachment`, async t => {
    const f = fixture();
    t.after(() => f.bridge.close());
    await f.bridge.enter();
    let release;
    f.client.moveTo = () =>
      new Promise(resolve => {
        release = resolve;
      });
    const moving = f.bridge.moveTo(3, 3, 0, 'already-dispatched');
    await flush();
    const queued = f.bridge.speak('Never dispatch this stale speech', 'queued-speech');
    const rejected = assert.rejects(queued, error => {
      assert.equal(error.code, failure.code);
      assert.equal(error.status, failure.status);
      assert.equal(error.reason, failure.reason);
      assert.equal(connectionFailure(error), failure.retry);
      assert.doesNotMatch(error.message, /PRIVATE_NETWORK/);
      return true;
    });
    f.fail(Object.assign(new Error('PRIVATE_NETWORK'), failure));
    release({ ok: true });
    await moving;
    await rejected;
    assert.equal(
      f.calls.some(call => call[0] === 'speak'),
      false,
    );
  });
}

for (const cancellation of ['abort', 'close', 'leave']) {
  test(`BUG-636: explicit ${cancellation} wins over a detached connection failure`, async t => {
    const f = fixture();
    t.after(() => f.bridge.close());
    await f.bridge.enter();
    let release;
    f.client.moveTo = () =>
      new Promise(resolve => {
        release = resolve;
      });
    const moving = f.bridge.moveTo(3, 3, 0, 'already-dispatched');
    await flush();
    const controller = new AbortController();
    const queued = f.bridge.speak(
      'Do not reconnect for this cancellation',
      'queued-speech',
      controller.signal,
    );
    const rejected = assert.rejects(queued, error => {
      assert.equal(connectionFailure(error), false);
      assert.equal(error.code, undefined);
      assert.match(error.message, /cancelled/);
      return true;
    });
    f.fail(Object.assign(new Error('Offline'), { code: 'connection_lost' }));
    const stopped =
      cancellation === 'abort'
        ? controller.abort()
        : cancellation === 'close'
          ? f.bridge.close()
          : f.bridge.leave();
    release({ ok: true });
    await moving;
    await rejected;
    await stopped;
    assert.equal(
      f.calls.some(call => call[0] === 'speak'),
      false,
    );
  });
}
