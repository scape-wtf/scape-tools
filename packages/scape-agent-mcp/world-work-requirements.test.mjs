import assert from 'node:assert/strict';
import test from 'node:test';
import { ownerWorkHandler } from './world-work.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { reviewOwnerRequest } from './world-work-review.mjs';

const instruction = 'Set the receiver blue and connect the pad to it; then demonstrate it once.';
const configure = { op: 'configure', id: 's1', values: { color: '#0000ff' } };
const connect = { op: 'connect', source: 's0', targets: ['s1'], output: 'arrived', input: 'pulse' };
const response = (name, args) =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          tool_calls: [{ id: 'fixture-call', function: { name, arguments: JSON.stringify(args) } }],
        },
      },
    ],
  });

async function terminalEditTrial({
  earlierGroup = false,
  explicitQuestion = false,
  mayReport = true,
  cancel = false,
  budgetExhausted = false,
} = {}) {
  const controller = new AbortController();
  const rawError = budgetExhausted
    ? 'The runner reached its model request budget.'
    : 'Use the documented scene operation fields. Operation 1 has an invalid disconnect field.';
  const question = 'Which flower should I move?';
  const submissions = [],
    receipts = [],
    bubbles = [],
    requests = [],
    authorityResults = [],
    saved = [];
  let step = 0,
    revision = 1;
  const handler = ownerWorkHandler({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'fixture' },
      limits: { maxModelCalls: 20, turnTimeoutMs: 2000 },
    }),
    budget: { calls: budgetExhausted ? 20 : 0 },
    signal: controller.signal,
    log() {},
    mayReportWork: () => mayReport,
    onFinished: (...args) => receipts.push(args),
    tools: {
      call: async (name, args) => {
        if (name === 'scape_speak') {
          bubbles.push(args.text);
          return {};
        }
        if (args.action === 'inspect')
          return {
            job: 'terminal-edit',
            step,
            revision,
            chat: true,
            instruction: explicitQuestion
              ? 'Move the flower.'
              : earlierGroup
                ? 'Place a flower at (2, 2), then a flower at (3, 2).'
                : 'Place a flower at (2, 2).',
            items: saved.map(item => ({ ...item, id: `${item.x},${item.y},${item.emoji}` })),
            palette: [],
          };
        submissions.push(structuredClone(args));
        if (args.operations?.length) {
          if (earlierGroup && step === 0) {
            saved.push(...args.operations[0].items);
            step++;
            revision++;
            return { status: 'working', step, revision, detail: 'Saved the first flower.' };
          }
          throw Object.assign(new Error(rawError), { code: 'invalid_edit' });
        }
        const result = {
          status: 'blocked',
          step,
          revision,
          detail: (step ? 'Saved the first flower.\n' : '') + args.detail,
        };
        authorityResults.push(result);
        if (cancel) controller.abort();
        return result;
      },
    },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      if (body.tools[0].function.name === 'review_owner_request') {
        const input = JSON.parse(body.messages.at(-1).content);
        return response('review_owner_request', {
          verdict: input.final ? 'complete' : 'valid_progress',
        });
      }
      if (explicitQuestion) return response('blocked', { detail: question, afterBuild: null });
      return response('finish', {
        operations: [{ op: 'place', items: [{ emoji: '🌷', x: step ? 3 : 2, y: 2 }] }],
        more: earlierGroup && step === 0,
        afterBuild: null,
      });
    },
  });
  await handler(true);
  if (earlierGroup) await handler(true);
  return { rawError, question, submissions, receipts, bubbles, requests, authorityResults, saved };
}

test('BUG-619: exhausted validation keeps diagnostic detail private and publishes an honest incomplete status', async () => {
  for (const earlierGroup of [false, true]) {
    const result = await terminalEditTrial({ earlierGroup });
    assert.match(result.bubbles[0], /couldn’t prepare this change correctly/);
    assert.match(result.bubbles[0], /smaller part first/);
    assert.match(
      result.bubbles[0],
      earlierGroup ? /earlier changes are still there/ : /No changes were saved/,
    );
    assert.doesNotMatch(result.bubbles[0], /disconnect|Operation 1|invalid/);
    assert.equal(result.receipts.length, 1);
    assert.equal(result.receipts[0][4].detail, result.bubbles[0]);
    assert.equal(result.submissions.at(-1).status, 'blocked');
    assert.equal(result.submissions.at(-1).detail, result.rawError);
    assert.ok(result.submissions.every(body => !Object.hasOwn(body, 'publicDetail')));
    assert.equal(
      result.authorityResults[0].detail,
      (earlierGroup ? 'Saved the first flower.\n' : '') + result.rawError,
    );
    assert.ok(
      result.requests.some(request => JSON.stringify(request.messages).includes(result.rawError)),
      'private repair must retain actionable authority feedback',
    );
    assert.deepEqual(result.saved, earlierGroup ? [{ emoji: '🌷', x: 2, y: 2 }] : []);
  }
});

test('BUG-619: explicit blocked questions and publication retirement retain their existing semantics', async () => {
  const question = await terminalEditTrial({ explicitQuestion: true });
  assert.deepEqual(question.bubbles, [question.question]);
  assert.equal(question.receipts[0][4].detail, question.question);
  for (const options of [{ mayReport: false }, { cancel: true }]) {
    const result = await terminalEditTrial(options);
    assert.deepEqual(result.bubbles, []);
    assert.equal(result.authorityResults[0].detail, result.rawError);
    assert.equal(result.receipts.length, options.cancel ? 0 : 1);
  }
});

test('BUG-619: an exhausted model budget publishes the same safe status without another provider call', async () => {
  const result = await terminalEditTrial({ budgetExhausted: true });
  assert.match(result.bubbles[0], /reached my work limit/);
  assert.match(result.bubbles[0], /fresh session/);
  assert.equal(result.receipts[0][4].detail, result.bubbles[0]);
  assert.deepEqual(result.requests, []);
  assert.equal(result.submissions.length, 1);
  assert.equal(result.submissions[0].detail, 'The runner reached its model request budget.');
  assert.equal(Object.hasOwn(result.submissions[0], 'publicDetail'), false);
  assert.equal(result.authorityResults[0].detail, result.rawError);
});

test('BUG-613: preserving wires permits a reviewed placement without inventing wiring work', async () => {
  for (const request of [
    'Place a blue tile at (4, 4). Keep every existing object, setting and wire unchanged.',
    'Place a blue tile at (4, 4). Keep every existing object, setting and wire unchanged. All-or-nothing.',
    'Place a blue tile at (4, 4). Keep every existing object, setting and wire unchanged and intact. All-or-nothing.',
    'Place a blue tile at (4, 4). Keep every existing object, setting and wire connected to the lamp. All-or-nothing.',
  ]) {
    const operations = [{ op: 'place', items: [{ emoji: '🟦', x: 4, y: 4 }] }];
    const commits = [],
      reviews = [],
      plans = [];
    const handler = ownerWorkHandler({
      config: parseAgentConfig({
        name: 'Scout',
        provider: { type: 'openrouter', model: 'fixture' },
        limits: { maxModelCalls: 4, turnTimeoutMs: 2000 },
      }),
      budget: { calls: 0 },
      signal: new AbortController().signal,
      log() {},
      onFinished() {},
      tools: {
        call: async (name, args) => {
          if (name !== 'scape_world_work') return {};
          if (args.action === 'inspect')
            return {
              job: 'preservation',
              step: 0,
              revision: 1,
              chat: true,
              instruction: request,
              items: [
                {
                  id: '1,1,🔘',
                  objectId: 'old-switch',
                  emoji: '🔘',
                  x: 1,
                  y: 1,
                  connections: [{ output: 'occupied', target: 'old-lamp', input: 'power' }],
                },
                {
                  id: '2,1,🏮',
                  objectId: 'old-lamp',
                  emoji: '🏮',
                  x: 2,
                  y: 1,
                  configuration: { color: '#ffaa00' },
                },
              ],
              palette: [],
            };
          commits.push(args);
          return { status: args.status ?? 'complete', revision: 2 };
        },
      },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.tools[0].function.name === 'review_owner_request') {
          const input = JSON.parse(body.messages.at(-1).content);
          assert.equal(input.request, request);
          reviews.push(input);
          return response('review_owner_request', { verdict: 'complete' });
        }
        plans.push(body);
        return response('finish', { operations, more: false, afterBuild: null });
      },
    });
    await handler(true);
    assert.equal(reviews.length, 1, request);
    assert.equal(plans.length, 1, request);
    assert.equal(commits.length, 1, request);
    assert.deepEqual(commits[0].operations, operations, request);
  }
});

test('BUG-613: real connect and disconnect clauses still require the complete atomic edit', async () => {
  const place = { op: 'place', items: [{ emoji: '🔘', x: 4, y: 4 }] };
  const connection = { source: '4,4,🔘', targets: ['s1'], output: 'occupied', input: 'power' };
  for (const [request, required, semantic] of [
    ['Place a switch and wire it to the receiver.', 'connect'],
    ['Place a switch. Keep its position fixed and connect it to the receiver.', 'connect'],
    ['Place a switch. Keep its position fixed and wire it to the receiver.', 'connect', true],
    ['Place a switch. Keep its position fixed and then wire it to the receiver.', 'connect'],
    ['Place a switch. Keep its position fixed; wire it to the receiver.', 'connect'],
    [
      'Place a switch. Keep every old setting and wire unchanged. Then link the switch to the receiver.',
      'connect',
    ],
    ['Place a switch and disconnect the old receiver. All-or-nothing.', 'disconnect'],
  ]) {
    const commits = [],
      reviews = [],
      plans = [];
    const requiredOperation = {
      op: required,
      ...connection,
      ...(required === 'disconnect' ? { source: 's0' } : {}),
    };
    const handler = ownerWorkHandler({
      config: parseAgentConfig({
        name: 'Scout',
        provider: { type: 'openrouter', model: 'fixture' },
        limits: { maxModelCalls: 5, turnTimeoutMs: 2000 },
      }),
      budget: { calls: 0 },
      signal: new AbortController().signal,
      log() {},
      onFinished() {},
      tools: {
        call: async (name, args) => {
          if (name !== 'scape_world_work') return {};
          if (args.action === 'inspect')
            return {
              job: 'atomic-wiring',
              step: 0,
              revision: 1,
              chat: true,
              instruction: request,
              items: [
                {
                  id: '3,4,🔘',
                  objectId: 'old-switch',
                  emoji: '🔘',
                  x: 3,
                  y: 4,
                  connections: [{ output: 'occupied', target: 'receiver', input: 'power' }],
                },
                { id: '5,4,🏮', objectId: 'receiver', emoji: '🏮', x: 5, y: 4 },
              ],
              palette: [],
            };
          commits.push(args);
          return { status: args.status ?? 'complete', revision: 2 };
        },
      },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.tools[0].function.name === 'review_owner_request') {
          if (!semantic)
            assert.equal(plans.length, 2, 'unambiguous incomplete proposal must not reach review');
          assert.equal(commits.length, 0, 'no partial edits may be saved');
          const input = JSON.parse(body.messages.at(-1).content);
          assert.equal(input.request, request);
          reviews.push(input);
          return response('review_owner_request', {
            verdict: semantic && plans.length === 1 ? 'missing_edits' : 'complete',
          });
        }
        plans.push(body);
        if (plans.length === 2)
          assert.match(
            JSON.stringify(body.messages),
            semantic
              ? /omits a requested change/
              : required === 'connect'
                ? /missing its requested connection/
                : /succeed together/,
          );
        const operations =
          plans.length === 1
            ? [place, ...(required === 'disconnect' ? [{ op: 'connect', ...connection }] : [])]
            : [place, requiredOperation];
        return response('finish', { operations, more: false, afterBuild: null });
      },
    });
    await handler(true);
    assert.equal(plans.length, 2, request);
    assert.equal(reviews.length, semantic ? 2 : 1, request);
    assert.equal(commits.length, 1, request);
    assert.deepEqual(
      commits[0].operations,
      [
        place,
        {
          ...requiredOperation,
          source: required === 'disconnect' ? '3,4,🔘' : '4,4,🔘',
          targets: ['5,4,🏮'],
        },
      ],
      request,
    );
  }
});

async function trial({
  incomplete = 'edit',
  verdicts = ['complete'],
  retire,
  forbiddenIntermediate = false,
} = {}) {
  const controller = new AbortController();
  const requests = [],
    submissions = [],
    receipts = [],
    speech = [];
  let revision = 1,
    done = false,
    plans = 0,
    reviews = 0,
    handler;
  const view = () => ({
    job: 'requirements-job',
    step: 0,
    revision,
    build: 'fixture',
    chat: true,
    instruction,
    items: [
      {
        id: '1,2,🪶',
        objectId: 'pad-id',
        emoji: '🪶',
        x: 1,
        y: 2,
        outputs: [{ name: 'arrived', kind: 'event' }],
      },
      {
        id: '3,2,🪔',
        objectId: 'light-id',
        emoji: '🪔',
        x: 3,
        y: 2,
        inputs: [{ name: 'pulse', kind: 'event' }],
        configuration: { color: '#ffffff' },
      },
    ],
    palette: [],
  });
  handler = ownerWorkHandler({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'chat' },
      models: { planning: 'planner', review: 'anthropic/claude-sonnet-5.5' },
      limits: { maxModelCalls: 10, turnTimeoutMs: 1000 },
    }),
    apiKey: 'fixture-key',
    budget: { calls: 0 },
    signal: controller.signal,
    log() {},
    onFinished: (...args) => receipts.push(args),
    tools: {
      call: async (name, args) => {
        if (name !== 'scape_world_work') {
          if (name === 'scape_speak') speech.push(args.text);
          return {};
        }
        if (args.action === 'inspect') return done ? {} : view();
        submissions.push(args);
        if (retire === 'submit') await handler(false, 'requirements-job');
        done = true;
        return { status: args.status ?? 'complete', revision: revision + 1 };
      },
    },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      if (body.tools[0].function.name === 'review_owner_request') {
        assert.equal(body.model, 'anthropic/claude-sonnet-5.5');
        assert.equal(body.tool_choice, 'auto');
        const input = JSON.parse(body.messages.at(-1).content);
        assert.equal(input.request, instruction);
        if (retire === 'cancel') await handler(false, 'requirements-job');
        if (retire === 'revision' && reviews === 0) revision++;
        return response('review_owner_request', {
          verdict: verdicts[Math.min(reviews++, verdicts.length - 1)],
        });
      }
      assert.equal(body.model, 'planner');
      plans++;
      return response('finish', {
        operations:
          plans === 1 && forbiddenIntermediate
            ? [{ op: 'remove', ids: ['s0'] }]
            : plans === 1 && incomplete === 'edit'
              ? [configure]
              : [configure, connect],
        more: plans === 1 && forbiddenIntermediate,
        afterBuild: plans === 1 && incomplete === 'continuation' ? null : 'c0',
      });
    },
  });
  await handler(true);
  return { requests, submissions, receipts, plans, reviews, speech };
}

test('whole-request review rejects an omitted edit before a final commit, then accepts the repaired plan', async () => {
  const result = await trial({ verdicts: ['missing_edits', 'complete'] });
  assert.equal(result.reviews, 2);
  assert.equal(result.plans, 2);
  assert.equal(result.submissions.length, 1);
  assert.equal(result.submissions[0].operations.length, 2);
  assert.equal(result.receipts[0][2], 'demonstrate it once.');
});

test('whole-request review catches a false null continuation without a fixture-specific verb rule', async () => {
  const result = await trial({
    incomplete: 'continuation',
    verdicts: ['missing_continuation', 'complete'],
  });
  assert.equal(result.reviews, 2);
  assert.equal(result.submissions.length, 1);
  assert.equal(result.receipts[0][2], 'demonstrate it once.');
});

test('a rejected whole request cannot commit its otherwise valid operations', async () => {
  const result = await trial({ verdicts: ['missing_edits'] });
  assert.ok(result.reviews > 0);
  assert.equal(result.submissions.filter(args => args.operations).length, 0);
  assert.equal(result.submissions.at(-1).status, 'blocked');
});

test('cancellation during whole-request review cannot submit or revive the old request', async () => {
  const result = await trial({ incomplete: false, retire: 'cancel' });
  assert.equal(result.reviews, 1);
  assert.equal(result.submissions.length, 0);
  assert.equal(result.receipts.length, 0);
});

test('a changed authority revision invalidates a delayed review before submission', async () => {
  const result = await trial({ incomplete: false, retire: 'revision' });
  assert.equal(result.reviews, 2);
  assert.equal(result.submissions.length, 1);
  assert.equal(result.submissions[0].revision, 2);
});

test('an intermediate group cannot violate preservation before the final completeness review', async () => {
  const result = await trial({
    forbiddenIntermediate: true,
    verdicts: ['constraint_violation', 'complete'],
  });
  assert.equal(result.reviews, 2);
  assert.equal(result.submissions.length, 1);
  assert.ok(result.submissions[0].operations.every(op => op.op !== 'remove'));
});

test('saving edits does not publish an unqualified completion while a participant action remains', async () => {
  const result = await trial({ incomplete: false });
  assert.equal(result.submissions.length, 1);
  assert.deepEqual(result.speech, [
    'The changes are saved. The requested follow-up action is still pending.',
  ]);
});

test('historical committed operations are not rebound to a new object occupying the same scene reference', async () => {
  const historicalId = '1,2,🪶';
  await reviewOwnerRequest({
    view: {
      items: [{ id: historicalId, objectId: 'replacement-object', emoji: '🪶', x: 1, y: 2 }],
      palette: [],
      revision: 3,
    },
    request: 'Finish the remaining changes.',
    operations: [{ op: 'configure', id: historicalId, values: { label: 'current' } }],
    afterBuild: null,
    committedGroups: [
      {
        step: 0,
        sourceRevision: 1,
        revision: 2,
        operations: [{ op: 'move', ids: [historicalId], dx: 1, dy: 0 }],
      },
    ],
    historyComplete: true,
    config: parseAgentConfig(rawReviewConfig()),
    budget: { calls: 0 },
    signal: new AbortController().signal,
    fetchImpl: async (_url, init) => {
      const input = JSON.parse(JSON.parse(init.body).messages.at(-1).content);
      assert.equal(input.proposedOperations[0].id, 's0');
      assert.equal(input.committedGroups[0].operations[0].ids[0], historicalId);
      return response('review_owner_request', { verdict: 'complete' });
    },
  });
});

function rawReviewConfig() {
  return { name: 'Scout', provider: { type: 'openrouter', model: 'reviewer' } };
}

test('a receipt arriving after cancellation cannot publish or restart participant work', async () => {
  const result = await trial({ incomplete: false, retire: 'submit' });
  assert.equal(result.submissions.length, 1);
  assert.equal(result.receipts.length, 0);
  assert.equal(result.speech.length, 0);
});

async function inspectionRepairTrial({
  forever = false,
  cancel = false,
  missingEvidence = false,
  reviewVerdict = 'insufficient_evidence',
  callBudget = 30,
} = {}) {
  const controller = new AbortController();
  const commits = [],
    bubbles = [],
    reviews = [],
    plans = [];
  let planning = 0,
    inspections = 0;
  const view = () => ({
    job: 'piano-extension',
    step: 0,
    revision: 1,
    build: 'same-build',
    chat: true,
    instruction: 'Make the piano score longer on the conveyor.',
    items: [
      {
        id: '0,0,🎹',
        x: 0,
        y: 0,
        emoji: '🎹',
        conveyorEmoji: '➡️',
        configuration: { pitch: 'C', range: '4', sound: 'warm' },
      },
    ],
    palette: [
      { emoji: '🎹', label: 'Piano', configuration: { pitch: 'C', range: '4', sound: 'classic' } },
    ],
  });
  const handler = ownerWorkHandler({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'fixture' },
      limits: { maxModelCalls: callBudget, turnTimeoutMs: 2000 },
    }),
    signal: controller.signal,
    budget: { calls: 0 },
    log() {},
    onFinished() {},
    tools: {
      call: async (name, args) => {
        if (name === 'scape_speak') {
          bubbles.push(args.text);
          return {};
        }
        if (args.action === 'inspect') {
          inspections++;
          return view();
        }
        commits.push(structuredClone(args));
        return {
          status: args.status ?? 'complete',
          revision: 2,
          detail: args.detail ?? 'Extended the score.',
        };
      },
    },
    fetchImpl: async (_url, init) => {
      const request = JSON.parse(init.body);
      if (request.tools[0].function.name === 'review_owner_request') {
        const input = JSON.parse(request.messages.at(-1).content);
        reviews.push(input);
        assert.equal(input.currentScene.items[0].configuration.sound, 'warm');
        if (reviews.length < 3 || missingEvidence)
          return response('review_owner_request', {
            verdict: reviewVerdict,
            reason: 'private-scene-reference s0 needs another inspection',
          });
        return response('review_owner_request', { verdict: 'complete' });
      }
      planning++;
      plans.push(request);
      if (cancel && planning === 4) controller.abort();
      if (planning <= 4 || forever) return response('inspect_area', { x: planning, y: 0 });
      return response('place_gizmos', {
        items: [
          {
            x: 1,
            y: 0,
            emoji: '🎹',
            conveyorEmoji: '➡️',
            values: { pitch: 'E', range: '4', sound: 'warm' },
          },
        ],
        more: false,
        afterBuild: null,
      });
    },
  });
  await handler(true);
  return { commits, bubbles, reviews, plans, planning, inspections };
}

test('BUG-651: inspections leave enough proposal attempts to repair and commit a piano extension', async () => {
  const result = await inspectionRepairTrial();
  assert.equal(result.reviews.length, 3);
  assert.equal(result.commits.length, 1, 'rejected proposals never reach scene authority');
  assert.equal(result.commits[0].operations[0].op, 'place');
  assert.equal(result.commits[0].operations[0].items[0].values.pitch, 'E');
  assert.equal(result.commits[0].status, undefined);
});

test('BUG-651: repeated inspection is bounded and cancellation cannot publish or save', async () => {
  const loop = await inspectionRepairTrial({ forever: true });
  assert.ok(loop.planning <= 13, 'inspection and failed-proposal budgets both remain bounded');
  assert.equal(loop.commits.length, 1);
  assert.equal(loop.commits[0].status, 'blocked');
  const cancelled = await inspectionRepairTrial({ cancel: true });
  assert.deepEqual(cancelled.commits, []);
  assert.deepEqual(cancelled.bubbles, []);
});

test('BUG-651: an unresolved evidence gap explains the blocker and next step without leaking review text', async () => {
  const result = await inspectionRepairTrial({ missingEvidence: true });
  assert.equal(result.commits[0].status, 'blocked');
  assert.match(result.bubbles[0], /confirm the existing setup/i);
  assert.match(result.bubbles[0], /smaller section/i);
  assert.doesNotMatch(result.bubbles[0], /private-scene-reference|s0|insufficient_evidence/);
});

test('BUG-651: discovery cannot bypass the configured provider budget or keep read tools after its cap', async () => {
  const result = await inspectionRepairTrial({ callBudget: 2 });
  assert.equal(result.planning, 2);
  assert.equal(result.commits[0].status, 'blocked');
  assert.match(result.bubbles[0], /work limit/);
  const loop = await inspectionRepairTrial({ forever: true });
  assert.equal(loop.plans.length, 13);
  assert.ok(
    loop.plans
      .slice(8)
      .every(request => !request.tools.some(t => t.function.name === 'inspect_area')),
  );
});

test('BUG-651: rejected plans report the known issue without inventing a preservation failure', async () => {
  for (const [reviewVerdict, expected] of [
    ['missing_edits', /left out part/],
    ['missing_continuation', /both the build and the action/],
    ['constraint_violation', /requirement of your request/],
    ['unsupported_addition', /didn’t ask for/],
  ]) {
    const result = await inspectionRepairTrial({ missingEvidence: true, reviewVerdict });
    assert.match(result.bubbles[0], expected);
    assert.match(result.bubbles[0], /smaller part first/);
    assert.doesNotMatch(result.bubbles[0], /private-scene-reference|s0/);
    assert.ok(result.bubbles[0].length <= 320);
    assert.equal(result.commits.length, 1);
    assert.equal(result.commits[0].status, 'blocked');
  }
});
