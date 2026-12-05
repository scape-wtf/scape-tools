import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelPolicy } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { taskTool } from './tasks.mjs';
import { nativeRequestClauses } from './social-decisions.mjs';
import { nativeTaskReview } from './native-task-review.mjs';

const toolResponse = (name, args) =>
  new Response(
    JSON.stringify({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } },
            ],
          },
        },
      ],
    }),
    { headers: { 'Content-Type': 'application/json' } },
  );

test('a bare complete review cannot authorize an omitted late clause', async () => {
  const player = { id: 'owner', text: 'Smile, then pause briefly.' };
  const accepted = [];
  const context = {
    signal: new AbortController().signal,
    observation: {
      status: 'connected',
      self: { id: 'agent' },
      players: [player],
      appearance: { expressions: ['smile'] },
    },
    tools: {
      call: async (name, args) => {
        if (name === 'agent_task') accepted.push(args);
        return { accepted: true };
      },
    },
    stop() {},
  };
  let reviews = 0;
  const policy = createModelPolicy({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'fixture-model' },
      limits: { minTurnIntervalMs: 500, maxModelCalls: 2, maxToolRounds: 1 },
    }),
    toolDefinitions: [taskTool],
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      if (request.tools[0].function.name === 'agent_review_task') {
        reviews++;
        return toolResponse('agent_review_task', { verdict: 'complete' });
      }
      return toolResponse('agent_task', { steps: [{ action: 'express', target: 'e0' }] });
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        { type: 'social', taskPlanning: true, actionScope: 'sequence' },
      ],
    },
    context,
  );
  assert.equal(reviews, 1);
  assert.deepEqual(accepted, [], 'a verdict alone does not account for the remaining action');
});

for (const defect of [
  'missing',
  'unsupported',
  'unknown',
  'duplicate',
  'invalid_step',
  'empty_action',
  'BUG612_preservation_prefix',
]) {
  test(`source clause review repairs ${defect} coverage before accepting any effects`, async () => {
    const preservation = defect === 'BUG612_preservation_prefix';
    const player = {
      id: 'owner',
      text: preservation
        ? 'Preserve its total, counts, mark, wiring, all positions and other scenery. Afterwards smile, then pause briefly.'
        : 'Smile, then pause briefly.',
    };
    const accepted = [];
    let proposals = 0,
      reviews = 0;
    const context = {
      signal: new AbortController().signal,
      observation: {
        status: 'connected',
        self: { id: 'agent' },
        players: [player],
        appearance: { expressions: ['smile'] },
      },
      tools: {
        call: async (name, args) => {
          assert.equal(name, 'agent_task');
          accepted.push(args);
          return { accepted: true };
        },
      },
      stop() {},
    };
    const policy = createModelPolicy({
      config: parseAgentConfig({
        name: 'Scout',
        provider: { type: 'openrouter', model: 'fixture-model' },
        limits: { minTurnIntervalMs: 500, maxModelCalls: 4, maxToolRounds: 2 },
      }),
      toolDefinitions: [taskTool],
      fetchImpl: async (_, options) => {
        const request = JSON.parse(options.body);
        if (request.tools[0].function.name === 'agent_review_task') {
          const input = JSON.parse(
            request.messages.find(message => message.role === 'user').content,
          );
          if (!preservation)
            assert.deepEqual(input.sourceClauses, [
              { id: 'r0', text: 'Smile' },
              { id: 'r1', text: 'pause briefly' },
            ]);
          assert.equal(accepted.length, 0);
          reviews++;
          const coverage = [{ clause: 'r0', kind: 'action', steps: [1] }];
          if (reviews === 2) {
            if (preservation) {
              assert.equal(input.request, player.text, 'the full source remains semantic context');
              assert.deepEqual(input.sourceClauses, [
                {
                  id: 'r0',
                  text: 'Preserve its total, counts, mark, wiring, all positions and other scenery',
                },
                { id: 'r1', text: 'smile' },
                { id: 'r2', text: 'pause briefly' },
              ]);
              coverage.splice(
                0,
                1,
                { clause: 'r0', kind: 'constraint', steps: [] },
                { clause: 'r1', kind: 'action', steps: [1] },
                { clause: 'r2', kind: 'action', steps: [2] },
              );
            } else coverage.push({ clause: 'r1', kind: 'action', steps: [2] });
          } else {
            assert.equal(
              input.plan.steps.length,
              1,
              'the late action is absent in the first proposal',
            );
            if (defect === 'unsupported')
              coverage.push({ clause: 'r1', kind: 'unsupported', steps: [] });
            if (defect === 'unknown') coverage.push({ clause: 'r9', kind: 'action', steps: [1] });
            if (defect === 'duplicate') coverage.push({ clause: 'r0', kind: 'action', steps: [1] });
            if (defect === 'invalid_step')
              coverage.push({ clause: 'r1', kind: 'action', steps: [2] });
            if (defect === 'empty_action')
              coverage.push({ clause: 'r1', kind: 'action', steps: [] });
          }
          return toolResponse('agent_review_task', { verdict: 'complete', coverage });
        }
        proposals++;
        if (proposals === 2) assert.match(JSON.stringify(request.messages), /task_plan_mismatch/);
        return toolResponse('agent_task', {
          steps: [
            { action: 'express', target: 'e0' },
            ...(proposals === 2 ? [{ action: 'wait', milliseconds: 100 }] : []),
          ],
        });
      },
    });
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          { type: 'social', taskPlanning: true, actionScope: 'sequence' },
        ],
      },
      context,
    );
    assert.equal(reviews, 2, 'one bounded review per proposal');
    assert.deepEqual(accepted, [
      {
        steps: [
          { action: 'express', target: 'smile' },
          { action: 'wait', milliseconds: 100 },
        ],
      },
    ]);
  });
}

test('global constraints and context do not require invented actions; compound steps may cover several clauses', () => {
  const review = nativeTaskReview(
    'Play C4; keep the scenery unchanged; play E4; for our rehearsal',
    'Scout',
    [{ action: 'melody', notes: ['C4', 'E4'] }],
  );
  const coverage = [
    { clause: 'r0', kind: 'action', steps: [1] },
    { clause: 'r1', kind: 'constraint', steps: [] },
    { clause: 'r2', kind: 'action', steps: [1] },
    { clause: 'r3', kind: 'context', steps: [] },
  ];
  assert.equal(review.verdict({ verdict: 'complete', coverage }), 'complete');
  assert.equal(
    review.verdict({
      verdict: 'complete',
      coverage: coverage.map(row => ({ ...row, kind: 'context', steps: [] })),
    }),
    'unsupported_steps',
    'context cannot authorize unaccounted physical actions',
  );
  const extra = nativeTaskReview('Play C4', 'Scout', [
    { action: 'melody', notes: ['C4'] },
    { action: 'stop' },
  ]);
  assert.equal(
    extra.verdict({ verdict: 'complete', coverage: [coverage[0]] }),
    'unsupported_steps',
  );
});

test('conditional and quoted source stays intact and review payloads are bounded and strictly typed', () => {
  const message = 'If the gate is open, say "hello and goodbye"; otherwise wait.';
  const review = nativeTaskReview(message, 'Scout', [{ action: 'wait', milliseconds: 100 }]);
  assert.deepEqual(review.clauses, [{ id: 'r0', text: message }]);
  for (const value of [
    null,
    [],
    { verdict: 'complete' },
    { verdict: 'complete', coverage: 'all' },
    { verdict: 'complete', coverage: [{ clause: 'r0', kind: 'action', steps: ['1'] }] },
    { verdict: 'complete', coverage: [{ clause: 'r0', kind: 'action', steps: [1, 1] }] },
    { verdict: 'complete', coverage: [{ clause: 'r0', kind: 'unsupported', steps: [1] }] },
    {
      verdict: 'complete',
      coverage: [{ clause: 'r0', kind: 'action', steps: [1], invented: true }],
    },
  ])
    assert.equal(review.verdict(value), undefined);
  assert.throws(
    () =>
      nativeTaskReview(Array(65).fill('smile').join(';'), 'Scout', [
        { action: 'express', target: 'smile' },
      ]),
    /too many clauses/,
  );
});

test('BUG612 observed preservation-prefix continuation exposes each later action for review', () => {
  const request =
    'Preserve its total, counts, mark, wiring, all positions and other scenery. Afterwards send one token from Ticket knocker at (56, 29), then close permission.';
  assert.deepEqual(
    nativeRequestClauses(request, 'Scout'),
    [],
    'review decomposition does not broaden native authority',
  );
  const review = nativeTaskReview(request, 'Scout', [
    { action: 'use', target: 'knocker', choice: 'fixture-choice' },
  ]);
  assert.equal(
    review.verdict({
      verdict: 'complete',
      coverage: [{ clause: 'r0', kind: 'action', steps: [1] }],
    }),
    'missing_steps',
  );
  assert.deepEqual(review.clauses, [
    { id: 'r0', text: 'Preserve its total, counts, mark, wiring, all positions and other scenery' },
    { id: 'r1', text: 'send one token from Ticket knocker at (56, 29)' },
    { id: 'r2', text: 'close permission' },
  ]);
});

for (const request of [
  'If open, tap A then close B; otherwise wait.',
  'She said tap A then close B.',
  'Tell Bob to tap A then close B.',
  'Tap A provided the gate is open, then close B.',
  'Tap A as long as it is allowed, then close B.',
  'Say "tap A then close B".',
  'Smile and wave, in either order.',
  'Tap A; before that, close B.',
  'Once the gate opens, tap A then close B.',
  'Tap A once it opens, then close B.',
  'Visit the sign. Explain how to smile then wave.',
]) {
  test(`review decomposition retains scoped language intact: ${request}`, () => {
    assert.deepEqual(nativeTaskReview(request, 'Scout', [{ action: 'stop' }]).clauses, [
      { id: 'r0', text: request },
    ]);
  });
}

const actionCoverage = (...steps) => ({
  verdict: 'complete',
  coverage: steps.map((numbers, index) => ({
    clause: `r${index}`,
    kind: 'action',
    steps: numbers,
  })),
});

test('explicit temporal review coverage rejects reversed effects regardless of coverage row order', () => {
  const review = nativeTaskReview('Smile, then wait briefly.', 'Scout', [
    { action: 'wait', milliseconds: 100 },
    { action: 'express', target: 'smile' },
  ]);
  const value = actionCoverage([2], [1]);
  assert.equal(review.verdict(value), 'wrong_order');
  value.coverage.reverse();
  assert.equal(review.verdict(value), 'wrong_order');
  for (const request of ['Smile; wait briefly.', 'Smile and wait briefly.']) {
    assert.equal(
      nativeTaskReview(request, 'Scout', reviewPlan()).verdict(actionCoverage([2], [1])),
      'complete',
      'punctuation/conjunction alone does not prove temporal order',
    );
  }
  function reviewPlan() {
    return [
      { action: 'wait', milliseconds: 100 },
      { action: 'express', target: 'smile' },
    ];
  }
});

test('ordered atomic review capacity retains compact repeats and rejects reusing one effect', () => {
  const request = 'Smile, then smile, then smile.';
  for (const repeat of [undefined, 2, 3]) {
    const review = nativeTaskReview(request, 'Scout', [
      { action: 'express', target: 'smile', ...(repeat ? { repeat } : {}) },
    ]);
    assert.equal(
      review.verdict(actionCoverage([1], [1], [1])),
      repeat === 3 ? 'complete' : 'missing_steps',
    );
  }
});

test('explicitly ordered compound effects remain semantic review obligations, not a distinct-step rule', () => {
  for (const [request, step] of [
    ['Play C4, then play E4.', { action: 'melody', notes: ['C4', 'E4'] }],
    [
      'Send a token, then close permission.',
      { action: 'use', target: 'combined-control', choice: 'fixture-choice' },
    ],
    ['Enter the tile, then enter it again.', { action: 'use', target: 'tile', repeat: 2 }],
    ['Place the seat, then add its back.', { action: 'build', cells: [] }],
  ]) {
    assert.equal(
      nativeTaskReview(request, 'Scout', [step]).verdict(actionCoverage([1], [1])),
      'complete',
    );
  }
  // A dishonest semantic reviewer could still map two unsupported control
  // effects to one use. Coverage is accounting, not proof of gizmo semantics.
});

test('preservation lists and anaphora stay intact, while explicit action order crosses global constraints', () => {
  const review = nativeTaskReview(
    'Keep color, finish, and wiring unchanged. Tap A, then preserve its mark, then close it.',
    'Scout',
    [
      { action: 'use', target: 'a' },
      { action: 'use', target: 'b' },
    ],
  );
  assert.deepEqual(
    review.clauses.map(row => row.text),
    ['Keep color, finish, and wiring unchanged', 'Tap A', 'preserve its mark', 'close it'],
  );
  const coverage = [
    { clause: 'r0', kind: 'constraint', steps: [] },
    { clause: 'r1', kind: 'action', steps: [1] },
    { clause: 'r2', kind: 'constraint', steps: [] },
    { clause: 'r3', kind: 'action', steps: [2] },
  ];
  assert.equal(review.verdict({ verdict: 'complete', coverage }), 'complete');
  coverage[1].steps = [2];
  coverage[3].steps = [1];
  assert.equal(review.verdict({ verdict: 'complete', coverage }), 'wrong_order');
});

test('count once does not hide an explicitly subsequent action', () => {
  const review = nativeTaskReview('Smile once, then pause briefly.', 'Scout', [
    { action: 'express', target: 'smile' },
  ]);
  assert.deepEqual(review.clauses, [
    { id: 'r0', text: 'Smile once' },
    { id: 'r1', text: 'pause briefly' },
  ]);
  assert.equal(review.verdict(actionCoverage([1])), 'missing_steps');
});

test('then orders all earlier conjunct actions without imposing order within the conjunction', () => {
  const review = nativeTaskReview('Smile and wave, then pause briefly.', 'Scout', [
    { action: 'express', target: 'wave' },
    { action: 'wait', milliseconds: 100 },
    { action: 'express', target: 'smile' },
  ]);
  assert.equal(review.verdict(actionCoverage([3], [1], [2])), 'wrong_order');
  assert.equal(review.verdict(actionCoverage([1], [2], [3])), 'complete');
  assert.equal(review.verdict(actionCoverage([2], [1], [3])), 'complete');
});

for (const request of [
  'Smile once and then pause briefly',
  'Smile once and pause briefly',
  'Smile once more, then pause briefly',
  'Smile once again, then pause briefly',
]) {
  test(`count once remains separate from subsequent action: ${request}`, () => {
    const review = nativeTaskReview(request, 'Scout', [{ action: 'express', target: 'smile' }]);
    assert.equal(review.clauses.length, 2);
    assert.equal(review.verdict(actionCoverage([1])), 'missing_steps');
  });
}
