import test from 'node:test';
import assert from 'node:assert/strict';
import { designIntent, presentationRows } from './design-review.mjs';
import { ownerWorkHandler } from './world-work.mjs';

test('a creative job revises its rejected preview before submitting saved-layout expectations', async () => {
  const view = {
    job: 'sample',
    floor: 0,
    step: 0,
    revision: 7,
    build: null,
    chat: true,
    experienceReview: true,
    instruction: 'Create a place to watch the birds.',
    area: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
    items: [],
    palette: [],
    reservedCells: [],
    chatPositions: { speaker: { x: 2, y: 2 }, agent: { x: 2, y: 1 } },
  };
  const submitted = [],
    proposals = [],
    reviews = [];
  const requestedCenters = [];
  let spoken;
  const reply = (name, args) =>
    Response.json({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            tool_calls: [{ id: 'decision', function: { name, arguments: JSON.stringify(args) } }],
          },
        },
      ],
    });
  const handler = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'test', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 6, maxOutputTokens: 512 },
    },
    apiKey: 'test',
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    tools: {
      call: async (name, params) => {
        if (name === 'scape_speak') {
          spoken = params.text;
          return {};
        }
        if (params.action === 'inspect') {
          if (params.x !== undefined || params.y !== undefined) requestedCenters.push(params);
          return view;
        }
        submitted.push(params);
        return { status: 'complete', revision: 8, detail: 'Placed four objects' };
      },
    },
    fetchImpl: async (_url, options) => {
      const request = JSON.parse(options.body);
      const input = JSON.parse(request.messages.at(-1).content);
      if (request.tools[0].function.name === 'review_design') {
        reviews.push(input);
        return reviews.length === 1
          ? reply('review_design', {
              ready: false,
              feedback: 'Give the observer a discernible place across from the birds.',
              roles: [],
            })
          : reply('review_design', {
              ready: true,
              feedback: '',
              focalFeature: {
                feature: input.focalActivity.features.find(f => f.emoji === '🐦').id,
                stance: input.accessibleStances.find(c => c.x === 4 && c.y === 4).stance,
              },
              roles: [
                {
                  name: 'observer',
                  stance: input.accessibleStances.find(c => c.x === 4 && c.y === 4).stance,
                },
              ],
            });
      }
      proposals.push(input);
      assert.ok(request.tools.some(t => t.function.name === 'place_layout'));
      return reply(
        'place_layout',
        proposals.length === 1
          ? { x: 80, y: 80, rows: ['B'], legend: { B: '🐦' } }
          : proposals.length === 2
            ? { x: 5, y: 3, rows: ['B'], legend: { B: '🐦' } }
            : {
                x: 3,
                y: 3,
                rows: ['..BT', 'C..F'],
                legend: { B: '🐦', T: '🌳', C: '🪑', F: '🌿' },
              },
      );
    },
  });
  await handler(true);
  assert.equal(reviews.length, 2);
  assert.deepEqual(
    requestedCenters,
    [],
    'a guessed layout origin cannot move a new project out of the inspected clearing',
  );
  assert.match(proposals[1].feedback, /clear site starting at/);
  assert.match(proposals[2].feedback, /across from the birds/);
  assert.ok(proposals[2].priorProposal.rows.some(r => r.includes('🐦')));
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].operations[0].items.length, 4);
  assert.ok(submitted[0].layoutChecks.some(c => c.x === 4 && c.y === 4 && c.emoji === null));
  assert.ok(submitted[0].layoutChecks.some(c => c.x === 5 && c.y === 3 && c.emoji === '🐦'));
  assert.equal(spoken, 'Placed four objects');
});

test('ride checking follows the requested activity and preserves incidental references', () => {
  for (const brief of [
    'Build a playground with something I can actually ride.',
    'Give me a longer ride.',
    'Make the ride longer.',
  ])
    assert.equal(designIntent(brief).ride, true, brief);
  for (const brief of [
    'Add a flower beside the ride.',
    'Put down a sign that says “free ride”.',
    'Remove the ride.',
  ])
    assert.equal(designIntent(brief).ride, false, brief);
  assert.deepEqual(presentationRows(['🎭 . 🎭', '🪑']), ['🎭.🎭', '🪑..']);
});

test('a whole social venue defaults to experience review while a literal board, depiction or decoration for an existing club retains its own scope', async () => {
  const { socialVenue } = await import('./design-review.mjs');
  const { openEndedDesign, compactDesignInput } = await import('./design-planner.mjs');
  const { projectLayout } = await import('./layout-access.mjs');
  for (const s of [
    'Set up an outdoor chess club for us.',
    'Build a community workshop.',
    'Create a photography club by the trees.',
    'Make a shared rehearsal room.',
  ]) {
    assert.ok(socialVenue(s), s);
    assert.ok(designIntent(s).review, s);
    const view = {
      area: { minX: 0, maxX: 9, minY: 0, maxY: 8 },
      items: [],
      palette: [],
      instruction: s,
    };
    assert.match(
      compactDesignInput(view, projectLayout(view), { subject: s }).groupActivity,
      /two participants/,
    );
  }
  const scene = { area: { minX: 0, maxX: 9, minY: 0, maxY: 8 }, items: [], palette: [] };
  const chess = compactDesignInput(scene, projectLayout(scene), {
    subject: 'Set up an outdoor chess club for us.',
  });
  assert.ok(chess.ordinaryActivityMaterials.some(m => m.emoji === '♟️'));
  assert.ok(openEndedDesign('Set up an outdoor chess club for us.'));
  for (const s of [
    'Place a board in the club.',
    'Build a board for our chess club.',
    'Make a mural of the club.',
    'Build an outdoor chess board.',
    'Create a club logo.',
  ]) {
    assert.equal(socialVenue(s), undefined, s);
    assert.equal(designIntent(s).review, false, s);
  }
});

test('social venue acceptance grounds its component and furnishing in the actual station and requires room for both participants', async () => {
  const { reviewDesign } = await import('./design-review.mjs');
  const { projectLayout } = await import('./layout-access.mjs');
  const view = {
    instruction: 'Set up an outdoor music club for us.',
    area: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
    items: [{ x: 4, y: 5, emoji: '🥁' }],
    chatPositions: { speaker: { x: 2, y: 2 } },
    palette: [],
  };
  const projection = projectLayout(view, [
    {
      op: 'place',
      items: [
        { x: 4, y: 4, emoji: '🪑' },
        { x: 6, y: 5, emoji: '🪑' },
      ],
    },
  ]);
  const verdict = (overrides = {}) =>
    reviewDesign({
      view,
      projection,
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 1000, maxOutputTokens: 512 },
      },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      fetchImpl: async (_, req) => {
        const body = JSON.parse(req.body),
          input = JSON.parse(body.messages.at(-1).content);
        assert.deepEqual(new Set(input.groupActivity.visibleMaterials), new Set(['🥁', '🪑']));
        const args = {
          ready: true,
          feedback: '',
          equipment: '🥁',
          furnishing: '🪑',
          roles: [
            { name: 'performer', stance: 0 },
            { name: 'companion', stance: 1 },
          ],
          ...overrides,
        };
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: [
                  { id: 'r', function: { name: 'review_design', arguments: JSON.stringify(args) } },
                ],
              },
            },
          ],
        });
      },
    });
  assert.equal((await verdict()).length, 2);
  const pair = await verdict({
    roles: [
      { name: 'performer', stance: 0 },
      { name: 'friend', stance: 0 },
    ],
  });
  assert.notDeepEqual(pair[0].cell, pair[1].cell);
  const { checkLayoutAccess } = await import('./layout-access.mjs');
  assert.equal(checkLayoutAccess(projection, { roles: pair }), undefined);

  await assert.rejects(verdict({ equipment: '🎹' }), /no 🎹/);
  await assert.rejects(verdict({ furnishing: '🥁' }), /recognizable equipment/);
  await assert.rejects(verdict({ roles: [{ name: 'one', stance: 0 }] }), /two distinct reachable/);
});

test('edge positions apply to social activity equipment; enclosed venues and literal floor plans keep their entry requirement', async () => {
  const { peripheralSocialVenue } = await import('./design-review.mjs');
  assert.equal(peripheralSocialVenue('Set up an outdoor chess club for us.'), true);
  for (const s of [
    'Build an enclosed club.',
    'Create a board game room.',
    'Build an outdoor theater for us.',
    'Make rain shelter for our group.',
  ])
    assert.equal(peripheralSocialVenue(s), false, s);
});

test('repeated surface markings and actual adjacent furnishings are distinguished in social-venue evidence', async () => {
  const { surfaceMaterials } = await import('./design-review.mjs');
  const { projectLayout } = await import('./layout-access.mjs');
  const view = { area: { minX: 0, minY: 0, maxX: 10, maxY: 10 }, items: [] },
    items = [];
  for (let x = 2; x < 7; x++)
    for (let y = 2; y < 7; y++) items.push({ x, y, emoji: (x + y) % 2 ? '⬜' : '⬛' });
  items[1].emoji = '♟️';
  items.push({ x: 1, y: 5, emoji: '🪑' }, { x: 7, y: 5, emoji: '🪑' });
  assert.deepEqual(
    [...surfaceMaterials(projectLayout(view, [{ op: 'place', items }]))].sort(),
    ['⬜', '⬛'].sort(),
  );
});
