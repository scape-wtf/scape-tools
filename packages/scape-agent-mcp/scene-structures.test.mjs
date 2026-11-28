import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFurnishedStructures,
  furnishedStructureSites,
  structureToolForView,
} from './scene-structures.mjs';
import { projectLayout } from './layout-access.mjs';

const instruction = 'Put a pottery kiosk on the west side and a weaving kiosk on the east.';
const structures = ['west', 'east'].map((side, i) => ({
  side,
  form: 'striped_awning',
  canopy: '🟪',
  trim: '🟨',
  frame: 'timber',
  light: '🏮',
  goods: [i ? '🧶' : '🏺'],
}));
function design(width, height, offset = 0, extra = []) {
  const bounds = {
    minX: offset,
    minY: offset,
    maxX: offset + width - 1,
    maxY: offset + height - 1,
  };
  const entrance = [0, 1, 2].map(n => ({ x: offset + Math.floor(width / 2), y: bounds.maxY - n }));
  const items = [[0, 0], [0, height - 1], [width - 1, 0], [width - 1, height - 1], ...extra].map(
    ([x, y]) => ({ emoji: '🌳', x: offset + x, y: offset + y }),
  );
  const view = { items, step: 0, instruction, area: bounds };
  const sites = furnishedStructureSites(instruction, bounds, view, entrance);
  const args = { structures };
  const result = buildFurnishedStructures(args, sites, view, { bounds, entrance });
  return { view, sites, entrance, bounds, ...result };
}
function silhouettes({ operations }) {
  return operations.map(({ items }) => {
    const minX = Math.min(...items.map(p => p.x)),
      minY = Math.min(...items.map(p => p.y));
    return items.map(p => [p.x - minX, p.y - minY]).sort();
  });
}
test('identically furnished counters adapt their shape to the plot and preserve access to every display slot', () => {
  const wide = design(17, 6),
    deep = design(9, 13);
  assert.notDeepEqual(silhouettes(wide), silhouettes(deep));
  assert.deepEqual(silhouettes(deep), silhouettes(design(9, 13, -25)));
  for (const { view, entrance, operations, displays } of [wide, deep]) {
    const { after } = projectLayout(view, operations);
    const reached = after.flood([entrance[0]]);
    for (const tile of entrance) assert.equal(after.at(tile.x, tile.y), undefined);
    for (const display of displays) {
      assert.equal(display.goods.length, 3);
      for (const good of display.goods) {
        assert.equal(after.at(good.x, good.y).emoji, good.emoji);
        assert.ok(
          [
            [0, 1],
            [1, 0],
            [-1, 0],
            [0, -1],
          ].some(([dx, dy]) => reached.has([good.x + dx, good.y + dy].join(','))),
        );
      }
    }
  }
});
test('agent-drawn shapes keep exact stock slots and can rotate into the surveyed site', () => {
  const { view, entrance, bounds, sites } = design(19, 9);
  const rows = ['HJF..', 'B.HL.', '0.12.'];
  const { operations, displays } = buildFurnishedStructures(
    { structures: structures.map(spec => ({ ...spec, rows })) },
    sites,
    view,
    { bounds, entrance },
  );
  assert.equal(operations[0].items.length, 9);
  assert.equal(displays[1].goods.length, 3);
  for (const invalidRows of [
    ['H.JL', '0.12'],
    ['HJFL', '0112'],
    ['H☀L', '012'],
  ])
    assert.throws(
      () =>
        buildFurnishedStructures(
          { structures: [{ ...structures[0], rows: invalidRows, x: 2, y: 1 }] },
          undefined,
          view,
        ),
      { code: 'invalid_edit' },
    );
  assert.throws(
    () =>
      buildFurnishedStructures(
        { structures: structures.map((s, i) => (i ? s : { ...s, x: bounds.maxX - 4, y: 1 })) },
        sites,
        view,
        { bounds, entrance },
      ),
    { code: 'invalid_edit' },
  );
});
test('legacy unbounded explicit-coordinate calls retain their east-facing mirror', () => {
  const { view } = design(17, 9);
  const build = side =>
    buildFurnishedStructures(
      { structures: [{ ...structures[0], goods: ['🏺', '🧶', '🍏'], side, x: 2, y: 2 }] },
      undefined,
      view,
    ).displays[0];
  assert.deepEqual(
    build('west').goods.map(p => p.emoji),
    ['🏺', '🧶', '🍏'],
  );
  assert.deepEqual(
    build('east').goods.map(p => p.emoji),
    ['🍏', '🧶', '🏺'],
  );
});

test('a surveyed display review uses reachable customer positions and still rejects a missing request', async () => {
  const { view, bounds, entrance, operations, displays } = design(17, 8);
  const projection = projectLayout(view, operations);
  const { reviewDesign } = await import('./design-review.mjs');
  view.instruction +=
    ' Add warm lights. Keep the entrance between the two rocks and its two cells north clear. Keep the existing scenery. Hang a banner over the weaving kiosk.';
  let ready = false;
  const options = {
    view,
    projection,
    surveyedDisplays: { bounds, entrance, displays },
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxOutputTokens: 512 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    fetchImpl: async (_, init) => {
      const data = JSON.parse(JSON.parse(init.body).messages.at(-1).content);
      assert.equal(data.checkedOnFloor.entranceAndRequestedApproachClear, true);
      assert.ok(
        !data.designBrief.includes('warm lights') && !data.designBrief.includes('two rocks'),
      );
      assert.match(data.designBrief, /Hang a banner/);
      assert.equal(data.checkedOnFloor.reachableCounters.length, 2);
      assert.ok(
        data.displays.every(d => d.visibleFurnishings.some(p => p.name === 'red paper lantern')),
      );
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'verdict',
                  function: {
                    name: 'review_design',
                    arguments: JSON.stringify({
                      ready,
                      feedback: ready ? '' : 'Add the requested banner.',
                      roles: [],
                    }),
                  },
                },
              ],
            },
          },
        ],
      });
    },
  };
  await assert.rejects(() => reviewDesign(options), /requested banner/u);
  ready = true;
  const roles = await reviewDesign(options);
  for (const [idx, { cell }] of roles.entries()) {
    assert.ok(displays[idx].goods.some(p => Math.abs(p.x - cell.x) + Math.abs(p.y - cell.y) === 1));
    assert.ok(
      projection.after.flood([entrance[0]], { within: bounds }).has([cell.x, cell.y].join(',')),
    );
  }
});

test('a light tile can be offered and placed only when the signed palette enables it', () => {
  const { view } = design(17, 9);
  const spec = { ...structures[0], x: 2, y: 2, light: '💡' };
  const offered = v =>
    structureToolForView(v, true).inputSchema.properties.structures.items.properties.light.enum;
  assert.ok(!offered(view).includes('💡'));
  assert.throws(() => buildFurnishedStructures({ structures: [spec] }, undefined, view), {
    code: 'invalid_edit',
  });
  const enabled = { ...view, palette: [{ emoji: '💡' }] };
  assert.ok(offered(enabled).includes('💡'));
  assert.ok(
    buildFurnishedStructures({ structures: [spec] }, undefined, enabled).operations[0].items.some(
      i => i.emoji === '💡',
    ),
  );
});
