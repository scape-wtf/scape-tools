import test from 'node:test';
import assert from 'node:assert/strict';
import { designIntent, presentationRows } from './design-review.mjs';
import { ownerWorkHandler } from './world-work.mjs';

test('BUG-588: musical ride review sees configured pitches in measured travel order', async () => {
  const { reviewDesign } = await import('./design-review.mjs');
  const { projectLayout } = await import('./layout-access.mjs');
  const { validateRideExperience } = await import('./ride-experience.mjs');
  const view = {
    instruction: 'Make a rideable instrument playing C4 then E4 then G4 as the belt takes me west.',
    area: { minX: 0, minY: 0, maxX: 8, maxY: 6 },
    position: { x: 6, y: 3 },
    chatPositions: { speaker: { x: 6, y: 2 } },
    items: [],
    palette: [
      {
        emoji: '🎹',
        walkable: true,
        conveyorRole: 'surface',
        configuration: { pitch: 'C', range: '4' },
      },
      {
        emoji: '⬅️',
        walkable: true,
        conveyorRole: 'belt',
        rideMotion: { push: { x: -1, y: 0 }, travel: null },
      },
    ],
  };
  for (const kind of ['instrument', 'retuned', 'venue']) {
    const retune = kind === 'retuned';
    const scopedView =
      kind === 'venue'
        ? {
            ...view,
            instruction:
              'Build a playground with a rideable instrument playing C4 then E4 then G4.',
          }
        : view;
    const operations = [
      {
        op: 'place',
        items: ['G', 'E', 'C'].map((pitch, i) => ({
          emoji: '🎹',
          x: 2 + i,
          y: 3,
          conveyorEmoji: '⬅️',
          values: { pitch, range: '4' },
        })),
      },
    ];
    if (retune) operations.push({ op: 'configure', id: '3,3,🎹', values: { pitch: 'F' } });
    const projection = projectLayout(scopedView, operations);
    const ride = validateRideExperience(scopedView, operations);
    assert.deepEqual(ride.after.path.slice(0, 3), [
      { x: 4, y: 3 },
      { x: 3, y: 3 },
      { x: 2, y: 3 },
    ]);
    // A claimed score cannot replace the operation-projected configuration.
    ride.after.pianoNotes = [{ x: 3, y: 3, note: 'E4' }];
    let reviewedNotes, reviewScope;
    const review = reviewDesign({
      view: scopedView,
      projection,
      ride,
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 1000, maxOutputTokens: 512 },
      },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        const input = JSON.parse(body.messages.at(-1).content);
        reviewedNotes = input.ride.pianoNotes?.map(p => p.note);
        reviewScope = input.reviewScope;
        const ready =
          reviewScope === 'requested_attraction' && reviewedNotes?.join(',') === 'C4,E4,G4';
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'review',
                    function: {
                      name: 'review_design',
                      arguments: JSON.stringify({
                        ready,
                        roles: [],
                        feedback: ready
                          ? ''
                          : retune
                            ? 'The middle key must play E4.'
                            : 'A whole venue needs supporting areas.',
                      }),
                    },
                  },
                ],
              },
            },
          ],
        });
      },
    });
    if (retune) await assert.rejects(review, /middle key must play E4/);
    else if (kind === 'venue') await assert.rejects(review, /whole venue needs supporting areas/);
    else await review;
    assert.deepEqual(reviewedNotes, ['C4', retune ? 'F4' : 'E4', 'G4']);
    assert.equal(reviewScope, kind === 'venue' ? 'full_layout' : 'requested_attraction');
  }
});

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

async function musicClubFixture() {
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
  return { view, projection };
}

test('direct design reviews select the review role while retaining transport, credentials and provider tool policy', async () => {
  const { reviewDesign } = await import('./design-review.mjs');
  const fixture = await musicClubFixture();
  for (const [type, model, reviewModel, malformed, maxReviewOutputTokens] of [
    ['anthropic', 'base-model', 'review-model', false],
    ['anthropic', 'base-model', 'review-model', false, 4096],
    ['openrouter', 'base-model', 'anthropic/claude-sonnet-5.5', false, 4096],
    ['anthropic', 'base-model', undefined, false],
    ['openrouter', 'base-model', 'openai/gpt-oss-20b', false],
    ['openrouter', 'openai/gpt-oss-20b', 'other/reviewer', false],
    ['openrouter', 'openai/gpt-oss-20b', undefined, false],
    ['openrouter', 'base-model', 'openai/gpt-oss-20b', true],
    ['openrouter', 'base-model', 'anthropic/claude-sonnet-5.5', false],
    ['openrouter', 'anthropic/claude-sonnet-5.5', undefined, false],
    ['openrouter', 'anthropic/claude-sonnet-5.5', 'other/reviewer', false],
  ]) {
    const selected = reviewModel ?? model;
    const config = {
      provider: { type, model, baseUrl: 'https://model.invalid' },
      ...(reviewModel ? { models: { planning: 'unused-planner', review: reviewModel } } : {}),
      limits: {
        turnTimeoutMs: 1000,
        maxOutputTokens: 512,
        maxModelCalls: 10,
        ...(maxReviewOutputTokens === undefined ? {} : { maxReviewOutputTokens }),
      },
    };
    const original = structuredClone(config),
      events = [],
      budget = { calls: 7 };
    let requests = 0;
    const review = reviewDesign({
      ...fixture,
      config,
      budget,
      apiKey: 'UNCHANGED_FIXTURE_KEY',
      signal: new AbortController().signal,
      onDiagnostic: (event, fields) => events.push({ event, ...fields }),
      fetchImpl: async (url, init) => {
        requests++;
        const body = JSON.parse(init.body);
        assert.equal(body.model, selected);
        assert.equal(body.max_tokens, maxReviewOutputTokens ?? 512);
        assert.ok(!init.body.includes('UNCHANGED_FIXTURE_KEY'));
        const verdict = {
          ready: true,
          feedback: '',
          equipment: '🥁',
          furnishing: '🪑',
          roles: [
            { name: 'performer', stance: 0 },
            { name: 'companion', stance: 1 },
          ],
        };
        if (type === 'anthropic') {
          assert.equal(url, 'https://model.invalid/messages');
          assert.equal(init.headers['x-api-key'], 'UNCHANGED_FIXTURE_KEY');
          assert.equal(init.headers['anthropic-version'], '2023-06-01');
          assert.equal(init.headers.Authorization, undefined);
          assert.deepEqual(body.tool_choice, { type: 'auto', disable_parallel_tool_use: true });
          assert.equal(body.tools[0].name, 'review_design');
          return Response.json({
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'r', name: 'review_design', input: verdict }],
            usage: { input_tokens: 20, output_tokens: 7 },
          });
        }
        assert.equal(url, 'https://model.invalid/chat/completions');
        assert.equal(init.headers.Authorization, 'Bearer UNCHANGED_FIXTURE_KEY');
        assert.equal(init.headers['x-api-key'], undefined);
        assert.equal(body.tools[0].function.name, 'review_design');
        assert.equal(body.parallel_tool_calls, false);
        assert.equal(body.tool_choice, selected === 'openai/gpt-oss-20b' ? 'required' : undefined);
        assert.deepEqual(
          body.reasoning,
          ['openai/gpt-oss-20b', 'anthropic/claude-sonnet-5.5'].includes(selected)
            ? { effort: 'low' }
            : undefined,
        );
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
                      arguments: malformed ? '{' : JSON.stringify(verdict),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 7, cost: 0.01 },
        });
      },
    });
    if (malformed) await assert.rejects(review, SyntaxError);
    else assert.equal((await review).length, 2);
    assert.equal(requests, 1);
    assert.equal(budget.calls, 8);
    assert.deepEqual(config, original);
    assert.deepEqual(
      events.map(e => e.phase),
      ['start', 'complete'],
    );
    for (const event of events) {
      assert.equal(event.event, 'world_work_design_review');
      assert.equal(event.request, 8);
      assert.equal(event.modelRole, 'review');
      assert.equal(event.model, selected);
      assert.equal(event.provider, type);
    }
    assert.deepEqual(events[1].usage, {
      inputTokens: 20,
      outputTokens: 7,
      ...(type === 'anthropic'
        ? { inputTokenScope: 'uncached' }
        : { inputTokenScope: 'total', costUsd: 0.01 }),
    });
  }
});

test('social venue acceptance grounds its component and furnishing in the actual station and requires room for both participants', async () => {
  const { reviewDesign } = await import('./design-review.mjs');
  const { view, projection } = await musicClubFixture();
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

const musicalReviewReply = (name, args) =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          tool_calls: [{ id: 'fixture', function: { name, arguments: JSON.stringify(args) } }],
        },
      },
    ],
  });

for (const truncateFirst of [false, true])
  test(`BUG635: ${truncateFirst ? 'output-limited' : 'initial'} configured instrument retains complete motion and tuning evidence`, async () => {
    const instruction = 'Build out a piano on a conveyor that plays a long song from Bach';
    const notes = [
      'C4',
      'E4',
      'G4',
      'C5',
      'B4',
      'G4',
      'A4',
      'F4',
      'D4',
      'E4',
      'G4',
      'C4',
      'G4',
      'B4',
      'D5',
      'G5',
      'F5',
      'D5',
      'E5',
      'C5',
      'A4',
      'B4',
      'D5',
      'G4',
    ];
    const items = notes.map((note, index) => ({
      x: index < 12 ? 3 + index : 26 - index,
      y: index < 12 ? 3 : 4,
      emoji: '🎹',
      conveyorEmoji: index === 11 ? '⬇️' : index < 12 ? '➡️' : '⬅️',
      values: { pitch: note.slice(0, -1), range: note.at(-1) },
    }));
    const view = {
      job: 'configured-motion',
      floor: 0,
      step: 0,
      revision: 7,
      build: null,
      chat: true,
      experienceReview: true,
      instruction,
      area: { minX: 0, minY: 0, maxX: 20, maxY: 10 },
      items: [],
      reservedCells: [],
      chatPositions: { speaker: { x: 1, y: 2 }, agent: { x: 1, y: 1 } },
      palette: [
        {
          emoji: '🎹',
          type: 'scape.piano',
          label: 'Piano',
          walkable: true,
          conveyorRole: 'surface',
          configuration: { pitch: 'C', range: '4' },
        },
        ...[
          ['➡️', 1, 0],
          ['⬇️', 0, 1],
          ['⬅️', -1, 0],
        ].map(([emoji, x, y]) => ({
          emoji,
          walkable: true,
          conveyorRole: 'belt',
          rideMotion: { push: { x, y }, travel: null },
        })),
      ],
    };
    const reviews = [],
      submissions = [],
      proposals = [];
    const handler = ownerWorkHandler({
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 1000, maxModelCalls: 10, maxOutputTokens: 2048 },
      },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      log() {},
      tools: {
        call: async (name, params) => {
          if (name === 'scape_speak') return {};
          if (params.action === 'inspect') return view;
          submissions.push(params);
          return {
            status: params.status === 'blocked' ? 'blocked' : 'complete',
            revision: 8,
            detail: 'Saved configured keys',
          };
        },
      },
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(init.body),
          input = JSON.parse(request.messages.at(-1).content);
        if (request.tools[0].function.name === 'review_design') {
          reviews.push(input);
          const ready =
            input.reviewScope === 'requested_attraction' &&
            input.ride?.pianoNotes?.map(key => key.note).join(',') === notes.join(',');
          return musicalReviewReply('review_design', {
            ready,
            feedback: ready
              ? ''
              : 'Supply the measured route and configured pitches for the instrument.',
            roles: [],
          });
        }
        proposals.push({ input, outputLimit: request.max_tokens });
        assert.match(request.messages[0].content, /Preserve explicit length, extent and sequence/);
        if (truncateFirst && proposals.length === 1)
          return Response.json({
            choices: [
              {
                finish_reason: 'length',
                message: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      id: 'partial',
                      function: { name: 'place_gizmos', arguments: '{\"items\":[' },
                    },
                  ],
                },
              },
            ],
          });
        if (truncateFirst) {
          const symbols = 'ABCDEFGHIJKLMNOPQRSTUVWX';
          const legend = Object.fromEntries(
            items.map(({ x, y, ...item }, index) => [symbols[index], item]),
          );
          return musicalReviewReply('place_layout', {
            x: 3,
            y: 3,
            rows: [symbols.slice(0, 12), [...symbols.slice(12)].reverse().join('')],
            legend,
            more: false,
            afterBuild: null,
            designExperience: true,
          });
        }
        return musicalReviewReply('place_gizmos', {
          items,
          more: false,
          afterBuild: null,
          designExperience: true,
        });
      },
    });
    await handler(true);
    if (truncateFirst) {
      assert.match(proposals[1].input.feedback, /output limit/i);
      assert.match(proposals[1].input.feedback, /legend/i);
      assert.match(proposals[1].input.feedback, /configuration|configured/i);
      assert.ok(proposals.every(proposal => proposal.outputLimit === 2048));
    }
    assert.ok(reviews.length, 'the proposed instrument still receives model review');
    assert.equal(reviews[0].reviewScope, 'requested_attraction');
    assert.deepEqual(
      reviews[0].ride?.pianoNotes?.map(key => key.note),
      notes,
    );
    assert.equal(reviews[0].ride?.after, 24);
    assert.equal(submissions.length, 1);
    assert.equal(
      submissions[0].status,
      undefined,
      'reviewed proposal commits instead of a false blocker',
    );
    assert.equal(submissions[0].operations.flatMap(op => op.items ?? []).length, 24);
    const byCell = submitted =>
      Object.fromEntries(submitted.map(({ x, y, ...settings }) => [`${x},${y}`, settings]));
    assert.deepEqual(
      byCell(submissions[0].operations.flatMap(op => op.items ?? [])),
      byCell(items),
    );
  });

test('BUG635: config-only and mixed revisions retain actual settings without certifying incidental motion', async () => {
  const { reviewDesign } = await import('./design-review.mjs');
  const { projectLayout } = await import('./layout-access.mjs');
  const { proposedMotionEvidence } = await import('./ride-experience.mjs');
  for (const kind of ['plain', 'mixed', 'partial']) {
    const view = {
      instruction:
        kind === 'partial'
          ? 'Install this unfinished mechanism only; do not create a playable attraction.'
          : 'Retune the existing key and add the requested flower. Preserve other scenery.',
      area: { minX: 0, minY: 0, maxX: 8, maxY: 8 },
      chatPositions: { speaker: { x: 0, y: 0 } },
      items: [
        { id: '2,2,🎹', x: 2, y: 2, emoji: '🎹', configuration: { pitch: 'E', range: '4' } },
        { id: '6,6,➡️', x: 6, y: 6, emoji: '➡️' },
      ],
      palette: [
        { emoji: '🎹', walkable: true, configuration: { pitch: 'C', range: '4' } },
        { emoji: '➡️', walkable: true, conveyorRole: 'belt' },
        { emoji: '🪭', walkable: true, triggers: ['push'] },
      ],
    };
    const operations =
      kind === 'partial'
        ? [{ op: 'place', items: [{ x: 2, y: 3, emoji: '🪭' }] }]
        : [
            { op: 'configure', id: '2,2,🎹', values: { pitch: 'F' } },
            ...(kind === 'mixed' ? [{ op: 'place', items: [{ x: 4, y: 4, emoji: '🌷' }] }] : []),
          ];
    const projection = projectLayout(view, operations);
    const motionEvidence = proposedMotionEvidence(view, operations);
    let input, prompt;
    await assert.rejects(
      reviewDesign({
        view,
        projection,
        motionEvidence,
        ride: motionEvidence?.ride,
        config: {
          provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
          limits: { turnTimeoutMs: 1000, maxOutputTokens: 512 },
        },
        budget: { calls: 0 },
        signal: new AbortController().signal,
        fetchImpl: async (_, init) => {
          const body = JSON.parse(init.body);
          input = JSON.parse(body.messages.at(-1).content);
          prompt = body.messages[0].content;
          return musicalReviewReply('review_design', {
            ready: false,
            roles: [],
            feedback: 'An explicit requested feature still needs correction.',
          });
        },
      }),
      /explicit requested feature/,
    );
    assert.equal(input.reviewScope, 'full_layout');
    assert.equal(input.ride, undefined);
    assert.equal(input.instruction, view.instruction);
    assert.match(prompt, /not additional owner requirements/);
    if (kind === 'partial') {
      assert.equal(input.motionEvidence.status, 'unverified');
    } else {
      assert.equal(input.motionEvidence, undefined);
      assert.deepEqual(input.configuredItems, [
        {
          x: 2,
          y: 2,
          before: { emoji: '🎹', values: { pitch: 'E', range: '4' } },
          proposed: { emoji: '🎹', values: { pitch: 'F', range: '4' } },
        },
      ]);
    }
  }
});

test('BUG635: output recovery preserves a mixed existing-item edit instead of forcing placement-only', async () => {
  const submitted = [],
    requests = [];
  const operations = [
    { op: 'place', items: [{ x: 3, y: 3, emoji: '🌷' }] },
    { op: 'move', ids: ['4,2,🟦'], dx: -1, dy: 0 },
  ];
  const view = {
    job: 'mixed-output-recovery',
    floor: 0,
    step: 0,
    revision: 1,
    build: null,
    instruction: 'Add a tulip and shift the blue square one tile west.',
    area: { minX: 0, minY: 0, maxX: 8, maxY: 8 },
    chat: true,
    experienceReview: true,
    palette: [],
    reservedCells: [],
    floorCounts: { '🟦': 1 },
    items: [{ id: '4,2,🟦', emoji: '🟦', x: 4, y: 2 }],
  };
  const handler = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 10, maxOutputTokens: 2048 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    tools: {
      call: async (name, args) => {
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect') return view;
        submitted.push(args);
        return { status: 'complete', revision: 2 };
      },
    },
    fetchImpl: async (_, init) => {
      const body = JSON.parse(init.body);
      requests.push(JSON.parse(body.messages.at(-1).content));
      if (requests.length === 1)
        return Response.json({
          choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '' } }],
        });
      return musicalReviewReply('finish', {
        operations: JSON.stringify(operations),
        more: false,
        afterBuild: null,
      });
    },
  });
  await handler(true);
  assert.equal(requests.length, 2);
  assert.match(requests[1].feedback, /output limit/);
  assert.match(requests[1].feedback, /mixed existing-item edits/);
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0].operations, operations);
});

test('open creative design review preserves chosen scope without inventing a venue', async () => {
  const { reviewDesign } = await import('./design-review.mjs');
  const { projectLayout } = await import('./layout-access.mjs');
  // This verifies the transported rubric and verdict enforcement, not live
  // model judgement. The layout is a fixture, not a required creative theme.
  for (const outcome of ['coherent', 'missing_requirement', 'invalid_position']) {
    const instruction =
      outcome === 'missing_requirement'
        ? 'Build a flower design with a fountain, Chucky.'
        : 'Build some shit chucky';
    const view = {
      instruction,
      area: { minX: 0, minY: 0, maxX: 8, maxY: 8 },
      items: [],
      palette: [],
    };
    const projection = projectLayout(view, [
      {
        op: 'place',
        items: [
          { emoji: '🌷', x: 3, y: 3 },
          { emoji: '🌷', x: 5, y: 3 },
        ],
      },
    ]);
    let reviewedPrompt, reviewedInput;
    const review = reviewDesign({
      view,
      projection,
      config: {
        name: 'Chucky',
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 1000, maxOutputTokens: 512 },
      },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        const prompt = body.messages[0].content;
        const input = JSON.parse(body.messages.at(-1).content);
        reviewedPrompt = prompt;
        reviewedInput = input;
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'review',
                    function: {
                      name: 'review_design',
                      arguments: JSON.stringify({
                        ready: outcome !== 'missing_requirement',
                        feedback: 'The requested fountain is missing.',
                        roles: [
                          {
                            name: 'viewer',
                            stance:
                              outcome === 'invalid_position'
                                ? 999999
                                : input.accessibleStances[0].stance,
                          },
                        ],
                      }),
                    },
                  },
                ],
              },
            },
          ],
        });
      },
    });
    if (outcome === 'missing_requirement')
      await assert.rejects(review, /requested fountain is missing/u);
    else if (outcome === 'invalid_position')
      await assert.rejects(review, /distinct accessible positions/u);
    else assert.equal((await review)[0].name, 'viewer');
    assert.equal(reviewedInput.instruction, instruction);
    assert.equal(reviewedInput.requestInterpretation.originalText, instruction);
    assert.match(
      reviewedPrompt,
      /A venue is required only when the owner requests one or the chosen proposal establishes that purpose/u,
    );
    assert.match(reviewedPrompt, /Evaluate the chosen design for coherent composition/u);
    assert.match(
      reviewedPrompt,
      /Do not prescribe a theme, size, stage, audience, platform, seating or supporting activity/u,
    );
    assert.doesNotMatch(
      reviewedPrompt,
      /for example someone on stage facing an accessible audience/u,
    );
    assert.deepEqual(reviewedInput.changed, [
      [3, 3],
      [5, 3],
    ]);
  }
});
