import assert from 'node:assert/strict';
import test from 'node:test';
import { ownerWorkHandler } from './world-work.mjs';
import { reviewOwnerRequest } from './world-work-review.mjs';

const config = {
  provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
  limits: { turnTimeoutMs: 1000, maxOutputTokens: 2048, maxModelCalls: 6 },
};
const view = {
  job: 'repair-evidence',
  step: 0,
  revision: 1,
  floor: 0,
  build: null,
  chat: true,
  instruction: 'Place flowers at (2, 3) and (3, 3).',
  area: { minX: 0, minY: 0, maxX: 8, maxY: 8 },
  items: [],
  palette: [],
};
const response = (name, args) =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          tool_calls: [
            {
              id: 'review-fixture',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
      },
    ],
  });
const operations = count => [
  {
    op: 'place',
    items: Array.from({ length: count }, (_, i) => ({ emoji: '🌷', x: 2 + i, y: 3 })),
  },
];

function trial(args, overrides = {}) {
  const events = [],
    wires = [];
  const options = {
    view,
    request: view.instruction,
    operations: operations(1),
    afterBuild: null,
    committedGroups: [],
    historyComplete: true,
    config,
    budget: { calls: 0 },
    signal: new AbortController().signal,
    onDiagnostic: (event, fields) => events.push({ event, ...fields }),
    fetchImpl: async (_url, init) => {
      wires.push(JSON.parse(init.body));
      return response('review_owner_request', args);
    },
    ...overrides,
  };
  return { events, wires, options, run: () => reviewOwnerRequest(options) };
}

for (const verbose of [false, true])
  test(`BUG635 ${verbose ? 'verbose' : 'concise'} rejection reaches the actual planner before any save`, async () => {
    const repair = 'Add the second requested flower at (3, 3), keeping the first at (2, 3).';
    const reason =
      repair +
      (verbose ? ' The proposal contains only one of the two requested placements.'.repeat(5) : '');
    const planners = [],
      reviews = [],
      submissions = [],
      events = [],
      logs = [];
    const budget = { calls: 0 };
    const handler = ownerWorkHandler({
      config,
      budget,
      signal: new AbortController().signal,
      log: line => logs.push(line),
      onFinished() {},
      onDiagnostic: (event, fields) => events.push({ event, ...fields }),
      tools: {
        async call(name, args) {
          if (name === 'scape_speak') return {};
          if (args.action === 'inspect') return view;
          submissions.push(args);
          return { status: 'complete', revision: 2, detail: 'Placed two flowers.' };
        },
      },
      async fetchImpl(_url, init) {
        const wire = JSON.parse(init.body),
          input = JSON.parse(wire.messages.at(-1).content);
        if (wire.tools[0].function.name === 'review_owner_request') {
          reviews.push(input);
          return response(
            'review_owner_request',
            reviews.length === 1 ? { verdict: 'missing_edits', reason } : { verdict: 'complete' },
          );
        }
        planners.push(input);
        const repaired = input.feedback?.includes(repair);
        return response('finish', {
          operations: operations(repaired ? 2 : 1),
          more: false,
          afterBuild: null,
        });
      },
    });
    await handler(true);
    assert.equal(planners.length, 2);
    assert.equal(planners[1].feedback, 'missing_edits: ' + reason.slice(0, 180));
    assert.ok(planners[1].feedback.length <= 220);
    assert.deepEqual(reviews[0].proposedOperations, operations(1));
    assert.equal(reviews.length, 2);
    assert.equal(submissions.length, 1);
    assert.deepEqual(submissions[0].operations, operations(2));
    assert.equal(budget.calls, 4, 'repair uses the existing planner/reviewer budget');
    assert.doesNotMatch(JSON.stringify({ events, logs }), /second requested flower/);
    assert.deepEqual(
      events
        .filter(e => e.event === 'world_work_review' && e.phase === 'complete')
        .map(e => e.verdict),
      ['missing_edits', 'complete'],
    );
  });

test('BUG635 rejection reason is optional, bounded and never an acceptance override', async () => {
  for (const verdict of [
    'missing_edits',
    'missing_continuation',
    'constraint_violation',
    'unsupported_addition',
    'insufficient_evidence',
  ]) {
    for (const length of [180, 181, 309, 10000]) {
      const reason = 'r'.repeat(length);
      const bounded = reason.slice(0, 180);
      const current = trial({ verdict, reason });
      await assert.rejects(
        current.run(),
        error => error.code === 'invalid_edit' && error.message === verdict + ': ' + bounded,
      );
      assert.equal(current.options.budget.calls, 1);
      assert.ok((verdict + ': ' + bounded).length <= 220);
      assert.equal(current.events.at(-1).verdict, verdict);
      assert.equal(current.events.at(-1).outcome, 'rejected');
      assert.ok(!JSON.stringify(current.events).includes(reason));
    }
    const legacy = trial({ verdict });
    await assert.rejects(legacy.run(), { code: 'invalid_edit' });
    assert.equal(legacy.events.at(-1).verdict, verdict);
  }
});

test('BUG635 malformed reasons and unexpected keys fail closed without leaking model text', async () => {
  for (const args of [
    ...[
      '',
      '   ',
      'PRIVATE\nTEXT',
      'PRIVATE\tTEXT',
      'PRIVATE\u202eTEXT',
      'PRIVATE\u2028TEXT',
      'PRIVATE\u2029TEXT',
      {},
      [],
      true,
      7,
      null,
    ].map(reason => ({ verdict: 'missing_edits', reason })),
    { verdict: 'complete', reason: 'PRIVATE_ACCEPTANCE' },
    { verdict: 'valid_progress', reason: 'PRIVATE_ACCEPTANCE' },
    { verdict: 'missing_edits', reason: 'PRIVATE_TEXT', extra: true },
    { verdict: 'not_a_verdict', reason: 'PRIVATE_TEXT' },
  ]) {
    const current = trial(args);
    await assert.rejects(
      current.run(),
      error => error.code === 'invalid_edit' && !error.message.includes('PRIVATE'),
    );
    assert.equal(current.events.at(-1).phase, 'failed');
    assert.equal(current.events.at(-1).verdict, undefined);
    assert.ok(!JSON.stringify(current.events).includes('PRIVATE'));
  }
});

test('BUG635 accepted verdicts remain exact and stage-specific', async () => {
  await trial({ verdict: 'complete' }).run();
  await trial({ verdict: 'valid_progress' }, { final: false }).run();
  await assert.rejects(trial({ verdict: 'valid_progress' }).run(), { code: 'invalid_edit' });
  await assert.rejects(trial({ verdict: 'complete' }, { final: false }).run(), {
    code: 'invalid_edit',
  });
});

test('BUG635 reason schema and instructions ask only for minimal grounded repair evidence', async () => {
  const current = trial({ verdict: 'complete' });
  await current.run();
  const wire = current.wires[0],
    schema = wire.tools[0].function.parameters;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['verdict']);
  assert.equal(schema.properties.reason.type, 'string');
  assert.equal(schema.properties.reason.maxLength, 180);
  assert.match(wire.messages[0].content, /minimal concrete repair/);
  assert.match(wire.messages[0].content, /Omit reason for complete and valid_progress/);
});

test('BUG635 cancellation and spent budget cannot deliver a rejection reason for another retry', async () => {
  const exhausted = trial(
    { verdict: 'missing_edits', reason: 'PRIVATE_TEXT' },
    { budget: { calls: 6 } },
  );
  await assert.rejects(exhausted.run(), { code: 'invalid_edit' });
  assert.equal(exhausted.wires.length, 0);
  const controller = new AbortController();
  const cancelled = trial(
    {},
    {
      signal: controller.signal,
      fetchImpl: async () => {
        controller.abort();
        return response('review_owner_request', {
          verdict: 'missing_edits',
          reason: 'PRIVATE_TEXT',
        });
      },
    },
  );
  await assert.rejects(cancelled.run(), { name: 'AbortError' });
  assert.equal(cancelled.events.at(-1).phase, 'cancelled');
  assert.ok(!JSON.stringify(cancelled.events).includes('PRIVATE'));
});
