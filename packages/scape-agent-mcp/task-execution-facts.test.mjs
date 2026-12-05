import assert from 'node:assert/strict';
import test from 'node:test';
import { createTaskQueue } from './tasks.mjs';
import { createObjectGoals } from './world-goals.mjs';

function fixture() {
  let time = 0;
  const controller = new AbortController();
  const person = {
    id: 'owner',
    text: 'Rest before using the platform.',
    x: 0,
    y: 3,
    floor: 0,
    encounterKey: 'admission-one',
  };
  const context = {
    signal: controller.signal,
    requestTurn() {},
    observation: {
      status: 'connected',
      sessionId: 'session-one',
      room: 'room-one',
      self: { id: 'agent', x: 1, y: 1, floor: 0 },
      players: [person],
      roster: [person],
      blocked: [],
      scene: {
        floor: 0,
        blocked: [],
        objects: [
          { id: 'belt', emoji: '➡️', x: 2, y: 1, floor: 0 },
          { id: 'other-belt', emoji: '➡️', x: 3, y: 1, floor: 0 },
        ],
      },
    },
  };
  const tools = {
    async call() {
      return { ok: true, operationId: 'move-one' };
    },
  };
  const call = (name, args, tools) => tools.call(name, args);
  const goals = createObjectGoals({ context, now: () => time, call, canStand: () => true });
  const queue = createTaskQueue({ context, goals, call, now: () => time });
  return {
    context,
    queue,
    goals,
    tools,
    controller,
    tick(ms) {
      time += ms;
    },
    async wait(ms = 2000) {
      queue.start([{ action: 'wait', milliseconds: ms }], 'owner');
      await queue.advance(tools);
      this.tick(ms);
      return queue.advance(tools);
    },
  };
}

test('execution facts retain completed waits, bound history and distinguish partial cancellation', async () => {
  const f = fixture();
  f.queue.start(
    [
      { action: 'wait', milliseconds: 2000 },
      { action: 'wait', milliseconds: 3000 },
    ],
    'owner',
  );
  await f.queue.advance(f.tools);
  f.tick(1999);
  await f.queue.advance(f.tools);
  assert.equal(f.queue.executionFacts('owner').tasks.length, 0);
  f.tick(1);
  await f.queue.advance(f.tools);
  const result = f.queue.cancel();
  const facts = f.queue.executionFacts('owner', result.task);
  assert.equal(facts.tasks[0].status, 'cancelled');
  assert.equal(facts.tasks[0].completed, 1);
  assert.deepEqual(facts.tasks[0].steps, [
    { index: 0, action: 'wait', effect: { kind: 'wait_elapsed', milliseconds: 2000 } },
  ]);
  assert.equal(facts.tasks[0].total, 2);
  assert.equal(facts.tasks[0].omittedCompletedSteps, 0);
  assert.ok(!JSON.stringify(facts).includes('admission-one'));
  assert.ok(!JSON.stringify(facts).includes('Rest before'));
  for (let i = 0; i < 4; i++) await f.wait(100);
  assert.equal(f.queue.executionFacts('owner').tasks.length, 2);
  assert.equal(f.queue.executionFacts('owner', result.task).tasks.length, 3);
  assert.ok(f.queue.executionFacts('owner').omittedTasks > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(f.queue.executionFacts('owner'))) < 8192);
});

test('execution facts retire on session, self, floor, participant absence or admission replacement', async () => {
  for (const change of [
    f => (f.context.observation.sessionId = 'other-session'),
    f => (f.context.observation.room = 'other-room'),
    f => (f.context.observation.room = {}),
    f => (f.context.observation.status = 'disconnected'),
    f => (f.context.observation.roster[0].floor = 1),
    f => (f.context.observation.roster[0].encounterKey = {}),
    f => (f.context.observation.self.id = 'other-agent'),
    f => (f.context.observation.self.floor = 1),
    f => (f.context.observation.roster = []),
    f => (f.context.observation.roster[0].encounterKey = 'admission-two'),
  ]) {
    const f = fixture();
    await f.wait();
    const saved = structuredClone(f.context.observation);
    assert.equal(f.queue.executionFacts('owner').tasks.length, 1);
    change(f);
    assert.equal(f.queue.executionFacts('owner')?.tasks.length ?? 0, 0);
    f.context.observation = saved;
    assert.equal(f.queue.executionFacts('owner').tasks.length, 0, 'retired evidence never revives');
  }
  const f = fixture();
  await f.wait();
  f.context.observation.roster.push({ id: 'guest', floor: 0, encounterKey: 'guest-admission' });
  assert.equal(f.queue.executionFacts('guest').tasks.length, 0);
  assert.equal(f.queue.executionFacts('owner').tasks.length, 1);
});

for (const sparse of [false, true])
  test(`conveyor execution facts report only actually observed positions (sparse=${sparse})`, async () => {
    const f = fixture();
    f.queue.start([{ action: 'use', target: 'belt' }], 'owner');
    await f.queue.advance(f.tools);
    assert.equal(
      f.queue.executionFacts('owner').tasks.length,
      0,
      'interaction acknowledgment is not completion',
    );
    if (!sparse) {
      f.context.observation.self.x = 3;
      f.context.observation.interacting = true;
      await f.queue.advance(f.tools);
    }
    f.context.observation.self.x = 4;
    f.context.observation.interacting = false;
    const result = await f.queue.advance(f.tools);
    assert.equal(result.status, 'complete');
    const effect = f.queue.executionFacts('owner', result.task).tasks[0].steps[0].effect;
    assert.equal(effect.kind, 'conveyor_exit');
    assert.deepEqual(effect.exit, { x: 4, y: 1, floor: 0 });
    assert.deepEqual(effect.observedOnBelt, sparse ? undefined : { x: 3, y: 1, floor: 0 });
    assert.equal(effect.target, 'belt');
    assert.equal(effect.requestedTarget, 'belt');
    assert.ok(!('route' in effect));
    assert.ok(!('audio' in effect));
  });

test('bounded fact selector explicitly marks omitted completed steps without exposing private controls', async () => {
  const f = fixture();
  f.queue.start(
    Array.from({ length: 20 }, () => ({ action: 'wait', milliseconds: 100 })),
    'owner',
  );
  for (let i = 0; i < 20; i++) {
    await f.queue.advance(f.tools);
    f.tick(100);
    await f.queue.advance(f.tools);
  }
  const facts = f.queue.executionFacts('owner');
  assert.equal(facts.tasks[0].steps.length, 16);
  assert.equal(facts.tasks[0].omittedCompletedSteps, 4);
  assert.equal(facts.tasks[0].completed, 20);
  assert.equal(facts.tasks[0].total, 20);
});

test('completed surface entry records observed position while acceptance and cancellation do not', async () => {
  const f = fixture();
  f.context.observation.scene.objects = [{ id: 'key', emoji: '🎹', x: 2, y: 1, floor: 0 }];
  f.queue.start([{ action: 'use', target: 'key' }], 'owner');
  await f.queue.advance(f.tools);
  assert.equal(f.goals.completion, undefined);
  f.context.observation.self.x = 2;
  f.context.observation.interacting = false;
  const result = await f.queue.advance(f.tools);
  assert.deepEqual(f.queue.executionFacts('owner', result.task).tasks[0].steps[0].effect, {
    kind: 'surface_entry',
    requestedTarget: 'key',
    target: 'key',
    position: { x: 2, y: 1, floor: 0 },
  });
  f.context.observation.self.x = 1;
  f.queue.start([{ action: 'use', target: 'key' }], 'owner');
  await f.queue.advance(f.tools);
  const cancelled = f.queue.cancel();
  assert.equal(f.goals.completion, undefined);
  assert.ok(
    !f.queue.executionFacts('owner', cancelled.task).tasks.some(t => t.task === cancelled.task),
  );
});

test('failed tasks preserve completed waits without promoting the failed target', async () => {
  const f = fixture();
  f.queue.start(
    [
      { action: 'wait', milliseconds: 2000 },
      { action: 'use', target: 'belt' },
    ],
    'owner',
  );
  await f.queue.advance(f.tools);
  f.tick(2000);
  await f.queue.advance(f.tools);
  f.context.observation.scene.objects = [];
  const result = await f.queue.advance(f.tools);
  assert.equal(result.status, 'failed');
  const task = f.queue.executionFacts('owner', result.task).tasks[0];
  assert.equal(task.status, 'failed');
  assert.equal(task.steps.length, 1);
  assert.equal(task.steps[0].effect.milliseconds, 2000);
});

test('disposal retires evidence even while the external session remains connected', async () => {
  const f = fixture();
  await f.wait();
  f.queue.dispose();
  assert.equal(f.queue.executionFacts('owner'), undefined);
  f.queue.observe(f.context.observation);
  assert.equal(f.queue.executionFacts('owner'), undefined);
});
test('oversized actual target identifiers omit whole receipts within eight kilobytes', async () => {
  const f = fixture();
  const id = '界'.repeat(120);
  f.context.observation.scene.objects = [{ id, emoji: '🎹', x: 2, y: 1, floor: 0 }];
  f.queue.start(
    Array.from({ length: 16 }, () => ({ action: 'use', target: id })),
    'owner',
  );
  let result;
  for (let i = 0; i < 16; i++) {
    f.context.observation.self.x = 1;
    await f.queue.advance(f.tools);
    f.context.observation.self.x = 2;
    result = await f.queue.advance(f.tools);
  }
  assert.equal(result.status, 'complete');
  const facts = f.queue.executionFacts('owner', result.task);
  assert.equal(facts.tasks.length, 0);
  assert.equal(facts.omittedTasks, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(facts)) <= 8192);
  assert.ok(!JSON.stringify(facts).includes(id));
});

test('disposal after session termination never reads ended authority and remains idempotent', async () => {
  const f = fixture();
  await f.wait();
  let reads = 0;
  Object.defineProperty(f.context, 'observation', {
    get() {
      reads++;
      throw Object.assign(new Error('Enter the world again.'), { code: 'session_ended' });
    },
  });
  f.queue.dispose();
  f.queue.dispose();
  f.queue.observe(undefined);
  assert.equal(f.queue.executionFacts('owner'), undefined);
  assert.equal(reads, 0);
});
