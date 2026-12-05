import assert from 'node:assert/strict';
import test from 'node:test';
import { ownerWorkHandler } from './world-work.mjs';

const response = (name, args) =>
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

test('BUG635 recipe without designExperience exposes measured sequence to whole-request review before saving', async () => {
  const instruction = 'Build out a piano on a conveyor that plays a long song from Bach';
  const notes = Array.from({ length: 19 }, (_, i) => ['C4', 'E4', 'G4'][i % 3]);
  const view = {
    job: 'recipe-review',
    step: 0,
    revision: 4,
    build: null,
    floor: 0,
    chat: true,
    experienceReview: true,
    instruction,
    area: { minX: 0, minY: 0, maxX: 25, maxY: 8 },
    items: [],
    reservedCells: [],
    chatPositions: { speaker: { x: 0, y: 2 }, agent: { x: 0, y: 1 } },
    palette: [
      {
        emoji: '🎹',
        type: 'scape.piano',
        version: 1,
        walkable: true,
        conveyorRole: 'surface',
        configuration: { pitch: 'C', range: '4' },
      },
      {
        emoji: '➡️',
        type: 'scape.conveyor-right',
        version: 1,
        walkable: true,
        conveyorRole: 'belt',
        rideMotion: { push: { x: 1, y: 0 }, travel: null },
      },
    ],
  };
  const reviews = [],
    submissions = [],
    receipts = [],
    planners = [];
  const handler = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxOutputTokens: 2048, maxModelCalls: 10 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    onFinished: (...args) => receipts.push(args),
    tools: {
      call: async (name, args) => {
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect') return view;
        submissions.push(args);
        return { status: args.status ?? 'complete', revision: 5, detail: args.detail };
      },
    },
    fetchImpl: async (_, init) => {
      const wire = JSON.parse(init.body),
        input = JSON.parse(wire.messages.at(-1).content);
      if (wire.tools[0].function.name === 'review_owner_request') {
        reviews.push(input);
        // This fixture tests supplied evidence/decision enforcement, not model musical judgement.
        return response('review_owner_request', {
          verdict:
            input.projectedMechanics?.motion?.route?.orderedItems?.length === 19
              ? 'missing_edits'
              : 'complete',
        });
      }
      assert.notEqual(wire.tools[0].function.name, 'review_design');
      planners.push(wire);
      return planners.length === 1
        ? response('build_conveyor_route', {
            x: 2,
            y: 3,
            length: 19,
            notes,
            belt: '➡️',
            surface: '🎹',
            afterBuild: null,
          })
        : response('blocked', {
            detail: 'I need a complete supported score before finishing.',
            afterBuild: null,
          });
    },
  });
  await handler(true);
  assert.equal(reviews.length, 1);
  assert.equal(
    submissions.some(s => s.operations?.length),
    false,
    'the incomplete fragment must not be committed',
  );
  assert.equal(receipts.at(-1)[1], 'blocked');
  const evidence = reviews[0].projectedMechanics;
  assert.equal(evidence.sourceRevision, 4);
  assert.equal(evidence.motion.status, 'verified');
  assert.equal(evidence.motion.route.distance, 19);
  assert.deepEqual(
    evidence.motion.route.orderedItems.map(i => i.values.pitch + i.values.range),
    notes,
  );
  assert.equal(reviews[0].participantAfterBuild, null);
  assert.match(
    planners[0].messages[0].content,
    /Do not substitute an original or inspired variation/,
  );
});

test('whole review retains partial-mechanism, mixed wiring, and explicit short-work scope', async () => {
  const { reviewOwnerRequest } = await import('./world-work-review.mjs');
  const view = {
    revision: 9,
    floor: 0,
    area: { minX: 0, minY: 0, maxX: 12, maxY: 8 },
    chatPositions: { speaker: { x: 0, y: 0 } },
    items: [
      {
        id: '2,2,🎹',
        emoji: '🎹',
        x: 2,
        y: 2,
        configuration: { pitch: 'E', range: '4', sound: 'electric' },
      },
      { id: '9,6,➡️', emoji: '➡️', x: 9, y: 6 },
      { id: '5,2,🔘', emoji: '🔘', x: 5, y: 2 },
      { id: '6,2,💡', emoji: '💡', x: 6, y: 2 },
    ],
    palette: [
      {
        emoji: '🎹',
        walkable: true,
        conveyorRole: 'surface',
        configuration: { pitch: 'C', range: '4', sound: 'piano' },
      },
      { emoji: '➡️', walkable: true, conveyorRole: 'belt' },
      { emoji: '🪭', walkable: true, triggers: ['push'] },
      { emoji: '🔘', walkable: true, outputs: { arrived: { kind: 'event' } } },
      { emoji: '💡', inputs: { pulse: { kind: 'event' } } },
    ],
  };
  for (const kind of ['partial', 'mixed', 'short', 'scenery']) {
    const operations =
      kind === 'partial'
        ? [{ op: 'place', items: [{ x: 2, y: 4, emoji: '🪭' }] }]
        : kind === 'mixed'
          ? [
              { op: 'configure', id: '2,2,🎹', values: { pitch: 'F' } },
              {
                op: 'connect',
                source: '5,2,🔘',
                targets: ['6,2,💡'],
                output: 'arrived',
                input: 'pulse',
              },
            ]
          : kind === 'short'
            ? [
                {
                  op: 'place',
                  items: ['D', 'F', 'A'].map((pitch, i) => ({
                    x: 2 + i,
                    y: 4,
                    emoji: '🎹',
                    conveyorEmoji: '➡️',
                    values: { pitch, range: '4' },
                  })),
                },
              ]
            : [{ op: 'place', items: [{ x: 2, y: 4, emoji: '🌷' }] }];
    const request = {
      partial: 'Install the unfinished mechanism only; do not activate it or complete a ride.',
      mixed:
        'Retune the existing key to F4, preserving its timbre, and connect the pad arrival to the lamp pulse.',
      short: 'Place a short three-note original phrase D4, F4, A4 on a conveyor. No demonstration.',
      scenery: 'Place only a flower. Preserve the existing conveyor.',
    }[kind];
    let evidence;
    const options = {
      view,
      request,
      operations,
      afterBuild: null,
      committedGroups: [],
      historyComplete: true,
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 1000, maxOutputTokens: 2048, maxModelCalls: 3 },
      },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      fetchImpl: async (_, init) => {
        const wire = JSON.parse(init.body),
          input = JSON.parse(wire.messages.at(-1).content);
        assert.equal(input.request, request);
        assert.equal(input.participantAfterBuild, null);
        assert.match(
          wire.messages[0].content,
          /qualitative extent against the request, not recipe capacity/,
        );
        assert.match(
          wire.messages[0].content,
          /Require rhythm, duration or polyphony when specified or essential/,
        );
        assert.match(
          wire.messages[0].content,
          /does not prove duration, musical identity, authorship/,
        );
        assert.match(wire.messages[0].content, /Partial, inactive or maintenance/);
        evidence = input.projectedMechanics;
        return response('review_owner_request', { verdict: 'complete' });
      },
    };
    await reviewOwnerRequest(options);
    assert.equal(options.budget.calls, 1);
    if (kind === 'partial') {
      assert.equal(evidence.motion.status, 'unverified');
      assert.equal(evidence.motion.route, undefined);
    } else if (kind === 'short') {
      assert.equal(evidence.motion.status, 'verified');
      assert.equal(evidence.motion.route.distance, 3);
      assert.deepEqual(
        evidence.motion.route.orderedItems.map(i => i.values.pitch),
        ['D', 'F', 'A'],
      );
    } else {
      assert.equal(evidence.motion, null, 'untouched old motion does not certify the new work');
      if (kind === 'mixed') {
        assert.deepEqual(evidence.unprojectedOperations, ['connect']);
        assert.deepEqual(evidence.configuredItems[0].proposed.values, {
          pitch: 'F',
          range: '4',
          sound: 'electric',
        });
      }
    }
    // Evidence never overrides an independent reviewer's insufficiency verdict.
    options.fetchImpl = async () =>
      response('review_owner_request', { verdict: 'insufficient_evidence' });
    await assert.rejects(reviewOwnerRequest(options), { code: 'invalid_edit' });
  }
});
