import assert from 'node:assert/strict';
import test from 'node:test';
import { ownerWorkHandler } from './world-work.mjs';

test('mixed edits distinguish new emoji scenery from existing targets before accepting a missing-item blocker', async () => {
  for (const present of [true, false]) {
    const move = { op: 'move', ids: ['4,2,🟦'], dx: -1, dy: 0 };
    const place = { op: 'place', items: [{ emoji: '🌷', x: 1, y: 1 }] };
    const message =
      'Only if both parts are possible: add a tulip and shift the blue square one tile west. Otherwise leave everything as it is.';
    const requests = [],
      submissions = [];
    const work = ownerWorkHandler({
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 1000, maxModelCalls: 5, maxOutputTokens: 512 },
      },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      log() {},
      tools: {
        call: async (name, args) => {
          if (name === 'scape_speak') return {};
          if (args.action === 'inspect')
            return {
              job: 'mixed',
              chat: true,
              step: 0,
              revision: 1,
              instruction: message,
              palette: [],
              reservedCells: [{ x: 0, y: 0, reason: 'entrance' }],
              floorCounts: present ? { '🟦': 1 } : {},
              items: present ? [{ id: '4,2,🟦', emoji: '🟦', x: 4, y: 2 }] : [],
            };
          submissions.push(args);
          return { status: args.status ?? 'complete', detail: args.detail };
        },
      },
      fetchImpl: async (_, init) => {
        const body = JSON.parse(init.body),
          input = JSON.parse(body.messages.at(-1).content);
        requests.push(input);
        const proposed = [
          ['blocked', { detail: 'A tulip is not present on the floor, so it cannot be placed.' }],
          ...(present
            ? [
                ['place_gizmos', { items: place.items, more: true }],
                ['finish', { operations: [place, { op: 'remove', ids: move.ids }], more: false }],
                [
                  'finish',
                  {
                    operations: [{ op: 'place', items: [{ emoji: '🌷', x: 0, y: 0 }] }, move],
                    more: false,
                  },
                ],
                ['finish', { operations: [place, move], more: false }],
              ]
            : [['blocked', { detail: 'I cannot find the blue square to move.' }]]),
        ];
        const [name, args] = proposed[requests.length - 1];
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: [{ id: 'a', function: { name, arguments: JSON.stringify(args) } }],
              },
            },
          ],
        });
      },
    });
    await work(true);
    assert.equal(requests.length, present ? 5 : 2);
    assert.deepEqual(requests[0].requestedEdits, {
      create: ['add a tulip'],
      existing: ['shift the blue square one tile west'],
    });
    assert.match(requests[1].feedback, /existing copy/i);
    assert.deepEqual(requests[0].newMaterials, [
      { phrase: 'add a tulip', emoji: '🌷', label: 'tulip', kind: 'ordinary' },
    ]);
    if (present) {
      assert.equal(requests[0].existingNames['🟦'], 'large blue square');
      assert.match(requests[2].feedback, /complete finish group/i);
      assert.match(requests[3].feedback, /complete finish group/i);
      assert.match(requests[4].feedback, /entrance at 0,0/i);
    }
    assert.equal(submissions.length, 1);
    if (present) assert.deepEqual(submissions[0].operations, [place, move]);
    else {
      assert.equal(submissions[0].status, 'blocked');
      assert.match(submissions[0].detail, /blue square/);
      assert.equal(submissions[0].operations, undefined);
    }
  }
});

test('normal placement planning refreshes anonymous occupied cells before each submission', async () => {
  const view = {
    job: 'current',
    step: 0,
    revision: 4,
    floor: 0,
    chat: true,
    instruction: 'Place a pressure pad on bare ground beside the lamp.',
    chatPositions: { speaker: { x: 1, y: 1, floor: 0 } },
    position: { x: 3, y: 1, floor: 0 },
    area: { minX: 0, minY: 0, maxX: 6, maxY: 6 },
    items: [{ id: '3,2,🏮', emoji: '🏮', x: 3, y: 2 }],
  };
  const owner = { id: 'private-owner', x: 2, y: 1, floor: 0 },
    peer = { id: 'private-peer', x: 4, y: 1, floor: 0 };
  let observation = {
    status: 'connected',
    self: view.position,
    players: [owner],
    roster: [owner, peer, { x: 0, y: 0, floor: 1 }, { x: 20, y: 20, floor: 0 }],
  };
  const requests = [],
    submits = [];
  const work = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 2, maxOutputTokens: 512 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    getObservation: () => observation,
    tools: {
      call: async (name, args) => {
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect') return view;
        submits.push(args);
        return { status: 'complete' };
      },
    },
    fetchImpl: async (_, init) => {
      requests.push(JSON.parse(JSON.parse(init.body).messages.at(-1).content));
      const first = requests.length === 1;
      if (first) observation = { ...observation, roster: [owner, { ...peer, x: 2, y: 2 }] };
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: '1',
                  function: {
                    name: 'place_gizmos',
                    arguments: JSON.stringify({
                      items: [{ x: first ? 2 : 4, y: first ? 2 : 1, emoji: '🔘' }],
                      more: false,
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
  await work(true);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].view.occupiedCells, [
    { x: 3, y: 1 },
    { x: 2, y: 1 },
    { x: 4, y: 1 },
  ]);
  assert.deepEqual(requests[1].view.occupiedCells, [
    { x: 3, y: 1 },
    { x: 2, y: 1 },
    { x: 2, y: 2 },
  ]);
  for (const { view: v } of requests) {
    assert.ok(v.nearbyClearCells.length);
    assert.ok(
      v.nearbyClearCells.every(
        cell => ![...v.occupiedCells, ...v.items].some(p => p.x === cell.x && p.y === cell.y),
      ),
    );
    assert.doesNotMatch(JSON.stringify(v.occupiedCells), /private|floor|id/);
  }
  assert.match(requests[1].feedback, /2,2/);
  assert.equal(submits.length, 1);
  assert.deepEqual(submits[0].operations, [{ op: 'place', items: [{ x: 4, y: 1, emoji: '🔘' }] }]);
});

test('a multi-call planner response cannot commit the first part of an owner assignment', async () => {
  const plant = { emoji: '🌻', x: 2, y: 3 };
  const move = { op: 'move', ids: ['4,3,🌲'], dx: 1, dy: 0 };
  const place = { op: 'place', items: [plant] };
  const batch = ['finish', { operations: [place, move], more: false }];
  for (const mode of ['repair', 'blocked', 'repeated', 'single call']) {
    const feedback = [],
      centers = [],
      submissions = [];
    const responseCalls =
      mode === 'blocked'
        ? [
            ['finish', { operations: [move], more: false }],
            ['blocked', { detail: 'The flower is unavailable.' }],
          ]
        : [
            ['place_gizmos', { items: [plant], more: false }],
            ['finish', { operations: [move], more: false }],
          ];
    const work = ownerWorkHandler({
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { maxModelCalls: 3, maxOutputTokens: 512, turnTimeoutMs: 1000 },
      },
      signal: new AbortController().signal,
      budget: { calls: 0 },
      log() {},
      tools: {
        call: async (name, args) => {
          if (name === 'scape_speak') return {};
          if (args.action === 'inspect')
            return {
              job: 'garden',
              step: 0,
              revision: 7,
              chat: true,
              area: { minX: (args.x ?? 50) - 10, maxX: (args.x ?? 50) + 10, minY: 0, maxY: 20 },
              instruction:
                'Place one sunflower, and move the existing pine one cell east. Leave the rose alone.',
              items: [
                { id: '4,3,🌲', emoji: '🌲', x: 4, y: 3 },
                { id: '3,3,🌹', emoji: '🌹', x: 3, y: 3 },
              ],
            };
          submissions.push(args);
          return { status: args.status ?? 'complete', detail: args.detail };
        },
      },
      fetchImpl: async (_, init) => {
        const request = JSON.parse(init.body);
        const turn = JSON.parse(request.messages.at(-1).content);
        feedback.push(turn.feedback);
        centers.push(turn.view.area.minX + 10);
        const plans = {
          repair: [[['inspect_area', { x: 4, y: 3 }]], responseCalls, [batch]],
          blocked: [responseCalls, [['blocked', { detail: 'The flower is unavailable.' }]]],
          repeated: [responseCalls, responseCalls, responseCalls],
          'single call': [[batch]],
        };
        const calls = plans[mode][feedback.length - 1];
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: calls.map(([name, args], i) => ({
                  id: 'call-' + i,
                  function: { name, arguments: JSON.stringify(args) },
                })),
              },
            },
          ],
        });
      },
    });
    await work(true);
    assert.equal(submissions.length, 1, mode);
    if (mode === 'repair' || mode === 'single call') {
      assert.deepEqual(submissions[0].operations, [place, move], mode);
      assert.equal(submissions[0].more, false, mode);
    } else {
      assert.equal(submissions[0].status, 'blocked', mode);
      assert.equal(submissions[0].operations, undefined, mode);
    }
    if (mode === 'single call') assert.equal(feedback.length, 1);
    else assert.match(feedback.at(-1), /one tool call/i, mode);
    if (mode === 'repair') assert.deepEqual(centers, [50, 4, 4]);
  }
});

test('only a server-reported assignment invokes the isolated planner, retries reload the committed scene', async () => {
  const calls = [],
    requests = [];
  let revision = 9;
  const work = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'test', baseUrl: 'https://example.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 4, maxOutputTokens: 512 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log: () => {},
    tools: {
      call: async (name, args) => {
        assert.equal(name, 'scape_world_work');
        calls.push(args);
        if (args.action === 'inspect')
          return { job: 'owner-job', instruction: 'Move the garden', revision, step: 0 };
        if (revision++ === 9) throw Object.assign(Error('Changed'), { code: 'stale_scene' });
        return { status: 'complete' };
      },
    },
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      assert.deepEqual(
        body.tools.map(t => t.function.name),
        [
          'place_gizmos',
          'finish',
          'blocked',
          'search_images',
          'inspect_image',
          'place_layout',
          'place_image',
          'find_objects',
          'inspect_area',
        ],
      );
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: '1',
                  function: {
                    name: 'finish',
                    arguments: JSON.stringify({
                      operations:
                        requests.length === 1
                          ? JSON.stringify([{ op: 'move', ids: ['2,3,🌷'], dx: 1, dy: 0 }])
                          : [{ op: 'move', ids: ['2,3,🌷'], dx: 1, dy: 0 }],
                      more: false,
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
  await work(false);
  assert.equal(requests.length, 0);
  await work(true);
  assert.equal(requests.length, 2);
  assert.deepEqual(
    calls.filter(c => c.action === 'submit').map(c => [c.job, c.revision]),
    [
      ['owner-job', 9],
      ['owner-job', 10],
    ],
  );
});

test('an owner chat build searches, inspects real pixels and submits batched scene placements', async () => {
  const { default: sharp } = await import('sharp');
  const image = await sharp({
    create: { width: 20, height: 10, channels: 4, background: '#dc3437' },
  })
    .png()
    .toBuffer();
  const view = {
    job: 'art',
    chat: true,
    instruction: 'Find a red flag image and make a mosaic',
    step: 0,
    revision: 7,
    area: { minX: 0, maxX: 20, minY: 0, maxY: 20 },
    items: [],
  };
  const choices = [
    ['blocked', { detail: 'May I look for a reference?' }],
    ['search_images', { query: 'red flag' }],
    ['inspect_image', { id: 1, size: 20, purpose: 'mosaic' }],
    ['finish', { operations: JSON.stringify([{ op: 'place_image', x: 1, y: 2 }]), more: false }],
  ];
  const calls = [],
    requests = [];
  const work = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'text', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 4, maxOutputTokens: 512 },
    },
    signal: new AbortController().signal,
    budget: { calls: 0 },
    log: () => {},
    braveKey: '',
    tools: {
      call: async (name, args) => {
        calls.push({ name, args });
        return args.action === 'inspect'
          ? args.x === undefined
            ? { ...view, area: { minX: -10, minY: -10, maxX: 10, maxY: 10 } }
            : view
          : { status: 'complete', detail: 'Placed 200 objects' };
      },
    },
    referenceFetch: async (url, options) => {
      requests.push(new URL(url));
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, undefined);
      if (requests.length === 2) return new Response(image);
      return Response.json({
        query: {
          pages: [
            {
              index: 1,
              title: 'File:Flag.png',
              imageinfo: [
                {
                  descriptionurl: 'https://commons.wikimedia.org/wiki/File:Flag.png',
                  thumburl: 'https://thumb.wikimedia.org/flag.png',
                },
              ],
            },
          ],
        },
      });
    },
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      const [name, args] = choices.shift();
      if (name === 'search_images') {
        assert.deepEqual(body.tools.map(t => t.function.name).sort(), ['blocked', 'search_images']);
        assert.match(
          JSON.parse(body.messages.at(-1).content).feedback,
          /already requested the search/,
        );
      }
      if (name === 'inspect_image')
        assert.deepEqual(body.tools.map(t => t.function.name).sort(), [
          'blocked',
          'inspect_image',
          'search_images',
        ]);
      if (name === 'finish') {
        const evidence = JSON.parse(body.messages.at(-1).content).references.selected;
        assert.deepEqual(evidence.rows, Array(10).fill('R'.repeat(20)));
      }
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [{ id: '1', function: { name, arguments: JSON.stringify(args) } }],
            },
          },
        ],
      });
    },
  });
  await work(false);
  assert.equal(requests.length, 0);
  await work(true);
  assert.deepEqual(
    requests.map(u => u.host),
    ['commons.wikimedia.org', 'thumb.wikimedia.org'],
  );
  const submit = calls.find(c => c.args.action === 'submit')?.args;
  assert.ok(calls.some(c => c.args.action === 'inspect' && c.args.x === 11 && c.args.y === 7));
  assert.equal(submit.job, 'art');
  assert.equal(submit.revision, 7);
  assert.equal(submit.more, false);
  assert.deepEqual(
    submit.operations.map(op => op.items.length),
    [128, 72],
  );
  assert.deepEqual(submit.operations.at(-1).items.at(-1), { x: 20, y: 11, emoji: '🟥' });
  assert.match(calls.at(-1).args.text, /commons\.wikimedia\.org/);
});

test('a mixed request rechecks a proposed blocker against the actual build and retains the owner’s full wording', async () => {
  const instruction =
    'Build a three-key chime tuned to C4, E4 and G4. Then play C4, E4, G4, E4, C4.';
  const submissions = [];
  const prompts = [];
  const handler = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://example.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 3, maxOutputTokens: 512 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log: () => {},
    tools: {
      call: async (tool, args) => {
        if (tool === 'scape_speak') return {};
        if (args.action === 'inspect')
          return { job: 'signed', step: 0, revision: 1, chat: true, instruction };
        submissions.push(args);
        return { status: 'complete', revision: 2 };
      },
    },
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      prompts.push(JSON.parse(body.messages.at(-1).content));
      const retry = prompts.length > 1;
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'choice',
                  function: {
                    name: retry ? 'finish' : 'blocked',
                    arguments: JSON.stringify(
                      retry
                        ? {
                            operations: [{ op: 'place', items: [{ emoji: '🎹', x: 1, y: 1 }] }],
                            more: false,
                          }
                        : { detail: 'C0 is unavailable' },
                    ),
                  },
                },
              ],
            },
          },
        ],
      });
    },
  });
  await handler(true);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].view.originalOwnerInstruction, instruction);
  assert.equal(prompts[0].view.instruction, 'Build a three-key chime tuned to C4, E4 and G4.');
  assert.equal(prompts[0].view.participantAfterBuild, 'play C4, E4, G4, E4, C4.');
  assert.match(prompts[1].feedback, /Recheck/);
  assert.equal(submissions.length, 1);
  assert.ok(submissions[0].operations.length);
});

test('a score refinement rejects an unoffered removal and only retunes its committed cells', async () => {
  const prior = [{ x: 2, y: 1, note: 'E4' }];
  const view = {
    job: 'follow-up',
    step: 0,
    revision: 9,
    chat: true,
    instruction: 'Mozart!',
    area: { minX: 0, maxX: 9, minY: 0, maxY: 9 },
    items: [
      { id: '2,1,🎹', emoji: '🎹', x: 2, y: 1 },
      { id: '6,1,🌲', emoji: '🌲', x: 6, y: 1 },
    ],
  };
  const submissions = [],
    receipts = [],
    offered = [],
    reviews = [],
    speech = [];
  const choices = [
    ['finish', { operations: [{ op: 'remove', ids: ['6,1,🌲'] }] }],
    ['place_score', { x: 0, y: 0, notes: ['C4', 'G4'], afterBuild: null }],
  ];
  const handler = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://example.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 3, maxOutputTokens: 512 },
    },
    signal: new AbortController().signal,
    budget: { calls: 0 },
    log: () => {},
    priorScoreForJob: job => job === view.job && prior,
    onFinished: (...args) => receipts.push(args),
    tools: {
      call: async (name, args) => {
        if (name === 'scape_speak') {
          speech.push(args.text);
          return {};
        }
        if (args.action === 'inspect') return view;
        submissions.push(args);
        return { status: 'complete', revision: 10 };
      },
    },
    fetchImpl: async (_url, opts) => {
      const request = JSON.parse(opts.body);
      const reviewing = request.tools[0].function.name === 'review_owner_request';
      if (reviewing) {
        const input = JSON.parse(request.messages.at(-1).content);
        reviews.push(input);
        assert.deepEqual(input.proposedOperations, [
          { op: 'configure', id: 's0', values: { pitch: 'C', range: '4' } },
          { op: 'place', items: [{ x: 3, y: 1, emoji: '🎹', values: { pitch: 'G', range: '4' } }] },
        ]);
        assert.equal(input.participantAfterBuild, null);
        assert.deepEqual(input.participantScore, [
          { x: 2, y: 1, note: 'C4' },
          { x: 3, y: 1, note: 'G4' },
        ]);
      } else offered.push(request.tools.map(t => t.function.name));
      const [name, args] = reviewing
        ? [
            'review_owner_request',
            { verdict: reviews.at(-1).final ? 'complete' : 'valid_progress' },
          ]
        : choices.shift();
      return Response.json({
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
    },
  });
  await handler(true);
  assert.deepEqual(speech, [
    'The changes are saved. The requested follow-up action is still pending.',
  ]);
  assert.equal(offered.length, 2);
  assert.equal(reviews.length, 1);
  assert.ok(offered.every(names => names.includes('place_score') && !names.includes('finish')));
  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0].operations, [
    { op: 'configure', id: '2,1,🎹', values: { pitch: 'C', range: '4' } },
    { op: 'place', items: [{ x: 3, y: 1, emoji: '🎹', values: { pitch: 'G', range: '4' } }] },
  ]);
  assert.deepEqual(receipts[0][4].score, [
    { x: 2, y: 1, note: 'C4' },
    { x: 3, y: 1, note: 'G4' },
  ]);
});

test('a compound placement retains the supplied conveyor and configuration in the signed submission', async () => {
  let submitted;
  const items = [
    { x: 3, y: 4, emoji: '🎹', conveyorEmoji: '➡️', values: { pitch: 'E', range: '4' } },
  ];
  const work = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'test', baseUrl: 'https://example.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 2, maxOutputTokens: 512 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log: () => {},
    tools: {
      call: async (_name, args) => {
        if (args.action === 'inspect')
          return { job: 'test', step: 0, revision: 1, instruction: 'Build a musical conveyor' };
        submitted = args;
        return { status: 'complete' };
      },
    },
    fetchImpl: async () =>
      Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: '1',
                  function: {
                    name: 'place_gizmos',
                    arguments: JSON.stringify({ items, more: false }),
                  },
                },
              ],
            },
          },
        ],
      }),
  });
  await work(true);
  assert.deepEqual(submitted.operations, [{ op: 'place', items }]);
  assert.equal(submitted.more, false);
});

test('pattern continuation retries a proposed relocation before it reaches the authority', async () => {
  const items = [0, 1, 2, 3].map(i => ({
    x: 2 + (i % 2),
    y: 2 + Math.floor(i / 2),
    emoji: i === 0 || i === 3 ? '🟥' : '🟦',
  }));
  const view = {
    job: 'pattern',
    step: 0,
    revision: 1,
    area: { minX: 0, minY: 0, maxX: 7, maxY: 7 },
    palette: [],
    items,
    instruction: 'Carry the checkerboard one column east. Keep the alternating pattern going.',
  };
  const submissions = [],
    feedback = [];
  const replies = [
    ['use_general_editor', {}],
    ['finish', { operations: [{ op: 'move', ids: ['2,2,🟥'], dx: 1, dy: 0 }], more: false }],
    ['extend_tile_pattern', { x: 2, y: 2, width: 2, height: 2, side: 'east', depth: 1 }],
  ];
  const run = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 5, maxOutputTokens: 512 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    tools: {
      call: async (name, args) => {
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect') return view;
        submissions.push(args);
        return { status: 'complete' };
      },
    },
    fetchImpl: async (_, init) => {
      feedback.push(JSON.parse(JSON.parse(init.body).messages.at(-1).content).feedback);
      const [name, args] = replies.shift();
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [{ id: 'a', function: { name, arguments: JSON.stringify(args) } }],
            },
          },
        ],
      });
    },
  });
  await run(true);
  assert.match(feedback.at(-1), /keep the existing pattern in place/i);
  assert.deepEqual(
    submissions.map(s => s.operations),
    [
      [
        {
          op: 'place',
          items: [
            { x: 4, y: 2, emoji: '🟥' },
            { x: 4, y: 3, emoji: '🟦' },
          ],
        },
      ],
    ],
  );
});

test('wide drops check the last window before writing and resume an acknowledged section exactly once', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  for (const blocked of [true, false]) {
    const bounds = { minX: 0, minY: 0, maxX: 63, maxY: 39 };
    const applied = [];
    let step = 0,
      receipt,
      terminal;
    const work = ownerWorkHandler({
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 1000, maxModelCalls: 5, maxOutputTokens: 512 },
      },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      log() {},
      tools: {
        call: async (name, args) => {
          if (args.action === 'inspect') {
            const x = args.x ?? 12,
              y = args.y ?? 13;
            return {
              job: 'cat',
              step,
              revision: step + 1,
              instruction: 'Place the full premade Nyan Cat with top-left at x=2, y=3.',
              items:
                blocked && x > 40
                  ? Array.from({ length: 80 }, (_, i) => ({
                      x: 44 + (i % 4),
                      y: 3 + Math.floor(i / 4),
                      emoji: '🌻',
                    }))
                  : [],
              bounds,
              area: { minX: x - 10, minY: y - 10, maxX: x + 10, maxY: y + 10 },
              palette: [],
              floor: 0,
            };
          }
          if (args.status === 'blocked') {
            terminal = 'blocked';
            return { status: terminal };
          }
          if (args.step < step) {
            assert.deepEqual(args, receipt);
            return { status: 'working', step, revision: step + 1 };
          }
          assert.equal(args.step, step);
          assert.equal(args.revision, step + 1);
          applied.push(...args.operations.flatMap(op => op.items));
          step++;
          if (step === 1) {
            receipt = structuredClone(args);
            throw Error('lost acknowledgement');
          }
          if (!args.more) terminal = 'complete';
          return { status: terminal ?? 'working', step, revision: step + 1 };
        },
      },
      fetchImpl: async () =>
        Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'drop',
                    function: {
                      name: 'place_premade_drop',
                      arguments: JSON.stringify({ drop: 'nyan-cat', x: 2, y: 3 }),
                    },
                  },
                ],
              },
            },
          ],
        }),
    });
    await work(true);
    if (blocked) {
      assert.equal(terminal, 'blocked');
      assert.equal(applied.length, 0);
      continue;
    }
    assert.equal(step, 1);
    t.mock.timers.tick(5001);
    await work(true);
    assert.equal(terminal, 'complete');
    assert.equal(step, 3);
    assert.equal(applied.length, 812);
    assert.equal(new Set(applied.map(p => [p.x, p.y].join(','))).size, 812);
  }
});

test('a corrected owner edit sees only the move confirmed at the current revision', async () => {
  const prompts = [],
    finishes = [],
    reviews = [];
  let revision = 2,
    turn = 0;
  const work = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 8, maxOutputTokens: 512 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    priorMovesForJob: () => finishes[0]?.moves,
    onFinished: (_job, _status, _action, _rev, outcome) => finishes.push(outcome),
    tools: {
      call: async (name, args) => {
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect')
          return {
            job: String(turn),
            chat: true,
            step: 0,
            revision,
            instruction: turn
              ? 'Put it back and shift the other one.'
              : 'Move the west tree down one.',
            items: [{ id: '5,7,🌲', x: 5, y: 7, emoji: '🌲' }],
            palette: [],
          };
        return { status: args.status ?? 'complete', revision: ++revision, detail: 'Received.' };
      },
    },
    fetchImpl: async (_, init) => {
      const request = JSON.parse(init.body);
      const input = JSON.parse(request.messages.at(-1).content);
      const reviewing = request.tools[0].function.name === 'review_owner_request';
      if (reviewing) {
        reviews.push(input);
        assert.equal(turn, 0);
        assert.equal(input.currentScene.revision, 2);
        assert.deepEqual(input.proposedOperations, [{ op: 'move', ids: ['s0'], dx: 0, dy: 1 }]);
        assert.equal(input.participantAfterBuild, null);
        assert.equal(input.participantScore, null);
      } else prompts.push(input);
      const name = reviewing ? 'review_owner_request' : turn ? 'blocked' : 'finish';
      const args = reviewing
        ? { verdict: input.final ? 'complete' : 'valid_progress' }
        : turn
          ? { detail: 'Waiting.' }
          : {
              operations: [{ op: 'move', ids: ['5,7,🌲'], dx: 0, dy: 1 }],
              more: false,
              afterBuild: null,
            };
      return Response.json({
        choices: [
          {
            message: {
              role: 'assistant',
              tool_calls: [{ id: 'action', function: { name, arguments: JSON.stringify(args) } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      });
    },
  });
  await work(true);
  turn++;
  await work(true);
  assert.equal(reviews.length, 1);
  turn++;
  await work(true);
  assert.deepEqual(prompts[1].previousOwnerMove, [
    { emoji: '🌲', from: { x: 5, y: 7 }, to: { x: 5, y: 8 } },
  ]);
  assert.equal(prompts[2].previousOwnerMove, undefined);
});

test('authority-confirmed chat cancellation aborts only its own in-flight planner, without a stale submission or retry', async () => {
  let enter;
  const inFlight = new Promise(resolve => {
    enter = resolve;
  });
  let observedSignal,
    submitted = 0;
  const messages = [];
  const work = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'test', baseUrl: 'https://invalid.test' },
      limits: { turnTimeoutMs: 30000, maxModelCalls: 5, maxOutputTokens: 256 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log: message => messages.push(message),
    tools: {
      async call(_tool, args) {
        if (args.action === 'inspect')
          return {
            job: 'current',
            step: 0,
            revision: 1,
            chat: true,
            instruction: 'Make a flag',
            items: [],
            palette: [],
          };
        submitted++;
        return {};
      },
    },
    fetchImpl: async (_url, init) => {
      observedSignal = init.signal;
      enter();
      return new Promise((_, reject) =>
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }),
      );
    },
  });
  const running = work(true);
  await inFlight;
  work(false, 'older');
  assert.equal(observedSignal.aborted, false);
  work(false, 'current');
  assert.equal(observedSignal.aborted, true);
  await running;
  assert.equal(submitted, 0);
  assert.deepEqual(messages, []);
});

test('BUG-582: cancellation during initial inspection retires its delayed job before model planning', async () => {
  let releaseInspection;
  const inspection = new Promise(resolve => {
    releaseInspection = resolve;
  });
  let inspected;
  const inspecting = new Promise(resolve => {
    inspected = resolve;
  });
  const submissions = [],
    requests = [];
  let current = 'cancelled';
  const view = () => ({
    job: current,
    step: 0,
    revision: 1,
    chat: true,
    instruction: 'Place one blue square at 3,3.',
    items: [],
    palette: [],
  });
  const work = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 5, maxOutputTokens: 512 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    tools: {
      async call(name, args) {
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect') {
          if (current === 'cancelled') {
            inspected();
            return inspection;
          }
          return view();
        }
        submissions.push(args);
        return { status: 'complete' };
      },
    },
    fetchImpl: async (_url, init) => {
      requests.push(JSON.parse(init.body));
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'place',
                  function: {
                    name: 'finish',
                    arguments: JSON.stringify({
                      operations: [{ op: 'place', items: [{ emoji: '🟦', x: 3, y: 3 }] }],
                      more: false,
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
  const running = work(true);
  await inspecting;
  work(false, 'cancelled');
  releaseInspection(view());
  await running;
  assert.equal(requests.length, 0, 'a cancelled job must not start a model request');
  assert.equal(submissions.length, 0, 'a cancelled job must not submit its stale plan');
  await work(true);
  assert.equal(requests.length, 0, 'a repeated stale snapshot cannot revive cancelled work');

  current = 'replacement';
  work(false, 'unrelated');
  await work(true);
  assert.equal(requests.length, 1, 'the replacement remains immediately runnable');
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].job, 'replacement');
});

test('BUG-591: a failed optional image search does not poison an unrelated existing-item edit', async () => {
  for (const kind of ['existing-edit', 'new-build', 'explicit-reference']) {
    const committed = [],
      requests = [];
    const operations =
      kind === 'new-build'
        ? [{ op: 'place', items: [{ x: 4, y: 3, emoji: '🌷' }] }]
        : [{ op: 'separate', id: '3,3,🔘', part: 'conveyor' }];
    const work = ownerWorkHandler({
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 1000, maxModelCalls: 2, maxOutputTokens: 512 },
      },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      log() {},
      braveKey: '',
      referenceFetch: async () => Response.json({ query: { pages: [] } }),
      tools: {
        async call(name, args) {
          if (name === 'scape_speak') return {};
          if (args.action === 'inspect')
            return {
              job: 'existing',
              revision: 1,
              step: 0,
              chat: true,
              instruction:
                kind === 'explicit-reference'
                  ? 'Find a reference image and remove the belt to match it.'
                  : kind === 'new-build'
                    ? 'Place a tulip beside the pad.'
                    : 'Take only the belt off the pressure pad. Keep the pad connected to its lamp.',
              items: [{ id: '3,3,🔘', emoji: '🔘', x: 3, y: 3, conveyorEmoji: '⬇️' }],
              palette: [],
            };
          if (args.operations) committed.push(args.operations);
          return { status: args.status ?? 'complete' };
        },
      },
      fetchImpl: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        const first = requests.length === 1;
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'request',
                    function: {
                      name: first ? 'search_images' : 'finish',
                      arguments: JSON.stringify(
                        first
                          ? { query: 'pressure pad', provider: 'commons' }
                          : { operations, more: false },
                      ),
                    },
                  },
                ],
              },
            },
          ],
        });
      },
    });
    await work(true);
    assert.equal(requests.length, 2, kind);
    assert.deepEqual(committed, kind !== 'explicit-reference' ? [operations] : [], kind);
  }
});

test('BUG-587: ordinary owner edits retain output budget for a complete tool plan', async () => {
  for (const model of ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'openai/gpt-oss-120b:free']) {
    const committed = [],
      requests = [];
    const operations = [{ op: 'place', items: [{ emoji: '🟦', x: 3, y: 3 }] }];
    const work = ownerWorkHandler({
      config: {
        provider: { type: 'openrouter', model, baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 1000, maxModelCalls: 1, maxOutputTokens: 2048 },
      },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      log() {},
      tools: {
        async call(name, args) {
          if (name === 'scape_speak') return {};
          if (args.action === 'inspect')
            return {
              job: 'bounded',
              step: 0,
              revision: 1,
              chat: true,
              instruction: 'Place one blue square at 3,3.',
              items: [],
              palette: [],
            };
          if (args.operations) committed.push(args.operations);
          return { status: args.status ?? 'complete' };
        },
      },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        requests.push(body);
        // Model the provider's shared reasoning/completion allowance. With its
        // default reasoning, this small budget expires before the tool is whole.
        const reasoningTokens = body.reasoning?.effort === 'low' ? 128 : 2048;
        const args = JSON.stringify({ operations, more: false });
        const remaining = Math.max(0, body.max_tokens - reasoningTokens);
        const complete = remaining >= Math.ceil(args.length / 4);
        return Response.json({
          choices: [
            {
              finish_reason: complete ? 'tool_calls' : 'length',
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'place',
                    function: {
                      name: 'finish',
                      arguments: complete ? args : args.slice(0, remaining * 4),
                    },
                  },
                ],
              },
            },
          ],
        });
      },
    });
    await work(true);
    assert.deepEqual(committed, [operations], model);
    assert.equal(requests.length, 1, 'one bounded request completes the ordinary edit');
  }
});

test('owner placement repairs malformed, stale and BUG-586 reversed-score plans before committing', async () => {
  for (const failure of ['output_limit', 'malformed_arguments', 'stale_scene', 'reversed_score']) {
    const requests = [],
      submissions = [],
      committed = [];
    let revision = 7;
    const operations = [
      {
        op: 'place',
        items:
          failure === 'reversed_score'
            ? ['C', 'E', 'G'].map((pitch, i) => ({
                emoji: '🎹',
                x: 3 - i,
                y: 3,
                conveyorEmoji: '⬅️',
                values: { pitch, range: '4' },
              }))
            : [{ emoji: '🟦', x: 3, y: 3 }],
      },
    ];
    const work = ownerWorkHandler({
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 1000, maxModelCalls: 5, maxOutputTokens: 512 },
      },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      log() {},
      tools: {
        async call(name, args) {
          if (name === 'scape_speak') return {};
          if (args.action === 'inspect')
            return {
              job: 'placement',
              step: 0,
              revision,
              chat: true,
              instruction:
                failure === 'reversed_score'
                  ? 'Make a rideable three-note instrument. Starting at its east end I want C4 then E4 then G4 as the belt takes me west.'
                  : 'Place one blue square at 3,3.',
              items: [],
              palette: [],
            };
          submissions.push(args);
          if (failure === 'stale_scene' && submissions.length === 1) {
            revision++;
            throw Object.assign(new Error('The floor changed; inspect it again.'), {
              code: 'stale_scene',
            });
          }
          committed.push(args);
          return { status: 'complete', revision: revision + 1 };
        },
      },
      fetchImpl: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        const first = requests.length === 1;
        const proposed =
          first && failure === 'reversed_score'
            ? [
                {
                  op: 'place',
                  items: operations[0].items.map((item, i) => ({
                    ...item,
                    values: operations[0].items[2 - i].values,
                  })),
                },
              ]
            : operations;
        return Response.json({
          choices: [
            {
              finish_reason: first && failure === 'output_limit' ? 'length' : 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'place',
                    function: {
                      name: 'finish',
                      arguments:
                        first && failure === 'malformed_arguments'
                          ? '{"operations":'
                          : JSON.stringify({ operations: proposed, more: false }),
                    },
                  },
                ],
              },
            },
          ],
        });
      },
    });
    await work(true);
    assert.equal(requests.length, 2, failure);
    assert.equal(submissions.length, failure === 'stale_scene' ? 2 : 1, failure);
    assert.equal(committed.length, 1, failure);
    assert.deepEqual(committed[0].operations, operations, failure);
    assert.equal(committed[0].revision, revision, failure);
    assert.equal(committed[0].more, false, failure);
  }
});

test('a designed layout and its signal connections submit in a single authority transaction', async () => {
  const wire = { source: '1,2,🔘', targets: ['2,1,🏮'], output: 'occupied', input: 'power' };
  const layout = { x: 1, y: 1, rows: ['⬜🏮', '🔘.'] };
  for (const [name, args, invalidFirst] of [
    [
      'finish',
      {
        operations: [
          { op: 'place_layout', ...layout },
          { op: 'connect', ...wire },
        ],
        more: false,
      },
    ],
    ['place_layout', { ...layout, connections: [wire], more: false }],
    [
      'place_layout',
      { ...layout, connections: [{ ...wire, source: '🔘', targets: ['🏮'] }], more: false },
    ],
    [
      'place_layout',
      { ...layout, connections: [wire], more: false },
      {
        ...layout,
        rows: ['🏮🏮', '🔘.'],
        connections: [{ ...wire, source: '🔘', targets: ['🏮'] }],
        more: false,
      },
    ],
  ]) {
    const commits = [];
    let decisions = 0;
    const handler = ownerWorkHandler({
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { maxModelCalls: 2, turnTimeoutMs: 1000, maxOutputTokens: 500 },
      },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      log() {},
      tools: {
        call: async (tool, body) => {
          if (tool === 'scape_speak') return {};
          if (body.action === 'inspect')
            return {
              job: 'design',
              step: 0,
              revision: 7,
              instruction: 'Create a tower and connect its pad to the lamp',
              chat: true,
              area: { minX: 0, minY: 0, maxX: 6, maxY: 6 },
              items: [],
              palette: [],
            };
          commits.push(body);
          return { status: body.status ?? 'complete' };
        },
      },
      fetchImpl: async (_url, request) => {
        if (invalidFirst && decisions === 1) assert.match(request.body, /1,1,🏮 or 2,1,🏮/);
        const attempt = decisions++ === 0 && invalidFirst ? invalidFirst : args;
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: [{ id: 'a', function: { name, arguments: JSON.stringify(attempt) } }],
              },
            },
          ],
        });
      },
    });
    await handler(true);
    assert.deepEqual(
      commits.map(c => c.operations),
      [
        [
          {
            op: 'place',
            items: [
              { x: 1, y: 1, emoji: '⬜' },
              { x: 2, y: 1, emoji: '🏮' },
              { x: 1, y: 2, emoji: '🔘' },
            ],
          },
          { op: 'connect', ...wire },
        ],
      ],
      name,
    );
    assert.equal(commits[0].more, false);
    assert.equal(commits[0].revision, 7);
    assert.equal(decisions, invalidFirst ? 2 : 1);
  }
});

test('one revised placement must match the landmark offset and material before the edit commits', async () => {
  const prompts = [],
    committed = [];
  const correct = { emoji: '🟧', x: -2, y: 5 };
  const proposals = [{ ...correct, x: 0 }, { ...correct, emoji: '🟠' }, correct];
  const work = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 3, maxOutputTokens: 256 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    tools: {
      async call(name, args) {
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect')
          return {
            job: 'retry',
            chat: true,
            step: 0,
            revision: 1,
            instruction:
              'Okay, put that orange square one tile west of the same sunflower instead. Keep everything else.',
            floorCounts: { '🌻': 1 },
            items: [{ id: 'flower', emoji: '🌻', x: -1, y: 5 }],
            palette: [],
          };
        committed.push(args.operations);
        return { status: 'complete' };
      },
    },
    fetchImpl: async (_url, init) => {
      const item = proposals[prompts.length];
      prompts.push(JSON.parse(JSON.parse(init.body).messages.at(-1).content));
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'place',
                  function: {
                    name: 'place_gizmos',
                    arguments: JSON.stringify({ items: [item], more: false }),
                  },
                },
              ],
            },
          },
        ],
      });
    },
  });
  await work(true);
  assert.deepEqual(committed, [[{ op: 'place', items: [correct] }]]);
  assert.equal(prompts.length, 3);
  assert.deepEqual(prompts[0].requestedPlacement, correct);
});

test('landmark-bounded designs replan misplaced scenery before committing', async () => {
  const contents = [],
    submissions = [];
  const proposals = [
    [8, 3],
    [3, 4],
    [1, 3],
  ];
  const instructions =
    'Make a garden. Between the four corner trees, add a bench. Keep the opening between the two rocks and its two tiles north clear.';
  const runner = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 8, maxOutputTokens: 512 },
    },
    signal: new AbortController().signal,
    budget: { calls: 0 },
    log() {},
    tools: {
      async call(name, args) {
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect')
          return {
            job: 'garden',
            chat: true,
            step: 0,
            revision: 1,
            instruction: instructions,
            palette: [],
            items: [
              [0, 0, '🌲'],
              [6, 0, '🌲'],
              [0, 6, '🌲'],
              [6, 6, '🌲'],
              [2, 2, '🌳'],
              [2, 6, '🪨'],
              [4, 6, '🪨'],
            ].map(([x, y, emoji]) => ({ x, y, emoji, id: [x, y, emoji].join(',') })),
          };
        submissions.push(args.operations);
        return { status: 'complete' };
      },
    },
    fetchImpl: async (_, opts) => {
      contents.push(JSON.parse(JSON.parse(opts.body).messages.at(-1).content));
      const [x, y] = proposals[contents.length - 1];
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'choice',
                  function: {
                    name: 'place_gizmos',
                    arguments: JSON.stringify({ items: [{ x, y, emoji: '🪑' }], more: false }),
                  },
                },
              ],
            },
          },
        ],
      });
    },
  });
  await runner(true);
  assert.deepEqual(contents[0].requestedBuildBounds, { minX: 0, minY: 0, maxX: 6, maxY: 6 });
  assert.deepEqual(contents[0].protectedEntrance, [
    { x: 3, y: 6 },
    { x: 3, y: 5 },
    { x: 3, y: 4 },
  ]);
  assert.match(contents[1].feedback, /four observed corner landmarks/);
  assert.match(contents[2].feedback, /marked entrance/);
  assert.deepEqual(submissions, [[{ op: 'place', items: [{ x: 1, y: 3, emoji: '🪑' }] }]]);
});

test('an editor standing on the requested surface steps clear before applying overlays and the exact landmark move', async () => {
  const view = {
    job: 'ride',
    chat: true,
    revision: 3,
    step: 0,
    floor: 0,
    area: { minX: 0, minY: 0, maxX: 8, maxY: 8 },
    palette: [
      { emoji: '🎹', label: 'Piano key', conveyorRole: 'surface' },
      { emoji: '➡️', conveyorRole: 'belt' },
    ],
    instruction:
      'Put an eastbound conveyor under every key on that path and move the rose one tile east for an empty landing.',
    items: [
      { id: 'a', emoji: '🎹', x: 1, y: 2 },
      { id: 'b', emoji: '🎹', x: 2, y: 2 },
      { id: 'rose', emoji: '🌹', x: 3, y: 2 },
    ],
    floorCounts: { '🎹': 2, '🌹': 1 },
  };
  const state = {
    status: 'connected',
    self: { x: 2, y: 2, floor: 0 },
    scene: { grid: { minX: 0, minY: 0, width: 9, height: 9 }, objects: view.items },
    players: [],
  };
  const calls = [],
    submitted = [],
    prompts = [];
  const work = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', baseUrl: 'https://model.invalid', model: 'fixture' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 3, maxOutputTokens: 400 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    getObservation: () => state,
    tools: {
      async call(name, args) {
        calls.push(name);
        if (name === 'scape_step') {
          state.self = { x: args.x, y: args.y, floor: 0 };
          return { accepted: true };
        }
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect') return view;
        if (state.self.x === 2 && state.self.y === 2)
          throw Object.assign(Error('Player is standing there.'), { code: 'invalid_edit' });
        submitted.push(args.operations);
        return { status: 'complete', revision: 4 };
      },
    },
    fetchImpl: async (_url, init) => {
      const input = JSON.parse(JSON.parse(init.body).messages.at(-1).content);
      prompts.push(input);
      const args = {
        operations: [
          { op: 'combine', id: 'a', emoji: '➡️' },
          { op: 'combine', id: 'b', emoji: '➡️' },
          { op: 'move', ids: ['rose'], dx: prompts.length === 1 ? 2 : 1, dy: 0 },
        ],
        more: false,
      };
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                { id: 'action', function: { name: 'finish', arguments: JSON.stringify(args) } },
              ],
            },
          },
        ],
      });
    },
  });
  await work(true);
  assert.equal(calls.filter(c => c === 'scape_step').length, 1);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].at(-1).dx, 1);
  assert.equal(prompts.length, 2);
});

test('opposing furnished kiosks need constructed fronts and displayed contents before a themed build commits', async () => {
  const items = [
    [0, 0, '🌲'],
    [8, 0, '🌲'],
    [0, 6, '🌲'],
    [8, 6, '🌲'],
    [3, 6, '🪨'],
    [5, 6, '🪨'],
  ].map(([x, y, emoji]) => ({ x, y, emoji, id: [x, y, emoji].join(',') }));
  const view = {
    job: 'crafts',
    step: 0,
    revision: 2,
    chat: true,
    floor: 0,
    instruction:
      'Design a courtyard to feel like a craft fair. Between the four corner trees, put a pottery kiosk on the west side and a weaving kiosk on the east. Add warm lights. Keep the entrance between the two rocks and its two cells north clear.',
    items,
    palette: [],
    area: { minX: 0, minY: 0, maxX: 8, maxY: 6 },
    reservedCells: [],
  };
  const commits = [],
    requests = [];
  const planner = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 5, maxOutputTokens: 1000 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    tools: {
      async call(name, args) {
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect') return view;
        commits.push(args);
        return { status: 'complete', detail: 'Built' };
      },
    },
    fetchImpl: async (_url, init) => {
      const wire = JSON.parse(init.body);
      requests.push(wire);
      const name =
        requests.length === 1
          ? 'use_general_editor'
          : requests.length === 2
            ? 'place_gizmos'
            : 'place_furnished_structures';
      const args =
        name === 'place_gizmos'
          ? {
              items: [
                { x: 2, y: 1, emoji: '🏺' },
                { x: 2, y: 2, emoji: '🏮' },
                { x: 6, y: 1, emoji: '🧶' },
                { x: 6, y: 2, emoji: '🏮' },
              ],
              more: false,
            }
          : name === 'place_furnished_structures'
            ? {
                structures: [
                  {
                    side: 'west',
                    form: 'parasol_cart',
                    canopy: '🟧',
                    trim: '⬜️',
                    frame: 'timber',
                    goods: ['🏺'],
                    light: '🏮',
                  },
                  {
                    side: 'east',
                    form: 'striped_awning',
                    canopy: '🟪',
                    trim: '⬜️',
                    frame: 'timber',
                    goods: ['🧶'],
                    light: '🏮',
                  },
                ],
              }
            : {};
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [{ id: 'a', function: { name, arguments: JSON.stringify(args) } }],
            },
          },
        ],
      });
    },
  });
  await planner(true);
  assert.ok(requests[0].tools.some(t => t.function.name === 'place_furnished_structures'));
  assert.equal(commits.length, 1);
  const cells = commits[0].operations.flatMap(op => op.items);
  assert.ok(cells.length >= 18);
  assert.ok(!cells.some(c => c.x === 4));
  for (const [west, goods, canopy] of [
    [true, '🏺', '🛞'],
    [false, '🧶', '🟪'],
  ]) {
    const half = cells.filter(c => (west ? c.x < 4 : c.x > 4));
    assert.ok(half.some(c => c.emoji === goods));
    assert.ok(half.some(c => c.emoji === '🏮'));
    assert.ok(half.filter(c => c.emoji === canopy).length >= 2);
    assert.ok(half.some(c => c.emoji === '🧺'));
  }
});

test('an unrelated single pottery kiosk can use a chosen location and retry an occupied footprint', async () => {
  const view = {
    job: 'pottery',
    step: 0,
    revision: 1,
    chat: true,
    floor: 0,
    instruction: 'Build a covered pottery kiosk by the path.',
    items: [{ id: 'obstacle', emoji: '🌵', x: 2, y: 1 }],
    palette: [],
    area: { minX: 0, minY: 0, maxX: 12, maxY: 10 },
  };
  const commits = [],
    requests = [];
  const handler = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 5, maxOutputTokens: 1000 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    tools: {
      async call(name, args) {
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect') return view;
        commits.push(args);
        return { status: 'complete' };
      },
    },
    fetchImpl: async (_url, init) => {
      const wire = JSON.parse(init.body);
      requests.push(wire);
      const args = {
        structures: [
          {
            x: requests.length === 1 ? 1 : 5,
            y: 1,
            form: 'striped_awning',
            canopy: '🟨',
            trim: '⬜️',
            frame: 'brick',
            goods: ['🏺'],
          },
        ],
      };
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'choice',
                  function: { name: 'place_furnished_structures', arguments: JSON.stringify(args) },
                },
              ],
            },
          },
        ],
      });
    },
  });
  await handler(true);
  assert.ok(requests[0].tools.some(t => t.function.name === 'place_furnished_structures'));
  assert.equal(commits.length, 1);
  assert.equal(requests.length, 2);
  const cells = commits[0].operations[0].items;
  assert.equal(cells.length, 11);
  assert.ok(cells.every(p => p.x >= 5 && p.x <= 7 && p.y >= 1 && p.y <= 4));
  assert.equal(cells.filter(p => p.emoji === '🏺').length, 3);
});

test('whole-display restock changes every requested ordinary good and preserves framing and other merchandise', async () => {
  const stock = [
    { x: 1, y: 2, emoji: '🍎' },
    { x: 2, y: 2, emoji: '🍊' },
    { x: 3, y: 2, emoji: '🍌' },
  ];
  const structures = [
    { subject: 'fruit stall', side: 'west', goods: stock },
    { subject: 'flower stall', side: 'east', goods: [{ x: 7, y: 2, emoji: '🌻' }] },
  ];
  const items = [...stock, ...structures[1].goods, { x: 0, y: 2, emoji: '🍎' }].map(i => ({
    ...i,
    id: [i.x, i.y, i.emoji].join(','),
  }));
  const instruction =
    'The fruit seller wants to sell oranges tonight. Replace only the western stall’s fruit with 🍊 oranges in the same spots. Leave the flowers, lights, aisle and everything else as they are.';
  for (const sample of [
    'confirmed',
    'changed revision',
    'qualified subset',
    'extra action',
    'changed merchandise',
  ]) {
    const calls = [];
    let outcome,
      modelTurns = 0,
      reviewTurns = 0;
    const work = ownerWorkHandler({
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 1000, maxModelCalls: 4, maxOutputTokens: 512 },
      },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      log() {},
      priorDisplaysForJob: () => ({ revision: sample === 'changed revision' ? 6 : 7, structures }),
      onFinished: (_job, _status, _after, _rev, detail) => {
        outcome = detail;
      },
      tools: {
        async call(name, body) {
          if (name === 'scape_speak') return {};
          if (body.action === 'inspect')
            return {
              job: 'new',
              revision: 7,
              step: 0,
              chat: true,
              palette: [],
              instruction:
                sample === 'qualified subset'
                  ? instruction.replace('stall’s fruit', 'stall’s yellow fruit')
                  : sample === 'extra action'
                    ? instruction + ' Move a lantern too.'
                    : instruction,
              items: sample === 'changed merchandise' ? items.slice(1) : items,
            };
          calls.push(body);
          return { status: body.status ?? 'complete', revision: 8 };
        },
      },
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(init.body);
        const reviewing = request.tools[0].function.name === 'review_owner_request';
        const input = JSON.parse(request.messages.at(-1).content);
        if (reviewing) {
          reviewTurns++;
          assert.equal(sample, 'confirmed');
          assert.equal(input.request, instruction);
          assert.deepEqual(input.proposedOperations, [
            { op: 'remove', ids: ['s0', 's2'] },
            {
              op: 'place',
              items: [
                { x: 1, y: 2, emoji: '🍊' },
                { x: 3, y: 2, emoji: '🍊' },
              ],
            },
          ]);
          assert.equal(input.participantAfterBuild, null);
          assert.equal(input.participantScore, null);
        } else modelTurns++;
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'decide',
                    function: {
                      name: reviewing ? 'review_owner_request' : 'blocked',
                      arguments: JSON.stringify(
                        reviewing
                          ? { verdict: input.final ? 'complete' : 'valid_progress' }
                          : { detail: 'Please confirm the intended items.' },
                      ),
                    },
                  },
                ],
              },
            },
          ],
        });
      },
    });
    await work(true);
    if (sample === 'confirmed') {
      assert.equal(modelTurns, 0);
      assert.equal(reviewTurns, 1);
      assert.deepEqual(calls[0].operations, [
        { op: 'remove', ids: ['1,2,🍎', '3,2,🍌'] },
        {
          op: 'place',
          items: [
            { x: 1, y: 2, emoji: '🍊' },
            { x: 3, y: 2, emoji: '🍊' },
          ],
        },
      ]);
      assert.equal(outcome.displays.revision, 8);
      assert.deepEqual(
        outcome.displays.structures[0].goods,
        stock.map(i => ({ ...i, emoji: '🍊' })),
      );
      assert.deepEqual(outcome.displays.structures[1], structures[1]);
    } else {
      assert.ok(modelTurns > 0, sample);
      assert.equal(reviewTurns, 0, sample);
      assert.ok(
        calls.every(c => !c.operations),
        sample,
      );
    }
  }
});

test('signed shelter revisions verify an existing walking route against the saved room', async () => {
  const recorded = [
    {
      owner: { x: 54, y: 33 },
      friend: { x: 55, y: 33 },
      items: [
        [53, 32, '🪟'],
        [54, 32, '🪟'],
        [55, 32, '🪟'],
        [53, 33, '🪑'],
        [57, 33, '🪑'],
        [54, 34, '📚'],
        [53, 35, '🕯️'],
        [57, 35, '🪑'],
      ],
    },
    {
      owner: { x: 53, y: 33 },
      friend: { x: 54, y: 33 },
      items: [
        [53, 32, '☂️'],
        [59, 32, '☂️'],
        [52, 33, '🪑'],
        [56, 33, '🌿'],
        [59, 33, '🪑'],
        [52, 34, '🪑'],
        [56, 34, '🌿'],
        [59, 34, '🪑'],
        [52, 35, '🪑'],
        [59, 35, '🪑'],
        [53, 36, '☂️'],
        [59, 36, '☂️'],
      ],
    },
  ];
  for (const [i, room] of recorded.entries()) {
    const view = {
      job: 'signed',
      step: 0,
      chat: true,
      floor: 0,
      build: 'installed',
      revision: 4,
      instruction: 'Make room for a friend beside me.',
      area: { minX: 43, minY: 23, maxX: 63, maxY: 43 },
      items: room.items.map(([x, y, emoji]) => ({ x, y, emoji })),
      reservedCells: [],
      satisfiedChecks: 1,
    };
    const submits = [],
      bubbles = [];
    const handler = ownerWorkHandler({
      config: {
        provider: { type: 'openrouter', model: 'model', baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 500, maxModelCalls: 2, maxOutputTokens: 512 },
      },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      log() {},
      tools: {
        async call(name, body) {
          if (name === 'scape_speak') {
            bubbles.push(body.text);
            return {};
          }
          if (body.action === 'inspect')
            return body.verifySpace
              ? {
                  ...view,
                  verificationActors: {
                    owner: room.owner,
                    agent: { x: 55, y: 30 },
                    visitors: [room.friend],
                  },
                  unavailableCells: [],
                }
              : view;
          submits.push(body);
          return { status: 'complete', revision: 4, detail: body.detail };
        },
      },
      fetchImpl: async () => {
        throw Error('An available route does not need a placement plan.');
      },
    });
    await handler(true);
    assert.equal(submits.length, 1, 'saved layout ' + i);
    assert.equal(submits[0].status, 'satisfied');
    assert.equal(submits[0].operations, undefined);
    assert.equal(submits[0].revision, 4);
    assert.ok(
      submits[0].layoutChecks.some(
        c => c.occupant === 'visitor' && c.x === room.friend.x && c.y === room.friend.y,
      ),
    );
    assert.match(bubbles[0], /east/);
  }
});

test('verified space only completes a literal satisfied request and falls back on changes', async () => {
  for (const mode of ['legacy', 'explicit furniture', 'no visible owner', 'occupancy changed']) {
    const view = {
      job: 'job',
      step: 0,
      revision: 7,
      build: null,
      chat: true,
      floor: 0,
      instruction:
        mode === 'explicit furniture'
          ? 'Add a new chair for my friend beside me.'
          : 'Make room for a friend beside me.',
      ...(mode === 'legacy' ? {} : { satisfiedChecks: 1 }),
      area: { minX: 0, minY: 0, maxX: 8, maxY: 8 },
      reservedCells: [],
      items: [],
      palette: [],
    };
    const submits = [],
      speak = [],
      inspections = [];
    let modelCalls = 0;
    const handler = ownerWorkHandler({
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 500, maxModelCalls: 4, maxOutputTokens: 512 },
      },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      log() {},
      tools: {
        async call(name, body) {
          if (name === 'scape_speak') {
            speak.push(body.text);
            return {};
          }
          if (body.action === 'inspect') {
            inspections.push(body);
            return body.verifySpace && mode !== 'no visible owner'
              ? {
                  ...view,
                  verificationActors: {
                    owner: { x: 4, y: 4 },
                    agent: { x: 4, y: 3 },
                    visitors: [],
                  },
                  unavailableCells: [],
                }
              : view;
          }
          submits.push(body);
          if (body.status === 'satisfied')
            throw Object.assign(new Error('Position changed'), { code: 'invalid_edit' });
          return { status: 'blocked', detail: 'I need to inspect the new location.' };
        },
      },
      fetchImpl: async () => {
        modelCalls++;
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                tool_calls: [
                  {
                    id: '1',
                    function: {
                      name: 'blocked',
                      arguments: JSON.stringify({ detail: 'I need to inspect the new location.' }),
                    },
                  },
                ],
              },
            },
          ],
        });
      },
    });
    await handler(true);
    assert.ok(modelCalls > 0, mode);
    assert.equal(
      submits.some(s => s.status === 'satisfied'),
      mode === 'occupancy changed',
      mode,
    );
    assert.equal(
      inspections.some(s => s.verifySpace),
      ['no visible owner', 'occupancy changed'].includes(mode),
      mode,
    );
    assert.ok(!speak.some(t => t.includes('walk into the spot')), mode);
  }
});

test('owner work locates clipped named corners and keeps ambiguous enclosures blocked across inspections', async () => {
  for (const ambiguous of [false, true]) {
    const corners = (
      ambiguous
        ? [
            [1, 1],
            [4, 1],
            [7, 1],
            [1, 7],
            [4, 7],
            [7, 7],
          ]
        : [
            [1, 1],
            [7, 1],
            [1, 7],
            [7, 7],
          ]
    ).map(([x, y]) => ({ x, y, emoji: '🌲' }));
    const partial = { minX: 0, maxX: 12, minY: 4, maxY: 20 };
    const whole = { minX: 0, maxX: 12, minY: 0, maxY: 12 };
    const submitted = [],
      inspections = [];
    const planner = ownerWorkHandler({
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 1000, maxModelCalls: 10, maxOutputTokens: 512 },
      },
      signal: new AbortController().signal,
      budget: { calls: 0 },
      log() {},
      tools: {
        async call(name, args) {
          if (name === 'scape_speak') return {};
          if (args.action === 'inspect') {
            inspections.push(args);
            const area = args.x !== undefined ? whole : partial;
            return {
              job: 'plot',
              step: 0,
              revision: 1,
              instruction: 'Place a bench inside the four corner trees.',
              floor: 0,
              floorCounts: { '🌲': corners.length },
              palette: [],
              area,
              items: corners.filter(
                p => p.y >= area.minY && (!ambiguous || args.x === undefined || p.x !== 7),
              ),
              matches: args.emojis ? corners : [],
            };
          }
          submitted.push(args);
          return { status: args.status };
        },
      },
      fetchImpl: async (_, init) => {
        const { messages } = JSON.parse(init.body);
        const state = JSON.parse(messages.at(-1).content);
        let name = 'place_gizmos',
          args = { items: [{ x: 3, y: 3, emoji: '🪑' }], more: false };
        if (ambiguous && state.feedback?.includes('no unique rectangle')) {
          if (!inspections.some(a => a.x === 2)) {
            name = 'inspect_area';
            args = { x: 2, y: 2 };
          } else {
            name = 'blocked';
            args = { detail: 'Which of the tree enclosures should I use?' };
          }
        }
        return Response.json({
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
      },
    });
    await planner(true);
    assert.ok(inspections.some(a => a.emojis?.includes('🌲')));
    assert.equal(submitted.length, 1);
    if (ambiguous) {
      assert.equal(submitted[0].status, 'blocked');
      assert.equal(submitted[0].operations, undefined);
    } else {
      assert.ok(inspections.some(a => a.x === 4 && a.y === 4));
      assert.deepEqual(submitted[0].operations[0].items, [{ x: 3, y: 3, emoji: '🪑' }]);
    }
  }
});

test('one anchored decoration in a miniature design verifies its saved cell without demanding two participant roles', async () => {
  const requests = [],
    submissions = [];
  const correct = { x: 1, y: 5, emoji: '🌷' };
  const proposals = [
    [{ ...correct, x: 3 }],
    [correct, { ...correct, x: 2 }],
    [{ ...correct, emoji: '🌹' }],
    [correct],
  ];
  const work = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 6, maxOutputTokens: 512 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    tools: {
      async call(name, args) {
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect')
          return {
            job: 'garden',
            chat: true,
            step: 0,
            revision: 7,
            experienceReview: true,
            instruction:
              'Build my tiny sunrise garden with exactly one tulip 🌷 four tiles west of me.',
            floor: 0,
            chatPositions: { speaker: { x: 5, y: 5, floor: 0 }, agent: { x: 5, y: 6, floor: 0 } },
            bounds: { minX: 0, minY: 0, maxX: 15, maxY: 15 },
            area: { minX: 0, minY: 0, maxX: 15, maxY: 15 },
            palette: [],
            items: [],
            floorCounts: {},
            reservedCells: [],
          };
        submissions.push(args);
        return { status: 'complete', revision: 8 };
      },
    },
    async fetchImpl(_url, options) {
      const request = JSON.parse(options.body);
      requests.push(request.tools.map(t => t.function.name));
      const cells = proposals[Math.min(requests.length - 1, 3)];
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: '1',
                  function: {
                    name: 'place_layout',
                    arguments: JSON.stringify({
                      x: cells[0].x,
                      y: cells[0].y,
                      rows: [cells.map(c => c.emoji).join('')],
                      designExperience: true,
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
  await work(true);
  assert.equal(requests.length, 4);
  assert.ok(requests.every(r => !r.includes('review_design')));
  assert.deepEqual(
    submissions.map(s => s.operations),
    [[{ op: 'place', items: [correct] }]],
  );
  assert.deepEqual(submissions[0].layoutChecks, [{ ...correct, conveyorEmoji: null }]);
});

test('the signed exact-decoration path handles an empty, satisfied, reserved or concurrently changed target', async () => {
  for (const state of ['empty', 'satisfied', 'reserved', 'other object', 'changed']) {
    const receipts = [];
    const cell = { x: 5, y: 2, emoji: '🌹' };
    const work = ownerWorkHandler({
      config: { limits: { maxModelCalls: 1 } },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      log() {},
      fetchImpl() {
        return assert.fail('the exact placement requires no planner or reviewer');
      },
      tools: {
        async call(name, args) {
          if (name === 'scape_speak') return {};
          if (args.action === 'inspect')
            return {
              job: 'named',
              agentName: 'Vert',
              chat: true,
              step: 0,
              revision: 2,
              floor: 0,
              chatPositions: { speaker: { x: 5, y: 5, floor: 0 }, agent: { x: 5, y: 6, floor: 0 } },
              instruction:
                'Vert, create my tiny spring display with exactly one rose 🌹 three tiles north of me.',
              satisfiedChecks: 1,
              experienceReview: true,
              area: { minX: 0, minY: 0, maxX: 12, maxY: 12 },
              items:
                state === 'satisfied'
                  ? [cell]
                  : state === 'other object'
                    ? [{ ...cell, emoji: '🌷' }]
                    : [],
              palette: [],
              reservedCells: state === 'reserved' ? [cell] : [],
            };
          if (state === 'changed' && args.operations)
            throw Object.assign(Error('The cell changed.'), { code: 'stale_scene' });
          receipts.push(args);
          return { status: args.status ?? 'complete', revision: 3 };
        },
      },
    });
    await work(true);
    assert.equal(receipts.length, 1, state);
    if (state === 'empty') {
      assert.deepEqual(receipts[0].operations, [{ op: 'place', items: [cell] }]);
      assert.deepEqual(receipts[0].layoutChecks, [{ ...cell, conveyorEmoji: null }]);
    } else if (state === 'satisfied') {
      assert.equal(receipts[0].status, 'satisfied');
      assert.deepEqual(receipts[0].layoutChecks, [{ ...cell, conveyorEmoji: null }]);
      assert.equal(receipts[0].operations, undefined);
    } else {
      assert.equal(receipts[0].status, 'blocked');
      assert.equal(receipts[0].operations, undefined);
    }
  }
});
