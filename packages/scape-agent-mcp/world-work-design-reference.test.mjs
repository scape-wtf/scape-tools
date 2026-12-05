import assert from 'node:assert/strict';
import test from 'node:test';
import { ownerWorkHandler } from './world-work.mjs';
const claim = {
  work: 'Requested study',
  creator: 'Named author',
  adaptation: 'Opening three-note excerpt; pitches only, not the full work.',
};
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
async function run({
  reference = claim,
  verdict = 'complete',
  omitSecond = false,
  stale = false,
  cancel = false,
} = {}) {
  const controller = new AbortController(),
    submissions = [],
    reviews = [],
    planners = [],
    receipts = [];
  const view = {
    job: 'reference-job',
    step: 0,
    revision: 3,
    build: null,
    floor: 0,
    chat: true,
    experienceReview: true,
    instruction:
      'Build a piano conveyor route with three notes using an opening excerpt of Requested study by Named author.',
    area: { minX: 0, minY: 0, maxX: 12, maxY: 8 },
    items: [],
    chatPositions: { speaker: { x: 0, y: 0 }, agent: { x: 0, y: 1 } },
    palette: [
      {
        emoji: '🎹',
        type: 'scape.piano',
        version: 1,
        conveyorRole: 'surface',
        walkable: true,
        configuration: { pitch: 'C', range: '4' },
      },
      {
        emoji: '➡️',
        type: 'scape.conveyor-right',
        version: 1,
        conveyorRole: 'belt',
        walkable: true,
        rideMotion: { push: { x: 1, y: 0 }, travel: null },
      },
    ],
  };
  let revision = 3;
  const handler = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { maxModelCalls: 12, maxOutputTokens: 2048, turnTimeoutMs: 1000 },
    },
    budget: { calls: 0 },
    signal: controller.signal,
    log() {},
    onFinished: (...args) => receipts.push(args),
    tools: {
      call: async (name, args) => {
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect') return { ...view, revision };
        submissions.push(args);
        return { status: args.status ?? 'complete', revision: revision + 1 };
      },
    },
    fetchImpl: async (_, init) => {
      const wire = JSON.parse(init.body),
        input = JSON.parse(wire.messages.at(-1).content);
      if (wire.tools[0].function.name === 'review_owner_request') {
        reviews.push(input);
        if (stale) revision++;
        if (cancel) controller.abort();
        return response('review_owner_request', {
          verdict: omitSecond && reviews.length === 1 ? 'missing_edits' : verdict,
        });
      }
      planners.push(wire);
      if (planners.length > 1 && !omitSecond)
        return response('blocked', {
          detail: 'The proposal needs clarification.',
          afterBuild: null,
        });
      return response('build_conveyor_route', {
        x: 2,
        y: 3,
        length: 3,
        notes: ['C4', 'E4', 'G4'],
        belt: '➡️',
        surface: '🎹',
        afterBuild: null,
        ...(omitSecond && planners.length > 1 ? {} : { designReference: reference }),
      });
    },
  });
  await handler(true);
  if (cancel) assert.equal(controller.signal.aborted, true);
  return { view, submissions, reviews, planners, receipts };
}
test('named-work proposal context reaches actual whole review without entering authority operations or receipts', async () => {
  const trial = await run();
  assert.ok(
    trial.reviews.length,
    JSON.stringify(
      trial.planners.map(p => ({
        feedback: JSON.parse(p.messages.at(-1).content).feedback,
        tools: p.tools.map(t => t.function.name),
      })),
    ),
  );
  assert.deepEqual(trial.reviews[0].proposalReference, {
    source: 'planner_proposal',
    job: trial.view.job,
    step: 0,
    revision: 3,
    request: trial.view.instruction,
    reference: claim,
  });
  assert.deepEqual(
    trial.reviews[0].projectedMechanics.motion.route.orderedItems.map(i => i.values.pitch),
    ['C', 'E', 'G'],
  );
  assert.equal(trial.submissions.filter(s => s.operations?.length).length, 1);
  assert.ok(!JSON.stringify(trial.submissions).includes(claim.adaptation));
  assert.ok(!JSON.stringify(trial.receipts).includes(claim.adaptation));
  const schema = trial.planners[0].tools.find(t => t.function.name === 'build_conveyor_route')
    .function.parameters.properties.designReference;
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.work.maxLength, 120);
});

test('reference claims cannot override rejection or survive an unrelated replacement proposal', async () => {
  const rejected = await run({ verdict: 'insufficient_evidence' });
  assert.equal(rejected.reviews.length, 1);
  assert.equal(
    rejected.submissions.some(s => s.operations?.length),
    false,
  );
  const replaced = await run({ omitSecond: true });
  assert.equal(replaced.reviews.length, 2);
  assert.deepEqual(replaced.reviews[0].proposalReference.reference, claim);
  assert.equal(replaced.reviews[1].proposalReference, undefined);
  assert.equal(replaced.submissions.filter(s => s.operations?.length).length, 1);
});

test('invalid reference shape, lengths and claimed provenance fail before review or mutation', async () => {
  for (const reference of [
    null,
    [],
    7,
    {},
    { work: '' },
    { work: 'x'.repeat(121) },
    { work: 'a', creator: 'x'.repeat(81) },
    { work: 'a', adaptation: 'x'.repeat(241) },
    { work: 'a\nB' },
    { work: 'a\u2028B' },
    { work: 'a', source: 'authority' },
    { work: 'a', revision: 3 },
  ]) {
    const trial = await run({ reference });
    assert.equal(trial.reviews.length, 0);
    assert.equal(
      trial.submissions.some(s => s.operations?.length),
      false,
    );
  }
});

test('delayed reference review remains subject to revision and cancellation guards', async () => {
  for (const options of [{ stale: true }, { cancel: true }]) {
    const trial = await run(options);
    assert.equal(trial.reviews.length, 1);
    assert.equal(
      trial.submissions.some(s => s.operations?.length),
      false,
    );
    assert.equal(
      trial.receipts.some(receipt => receipt[1] === 'complete'),
      false,
    );
  }
});

for (const staleDraft of [false, true])
  test(`only a current unsaved draft inherits its reference: changed revision ${staleDraft}`, async () => {
    const controller = new AbortController(),
      designReviews = [],
      ownerReviews = [],
      submissions = [],
      planners = [];
    let placed = false,
      sceneRevision = 5;
    const view = {
      job: 'draft-reference',
      step: 0,
      revision: 5,
      build: null,
      floor: 0,
      chat: true,
      experienceReview: true,
      instruction: 'Build a piano conveyor route using an adaptation of Requested study.',
      area: { minX: 0, minY: 0, maxX: 12, maxY: 8 },
      items: [],
      chatPositions: { speaker: { x: 0, y: 0 }, agent: { x: 0, y: 1 } },
      palette: [
        {
          emoji: '🎹',
          type: 'scape.piano',
          version: 1,
          conveyorRole: 'surface',
          walkable: true,
          configuration: { pitch: 'C', range: '4' },
        },
        {
          emoji: '➡️',
          type: 'scape.conveyor-right',
          version: 1,
          conveyorRole: 'belt',
          walkable: true,
          rideMotion: { push: { x: 1, y: 0 }, travel: null },
        },
      ],
    };
    const handler = ownerWorkHandler({
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { maxModelCalls: 10, maxOutputTokens: 2048, turnTimeoutMs: 1000 },
      },
      budget: { calls: 0 },
      signal: controller.signal,
      log() {},
      onFinished() {},
      tools: {
        call: async (name, args) => {
          if (name === 'scape_speak') return {};
          if (args.action === 'inspect') return { ...view, revision: sceneRevision };
          submissions.push(args);
          return { status: 'complete', revision: 6 };
        },
      },
      fetchImpl: async (_, init) => {
        const wire = JSON.parse(init.body),
          input = JSON.parse(wire.messages.at(-1).content);
        if (wire.tools[0].function.name === 'review_design') {
          designReviews.push(input);
          if (staleDraft) sceneRevision++;
          return response('review_design', {
            ready: designReviews.length > 1,
            roles: [],
            feedback: 'Change the first pitch to D4.',
          });
        }
        if (wire.tools[0].function.name === 'review_owner_request') {
          ownerReviews.push(input);
          return response('review_owner_request', { verdict: 'complete' });
        }
        planners.push(wire);
        if (!placed) {
          if (!wire.tools.some(t => t.function.name === 'place_layout'))
            return response('use_general_editor', {});
          placed = true;
          return response('place_layout', {
            x: 2,
            y: 3,
            rows: ['ABC'],
            legend: Object.fromEntries(
              ['C', 'E', 'G'].map((pitch, i) => [
                'ABC'[i],
                { emoji: '🎹', conveyorEmoji: '➡️', values: { pitch, range: '4' } },
              ]),
            ),
            designExperience: true,
            designReference: claim,
            afterBuild: null,
            more: false,
          });
        }
        if (staleDraft) {
          assert.ok(!wire.tools.some(t => t.function.name === 'amend_design'));
          return response('blocked', {
            detail: 'The draft changed; please clarify the current proposal.',
            afterBuild: null,
          });
        }
        assert.ok(wire.tools.some(t => t.function.name === 'amend_design'));
        return response('amend_design', {
          cells: [
            { x: 2, y: 3, emoji: '🎹', conveyorEmoji: '➡️', values: { pitch: 'D', range: '4' } },
          ],
          afterBuild: null,
        });
      },
    });
    await handler(true);
    if (staleDraft) {
      assert.equal(designReviews.length, 1);
      assert.equal(ownerReviews.length, 0);
      assert.equal(
        submissions.some(s => s.operations?.length),
        false,
      );
      return;
    }
    assert.equal(designReviews.length, 2);
    assert.deepEqual(
      designReviews.map(r => r.proposalReference.reference),
      [claim, claim],
    );
    assert.deepEqual(ownerReviews[0].proposalReference.reference, claim);
    assert.equal(ownerReviews[0].proposalReference.revision, 5);
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0].operations[0].items[0].values.pitch, 'D');
    assert.ok(!JSON.stringify(submissions).includes(claim.adaptation));
  });

test('multipart reference remains with its exact preflighted drop across acknowledgement recovery, never a changed scene', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  for (const mode of ['acknowledged', 'lost_ack', 'stale_revision']) {
    const applied = [],
      reviews = [],
      submitted = [];
    let step = 0,
      terminal,
      receipt,
      revisionDelta = 0;
    const instruction = 'Place the full premade Nyan Cat with top-left at x=2, y=3.';
    const reference = {
      work: 'Nyan Cat',
      adaptation: 'Complete catalog premade, retaining every section.',
    };
    const work = ownerWorkHandler({
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 1000, maxModelCalls: 8, maxOutputTokens: 2048 },
      },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      log() {},
      onFinished() {},
      tools: {
        call: async (name, args) => {
          if (name === 'scape_speak') return {};
          if (args.action === 'inspect') {
            const x = args.x ?? 12,
              y = args.y ?? 13;
            return {
              job: 'reference-drop',
              step,
              revision: step + 1 + revisionDelta,
              instruction,
              chat: true,
              items: [],
              bounds: { minX: 0, minY: 0, maxX: 63, maxY: 39 },
              area: { minX: x - 10, minY: y - 10, maxX: x + 10, maxY: y + 10 },
              palette: [],
              floor: 0,
            };
          }
          submitted.push(structuredClone(args));
          assert.ok(!JSON.stringify(args).includes(reference.adaptation));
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
          if (step === 1 && mode === 'lost_ack') {
            receipt = structuredClone(args);
            throw Error('lost acknowledgement');
          }
          if (step === 1 && mode === 'stale_revision') revisionDelta = 1;
          if (!args.more) terminal = 'complete';
          return { status: terminal ?? 'working', step, revision: step + 1 };
        },
      },
      fetchImpl: async (_, init) => {
        const wire = JSON.parse(init.body),
          input = JSON.parse(wire.messages.at(-1).content);
        if (wire.tools[0].function.name === 'review_owner_request') {
          reviews.push(input);
          assert.equal(input.proposalReference.job, 'reference-drop');
          assert.equal(input.proposalReference.step, step);
          assert.equal(input.proposalReference.revision, step + 1);
          assert.equal(input.proposalReference.request, instruction);
          assert.deepEqual(input.proposalReference.reference, reference);
          return response('review_owner_request', {
            verdict: input.final ? 'complete' : 'valid_progress',
          });
        }
        return response('place_premade_drop', {
          drop: 'nyan-cat',
          x: 2,
          y: 3,
          afterBuild: null,
          designReference: reference,
        });
      },
    });
    await work(true);
    if (mode === 'lost_ack') {
      assert.equal(step, 1);
      t.mock.timers.tick(5001);
      await work(true);
    }
    if (mode === 'stale_revision') {
      assert.equal(terminal, 'blocked');
      assert.equal(step, 1);
      assert.equal(reviews.length, 1);
    } else {
      assert.equal(terminal, 'complete');
      assert.equal(step, 3);
      assert.equal(reviews.length, 3);
      assert.equal(applied.length, 812);
      assert.equal(new Set(applied.map(p => `${p.x},${p.y}`)).size, 812);
    }
  }
});
