import assert from 'node:assert/strict';
import test from 'node:test';
import { proposedMotionEvidence, validateRideExperience } from './ride-experience.mjs';

const directions = [
  ['➡️', 1, 0],
  ['⬇️', 0, 1],
  ['⬅️', -1, 0],
  ['⬆️', 0, -1],
];
const belts = directions.map(([emoji, x, y]) => ({
  emoji,
  type: 'installed.' + emoji,
  version: 1,
  walkable: true,
  conveyorRole: 'belt',
  triggers: ['push'],
  rideMotion: { push: { x, y }, travel: null },
}));
const jump = {
  emoji: '🚀',
  type: 'unfamiliar.offset',
  version: 1,
  walkable: true,
  conveyorRole: 'surface',
  triggers: ['travel'],
  rideMotion: {
    push: null,
    travel: {
      destination: { kind: 'offset', x: 4, y: 0 },
      exits: [[0, 0]],
      activateOnArrival: true,
      cooldownMs: 650,
    },
  },
};
const on = (x, y, emoji, extra = {}) => ({ id: [x, y, emoji].join(','), x, y, emoji, ...extra });
const place = (...items) => [{ op: 'place', items: items.map(({ id, ...item }) => item) }];
const board = { x: 2, y: 3 };
const view = (items = [], extra = {}) => ({
  floor: 0,
  area: { minX: 0, minY: 0, maxX: 10, maxY: 7 },
  position: { x: 0, y: 2 },
  chatPositions: { speaker: { x: 1, y: 3, floor: 0 } },
  palette: [...belts, jump],
  items,
  ...extra,
});
test('disconnected extension after a real offset landing cannot lengthen the original ride', () => {
  const prior = on(2, 3, jump.emoji, { rideMotion: jump.rideMotion });
  const old = view([prior]);
  assert.throws(
    () => validateRideExperience(old, place(on(7, 3, '➡️'), on(8, 3, '➡️')), { longer: true }),
    error =>
      error.code === 'invalid_edit' && /6, ?3/.test(error.message) && /2, ?3/.test(error.message),
  );
  const { before, after } = validateRideExperience(old, place(on(6, 3, '➡️'), on(7, 3, '➡️')), {
    longer: true,
  });
  assert.deepEqual(before.boarding, board);
  assert.deepEqual(before.approach, after.approach);
  assert.equal(before.distance, 4);
  assert.equal(after.distance, 6);
  assert.deepEqual(after.exit, { x: 8, y: 3 });
});
test('a chain of belts needs a walkable exit; a boundary stop and planted obstacle are replan errors', () => {
  const v = view();
  for (const [start, extra] of [
    [9, []],
    [2, [on(4, 3, '🌳')]],
  ]) {
    assert.throws(
      () => validateRideExperience(v, place(on(start, 3, '➡️'), on(start + 1, 3, '➡️'), ...extra)),
      e => e.code === 'invalid_edit' && /landing|exit|blocked|dismount/i.test(e.message),
    );
  }
  const { after } = validateRideExperience(v, place(on(2, 3, '➡️'), on(3, 3, '⬇️')));
  assert.deepEqual(after.path, [board, { x: 3, y: 3 }, { x: 3, y: 4 }]);
  assert.equal(after.distance, 2);
});
test('a ride with a good landing still needs a reachable boarding tile', () => {
  const wall = Array.from({ length: 8 }, (_, y) => on(2, y, '🌲'));
  assert.throws(() => validateRideExperience(view(wall), place(on(5, 4, '➡️'))), /approach|board/i);
});
test('ordinary lookalikes and unknown custom movement cannot be credited as rides', () => {
  assert.throws(() => validateRideExperience(view(), place(on(3, 4, '🎠'))), /motion|ride|push/i);
  const opaque = {
    emoji: '🛟',
    walkable: true,
    triggers: ['travel'],
    hint: 'Teleport to anywhere',
  };
  assert.throws(
    () =>
      validateRideExperience(
        view([], { palette: [...belts, opaque] }),
        place(on(2, 3, opaque.emoji, { conveyorEmoji: '➡️' })),
      ),
    /inspect|unknown|motion/i,
  );
});
test('a legitimate continuous loop has a reachable steer-off exit and one finite lap', () => {
  const { after } = validateRideExperience(
    view(),
    place(on(2, 3, '➡️'), on(3, 3, '⬇️'), on(3, 4, '⬅️'), on(2, 4, '⬆️')),
  );
  assert.equal(after.distance, 4);
  assert.equal(after.loop, true);
  assert.ok(after.exit);
});
test('other occupied cells obstruct ride movement while the rider may return to their own cell', () => {
  const v = view([], {
    occupiedCells: [
      { x: 1, y: 3 },
      { x: 3, y: 3 },
    ],
  });
  assert.throws(
    () => validateRideExperience(v, place(on(2, 3, '➡️'))),
    /occupied|blocked|landing/i,
  );
  const own = view([], { occupiedCells: [{ x: 1, y: 3 }] });
  assert.equal(validateRideExperience(own, place(on(2, 3, '⬅️'))).after.distance, 1);
});

test('an isolated jump landing cannot strand the owner in a sealed pocket', () => {
  const walls = [
    [5, 3],
    [7, 3],
    [6, 2],
    [6, 4],
  ].map(([x, y]) => on(x, y, '🧱'));
  assert.throws(
    () => validateRideExperience(view(walls), place(on(2, 3, jump.emoji))),
    /walk off|safe exit/i,
  );
});
test('separating a belt from a surface cannot reuse the old saved push', () => {
  const tile = {
    emoji: '🟢',
    type: 'custom.mat',
    version: 1,
    walkable: true,
    conveyorRole: 'surface',
    triggers: [],
  };
  const source = on(2, 3, tile.emoji, {
    conveyorEmoji: '➡️',
    rideMotion: { push: { x: 1, y: 0 }, travel: null },
  });
  const old = view([source], { palette: [...belts, tile] });
  assert.throws(
    () =>
      validateRideExperience(
        old,
        [{ op: 'separate', id: source.id, part: 'conveyor' }, ...place(on(3, 3, '➡️'))],
        { longer: true },
      ),
    /boarding/i,
  );
});
test('a single trigger may chain unexpected interval and turn shapes in a custom catalog', () => {
  const lift = {
    ...jump,
    emoji: '🛰️',
    rideMotion: {
      push: null,
      travel: {
        destination: { kind: 'offset', x: 0, y: 2 },
        exits: [[0, 0]],
        activateOnArrival: true,
        cooldownMs: 600,
      },
    },
  };
  const v = view([], { palette: [...belts, jump, lift] });
  const { after } = validateRideExperience(
    v,
    place(on(2, 3, jump.emoji), on(6, 3, lift.emoji), on(6, 5, '⬅️')),
  );
  assert.equal(after.distance, 7);
  assert.deepEqual(after.exit, { x: 5, y: 5 });
});

test('when a ride feeds a closed circuit, the rider must be able to dismount from the circuit', () => {
  const v = view([], { chatPositions: { speaker: { x: 0, y: 3, floor: 0 } } });
  const route = [
    on(1, 3, '➡️'),
    on(2, 3, '➡️'),
    on(3, 3, '➡️'),
    on(4, 3, '⬇️'),
    on(4, 4, '⬅️'),
    on(3, 4, '⬆️'),
  ];
  const walls = [
    [3, 2],
    [4, 2],
    [5, 3],
    [5, 4],
    [4, 5],
    [3, 5],
    [2, 4],
  ].map(([x, y]) => on(x, y, '🌲'));
  assert.throws(
    () => validateRideExperience(v, place(...route, ...walls), { boarding: { x: 1, y: 3 } }),
    /exit/i,
  );
});
test('saved inactive pushes take precedence over an installed belt default', () => {
  const broken = on(2, 3, '➡️', { rideMotion: { push: null, travel: null } });
  assert.throws(
    () =>
      validateRideExperience(view([broken]), place(on(3, 3, '➡️')), {
        longer: true,
        boarding: board,
      }),
    /inspect|boarding/i,
  );
});

test('pre-entry travel triggered by a moving belt counts its actual landing, without a phantom boarding step', () => {
  const gate = {
    ...jump,
    emoji: '🛸',
    rideMotion: {
      push: null,
      travel: { destination: { kind: 'offset', x: -3, y: 1 }, exits: [[0, 0]], cooldownMs: 100 },
    },
  };
  const { after } = validateRideExperience(
    view([], { palette: [...belts, gate] }),
    place(on(2, 3, '➡️'), on(3, 3, gate.emoji)),
    { boarding: board },
  );
  assert.deepEqual(after.path, [
    { x: 2, y: 3 },
    { x: 0, y: 4 },
  ]);
  assert.equal(after.distance, 3);
});
test('cooldown-dependent competing landing mechanisms need an unambiguous projected route', () => {
  const v = view();
  const placements = place(on(2, 3, jump.emoji), on(6, 3, jump.emoji, { conveyorEmoji: '⬇️' }));
  assert.throws(
    () => validateRideExperience(v, placements, { boarding: board }),
    /cooldown|timing/i,
  );
});

test('optional motion evidence describes changed installed mechanisms without inventing a ride requirement', () => {
  const old = view([on(2, 3, '➡️'), on(3, 3, '➡️')]);
  assert.equal(proposedMotionEvidence(old, place(on(6, 5, '🌷'))), undefined);
  const verified = proposedMotionEvidence(old, place(on(4, 3, '➡️')));
  assert.equal(verified.status, 'verified');
  assert.equal(verified.ride.after.distance, 3);
  const partial = view([], {
    instruction: 'Install only this partial mechanism; leave its destination unfinished.',
    palette: [...belts, { emoji: '🪭', walkable: true, triggers: ['push'] }],
  });
  const operations = place(on(2, 3, '🪭'));
  const unverified = proposedMotionEvidence(partial, operations);
  assert.equal(unverified.status, 'unverified');
  assert.match(unverified.detail, /installed (?:motion|push)/);
  assert.equal(unverified.ride, undefined);
  assert.throws(() => validateRideExperience(partial, operations), { code: 'invalid_edit' });
});
