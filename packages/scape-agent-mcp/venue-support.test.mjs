import test from 'node:test';
import assert from 'node:assert/strict';
import { venueSupportingAreas, reviewDesign } from './design-review.mjs';
import { furnishDraft } from './design-planner.mjs';
import { projectLayout } from './layout-access.mjs';
const area = { minX: 0, minY: 0, maxX: 12, maxY: 11 };
const base = {
  instruction: 'Build a playground with something I can actually ride.',
  area,
  items: [],
  palette: [
    { emoji: '🔳', walkable: true, conveyorRole: 'surface' },
    { emoji: '➡️', walkable: true, triggers: ['push'] },
    { emoji: '⏩', walkable: true, triggers: ['travel'] },
  ],
  chatPositions: { speaker: { x: 1, y: 1 } },
  occupiedCells: [{ x: 1, y: 1 }],
};
const item = (emoji, x, y) => ({ emoji, x, y });
const ride = { after: { surfaces: ['5,5'], distance: 3 } };
function inspect(items, view = base) {
  const projection = projectLayout(view, [{ op: 'place', items }]);
  return { result: () => venueSupportingAreas(view, projection, ride), projection };
}
test('whole-venue review excludes transport, pervasive paving and scattered unrelated props', () => {
  const cells = new Map();
  for (let y = 2; y <= 8; y++)
    for (let x = 2; x <= 10; x++) cells.set(x + ',' + y, item('🔳', x, y));
  for (const [x, y, e] of [
    [2, 5, '⏩'],
    [6, 5, '➡️'],
    [7, 5, '➡️'],
    [8, 5, '➡️'],
    [9, 5, '➡️'],
    [3, 6, '🍄'],
    [4, 7, '🧨'],
    [7, 7, '🪩'],
    [8, 6, '🪩'],
    [9, 7, '🔥'],
  ])
    cells.set(x + ',' + y, item(e, x, y));
  assert.throws(inspect([...cells.values()]).result, /supporting area/);
  cells.set('2,3', item('🪑', 2, 3));
  cells.set('3,3', item('🧺', 3, 3));
  const { groups, repeatedGround } = inspect([...cells.values()]).result();
  assert.deepEqual(repeatedGround, ['🔳']);
  assert.deepEqual(
    groups[0].props.map(p => p[2]),
    ['🪑', '🧺'],
  );
});
test('ensure the primary feature alone, a revision, or an excluded support request keeps its existing scope', () => {
  const items = [item('➡️', 2, 2)];
  for (const instruction of [
    'Build a ride with music.',
    'Give me a longer ride and keep the rest of the playground.',
    'Build only a playground with a ride.',
    'Build a ride in our park.',
  ]) {
    assert.equal(inspect(items, { ...base, instruction }).result(), undefined);
  }
  assert.throws(
    inspect(items, { ...base, instruction: 'Build a museum with an interactive exhibit.' }).result,
    /supporting area/,
  );
});
test('a pair may frame a usable open area, while an enclosed supporting prop cluster stays inaccessible', () => {
  const items = [item('➡️', 6, 2), item('🪑', 3, 4), item('🪑', 5, 4)];
  assert.equal(inspect(items).result().groups[0].count, 2);
  const walls = [];
  for (let y = 1; y <= 7; y++)
    for (let x = 1; x <= 7; x++)
      if (x === 1 || x === 7 || y === 1 || y === 7) walls.push(item('🧱', x, y));
  assert.throws(
    inspect(items, {
      ...base,
      items: walls,
      chatPositions: { speaker: { x: 0, y: 0 } },
      occupiedCells: [],
    }).result,
    /supporting area/,
  );
});
test('the reviewer must ground a purported activity in an actual supporting group', async () => {
  const { result, projection } = inspect([item('➡️', 6, 6), item('🧺', 3, 3), item('🪑', 4, 3)]);
  const supportingAreas = result();
  const review = (group, supportingRepair = false) =>
    reviewDesign({
      view: base,
      projection,
      ride,
      supportingAreas,
      supportingRepair,
      config: {
        provider: { type: 'openrouter', model: 'mock', baseUrl: 'https://model.invalid' },
        limits: { maxOutputTokens: 512, turnTimeoutMs: 1000 },
      },
      budget: { calls: 0 },
      fetchImpl: async (_, init) => {
        const body = JSON.parse(init.body);
        const input = JSON.parse(body.messages.at(-1).content);
        assert.equal(input.supportingAreas.groups.length, 1);
        assert.equal(Boolean(input.proposed), !supportingRepair);
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'r',
                    function: {
                      name: 'review_design',
                      arguments: JSON.stringify({
                        ready: group !== null,
                        feedback:
                          group === null ? 'Remove the track and build a new coaster loop.' : '',
                        roles: [],
                        supportingArea: { group, use: 'Sit and share a picnic.' },
                      }),
                    },
                  },
                ],
              },
            },
          ],
        });
      },
      signal: new AbortController().signal,
    });
  await assert.rejects(review(2), /supporting area/);
  await assert.rejects(
    review(null),
    error =>
      error.supportingActivity === true &&
      error.message.includes('Keep its boarding point') &&
      !error.message.includes('Remove the track'),
  );
  await review(0);
  assert.deepEqual(await review(0, true), [
    { name: 'visitor', cell: supportingAreas.groups[0].useFrom },
  ]);
});

test('furnishing a measured site repairs a held ride proposal while preserving saved props, staging, landing and route', () => {
  const path = [3, 4, 5, 6].map(x => ({ x, y: 5 }));
  const ride = {
    after: {
      boarding: path[0],
      exit: path.at(-1),
      approach: { x: 2, y: 5 },
      path,
      surfaces: ['3,5', '4,5', '5,5'],
    },
  };
  const view = { ...base, items: [item('🌳', 3, 4)] };
  const operations = [{ op: 'place', items: path.slice(0, 3).map(p => item('➡️', p.x, p.y)) }];
  let sites;
  assert.throws(
    () =>
      venueSupportingAreas(view, projectLayout(view, operations), ride, s => {
        sites = s;
      }),
    /supporting area/,
  );
  assert.ok(sites.length);
  const draft = { operations, supportSites: sites };
  for (const site of sites) {
    const protectedCells = [...path, ride.after.approach, ...view.items, ...view.occupiedCells];
    assert.ok(site.positions.every(c => !protectedCells.some(p => p.x === c.x && p.y === c.y)));
    const args = { site: site.site, purpose: 'Watch and eat', props: ['🪑', '🧺'] };
    const repaired = furnishDraft(draft, args, view.area);
    const projection = projectLayout(view, repaired);
    assert.ok(
      projection.after.reachable(projection.owner, site.stance, {
        avoid: projection.after.movesOnEntry,
      }),
    );
    assert.ok(venueSupportingAreas(view, projection, ride).groups.length);
    assert.deepEqual(repaired[0].items.slice(0, 3), operations[0].items);
    assert.throws(
      () => furnishDraft(draft, { ...args, props: [null, '🪑'] }, view.area),
      /real emoji/,
    );
    assert.throws(
      () => furnishDraft(draft, { ...args, site: 100 }, view.area),
      /current furnishing site/,
    );
  }
});

test('a real edit handler amends a held proposal and submits the ride and independently reviewed activity together', async () => {
  const { ownerWorkHandler } = await import('./world-work.mjs');
  const view = {
    ...base,
    floor: 0,
    job: 'repair-the-venue',
    revision: 7,
    step: 0,
    chat: true,
    experienceReview: true,
    chatPositions: { speaker: { x: 1, y: 1 }, agent: { x: 1, y: 2 } },
    palette: [
      {
        emoji: '➡️',
        type: 'installed.belt',
        version: 1,
        walkable: true,
        conveyorRole: 'belt',
        triggers: ['push'],
      },
    ],
  };
  const submits = [],
    calls = [];
  const reply = (name, args) =>
    Response.json({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            tool_calls: [{ id: 'call', function: { name, arguments: JSON.stringify(args) } }],
          },
        },
      ],
    });
  const handler = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'test', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 5, maxOutputTokens: 512 },
    },
    apiKey: 'test',
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    tools: {
      call: async (name, p) => {
        if (name === 'scape_speak') return {};
        if (p.action === 'inspect') return view;
        submits.push(p);
        return { status: 'complete', revision: 8, detail: 'Saved.' };
      },
    },
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body),
        input = JSON.parse(request.messages.at(-1).content),
        names = request.tools.map(t => t.function.name);
      if (calls.length === 0) {
        calls.push('place');
        return reply('place_layout', {
          x: 4,
          y: 4,
          rows: ['.BBB'],
          legend: { '.': 'empty', B: '➡️' },
          designExperience: true,
        });
      }
      if (calls.length === 1) {
        calls.push('furnish');
        assert.ok(names.includes('amend_design'));
        assert.ok(names.includes('furnish_draft'));
        assert.match(input.feedback, /supporting area/);
        assert.ok(input.furnishingSites.length);
        return reply('furnish_draft', {
          site: input.furnishingSites[0].site,
          purpose: 'Share a picnic',
          props: ['🪑', '🧺'],
        });
      }
      calls.push('review');
      assert.ok(names.includes('review_design'));
      assert.ok(input.supportingAreas.groups.length);
      return reply('review_design', {
        ready: true,
        feedback: '',
        roles: [],
        supportingArea: { group: 0, use: 'Share a picnic while watching the riders.' },
      });
    },
  });
  await handler(true);
  assert.deepEqual(calls, ['place', 'furnish', 'review']);
  assert.equal(submits.length, 1);
  assert.deepEqual(
    submits[0].operations[0].items.map(i => i.emoji),
    ['➡️', '➡️', '➡️', '🪑', '🧺'],
  );
});
