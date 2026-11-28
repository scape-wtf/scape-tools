import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskQueue, pianoTaskTool } from './tasks.mjs';
import { createObjectGoals } from './world-goals.mjs';

function fixture(options = {}) {
  let now = 0;
  const calls = [],
    events = [];
  const context = {
    signal: new AbortController().signal,
    requestTurn() {},
    observation: {
      self: { x: 1, y: 1, floor: 0 },
      players: [{ id: 'p', x: 1, y: 5, floor: 0 }],
      blocked: [],
      objects: [],
      scene: {
        floor: 0,
        blocked: [],
        objects: [{ id: 'piano', emoji: '🎹', x: 4, y: 1, floor: 0 }],
      },
      appearance: { expressions: ['happy'] },
    },
  };
  const tools = {
    async call(tool, args) {
      calls.push({ tool, args });
      return { ok: true, operationId: 'move' };
    },
  };
  const call = (tool, args, tools) => tools.call(tool, args);
  const goals = createObjectGoals({ context, now: () => now, call, canStand: () => true });
  const queue = createTaskQueue({
    context,
    goals,
    call,
    now: () => now,
    onChange: tasks => events.push(tasks),
    ...options,
  });
  return {
    context,
    tools,
    calls,
    events,
    queue,
    goals,
    advance: ms => {
      now += ms;
    },
    arrive() {
      context.observation.self = {
        ...context.observation.self,
        ...calls.find(c => c.tool === 'scape_move_to').args,
      };
      context.observation.movement = { id: 'move', status: 'arrived' };
    },
  };
}
test('ordered tasks wait for confirmed arrival and interaction before expression; results preserve each step', async () => {
  const f = fixture();
  f.queue.start(
    [
      { action: 'use', target: 'piano' },
      { action: 'express', target: 'happy' },
    ],
    'p',
  );
  await f.queue.advance(f.tools);
  assert.deepEqual(
    f.calls.map(c => c.tool),
    ['scape_move_to'],
  );
  await f.queue.advance(f.tools);
  assert.equal(f.calls.length, 1);
  f.arrive();
  await f.queue.advance(f.tools);
  assert.deepEqual(
    f.calls.map(c => c.tool),
    ['scape_move_to', 'scape_interact'],
  );
  assert.equal(await f.queue.advance(f.tools), undefined);
  f.context.observation.self = { x: 4, y: 1, floor: 0 };
  f.context.observation.interacting = false;
  await f.queue.advance(f.tools);
  const result = await f.queue.advance(f.tools);
  assert.equal(result.status, 'complete');
  assert.ok(result.steps.every(step => step.status === 'complete'));
  assert.equal(f.calls.at(-1).tool, 'scape_expression');
});
test('failure cancels remaining steps and reports partial completion', async () => {
  const f = fixture();
  f.queue.start(
    [
      { action: 'express', target: 'happy' },
      { action: 'use', target: 'piano' },
      { action: 'express', target: 'happy' },
    ],
    'p',
  );
  await f.queue.advance(f.tools);
  f.advance(1100);
  await f.queue.advance(f.tools);
  f.context.observation.scene.objects = [];
  const result = await f.queue.advance(f.tools);
  assert.equal(result.status, 'failed');
  assert.deepEqual(
    result.steps.map(step => step.status),
    ['complete', 'failed', 'cancelled'],
  );
  assert.equal(f.calls.filter(c => c.tool === 'scape_expression').length, 1);
});
test('cancel while a tool is pending prevents the remaining plan from running', async () => {
  const f = fixture();
  let resolve;
  const held = new Promise(done => {
    resolve = done;
  });
  f.queue.start(
    [
      { action: 'express', target: 'happy' },
      { action: 'use', target: 'piano' },
    ],
    'p',
  );
  const operation = f.queue.advance({ call: () => held });
  f.queue.cancel();
  resolve({ ok: true });
  await operation;
  await f.queue.advance(f.tools);
  assert.equal(f.queue.busy, false);
  assert.equal(f.calls.length, 0);
});
test('unknown targets, oversized plans and overlapping plans are rejected before side effects', () => {
  const f = fixture();
  assert.throws(() => f.queue.start([{ action: 'use', target: 'unknown' }], 'p'));
  assert.throws(() => f.queue.start(Array(513).fill({ action: 'use', target: 'piano' }), 'p'));
  f.queue.start([{ action: 'visit', target: 'piano' }], 'p');
  assert.throws(() => f.queue.start([{ action: 'visit', target: 'piano' }], 'p'), {
    code: 'task_pending',
  });
  assert.equal(f.calls.length, 0);
});
test('superseded movement is failure, not false task completion', async () => {
  const f = fixture();
  f.queue.start([{ action: 'use', target: 'piano' }], 'p');
  await f.queue.advance(f.tools);
  f.context.observation.movement = { id: 'other', status: 'arrived' };
  assert.equal((await f.queue.advance(f.tools)).status, 'failed');
  assert.ok(!f.calls.some(c => c.tool === 'scape_interact'));
});

test('BUG-179: task outcomes preserve the original request separately from the executed steps', async () => {
  const f = fixture();
  f.context.observation.players[0].text = 'Play the piano then come back and smile.';
  f.queue.start([{ action: 'express', target: 'happy' }], 'p');
  f.context.observation.players[0].text = 'A later bubble is not the task request.';
  const result = await f.queue.advance(f.tools);
  assert.equal(result.request, 'Play the piano then come back and smile.');
  assert.deepEqual(
    result.steps.map(step => step.action),
    ['express'],
  );
});

function buildingFixture() {
  const f = fixture();
  f.context.observation.scene.editCapabilities = { canPlace: true, maxEditsPerMinute: 120 };
  f.context.observation.scene.sceneRevision = 0;
  const placed = [];
  const tools = {
    async call(name, args) {
      if (name === 'scape_observe') return structuredClone(f.context.observation);
      assert.equal(name, 'scape_place_object');
      assert.equal(args.sceneRevision, f.context.observation.scene.sceneRevision);
      placed.push(args);
      return {
        ok: true,
        operationId: String(placed.length),
        sceneRevision: ++f.context.observation.scene.sceneRevision,
      };
    },
  };
  const layout = {
    action: 'build',
    x: 0,
    y: 2,
    floor: 0,
    rows: Array(20).fill('#'.repeat(20)),
    palette: [{ symbol: '#', emoji: '🧱' }],
  };
  return { ...f, tools, placed, layout };
}
test('FR-181: one accepted layout completes 400 paced edits without further model calls', async () => {
  const f = buildingFixture();
  f.queue.start([f.layout], 'p');
  let result;
  for (let i = 0; i < 400; i++) {
    result = await f.queue.advance(f.tools);
    if (i < 399) {
      assert.equal(f.queue.due(), false);
      await f.queue.advance(f.tools);
      assert.equal(f.placed.length, i + 1);
      assert.equal(f.queue.progress.completed, i + 1);
    }
    f.advance(700);
  }
  assert.equal(result.status, 'complete');
  assert.equal(result.completed, 400);
  assert.equal(result.total, 400);
  assert.ok(JSON.stringify(result).length < 10000);
  assert.equal(f.placed.length, 400);
  assert.equal(new Set(f.placed.map(p => `${p.x},${p.y}`)).size, 400);
});
test('FR-181: throttle and stale revisions wait and retry safely; permissions stop remaining work', async () => {
  const f = buildingFixture();
  f.queue.start([f.layout], 'p');
  for (const code of ['rate_limited', 'stale_scene']) {
    await f.queue.advance({
      call: (name, args) =>
        name === 'scape_place_object'
          ? Promise.reject(Object.assign(new Error(), { code }))
          : f.tools.call(name, args),
    });
    assert.equal(f.placed.length, 0);
    assert.equal(f.queue.due(), false);
    f.advance(60000);
  }
  await f.queue.advance(f.tools);
  f.advance(700);
  f.context.observation.scene.editCapabilities.canPlace = false;
  const result = await f.queue.advance(f.tools);
  assert.equal(result.status, 'failed');
  assert.equal(result.completed, 1);
  assert.equal(f.placed.length, 1);
});
test('FR-181: cancellation during refresh prevents placement; departure and rests bound execution', async () => {
  const f = buildingFixture();
  f.queue.start([f.layout], 'p');
  let resolve;
  const pending = f.queue.advance({
    call: () =>
      new Promise(done => {
        resolve = done;
      }),
  });
  f.queue.cancel();
  resolve(f.context.observation);
  await pending;
  assert.equal(f.placed.length, 0);
  f.queue.start(
    [
      { action: 'wait', milliseconds: 500 },
      { action: 'express', target: 'happy' },
    ],
    'p',
  );
  await f.queue.advance(f.tools);
  assert.equal(f.queue.progress.completed, 0);
  f.advance(500);
  await f.queue.advance(f.tools);
  assert.equal(f.queue.progress.completed, 1);
  f.context.observation.players = [];
  assert.equal((await f.queue.advance(f.tools)).status, 'cancelled');
});

test('FR-181: repeated expressions respect cooldowns and throttled physical steps continue', async () => {
  const f = fixture();
  f.queue.start([{ action: 'express', target: 'happy', repeat: 3 }], 'p');
  await f.queue.advance(f.tools);
  assert.equal(f.queue.due(), false);
  await f.queue.advance(f.tools);
  assert.equal(f.calls.length, 1);
  f.advance(1100);
  await f.queue.advance({
    call: async () => {
      throw Object.assign(new Error(), { code: 'rate_limited' });
    },
  });
  f.advance(60000);
  await f.queue.advance(f.tools);
  f.advance(1100);
  assert.equal((await f.queue.advance(f.tools)).status, 'complete');
  assert.equal(f.calls.length, 3);
});

test('FR-181: cancelling a pending piano interaction never revives the goal or the score', async () => {
  const f = fixture();
  f.context.observation.self = { x: 3, y: 1, floor: 0 };
  f.queue.start([{ action: 'use', target: 'piano', repeat: 2 }], 'p');
  let resolve;
  const pending = f.queue.advance({
    call: () =>
      new Promise(done => {
        resolve = done;
      }),
  });
  f.queue.cancel();
  resolve({ ok: true });
  await pending;
  assert.equal(f.queue.busy, false);
  assert.equal(f.queue.due(), false);
  assert.equal(f.goals.current, undefined);
});

test('FR-181: a conveyor piano keeps its traversal behavior and does not wait on the departed key', async () => {
  const f = fixture();
  f.context.observation.self = { x: 3, y: 1, floor: 0 };
  f.context.observation.scene.objects[0].conveyorEmoji = '➡️';
  f.queue.start([{ action: 'use', target: 'piano' }], 'p');
  assert.equal(await f.queue.advance(f.tools), undefined);
  f.context.observation.interacting = true;
  f.context.observation.self = { x: 5, y: 1, floor: 0 };
  assert.equal(await f.queue.advance(f.tools), undefined);
  f.context.observation.interacting = false;
  f.context.observation.self = { x: 7, y: 1, floor: 0 };
  const result = await f.queue.advance(f.tools);
  assert.equal(result.status, 'complete');
  assert.equal(f.goals.current, undefined);
});

test('FR-181: repeated conveyor-piano use waits for each ride before requesting the next interaction', async () => {
  const f = fixture();
  f.context.observation.self = { x: 3, y: 1, floor: 0 };
  f.context.observation.scene.objects[0].conveyorEmoji = '➡️';
  f.queue.start([{ action: 'use', target: 'piano', repeat: 2 }], 'p');
  await f.queue.advance(f.tools);
  await f.queue.advance(f.tools); // the accepted first entry has not arrived yet
  assert.equal(f.calls.filter(c => c.tool === 'scape_interact').length, 1);
  f.context.observation.interacting = true;
  f.context.observation.self = { x: 5, y: 1, floor: 0 };
  await f.queue.advance(f.tools);
  assert.equal(f.calls.filter(c => c.tool === 'scape_interact').length, 1);
  f.context.observation.interacting = false;
  await f.queue.advance(f.tools);
  await f.queue.advance(f.tools);
  assert.equal(f.calls.filter(c => c.tool === 'scape_interact').length, 2);
  f.context.observation.interacting = true;
  f.context.observation.self = { x: 6, y: 1, floor: 0 };
  await f.queue.advance(f.tools);
  f.context.observation.interacting = false;
  assert.equal((await f.queue.advance(f.tools)).status, 'complete');
});

test('FR-181: a rejected conveyor-piano entry cannot become a completed score step', async () => {
  const f = fixture();
  f.context.observation.self = { x: 3, y: 1, floor: 0 };
  f.context.observation.scene.objects[0].conveyorEmoji = '➡️';
  f.queue.start([{ action: 'use', target: 'piano' }], 'p');
  await f.queue.advance(f.tools);
  f.context.observation.interacting = true;
  await f.queue.advance(f.tools);
  f.context.observation.interacting = false;
  assert.equal(await f.queue.advance(f.tools), undefined);
  assert.equal(f.queue.progress.completed, 0);
  f.advance(45001);
  assert.equal((await f.queue.advance(f.tools)).status, 'failed');
});

test('a queued gizmo choice executes once after confirmed arrival', async () => {
  const f = fixture();
  f.context.observation.scene.objects = [{ id: 'lamp', emoji: '🏮', x: 4, y: 1, floor: 0 }];
  const choice = 'a'.repeat(64);
  f.queue.start([{ action: 'use', target: 'lamp', choice }], 'p');
  await f.queue.advance(f.tools);
  assert.deepEqual(
    f.calls.map(c => c.tool),
    ['scape_move_to'],
  );
  f.arrive();
  assert.equal((await f.queue.advance(f.tools)).status, 'complete');
  assert.deepEqual(
    f.calls.map(c => c.tool),
    ['scape_move_to', 'scape_use_gizmo'],
  );
  assert.equal(f.calls[1].args.choice, choice);
});

test('a melody binds each note to a real same-floor key and rejects missing pitches before moving', () => {
  const f = fixture();
  f.context.observation.scene.objects = [
    { id: 'high', emoji: '🎹', pianoNote: 'E4', x: 5, y: 1, floor: 0 },
    { id: 'low', emoji: '🎹', pianoNote: 'C4', x: 2, y: 1, floor: 0 },
    { id: 'elsewhere', emoji: '🎹', pianoNote: 'G4', x: 2, y: 2, floor: 1 },
  ];
  assert.throws(() => f.queue.start([{ action: 'melody', notes: ['C4', 'G4'] }], 'p'), /missing/);
  assert.equal(f.queue.busy, false);
  f.queue.start([{ action: 'melody', notes: ['C4', 'C4', 'E4'] }], 'p');
  assert.deepEqual(
    f.events.at(-1)[0].steps.map(s => s.target),
    ['low', 'low', 'high'],
  );
});

test('a stale movement snapshot between keys does not cancel the next approach', async () => {
  const f = fixture();
  f.context.observation.movement = { id: 'old', status: 'arrived' };
  f.queue.start([{ action: 'use', target: 'piano' }], 'p');
  await f.queue.advance(f.tools);
  assert.equal(f.calls[0].args.avoidObjects, true);
  assert.equal(await f.queue.advance(f.tools), undefined);
  assert.ok(f.queue.busy);
  f.context.observation.movement = { id: 'new-unrelated-command', status: 'moving' };
  assert.equal((await f.queue.advance(f.tools)).status, 'failed');
});

test('the whole score must fit the requested length before movement starts', () => {
  const f = fixture();
  const score = [
    { action: 'melody', notes: ['C4', 'C4'] },
    { action: 'wait', milliseconds: 1200 },
    { action: 'use', target: 'piano' },
  ];
  assert.throws(() => f.queue.start(score, 'p', undefined, 2), /contains 3/);
  assert.equal(f.queue.busy, false);
  assert.deepEqual(f.calls, []);
  assert.equal(f.queue.start(score, 'p', undefined, 3).accepted, true);
});

test('the score planner receives the requested total before composing a repeated motif', () => {
  for (const [request, total] of [
    [
      'Our village needs a theme! Make up eight notes using all three keys and repeat the opening two at the end.',
      8,
    ],
    ['Make up and perform a four-note jingle on these existing piano keys.', 4],
  ]) {
    const schema = pianoTaskTool(['C4', 'E4', 'G4'], request).inputSchema;
    assert.ok(schema.required.includes('noteCount'));
    assert.deepEqual(schema.properties.noteCount.enum, [total]);
    assert.equal(schema.properties.steps.items.properties.notes.maxItems, total);
  }
  const free = pianoTaskTool(['C4'], 'Make up a theme for me.').inputSchema;
  assert.equal(free.properties.noteCount.enum, undefined);
  assert.equal(free.properties.steps.items.properties.notes.maxItems, 128);
});

test('a clearly requested composition length also binds plans that omit or misstate the total', () => {
  const f = fixture(),
    steps = [{ action: 'melody', notes: ['C4', 'C4', 'C4'] }];
  f.context.observation.players[0].text = 'Make up two notes, bringing back your opening note.';
  for (const total of [undefined, 3])
    assert.throws(() => f.queue.start(steps, 'p', undefined, total), /total is 2 notes/);
  f.context.observation.players[0].text = 'Write a three-note tune.';
  assert.equal(f.queue.start(steps, 'p').accepted, true);
});

test('boarding a conveyor requires using the belt, and a walkable shop surface can be entered', async () => {
  const f = fixture();
  const player = f.context.observation.players[0];
  const surface = f.context.observation.scene.objects[0];
  Object.assign(surface, { emoji: '🔘', stepTarget: true, conveyorEmoji: '➡️' });
  player.text = 'Ride the conveyor from this pad.';
  assert.throws(
    () => f.queue.start([{ action: 'visit', target: surface.id }], 'p'),
    /board the requested conveyor/,
  );
  f.queue.start([{ action: 'use', target: surface.id }], 'p');
  f.queue.cancel();
  delete surface.conveyorEmoji;
  player.text = 'Step on the pressure pad.';
  f.context.observation.self = { x: 3, y: 1, floor: 0 };
  f.queue.start([{ action: 'use', target: surface.id }], 'p');
  await f.queue.advance(f.tools);
  assert.equal(f.calls.at(-1).tool, 'scape_interact');
});

test('a learned control is inspected on arrival and cancellation and replacement retire its pending use', async () => {
  for (const outcome of ['fresh', 'replaced', 'cancelled', 'departed']) {
    const original = 'a'.repeat(64),
      current = 'b'.repeat(64),
      events = [];
    const f = fixture({
      skillForChoice: () => ({ target: 'die', label: 'tap · roll', binding: 'original' }),
      onSkill: e => events.push(e),
    });
    f.context.observation.scene.objects = [{ id: 'die', x: 4, y: 1, emoji: '🎲', floor: 0 }];
    const calls = [];
    const tools = {
      call: async (name, args) => {
        calls.push([name, args]);
        if (name !== 'scape_inspect_gizmo') return f.tools.call(name, args);
        if (outcome === 'cancelled') f.queue.cancel();
        if (outcome === 'departed') f.context.observation.players = [];
        return {
          mechanics: { type: 'scape.dice', version: 1 },
          choices: [
            {
              label: 'tap · roll',
              choice: current,
              fields: [],
              binding: outcome === 'replaced' ? 'replacement' : 'original',
            },
          ],
        };
      },
    };
    f.queue.start([{ action: 'use', target: 'die', choice: original }], 'p');
    await f.queue.advance(tools);
    f.arrive();
    await f.queue.advance(tools);
    const used = calls.filter(([name]) => name === 'scape_use_gizmo');
    assert.equal(used.length, outcome === 'fresh' ? 1 : 0);
    if (used.length) assert.equal(used[0][1].choice, current);
    assert.equal(events.length, used.length);
  }
});
