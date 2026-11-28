import test from 'node:test';
import assert from 'node:assert/strict';
import { motionRoutes, selectMotionRoute, availableMotionRouteTool } from './design-routes.mjs';
import { validateRideExperience } from './ride-experience.mjs';
import { venueSupportingAreas } from './design-review.mjs';
import { projectLayout } from './layout-access.mjs';
const palette = [
  ['➡️', 1, 0],
  ['⬇️', 0, 1],
  ['⬅️', -1, 0],
  ['⬆️', 0, -1],
].map(([emoji, x, y]) => ({
  emoji,
  walkable: true,
  conveyorRole: 'belt',
  triggers: ['push'],
  rideMotion: { push: { x, y }, travel: null },
}));
const view = {
  area: { minX: 0, minY: 0, maxX: 13, maxY: 13 },
  floor: 0,
  chatPositions: { speaker: { x: 2, y: 2 }, agent: { x: 1, y: 2 } },
  items: [],
  palette,
  instruction: 'Build a playground with something I can actually ride.',
};
test('offered shapes use measured installed movement and the model supplies the surrounding activity', () => {
  const options = motionRoutes(view);
  assert.ok(options.length >= 2);
  for (const option of options) {
    const ops = selectMotionRoute(
      options,
      {
        route: option.route,
        supportingArea: { site: 0, purpose: 'Compose beside the ride', props: ['🥁', '🎸'] },
      },
      view.area,
    );
    const ride = validateRideExperience(view, ops);
    assert.ok(ride.after.distance >= 3);
    assert.ok(venueSupportingAreas(view, projectLayout(view, ops), ride).groups.length);
    assert.throws(
      () => selectMotionRoute(options, { route: option.route }, view.area),
      /furnishing site/,
    );
  }
  assert.deepEqual(
    motionRoutes({ ...view, palette: [{ emoji: '🌀', walkable: true, triggers: ['travel'] }] }),
    [],
  );
});
test('a longer route offers only connected additions from the actual exit, turning before bounds and retaining prior props', () => {
  const base = {
    ...view,
    area: { minX: 0, minY: 0, maxX: 9, maxY: 8 },
    instruction: 'Give me a longer ride, and keep the rest of the playground.',
  };
  const first = [
    {
      op: 'place',
      items: [
        ...Array.from({ length: 4 }, (_, n) => ({ x: 4 + n, y: 4, emoji: '➡️' })),
        { x: 3, y: 5, emoji: '🌳' },
      ],
    },
  ];
  const originalRide = validateRideExperience(base, first).after;
  const saved = { ...base, items: first[0].items };
  const options = motionRoutes(saved, {
    originalRide,
    longer: true,
    boarding: originalRide.boarding,
    approach: originalRide.approach,
  });
  assert.ok(options.length);
  for (const option of options) {
    const ops = selectMotionRoute(options, { route: option.route }, saved.area);
    const ride = validateRideExperience(saved, ops, {
      longer: true,
      boarding: originalRide.boarding,
      approach: originalRide.approach,
    });
    assert.ok(ride.after.distance >= originalRide.distance + 3);
    assert.deepEqual(ride.after.boarding, originalRide.boarding);
    assert.ok(
      ops[0].items.every(item => !saved.items.some(old => item.x === old.x && item.y === old.y)),
    );
  }
});

test('extend a ride after its rider requests from the landing without moving the player or deleting a gizmo', () => {
  const cells = [1, 2, 3, 4].map(x => ({ x, y: 5, emoji: '➡️' }));
  const original = validateRideExperience(view, [{ op: 'place', items: cells }]).after;
  const saved = {
    ...view,
    items: cells,
    chatPositions: { speaker: original.exit, agent: { x: 2, y: 2 } },
    instruction: 'Give me a longer ride and keep the rest.',
  };
  const args = { longer: true, boarding: original.boarding, approach: original.approach };
  const options = motionRoutes(saved, { ...args, originalRide: original });
  assert.ok(options.length);
  for (const route of options) {
    const ops = selectMotionRoute(options, { route: route.route }, saved.area);
    assert.deepEqual(
      ops.map(o => o.op),
      ['move', 'place'],
    );
    assert.deepEqual(ops[0].ids, ['4,5,➡️']);
    assert.ok(ops[1].items.every(i => i.x !== original.exit.x || i.y !== original.exit.y));
    const verified = validateRideExperience(saved, ops, args);
    assert.ok(verified.after.distance > original.distance);
    assert.deepEqual(verified.after.path.slice(0, 3), original.path.slice(0, 3));
  }
});

test('specific materials, siting and path geometry retain ordinary editor choices', () => {
  for (const instruction of [
    'Build a ride using piano keys.',
    'Make a ride between these trees.',
    'Build a ride with 8 turns.',
    'Build a ride in a spiral.',
  ])
    assert.deepEqual(motionRoutes({ ...view, instruction }), []);
});

test('the tool requires exactly the fields needed from a model on each phase', () => {
  assert.deepEqual(availableMotionRouteTool([{ supportSites: [{}] }]).inputSchema.required, [
    'route',
    'site',
    'purpose',
    'props',
  ]);
  assert.deepEqual(availableMotionRouteTool([{}]).inputSchema.required, ['route']);
  const options = motionRoutes(view);
  assert.ok(
    selectMotionRoute(
      options,
      { route: 0, site: 0, purpose: 'Picnic', props: ['🪑', '🧺'] },
      view.area,
    )[0].items.some(i => i.emoji === '🧺'),
  );
});
