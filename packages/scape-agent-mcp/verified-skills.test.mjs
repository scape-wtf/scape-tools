import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileSkill,
  premadeSections,
  premadeStudy,
  observedCheckerboards,
  sceneEmojiForName,
  singleDecorationPlacement,
  sceneEmojiName,
  skillTools,
  verifiedChoice,
} from './verified-skills.mjs';

test('observed glyphs resolve to canonical placement names across presentation variants', () => {
  assert.equal(sceneEmojiName('🌻'), 'sunflower');
  assert.equal(sceneEmojiName('🟦'), 'large blue square');
  for (const glyph of ['🕳', '🕳\uFE0E', '🕳\uFE0F'])
    assert.equal(sceneEmojiName(glyph), 'basement entrance hole');
  for (const unknown of [undefined, {}, '__proto__', 'constructor', '🌻🌵'])
    assert.equal(sceneEmojiName(unknown), undefined);
});

test('ordinary material labels prefer an exact item and only unique word suffixes', () => {
  assert.equal(sceneEmojiForName(' ORANGE   SQUARE '), '🟧');
  assert.equal(sceneEmojiForName('large orange square'), '🟧');
  assert.equal(sceneEmojiForName('key'), '🔑'); // "piano key" and "old key" also end in "key".
  assert.equal(sceneEmojiForName('basement entrance hole'), '🕳️');
  for (const unresolved of [
    'square',
    'microphone',
    'quare',
    'two hearts',
    '3 orange squares',
    'orange square north of the tree',
    'sun behind cloud',
    '🟧',
    '__proto__',
    'x'.repeat(97),
    null,
  ])
    assert.equal(sceneEmojiForName(unresolved), undefined, String(unresolved));
});

const piano = { emoji: '🎹', type: 'scape.piano', version: 1, conveyorRole: 'surface' };
const belt = { emoji: '⬅️', type: 'scape.conveyor-left', version: 1, conveyorRole: 'belt' };
const pad = {
  emoji: '🔘',
  type: 'example.pressure-pad',
  version: 1,
  outputs: { occupied: { kind: 'boolean', source: 'occupancy' } },
};
const lamp = {
  emoji: '🏮',
  type: 'example.lamp',
  version: 1,
  inputs: { power: { kind: 'boolean' } },
};
const area = { minX: 0, minY: 0, maxX: 10, maxY: 10 };
const view = {
  area,
  palette: [piano, belt, pad, lamp],
  items: [
    { id: 'a', emoji: pad.emoji, x: 2, y: 2 },
    { id: 'b', emoji: lamp.emoji, x: 1, y: 2 },
  ],
};
const route = {
  x: 4,
  y: 7,
  length: 3,
  notes: ['G4', 'F#3', 'G4'],
  belt: belt.emoji,
  surface: piano.emoji,
};
test('route preserves travel order and resolves a verified pairing in the current clear area', () => {
  const compile = (args, v = view) => compileSkill('build_conveyor_route', args, v)[0].items;
  assert.deepEqual(
    compile(route).map(i => [i.x, i.y, i.values.pitch + i.values.range]),
    [
      [4, 7, 'G4'],
      [3, 7, 'F#3'],
      [2, 7, 'G4'],
    ],
  );
  assert.throws(() => compile({ ...route, y: 2 }), /overlaps/);
  assert.throws(() => compile({ ...route, x: 0 }), /bounds/);
  assert.throws(() => compile({ ...route, notes: ['H1'] }), /pitch/);
  for (const palette of [
    [{ ...piano, version: 2 }, belt],
    [{ ...piano, type: 'custom.piano' }, belt],
    [piano, { ...belt, conveyorRole: 'surface' }],
  ]) {
    const unavailable = { ...view, palette };
    assert.deepEqual(skillTools(unavailable), []);
    assert.throws(() => compile(route, unavailable), /installed/);
  }
});
test('wiring requires all selected instances to have a unique, compatible, current port', () => {
  const plan = v => compileSkill('connect_occupancy', { source: 'a', targets: ['b'] }, v);
  assert.deepEqual(plan(view), [
    { op: 'connect', source: 'a', targets: ['b'], output: 'occupied', input: 'power' },
  ]);
  for (const altered of [
    { ...view, items: [view.items[0]] },
    { ...view, items: [view.items[0], { ...view.items[1], protected: true }] },
    {
      ...view,
      palette: [{ ...pad, outputs: { occupied: { source: 'arrival', kind: 'event' } } }, lamp],
    },
  ])
    assert.throws(() => plan(altered));
  assert.throws(() =>
    compileSkill('connect_occupancy', { source: 'a', targets: ['b', 'missing'] }, view),
  );
});
test('a learned public control still requires its live signature, unambiguous label and empty form', () => {
  const c = { label: 'Turn on', choice: 'new', fields: [] };
  for (const changes of [
    { choices: [] },
    { choices: [c, c] },
    { choices: [{ ...c, confirm: 'Confirm' }] },
    { choices: [{ ...c, fields: [{}] }] },
    { mechanics: { ...lamp, version: 2 } },
  ]) {
    assert.equal(verifiedChoice({ mechanics: lamp, choices: [c], ...changes }, c.label), undefined);
  }
  assert.equal(verifiedChoice({ mechanics: lamp, choices: [c] }, c.label), c);
});
test('one commit can place a pad with a belt and wire newly placed receivers', () => {
  const v = {
    ...view,
    palette: [...view.palette, { ...pad, conveyorRole: 'surface' }].filter(d => d !== pad),
  };
  const args = {
    source: { emoji: '🔘', x: 5, y: 6, conveyorEmoji: '⬅️' },
    targets: [{ emoji: '🏮', x: 5, y: 7 }],
  };
  const plan = compileSkill('build_occupancy_circuit', args, v);
  assert.deepEqual(plan[0], { op: 'place', items: [args.source, ...args.targets] });
  assert.deepEqual(plan[1], {
    op: 'connect',
    source: '5,6,🔘',
    targets: ['5,7,🏮'],
    input: 'power',
    output: 'occupied',
  });
  assert.throws(() =>
    compileSkill(
      'build_occupancy_circuit',
      { ...args, targets: [...args.targets, ...args.targets] },
      v,
    ),
  );
});

test('boarding selects a unique observed start on this floor and leaves qualifiers to the planner', async () => {
  const { musicalEntrance } = await import('./verified-skills.mjs');
  const row = [8, 7, 6].map((x, i) => ({
    id: 'key' + i,
    x,
    y: 4,
    emoji: '🎹',
    pianoNote: ['G4', 'E4', 'C4'][i],
    conveyorEmoji: '⬅️',
  }));
  const msg =
    'Ride the musical conveyor. Start at the G4 end and let it carry you through the keys.';
  assert.equal(musicalEntrance({ objects: row }, msg), 'key0');
  assert.equal(musicalEntrance({ objects: row }, msg.replace('G4', 'E4')), undefined);
  assert.equal(musicalEntrance({ objects: [...row, { ...row[0], x: 19 }] }, msg), undefined);
  assert.equal(
    musicalEntrance({ objects: row }, 'Ride the musical conveyor, but only after I leave.'),
    undefined,
  );
});
test('a handbook response can only contain complete retrieved public sentences and fit a bubble', async () => {
  const { handbookSentences, selectHandbookAnswer } = await import('./verified-skills.mjs');
  const reference = {
    reviewed: '2026-11',
    entries: [
      { id: 'dice', text: 'Tap to roll. Everyone sees the result.' },
      { id: 'uninstalled', text: 'Invent a rule.' },
    ],
    installed: [{ label: 'arbitrary sign text' }],
  };
  const lines = handbookSentences(reference);
  assert.deepEqual(lines, ['Tap to roll.', 'Everyone sees the result.']);
  assert.equal(selectHandbookAnswer(lines, [lines[1]]), lines[1]);
  for (const selection of [[0, 0], [99], [-1], ['0'], [], null])
    assert.equal(selectHandbookAnswer(lines, selection), undefined);
});
test('a requested overlay survives fallback to ordinary placement or same-group combination', async () => {
  const { validateRequestedBelts } = await import('./verified-skills.mjs');
  const v = {
    instruction: 'Build a pressure pad on a downward conveyor and a lamp next to it.',
    palette: [{ ...pad, label: 'Pressure pad', conveyorRole: 'surface' }],
  };
  const item = { x: 1, y: 2, emoji: '🔘' };
  const place = { op: 'place', items: [item] };
  assert.throws(() => validateRequestedBelts([place], v), /⬇️/);
  validateRequestedBelts([{ op: 'place', items: [{ ...item, conveyorEmoji: '⬇️' }] }], v);
  validateRequestedBelts([place, { op: 'combine', id: '1,2,🔘', emoji: '⬇️' }], v);
  validateRequestedBelts([place], {
    ...v,
    instruction: 'Do not put the pressure pad on a downward conveyor.',
  });
});

test('directional overlays belong to requested placements, including two differently belted pads', async () => {
  const { validateRequestedBelts } = await import('./verified-skills.mjs');
  const palette = [{ ...pad, label: 'Pressure pad', conveyorRole: 'surface' }];
  const item = { x: 1, y: 2, emoji: '🔘' };
  const north = { ...item, x: 2, conveyorEmoji: '⬆️' };
  const south = { ...item, conveyorEmoji: '⬇️' };
  const instruction =
    'Place a pressure pad on a north-facing belt and a pressure pad on a south-facing belt.';
  const check = (items, text = instruction, other = []) =>
    validateRequestedBelts([{ op: 'place', items }, ...other], { instruction: text, palette });
  check([south, north]);
  const belts = [
    { x: 1, y: 2, emoji: '⬇️' },
    { x: 2, y: 2, emoji: '⬆️' },
  ];
  const beltGroup = [{ op: 'place', items: belts }];
  assert.throws(
    () => validateRequestedBelts(beltGroup, { instruction, palette }, true),
    /pressure pad/i,
  );
  assert.throws(
    () => validateRequestedBelts(beltGroup, { instruction, palette }, false),
    /pressure pad/i,
  );
  validateRequestedBelts(
    beltGroup,
    {
      instruction: instruction + ' Place the belts first, then add the pads in a separate step.',
      palette,
    },
    false,
  );
  validateRequestedBelts(
    [
      ...beltGroup,
      ...belts.map(b => ({ op: 'combine', id: [b.x, b.y, b.emoji].join(','), emoji: '🔘' })),
    ],
    { instruction, palette },
    true,
  );
  validateRequestedBelts(
    [{ op: 'place', items: [south, north] }],
    {
      instruction,
      palette: [...palette, { ...palette[0], emoji: '🟣', type: 'custom.second-pad' }],
    },
    true,
  );
  check([item, north], instruction, [{ op: 'combine', id: '1,2,🔘', emoji: '⬇️' }]);
  assert.throws(() => check([south, { ...north, conveyorEmoji: '⬇️' }]), /⬆️/);
  check([item], 'Place a pressure pad next to the pressure pad on a north-facing belt.');
  check([item], 'Next to the pressure pad on a north-facing belt, place a pressure pad.');
  check([item], 'Near the pressure pad on the south-facing belt, add one new pressure pad.');
  assert.throws(
    () =>
      check([item], 'Place a pressure pad on a south-facing belt next to the old pressure pad.'),
    /⬇️/,
  );
});

test('provider-encoded route parameters resolve to the installed glyph and still validate every cell and note', async () => {
  const { skillArguments } = await import('./verified-skills.mjs');
  const { inputSchema } = skillTools(view).find(t => t.name === 'build_conveyor_route');
  const args = skillArguments(inputSchema, {
    ...route,
    belt: '⬅',
    length: '3',
    notes: JSON.stringify(route.notes),
  });
  assert.deepEqual(
    compileSkill('build_conveyor_route', args, view),
    compileSkill('build_conveyor_route', route, view),
  );
  assert.throws(() =>
    compileSkill(
      'build_conveyor_route',
      skillArguments(inputSchema, { ...args, notes: 'null', length: '-1' }),
      view,
    ),
  );
});
test('automatic circuit layout puts receivers beside their source and avoids participants and existing scenery', () => {
  const v = {
    ...view,
    floor: 0,
    chatPositions: { speaker: { x: 4, y: 3, floor: 0 } },
    position: { x: 4, y: 4, floor: 0 },
  };
  const plan = compileSkill(
    'build_occupancy_circuit',
    { source: { emoji: pad.emoji }, targets: [{ emoji: lamp.emoji }, { emoji: lamp.emoji }] },
    v,
  );
  const [source, ...targets] = plan[0].items;
  for (const item of plan[0].items)
    assert.ok(
      ![...v.items, ...Object.values(v.chatPositions), v.position].some(
        p => p.x === item.x && p.y === item.y,
      ),
    );
  for (const t of targets) assert.equal(Math.abs(t.x - source.x) + Math.abs(t.y - source.y), 1);
  assert.throws(
    () =>
      compileSkill(
        'build_occupancy_circuit',
        { source: { emoji: pad.emoji, x: 4, y: 4 }, targets: [{ emoji: lamp.emoji, x: 4, y: 5 }] },
        v,
      ),
    /contains a participant/,
  );
});

test('automatic circuits use the nearest source with enough open neighbors in a narrow aisle', () => {
  const area = { minX: 0, minY: 0, maxX: 4, maxY: 6 };
  const items = [];
  for (let y = area.minY; y <= area.maxY; y++) {
    for (let x = area.minX; x <= area.maxX; x++) {
      if (x !== 2) items.push({ id: `${x},${y},🧱`, x, y, emoji: '🧱' });
    }
  }
  const v = {
    ...view,
    area,
    items,
    floor: 0,
    chatPositions: { speaker: { x: 2, y: 5, floor: 0 } },
    position: { x: 2, y: 1, floor: 0 },
  };
  const args = {
    source: { emoji: pad.emoji },
    targets: [{ emoji: lamp.emoji }, { emoji: lamp.emoji }],
  };
  const [placed, linked] = compileSkill('build_occupancy_circuit', args, v);
  const [source, ...targets] = placed.items;
  assert.deepEqual(source, { emoji: pad.emoji, x: 2, y: 3 });
  assert.deepEqual(targets.map(t => [t.x, t.y]).sort(), [
    [2, 2],
    [2, 4],
  ]);
  assert.deepEqual(
    linked.targets,
    targets.map(t => [t.x, t.y, t.emoji].join(',')),
  );
  assert.throws(
    () =>
      compileSkill(
        'build_occupancy_circuit',
        {
          ...args,
          targets: [...args.targets, { emoji: lamp.emoji }],
        },
        v,
      ),
    /clear cells/,
  );
});

test('automatic routes still require a contiguous clear boarding cell, every key and an exit', () => {
  const { x, y, ...automaticRoute } = route;
  const aisle = {
    ...view,
    area: { minX: 2, maxX: 6, minY: 4, maxY: 4 },
    position: { x: 7, y: 4 },
    items: [],
  };
  const build = v => compileSkill('build_conveyor_route', automaticRoute, v);
  assert.deepEqual(
    build(aisle)[0].items.map(i => i.x),
    [5, 4, 3],
  );
  for (let blocked = 2; blocked <= 6; blocked++) {
    assert.throws(
      () => build({ ...aisle, items: [{ x: blocked, y: 4, emoji: '🧱' }] }),
      /clear cells/,
    );
  }
});

test('tile pattern extensions preserve phase at every edge, including odd widths and negative offsets', () => {
  const colors = ['🟪', '🟨'];
  const items = Array.from({ length: 6 }, (_, i) => ({
    x: 4 + (i % 3),
    y: 4 + Math.floor(i / 3),
    emoji: colors[i % 2],
  }));
  assert.deepEqual(observedCheckerboards({ items: [...items].reverse(), palette: [] }), [
    { x: 4, y: 4, width: 3, height: 2, materials: colors },
  ]);
  assert.deepEqual(observedCheckerboards({ items, palette: [{ emoji: colors[1] }] }), []);
  const base = { x: 4, y: 4, width: 3, height: 2, depth: 2 };
  const compile = (side, scene = items) =>
    compileSkill('extend_tile_pattern', { ...base, side }, { area, items: scene, palette: [] });
  for (const [side, left, top, width, height] of [
    ['west', 2, 4, 2, 2],
    ['east', 7, 4, 2, 2],
    ['north', 4, 2, 3, 2],
    ['south', 4, 6, 3, 2],
  ]) {
    const expected = Array.from({ length: width * height }, (_, i) => {
      const x = left + (i % width),
        y = top + Math.floor(i / width);
      return { x, y, emoji: colors[(x + y) % 2] };
    });
    assert.deepEqual(compile(side), [{ op: 'place', items: expected }]);
  }
  assert.throws(() => compile('west', items.slice(1)), /rectangle/);
  assert.throws(
    () => compile('west', [{ ...items[0], protected: true }, ...items.slice(1)]),
    /rectangle/,
  );
  assert.throws(
    () => compile('west', [{ ...items[0], objectId: 'custom' }, ...items.slice(1)]),
    /rectangle/,
  );
  assert.throws(() => compile('east', [...items, { x: 7, y: 4, emoji: '🌻' }]), /overlaps/);
});

test('published drops expose recipe facts without treating ordinary placement as a mosaic', () => {
  for (const q of ['place a mushroom', 'drop the microphone', 'move the gold key'])
    assert.equal(premadeStudy(q), undefined);
  const {
    catalog,
    examples: [d],
  } = premadeStudy('What is in the Alien premade drop?');
  assert.equal(new Set(catalog).size, catalog.length);
  assert.equal(d.width, 11);
  assert.equal(d.height, 8);
  assert.equal(d.tiles, 48);
  assert.equal(d.rows.join('').replaceAll('.', '').length, 48);
  assert.deepEqual(new Set(Object.values(d.legend)), new Set(['🟩', '🟪']));
  const args = { drop: 'alien', x: 1, y: 1, replace: '🟩', with: '🟧' };
  const v = { items: [], area: { minX: 0, minY: 0, maxX: 20, maxY: 20 } };
  const placed = compileSkill('place_premade_drop', args, v)[0].items;
  assert.ok(placed.every(i => i.emoji === '🟧' || i.emoji === '🟪'));
  for (const occupied of ['items', 'occupiedCells', 'reservedCells'])
    assert.throws(
      () => compileSkill('place_premade_drop', args, { ...v, [occupied]: [placed[0]] }),
      /overlap/,
    );
  assert.throws(
    () => compileSkill('place_premade_drop', { ...args, replace: '🌻' }, v),
    /original material/,
  );
  assert.throws(
    () => compileSkill('place_premade_drop', { ...args, with: 'word' }, v),
    /replacement emoji/,
  );
  assert.throws(
    () =>
      premadeSections(
        { drop: 'nyan-cat', x: 20, y: 3 },
        { bounds: { minX: 0, minY: 0, maxX: 63, maxY: 39 } },
      ),
    /complete premade/,
  );
});

test('named conveyor boarding requires a current unique belt and a single participant request', async () => {
  const { conveyorEntrance } = await import('./verified-skills.mjs');
  const surface = {
    id: 'new-surface',
    emoji: '🪵',
    gizmoLabel: 'Driftwood',
    conveyorEmoji: '⬆️',
    floor: 1,
  };
  const scene = { floor: 1, objects: [surface, { ...surface, id: 'other-floor', floor: 0 }] };
  assert.equal(conveyorEntrance(scene, 'Board the driftwood.'), surface.id);
  assert.equal(conveyorEntrance(scene, 'Please ride the belt underneath 🪵!'), surface.id);
  for (const request of [
    'Should we ride the belt?',
    'Ride the belt after I leave.',
    'Ride the driftwood. Move the lamp.',
    'Ride the belt. Step onto the chair and let it carry you off.',
  ])
    assert.equal(conveyorEntrance(scene, request), undefined);
  for (const objects of [
    [{ ...surface, conveyorEmoji: undefined }],
    [surface, { ...surface, id: 'another' }],
  ])
    assert.equal(
      conveyorEntrance({ ...scene, objects }, 'Ride the belt on the driftwood.'),
      undefined,
    );
});
test('exact landmark offsets require an observed unique anchor and an unambiguous new object', async () => {
  const { relativePlacement } = await import('./verified-skills.mjs');
  const view = {
    instruction: 'Plant one tulip one cell north of the pottery wheel.',
    items: [{ x: 10, y: 8, emoji: '🏺' }],
    palette: [{ emoji: '🏺', label: 'Pottery wheel' }],
    floorCounts: { '🏺': 1 },
  };
  assert.deepEqual(relativePlacement(view), { x: 10, y: 7, emoji: '🌷' });
  assert.equal(relativePlacement({ ...view, floorCounts: { '🏺': 2 } }), undefined);
  assert.equal(relativePlacement({ ...view, items: [] }), undefined);
  assert.equal(
    relativePlacement({ ...view, instruction: view.instruction + ' Then remove the wheel.' }),
    undefined,
  );
  assert.equal(
    relativePlacement({
      ...view,
      instruction: 'Put that tulip one tile left of the pottery wheel.',
      floorCounts: { '🌷': 1, '🏺': 1 },
    }),
    undefined,
  );
});

test('a requested piano-key path preserves manual pacing unless automatic travel is requested', async () => {
  const { validateRequestedBelts } = await import('./verified-skills.mjs');
  const instruction =
    'Build a musical path between the gate and the roses. Fill the route with piano keys, tuned C4 and E4.';
  const cells = [
    { x: 1, y: 2, emoji: '🎹', conveyorEmoji: '⬅️' },
    { x: 2, y: 2, emoji: '🎹', conveyorEmoji: '⬅️' },
  ];
  const plain = cells.map(({ conveyorEmoji, ...i }) => i);
  assert.throws(
    () => validateRequestedBelts([{ op: 'place', items: cells }], { ...view, instruction }),
    /pace/i,
  );
  assert.throws(
    () =>
      validateRequestedBelts(
        [
          { op: 'place', items: plain },
          { op: 'combine', id: '1,2,🎹', emoji: '⬅️' },
        ],
        { ...view, instruction },
      ),
    /pace/i,
  );
  validateRequestedBelts([{ op: 'place', items: cells }], {
    ...view,
    instruction: instruction + ' It should carry people along automatically.',
  });
  validateRequestedBelts([{ op: 'place', items: plain }], { ...view, instruction });
});

test('a musical path uses current complete geometry, valid endpoints and bounded rests', async () => {
  const { observedPianoPath, pianoPathSteps } = await import('./verified-skills.mjs');
  const key = (x, y, note = 'C4') => ({ id: x + ',' + y, x, y, emoji: '🎹', pianoNote: note });
  const state = {
    self: { x: 0, y: 0 },
    limits: { radius: 7 },
    scene: { objects: [key(-1, 0), key(0, 0), key(1, 0), { ...key(5, 3), floor: 1 }] },
  };
  const { path } = observedPianoPath(state);
  assert.deepEqual(
    pianoPathSteps(path, { start: '-1,0', restMs: 0 }).map(s => s.target),
    ['-1,0', '0,0', '1,0'],
  );
  for (const args of [
    { start: '0,0', restMs: 0 },
    { start: 'not-in-room', restMs: 300 },
    { start: '1,0', restMs: 10 },
    { start: '1,0', restMs: 65000 },
    { start: '1,0', restMs: 1.2 },
    { start: '1,0', restMs: 0, extra: 'value' },
  ])
    assert.equal(pianoPathSteps(path, args), undefined);
  for (const objects of [
    [key(0, 0), key(2, 0)],
    [key(0, 0), key(1, 1)],
    [key(6, 0), key(7, 0)],
    [key(0, 0), { ...key(1, 0), conveyorEmoji: '⬆️' }],
  ])
    assert.equal(observedPianoPath({ ...state, scene: { objects } }), undefined);
});

test('an existing surface path is bound to its installed type and complete observed row', async () => {
  const { requestedPathOverlays } = await import('./verified-skills.mjs');
  const v = {
    instruction: 'Fit a westbound belt underneath each silk mat on this row.',
    palette: [{ ...piano, label: 'Silk mat', emoji: '🥌' }, belt],
    items: [
      { id: 's2', emoji: '🥌', x: 2, y: 4 },
      { id: 's1', emoji: '🥌', x: 2, y: 3 },
    ],
    floorCounts: { '🥌': 2 },
  };
  assert.deepEqual(requestedPathOverlays(v), {
    combine: [
      { op: 'combine', id: 's1', emoji: '⬅️' },
      { op: 'combine', id: 's2', emoji: '⬅️' },
    ],
  });
  for (const patch of [
    { floorCounts: { '🥌': 3 } },
    { items: [v.items[0], { ...v.items[1], x: 0 }] },
    { palette: [...v.palette, { ...v.palette[0], emoji: '🌿' }] },
    { instruction: 'Only if the lamp is on. ' + v.instruction },
    { instruction: 'Add a belt under some mats.' },
  ])
    assert.equal(requestedPathOverlays({ ...v, ...patch }), undefined);
});

test('an automatic musical path has one observed entrance, a consistent travel direction, and a clear legal landing', async () => {
  const { observedPianoPath, pianoPathSteps } = await import('./verified-skills.mjs');
  const scene = {
    floor: 0,
    objects: [2, 3, 4].map((x, i) => ({ id: 'p' + i, x, y: 1, emoji: '🎹', conveyorEmoji: '⬅️' })),
    grid: { width: 9, height: 9 },
  };
  const route = observedPianoPath({ scene }, true);
  assert.equal(route.entry, 'p2');
  assert.deepEqual(pianoPathSteps(route.path, { start: 'p2', restMs: 0 }, route.entry), [
    { action: 'use', target: 'p2' },
  ]);
  assert.equal(pianoPathSteps(route.path, { start: 'p0', restMs: 0 }, route.entry), undefined);
  assert.equal(pianoPathSteps(route.path, { start: 'p2', restMs: 500 }, route.entry), undefined);
  assert.deepEqual(route.exit, { x: 1, y: 1 });
  assert.deepEqual(
    route.path.map(i => i.id),
    ['p2', 'p1', 'p0'],
  );
  assert.equal(observedPianoPath({ scene, players: [{ x: 3, y: 1, floor: 0 }] }, true), undefined);
  assert.equal(observedPianoPath({ scene: { ...scene, blocked: [10] } }, true), undefined);
  for (const extra of [
    { x: 1, y: 1, emoji: '🌵' },
    { x: 5, y: 1, emoji: '⬅️' },
  ])
    assert.equal(
      observedPianoPath({ scene: { ...scene, objects: [...scene.objects, extra] } }, true),
      undefined,
    );
  assert.equal(
    observedPianoPath(
      {
        scene: {
          ...scene,
          objects: scene.objects.map((o, i) => ({ ...o, conveyorEmoji: i === 1 ? '⬆️' : '⬅️' })),
        },
      },
      true,
    ),
    undefined,
  );
});

test('exact decoration placement resolves only a single ordinary item with a known floor and anchor', () => {
  const view = {
    floor: 0,
    agentName: 'Vert',
    chatPositions: { speaker: { x: 7, y: 9, floor: 0 } },
    palette: [{ emoji: '🎹', label: 'Piano key' }],
    items: [{ x: 2, y: 5, emoji: '🌻' }],
    floorCounts: { '🌻': 1 },
  };
  const resolve = (instruction, overrides) =>
    singleDecorationPlacement({ ...view, instruction, ...overrides });
  assert.deepEqual(
    resolve(
      'Vert, create my miniature moonlit display using just one rose 🌹 two cells north of me.',
    ),
    { x: 7, y: 7, emoji: '🌹' },
  );
  assert.deepEqual(resolve('Place a rose immediately east of the sunflower.'), {
    x: 3,
    y: 5,
    emoji: '🌹',
  });
  assert.equal(
    resolve('Put a rose one tile east of the sunflower.', { floorCounts: { '🌻': 2 } }),
    undefined,
  );
  assert.equal(resolve('Place a rose three tiles west of me.', { floor: 1 }), undefined);
  for (const instruction of [
    'Build a garden with exactly one tulip 🌷 four tiles west of me.',
    'Make a tiny concert garden with exactly one tulip 🌷 four tiles west of me.',
    'Make a tiny playable display with exactly one rose two cells north of me.',
    'Build my tiny sunrise garden with exactly one tulip 🌷 four tiles west of me and seats for the guests.',
    'Place one piano key 🎹 two cells north of me.',
    'Plant one tulip 🌹 two cells north of me.',
    'If the sun is out, place one rose two cells north of me.',
  ])
    assert.equal(resolve(instruction), undefined, instruction);
});
