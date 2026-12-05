import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compileDesignLayout,
  compactDesignInput,
  openEndedDesign,
  designPlannerPrompt,
} from './design-planner.mjs';
import { projectLayout } from './layout-access.mjs';
const view = {
  area: { minX: 0, maxX: 12, minY: 0, maxY: 12 },
  items: [],
  palette: [],
  chatPositions: { speaker: { x: 2, y: 3 } },
};
test('ASCII row cells retain independent configuration and conveyor underlays for repeated glyphs', () => {
  const ops = compileDesignLayout(
    2,
    3,
    ['AB.', 't.A'],
    {
      A: { emoji: '🎹', values: { pitch: 'E' }, conveyorEmoji: '➡️' },
      B: { emoji: '🎹', values: { pitch: 'G' } },
      t: '🌳',
    },
    view,
  );
  assert.deepEqual(ops[0].items, [
    { x: 2, y: 3, emoji: '🎹', values: { pitch: 'E' }, conveyorEmoji: '➡️' },
    { x: 3, y: 3, emoji: '🎹', values: { pitch: 'G' } },
    { x: 2, y: 4, emoji: '🌳' },
    { x: 4, y: 4, emoji: '🎹', values: { pitch: 'E' }, conveyorEmoji: '➡️' },
  ]);
  assert.deepEqual(
    compileDesignLayout(1, 1, ['🎹.🌳'], undefined, view),
    compileDesignLayout(1, 1, ['A.🌳'], { A: '🎹' }, view),
  );
});
test('an invalid legend cannot smuggle invalid coordinates, labels, overwritten cells or another operation', () => {
  for (const [rows, legend] of [
    [['A'], { A: { x: 0, emoji: '🌳' } }],
    [['A'], { A: '🌳🌳' }],
    [['.'], { '.': '🟣' }],
    [['q'], { A: '🌳' }],
    [['A'], { A: { emoji: '🎹', values: [] } }],
  ]) {
    assert.throws(
      () => compileDesignLayout(2, 2, rows, legend, view),
      e => e.code === 'invalid_edit',
    );
  }
  assert.throws(
    () =>
      compileDesignLayout(
        2,
        2,
        ['A'],
        { A: '🌳' },
        { ...view, items: [{ x: 2, y: 2, emoji: '🪑' }] },
      ),
    /overlaps/,
  );
});
test('BUG-589: catalog configuration gets precise legend repair feedback without permissive conversion', () => {
  const configured = {
    emoji: '🎹',
    configuration: { pitch: 'E', range: '4' },
    conveyorEmoji: '⬅️',
  };
  assert.throws(
    () => compileDesignLayout(2, 2, ['K'], { K: configured }, view),
    error => error.code === 'invalid_edit' && /configuration.*values/u.test(error.message),
  );
  const { configuration, ...placement } = configured;
  const corrected = compileDesignLayout(
    2,
    2,
    ['K'],
    { K: { ...placement, values: configuration } },
    view,
  );
  assert.deepEqual(corrected, [
    { op: 'place', items: [{ x: 2, y: 2, ...placement, values: configuration }] },
  ]);
  assert.throws(
    () =>
      compileDesignLayout(2, 2, ['K'], { K: { ...placement, values: configuration, x: 0 } }, view),
    error => error.code === 'invalid_edit',
    'correct nesting does not allow arbitrary placement fields',
  );
});
test('unknown creative subjects can select place review, with original instructions and site preserved', () => {
  for (const brief of ['Build a museum.', 'Design an orrery.', 'Create a botanical observatory.'])
    assert.equal(openEndedDesign(brief), true);
  for (const brief of [
    'Build a piano.',
    'Build a checkerboard.',
    'If the spot is empty, build a gallery.',
  ])
    assert.equal(openEndedDesign(brief, [{ label: 'Piano' }]), false);
  const input = compactDesignInput(view, projectLayout(view, []), {
    subject: 'Give me a longer ride.',
    revisionRequest: true,
    originalRide: {
      boarding: { x: 3, y: 4 },
      approach: { x: 2, y: 4 },
      exit: { x: 7, y: 4 },
      distance: 4,
    },
  });
  assert.equal(input.instruction, 'Give me a longer ride.');
  assert.deepEqual(input.originalRide.boarding, { x: 3, y: 4 });
  assert.equal(input.clearFootprintForNewDesign, undefined);
  assert.ok(
    compactDesignInput(view, projectLayout(view, []), { subject: 'Build an observatory.' })
      .clearFootprintForNewDesign.width >= 5,
  );
  assert.match(designPlannerPrompt, /full editor/);
});

test('the compact editor can hand the entire original request to the full editor without submitting a partial layout', async () => {
  const { ownerWorkHandler } = await import('./world-work.mjs');
  const instruction = 'Build a museum with a winding path and blue sculptures.';
  const inspecting = {
    ...view,
    instruction,
    job: 'unknown-design',
    chat: true,
    experienceReview: true,
    floor: 0,
    revision: 1,
    step: 0,
  };
  const requests = [],
    submits = [];
  const work = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 4, maxOutputTokens: 512 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    tools: {
      call: async (name, args) => {
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect') return inspecting;
        submits.push(args);
        return { status: 'blocked', detail: args.detail };
      },
    },
    fetchImpl: async (_, options) => {
      const payload = JSON.parse(options.body),
        input = JSON.parse(payload.messages.at(-1).content);
      requests.push({ names: payload.tools.map(t => t.function.name), input });
      const choose = requests.length === 1 ? 'use_general_editor' : 'blocked';
      const args = choose === 'blocked' ? { detail: 'Clarify the existing object to change.' } : {};
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                { id: 'call', function: { name: choose, arguments: JSON.stringify(args) } },
              ],
            },
          },
        ],
      });
    },
  });
  await work(true);
  assert.ok(requests[0].names.includes('use_general_editor'));
  assert.ok(!requests[0].names.includes('finish'));
  assert.equal(requests[0].input.instruction, instruction);
  assert.ok(requests[1].names.includes('finish'));
  assert.equal(requests[1].input.view.instruction, instruction);
  assert.ok(submits.every(x => !x.operations));
});

test('amending a rejected draft preserves its other placements and never removes live scene items', async () => {
  const { amendDesign } = await import('./design-planner.mjs');
  const proposed = [
    {
      op: 'place',
      items: [
        { x: 3, y: 2, emoji: '🌳' },
        { x: 3, y: 3, emoji: '🪑' },
      ],
    },
  ];
  const area = { minX: 0, minY: 0, maxX: 8, maxY: 8 };
  assert.deepEqual(
    amendDesign(
      proposed,
      [
        { x: 3, y: 2, emoji: null },
        { x: 4, y: 4, emoji: '🌿' },
      ],
      area,
    ),
    [
      {
        op: 'place',
        items: [
          { x: 3, y: 3, emoji: '🪑' },
          { x: 4, y: 4, emoji: '🌿' },
        ],
      },
    ],
  );
  assert.equal(proposed[0].items.length, 2);
  assert.throws(
    () => amendDesign(proposed, [{ x: 1, y: 2, emoji: null }], area),
    /proposed placement/,
  );
  assert.throws(
    () => amendDesign(proposed, [{ x: 10, y: 2, emoji: '🌳' }], area),
    /inside the inspected/,
  );
});

test('a period legend marker leaves a saved cell untouched and cannot acquire configuration', () => {
  const occupied = { ...view, items: [{ x: 2, y: 2, emoji: '🪑' }] };
  for (const empty of [null, '.', 'empty floor', 'preserve', { emoji: '.' }])
    assert.deepEqual(compileDesignLayout(2, 2, ['.T'], { '.': empty, T: '🌳' }, occupied), [
      { op: 'place', items: [{ x: 3, y: 2, emoji: '🌳' }] },
    ]);
  for (const invalid of ['🌳', { emoji: '.', values: {} }, false])
    assert.throws(
      () => compileDesignLayout(2, 2, ['.T'], { '.': invalid, T: '🌳' }, occupied),
      /period always preserves/,
    );
});

test('literal sprite legends may explain their own glyphs and punctuation aliases resolve without remapping a visible sprite', () => {
  const rows = ['#🌳.'];
  const expected = compileDesignLayout(2, 2, ['🪑🌳.'], undefined, view);
  for (const literal of ['🌳', 'deciduous tree', { emoji: '🌳' }])
    assert.deepEqual(compileDesignLayout(2, 2, rows, { '#': '🪑', '🌳': literal }, view), expected);
  assert.throws(
    () => compileDesignLayout(2, 2, rows, { '#': '🪑', '🌳': '🔥' }, view),
    /always represents itself/,
  );
  assert.throws(
    () => compileDesignLayout(2, 2, rows, { chair: '🪑' }, view),
    /one visible ASCII character/,
  );
});

test('another station repeats only chosen existing materials at a separate site and leaves the original and live participants alone', async () => {
  const { repeatStation, stationSites } = await import('./design-planner.mjs');
  const v = {
      ...view,
      items: [
        { x: 4, y: 4, emoji: '🥁' },
        { x: 4, y: 5, emoji: '🎸' },
        { x: 5, y: 4, emoji: '🪑' },
      ],
      occupiedCells: [{ x: 8, y: 4 }],
    },
    proj = projectLayout(v);
  const design = { bounds: { minX: 4, maxX: 5, minY: 4, maxY: 5 } };
  const station = stationSites(proj, design, v);
  assert.ok(station.sites.length);
  const [site] = station.sites;
  const ops = repeatStation(station, { side: site.side, materials: ['🥁', '🎸'] });
  assert.deepEqual(
    ops[0].items.map(i => i.emoji),
    ['🥁', '🎸'],
  );
  for (const i of ops[0].items)
    assert.ok(v.items.every(o => Math.abs(i.x - o.x) + Math.abs(i.y - o.y) >= 2));
  assert.throws(
    () => repeatStation(station, { side: site.side, materials: ['🚀'] }),
    /actual source glyphs/,
  );
  assert.equal(
    stationSites(
      projectLayout({ ...v, items: [{ x: 4, y: 4, emoji: '🥁', objectId: 'a' }] }),
      design,
      v,
    ),
    undefined,
  );
});

test('a taller design gets a measured site beyond the small starter while preserving reservations, people, scenery and requested bounds', () => {
  const room = {
    ...view,
    area: { minX: 0, minY: 0, maxX: 20, maxY: 20 },
    items: [{ x: 2, y: 3, emoji: '🌳' }],
    reservedCells: [{ x: 18, y: 18 }],
    chatPositions: { speaker: { x: 2, y: 2 } },
  };
  const bounds = { minX: 1, minY: 1, maxX: 19, maxY: 19 },
    entrance = [{ x: 12, y: 2 }];
  const { clearFootprintForNewDesign, largerClearFootprint: s } = compactDesignInput(
    room,
    projectLayout(room),
    { subject: 'Build a station at least eight cells tall.', bounds, entrance },
  );
  assert.equal(clearFootprintForNewDesign.height, 7);
  assert.ok(s.height >= 8 && s.width >= 8);
  assert.ok(s.x >= 1 && s.y >= 1 && s.x + s.width - 1 <= 19 && s.y + s.height - 1 <= 19);
  for (const p of [...room.items, ...room.reservedCells, ...entrance, room.chatPositions.speaker])
    assert.ok(p.x < s.x || p.x >= s.x + s.width || p.y < s.y || p.y >= s.y + s.height);
  assert.match(designPlannerPrompt, /inspect_area with another center/);
});

test('open creative layout planning delegates design scope without requiring a compact venue', () => {
  assert.equal(openEndedDesign('Build some shit chucky', []), true);
  assert.match(
    designPlannerPrompt,
    /An open-ended creative request delegates subject, size and arrangement/u,
  );
  assert.match(
    designPlannerPrompt,
    /A venue and its supporting activities are required only when requested or part of your chosen design/u,
  );
  assert.doesNotMatch(
    designPlannerPrompt,
    /Design the whole place requested|Choose a compact top-down arrangement/u,
  );
  assert.match(designPlannerPrompt, /specific location, shape, counts, materials and exclusions/u);
  assert.match(designPlannerPrompt, /connected, open floor/u);
});
