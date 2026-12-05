import test from 'node:test';
import assert from 'node:assert/strict';
import { objectDestination } from './world-goals.mjs';

test('BUG-177: a named piano key cannot be replaced by another conveyor segment', () => {
  const near = {
    id: 'near',
    x: 2,
    y: 1,
    floor: 0,
    emoji: '🎹',
    pianoNote: 'C4',
    conveyorEmoji: '➡️',
  };
  const requested = { ...near, id: 'requested', x: 3, pianoNote: 'B4' };
  const state = {
    self: { x: 1, y: 1, floor: 0 },
    blocked: [],
    players: [],
    scene: { objects: [near, requested] },
  };
  const destination = objectDestination(state, requested);
  assert.equal(destination.object.id, requested.id);
  assert.equal(Math.abs(destination.x - requested.x) + Math.abs(destination.y - requested.y), 1);
  // Ordinary conveyor rides retain their reachable-chain boarding behavior.
  const belt = { ...requested, emoji: '➡️', pianoNote: undefined };
  assert.equal(
    objectDestination({ ...state, scene: { objects: [near, belt] } }, belt).object.id,
    near.id,
  );
});

test('object routes honor a signed observation window and its row-major blockers', () => {
  const piano = { id: 'piano', x: -4, y: 41, floor: 0, emoji: '🎹' };
  const state = {
    self: { x: -7, y: 41, floor: 0 },
    blocked: [],
    players: [],
    scene: { grid: { minX: -8, minY: 40, width: 8, height: 4 }, blocked: [11], objects: [piano] },
  };
  const dest = objectDestination(state, piano);
  assert.ok(dest);
  assert.notDeepEqual([dest.x, dest.y], [-5, 41]);
  assert.equal(Math.abs(dest.x + 4) + Math.abs(dest.y - 41), 1);
});

for (const end of ['confirmed', 'stalled', 'cancelled']) {
  test(`BUG-635: ride completion requires confirmed off-belt position (${end})`, async () => {
    const { createObjectGoals } = await import('./world-goals.mjs');
    let time = 0;
    const key = {
      id: 'entry',
      x: 2,
      y: 1,
      floor: 0,
      emoji: '🎹',
      conveyorEmoji: '➡️',
      conveyorComponentComplete: true,
    };
    const state = {
      self: { x: 1, y: 1, floor: 0 },
      players: [{ id: 'owner', x: 1, y: 2, floor: 0 }],
      blocked: [],
      scene: { floor: 0, objects: [key], blocked: [] },
      interacting: false,
    };
    const calls = [];
    const goals = createObjectGoals({
      context: { observation: state },
      now: () => time,
      call: async (name, args) => {
        calls.push({ name, args });
        return { ok: true };
      },
      canStand: () => true,
    });
    await goals.start('entry', true, 'owner');
    state.self.x = 2;
    state.interacting = true;
    await goals.advance();
    state.interacting = false;
    assert.equal(goals.busy, true, 'a timed-out driver still on the belt is not success');
    if (end === 'confirmed') {
      state.self.x = 3;
      await goals.advance();
      assert.equal(goals.busy, false);
      assert.equal(goals.seen('entry'), true);
    } else if (end === 'stalled') {
      time = 45001;
      await assert.rejects(goals.advance(), { code: 'target_unreachable' });
      assert.equal(goals.busy, false);
      assert.equal(goals.seen('entry'), false);
    } else {
      goals.clear();
      state.self.x = 3;
      await goals.advance();
      assert.equal(goals.seen('entry'), false);
    }
    assert.equal(calls.filter(c => c.name === 'scape_interact').length, 1);
  });
}

for (const change of [
  'out-of-view',
  'changed-before-board',
  'removed-before-board',
  'floor',
  'timeout',
  'cancel',
]) {
  test(`BUG-635: admitted ride visibility cannot weaken preboarding or lifecycle guards (${change})`, async () => {
    const { createObjectGoals } = await import('./world-goals.mjs');
    let time = 0;
    const entry = { id: 'entry', x: 2, y: 1, floor: 0, emoji: '🎹', conveyorEmoji: '➡️' };
    const next = { ...entry, id: 'next', x: 3 };
    const state = {
      self: { x: 1, y: 1, floor: 0 },
      players: [{ id: 'owner', x: 1, y: 2, floor: 0 }],
      blocked: [],
      scene: { floor: 0, objects: [entry, next], blocked: [] },
      interacting: false,
    };
    const calls = [];
    const goals = createObjectGoals({
      context: { observation: state },
      now: () => time,
      call: async (name, args) => {
        calls.push({ name, args });
        return { ok: true };
      },
      canStand: () => true,
    });
    await goals.start('entry', true, 'owner');
    if (change.endsWith('before-board')) {
      state.scene.objects =
        change === 'changed-before-board' ? [{ ...entry, id: 'changed' }, next] : [next];
      await assert.rejects(goals.advance(), { code: 'stale_target' });
      assert.equal(goals.seen('entry'), false);
      return;
    }
    state.self.x = 2;
    state.interacting = true;
    await goals.advance();
    state.scene.objects = [next];
    state.self.x = 3;
    if (change === 'floor') state.self.floor = 1;
    if (change === 'timeout') time = 45001;
    if (change === 'cancel') goals.clear();
    if (['floor', 'timeout'].includes(change)) {
      await assert.rejects(goals.advance(), {
        code: change === 'floor' ? 'stale_target' : 'target_unreachable',
      });
      assert.equal(goals.seen('entry'), false);
    } else {
      await goals.advance();
      state.self.x = 4;
      state.interacting = false;
      await goals.advance();
      assert.equal(goals.seen('entry'), change === 'out-of-view');
    }
    assert.equal(goals.busy, false);
    assert.deepEqual(
      calls.map(c => c.name),
      ['scape_interact'],
    );
  });
}

test('BUG-635: a replacement belt cannot supply the first boarding proof for an old target', async () => {
  const { createObjectGoals } = await import('./world-goals.mjs');
  const entry = { id: 'entry', x: 2, y: 1, floor: 0, emoji: '🎹', conveyorEmoji: '➡️' };
  const state = {
    self: { x: 1, y: 1, floor: 0 },
    players: [{ id: 'owner', x: 1, y: 2, floor: 0 }],
    blocked: [],
    scene: { floor: 0, objects: [entry], blocked: [] },
    interacting: false,
  };
  const goals = createObjectGoals({
    context: { observation: state },
    now: () => 0,
    call: async () => ({ ok: true }),
    canStand: () => true,
  });
  await goals.start('entry', true, 'owner');
  state.scene.objects = [{ ...entry, id: 'replacement' }];
  state.self.x = 2;
  state.interacting = true;
  await assert.rejects(goals.advance(), { code: 'stale_target' });
  assert.equal(goals.seen('entry'), false);
});
