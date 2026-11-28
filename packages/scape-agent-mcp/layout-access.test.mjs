import assert from 'node:assert/strict';
import test from 'node:test';
import {
  projectLayout,
  checkLayoutAccess,
  checkVenueInterior,
  inspectedFriendSpace,
} from './layout-access.mjs';

const xy = (x, y) => ({ x, y });
const tile = (x, y, emoji, more = {}) => ({ x, y, emoji, id: [x, y, emoji].join(','), ...more });
const area = { minX: 0, maxX: 8, minY: 0, maxY: 8 };
const owner = xy(4, 4),
  agent = xy(4, 3);
const pushRight = { push: xy(1, 0), travel: null };
const inert = { push: null, travel: null };
const palette = [
  { emoji: '➡️', walkable: true, conveyorRole: 'belt', rideMotion: pushRight },
  {
    emoji: '🎹',
    walkable: true,
    conveyorRole: 'surface',
    configuration: { pitch: 'C', range: '4' },
    rideMotion: inert,
  },
  {
    emoji: '📯',
    walkable: true,
    conveyorRole: 'surface',
    configuration: { mode: 'idle' },
    rideMotion: inert,
  },
];
const view = (items, extras = {}) => ({
  area,
  floor: 0,
  items,
  palette,
  reservedCells: [],
  chatPositions: { speaker: owner, agent },
  occupiedCells: [owner, agent],
  ...extras,
});

test('projected cells follow move/remove/replace order and preserve a walkable light layer', () => {
  const lamp = tile(5, 4, '💡', { walkable: true }),
    chair = tile(5, 4, '🪑', { walkable: false });
  const obs = { status: 'connected', self: { ...agent, floor: 0 }, blocked: [xy(5, 4), xy(3, 4)] };
  const projection = projectLayout(
    view([lamp, chair], { reservedCells: [{ ...xy(4, 2), reason: 'entrance' }] }),
    [
      { op: 'move', ids: [chair.id], dx: 0, dy: 1 },
      { op: 'remove', ids: ['5,5,🪑'] },
      { op: 'place', items: [tile(6, 4, '🌲')] },
    ],
    obs,
  );
  assert.equal(projection.before.at(5, 4).emoji, '🪑');
  assert.equal(projection.after.at(5, 4).emoji, '💡');
  assert.equal(projection.before.canStand(5, 4), false);
  assert.equal(projection.after.canStand(5, 4), true);
  assert.equal(projection.after.canStand(3, 4), false);
  assert.equal(projection.after.canStand(4, 2), false);
  assert.equal(projection.after.canStand(-1, 4), false);
  assert.equal(projection.after.canStand(6, 4), false);
  assert.deepEqual(
    projection.changed.map(p => [p.x, p.y]),
    [
      [5, 4],
      [6, 4],
    ],
  );
  assert.equal(projection.before.at(6, 4), undefined);
});

test('walkability and ride motion respect the installed instance, new config and composite order', () => {
  const start = tile(2, 2, '🎹', {
    walkable: false,
    configuration: { pitch: 'G', range: '3' },
    rideMotion: inert,
  });
  const belt = tile(3, 2, '➡️', { walkable: true, rideMotion: pushRight });
  const plan = projectLayout(view([start, belt]), [
    { op: 'move', ids: [start.id], dx: 0, dy: 1 },
    { op: 'combine', id: '2,3,🎹', emoji: '➡️' },
    { op: 'combine', id: belt.id, emoji: '🎹', values: { pitch: 'E' } },
    { op: 'place', items: [tile(4, 2, '📯'), tile(5, 2, '➡️'), tile(6, 2, '➡️')] },
    { op: 'configure', id: '5,2,➡️', values: { enabled: false } },
    { op: 'control', id: '6,2,➡️', control: 'toggle' },
  ]);
  const moved = plan.after.at(2, 3),
    incoming = plan.after.at(3, 2);
  assert.equal(moved.walkable, false);
  assert.deepEqual(moved.rideMotion, inert);
  assert.deepEqual(moved.values, { pitch: 'G', range: '3' });
  assert.equal(moved.conveyorEmoji, '➡️');
  assert.equal(incoming.emoji, '🎹');
  assert.equal(incoming.conveyorEmoji, '➡️');
  assert.equal(incoming.rideMotion, undefined);
  assert.deepEqual(incoming.values, { pitch: 'E', range: '4' });
  assert.deepEqual(plan.after.at(4, 2).rideMotion, inert);
  assert.equal(plan.after.at(5, 2).rideMotion, undefined);
  assert.equal(plan.after.at(6, 2).rideMotion, undefined);
  const split = projectLayout(view([moved, incoming]), [
    { op: 'separate', id: moved.id, part: 'conveyor' },
    { op: 'separate', id: incoming.id, part: 'gizmo' },
  ]);
  assert.equal(split.after.at(2, 3).emoji, '🎹');
  assert.equal(split.after.at(2, 3).conveyorEmoji, undefined);
  assert.deepEqual(split.after.at(3, 2).rideMotion, pushRight);
});

test('a visitor cannot enter a pocket solely through the owner; removing a real obstacle creates capacity', () => {
  const fixed = [
    tile(3, 4, '🪨'),
    tile(4, 5, '🌿'),
    tile(5, 4, '🪑'),
    tile(5, 5, '🌂'),
    tile(6, 4, '🪧'),
  ];
  const trapped = projectLayout(view(fixed), [{ op: 'move', ids: ['5,4,🪑'], dx: 0, dy: -1 }]);
  assert.match(checkLayoutAccess(trapped, { besideOwner: 'gain' }), /sealed pocket/);
  assert.match(checkLayoutAccess(trapped, { ownerExit: true }), /open room space/);
  const open = projectLayout(
    view([tile(3, 4, '🪨'), tile(5, 4, '🌧️'), tile(4, 5, '🪑'), tile(5, 5, '🌿')]),
    [{ op: 'move', ids: ['4,5,🪑'], dx: 0, dy: 1 }],
  );
  assert.equal(checkLayoutAccess(open, { ownerExit: true, besideOwner: 'gain' }), undefined);
  const unchanged = projectLayout(view([]), [{ op: 'place', items: [tile(1, 3, '🌿')] }]);
  assert.equal(checkLayoutAccess(unchanged, { besideOwner: 'available' }), undefined);
  assert.match(checkLayoutAccess(unchanged, { besideOwner: 'gain' }), /newly reachable/);
});

test('multiple role positions need separate, usable stances with independent approaches', () => {
  const wall = [0, 1, 2, 3, 5, 6, 7, 8].map(x => tile(x, 3, '🪨'));
  const boxed = [tile(3, 4, '🪨'), tile(5, 4, '🪨'), tile(4, 5, '🪨')];
  const projection = projectLayout(view([...wall, ...boxed], { occupiedCells: [] }), []);
  const role = (name, x, y) => ({ name, cell: xy(x, y) });
  assert.match(checkLayoutAccess(projection, { roles: [role('audience', 3, 3)] }), /audience/);
  assert.match(
    checkLayoutAccess(projection, { roles: [role('performer', 4, 4), role('audience', 4, 3)] }),
    /performer/,
  );
  assert.match(
    checkLayoutAccess(projection, { roles: [role('performer', 6, 2), role('audience', 6, 2)] }),
    /distinct/,
  );
  assert.equal(
    checkLayoutAccess(projection, { roles: [role('performer', 4, 4), role('audience', 6, 2)] }),
    undefined,
  );
  const unknown = projectLayout(view([]), [{ op: 'restore', removalId: 'prior' }]);
  assert.match(checkLayoutAccess(unknown, { ownerExit: true }), /Inspect/);
});

test('navigation respects fixed avatars, avoidance predicates and observed terrain across a narrow passage', () => {
  const data = view([tile(2, 1, '➡️')], {
    area: { minX: 0, maxX: 4, minY: 1, maxY: 1 },
    job: 'job',
    occupiedCells: undefined,
  });
  const observation = {
    status: 'connected',
    self: { ...xy(0, 1), floor: 0 },
    players: [{ ...xy(1, 1), floor: 0, editRequest: 'job' }],
    scene: { grid: { minX: 0, minY: 0, width: 5, height: 2 }, blocked: [9] },
  };
  const projection = projectLayout(data, [], observation),
    scene = projection.after;
  assert.equal(projection.owner.x, 1);
  assert.equal(projection.actors.length, 2);
  assert.equal(scene.canStand(4, 1), false);
  assert.equal(scene.reachable(xy(0, 1), xy(3, 1)), true);
  assert.equal(scene.reachable(xy(0, 1), xy(3, 1), { avoid: i => i.emoji === '➡️' }), false);
  assert.equal(scene.reachable(xy(0, 1), xy(3, 1), { fixed: [xy(1, 1)] }), false);
});

test('roles need stationary positions; a known inactive step mechanism remains usable', () => {
  const role = { name: 'listener', cell: xy(5, 4) };
  const active = projectLayout(view([tile(5, 4, '➡️', { rideMotion: pushRight })]), []);
  assert.ok(active.after.canStand(5, 4)); // authoritative movement permits entry
  assert.match(checkLayoutAccess(active, { roles: [role] }), /listener/);
  const stopped = projectLayout(view([tile(5, 4, '➡️', { rideMotion: inert })]), []);
  assert.equal(checkLayoutAccess(stopped, { roles: [role] }), undefined);
});

test('venues admit an owner from outside to their interior in the recorded shelter and theater designs', () => {
  const legends = { T: '🌳', U: '☂️', C: '🪑', D: '💧', M: '🎭', B: '🟫', S: '🎤' };
  const check = (rows, omitted) => {
    const x0 = 51,
      y0 = 31;
    const items = rows.flatMap((row, y) =>
      [...row].flatMap((symbol, x) =>
        legends[symbol] && omitted !== x0 + x + ',' + (y0 + y)
          ? [tile(x0 + x, y0 + y, legends[symbol])]
          : [],
      ),
    );
    const projection = projectLayout(
      view([], {
        area: { minX: 45, maxX: 65, minY: 25, maxY: 43 },
        ownerPosition: xy(55, 30),
        occupiedCells: [xy(55, 30)],
      }),
      [{ op: 'place', items }],
    );
    return checkVenueInterior(projection);
  };
  const rain = [
    'TTTTTTTTT',
    'T.......T',
    'T..U....T',
    'T...C...T',
    'T...D...T',
    'T.......T',
    'TTTTTTTTT',
  ];
  const theater = ['MMMMMMMMM', 'CCCC.CCCC', 'CCCC.CCCC', 'CCCC.CCCC', 'BBBBSBBBB'];
  for (const rows of [rain, theater]) {
    assert.match(check(rows), /doorway.*\d+,\d+|\d+,\d+.*doorway/i);
    assert.equal(check(rows, '55,31'), undefined);
  }
  assert.match(check(['CCCCC', 'CCCCC', 'CCCCC', 'CCCCC', 'CCCCC']), /aisle/i);
  assert.equal(check(['C...C', '.U...', '..D..', 'C...C']), undefined);
  assert.equal(check(['CTC', 'T.T', 'CTC']), undefined);
});

test('signed standing routes require open exterior ground, a complete room window and current bodies', () => {
  const v = {
    satisfiedChecks: 1,
    revision: 9,
    area,
    items: [],
    reservedCells: [],
    unavailableCells: [],
    verificationActors: { owner, agent, visitors: [] },
  };
  const witness = inspectedFriendSpace(v);
  assert.match(witness.detail, /east/);
  assert.equal(witness.layoutChecks[0].occupant, 'owner');
  assert.ok(
    witness.layoutChecks.some(
      c => c.x === area.maxX || c.x === area.minX || c.y === area.minY || c.y === area.maxY,
    ),
  );
  for (const field of [
    'area',
    'unavailableCells',
    'verificationActors',
    'reservedCells',
    'satisfiedChecks',
    'revision',
  ]) {
    assert.equal(inspectedFriendSpace({ ...v, [field]: undefined }), undefined, field);
  }
  const neighbors = [xy(5, 4), xy(4, 5), xy(3, 4)];
  assert.equal(
    inspectedFriendSpace({
      ...v,
      reservedCells: [neighbors[0]],
      unavailableCells: neighbors.slice(1),
    }),
    undefined,
  );
  const wall = Array.from({ length: 49 }, (_, i) => xy(1 + (i % 7), 1 + Math.floor(i / 7))).filter(
    p => p.x === 1 || p.x === 7 || p.y === 1 || p.y === 7,
  );
  assert.equal(
    inspectedFriendSpace({ ...v, items: wall }),
    undefined,
    'no doorway out of an otherwise spacious room',
  );
  assert.equal(
    inspectedFriendSpace({ ...v, items: [owner] }),
    undefined,
    'owner standing on a special surface',
  );
});

test('a diagonally sealed seat cluster is unusable even when there is a viewing spot beside the exterior windows', () => {
  const windows = [
    [53, 32],
    [54, 32],
    [55, 32],
    [52, 33],
    [56, 33],
    [51, 34],
    [57, 34],
    [52, 35],
    [56, 35],
    [53, 36],
    [54, 36],
    [55, 36],
  ];
  const chairs = [
    [54, 33],
    [54, 34],
  ];
  const project = (seats, opening, other = []) =>
    projectLayout(
      view([], {
        area: { minX: 45, maxX: 65, minY: 24, maxY: 43 },
        ownerPosition: xy(56, 32),
        occupiedCells: [xy(56, 32)],
      }),
      [
        {
          op: 'place',
          items: [
            ...windows
              .filter(([x, y]) => opening !== x + ',' + y)
              .map(([x, y]) => tile(x, y, '🪟')),
            ...seats.map(([x, y]) => tile(x, y, '🪑')),
            ...other,
          ],
        },
      ],
    );
  const sealed = project(chairs);
  assert.ok(sealed.after.canStand(56, 32));
  assert.match(checkVenueInterior(sealed), /seat.*54,33|54,33.*seat/i);
  assert.equal(checkVenueInterior(project(chairs, '54,32')), undefined);
  assert.match(
    checkVenueInterior(project(chairs, undefined, [tile(59, 33, '💺')])),
    /seat/i,
    'accessible second group cannot excuse sealed first group',
  );
  assert.equal(
    checkVenueInterior(project([], undefined, [tile(54, 33, '🗿'), tile(59, 33, '💺')])),
    undefined,
    'isolated decorative sculpture does not need a visitor stance',
  );
});
