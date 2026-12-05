import assert from 'node:assert/strict';
import test from 'node:test';
import { ownerWorkHandler } from './world-work.mjs';

async function trial({ instruction, decisions, cancel = false, values = { tint: 'azure' } }) {
  const submissions = [],
    receipts = [],
    requests = [],
    reviews = [];
  const controller = new AbortController();
  let completed = false;
  const operation = { op: 'configure', id: '2,2,🪔', values };
  const handler = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 5, maxOutputTokens: 512 },
    },
    budget: { calls: 0 },
    signal: controller.signal,
    log() {},
    onFinished: (...args) => receipts.push(args),
    tools: {
      call: async (_name, args) => {
        if (_name !== 'scape_world_work') return {};
        if (args.action === 'inspect' && completed) return {};
        if (args.action === 'inspect')
          return {
            job: 'continuation',
            chat: true,
            step: 0,
            revision: 1,
            instruction,
            items: [{ id: '2,2,🪔', x: 2, y: 2, emoji: '🪔' }],
            palette: [],
          };
        submissions.push(args);
        completed = true;
        return { status: args.status ?? 'complete', revision: 2 };
      },
    },
    fetchImpl: async (_url, init) => {
      const request = JSON.parse(init.body);
      if (request.tools[0].function.name === 'review_owner_request') {
        const input = JSON.parse(request.messages.at(-1).content);
        reviews.push(input);
        assert.equal(input.request, instruction);
        assert.deepEqual(input.proposedOperations, [{ ...operation, id: 's0' }]);
        if (input.participantAfterBuild !== null)
          assert.ok(instruction.endsWith(input.participantAfterBuild));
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
                      name: 'review_owner_request',
                      arguments: JSON.stringify({
                        verdict: input.final ? 'complete' : 'valid_progress',
                      }),
                    },
                  },
                ],
              },
            },
          ],
        });
      }
      requests.push(request);
      const decision = decisions[Math.min(requests.length - 1, decisions.length - 1)];
      if (cancel === 'job') await handler(false, 'continuation');
      else if (cancel) controller.abort();
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'call',
                  function: {
                    name: 'finish',
                    arguments: JSON.stringify({
                      operations: [operation],
                      more: false,
                      ...decision,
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
  await handler(true);
  await handler(true);
  return { submissions, receipts, requests, reviews, operation };
}

test('missing participant continuation decision is repaired before any build commits', async () => {
  const action = 'step onto the unfamiliar trigger, then step away.';
  const result = await trial({
    instruction: `Configure the vessel, then ${action}`,
    decisions: [{}, { afterBuild: 'c0' }],
  });
  assert.equal(result.requests.length, 2);
  assert.equal(result.reviews.length, 1);
  assert.equal(result.submissions.length, 1);
  assert.deepEqual(result.submissions[0].operations, [result.operation]);
  assert.equal(result.receipts[0][2], action);
  const schema = result.requests[0].tools.find(t => t.function.name === 'finish').function
    .parameters;
  assert.ok(schema.required.includes('afterBuild'));
  assert.deepEqual(schema.properties.afterBuild.type, ['string', 'null']);
  assert.deepEqual(schema.properties.afterBuild.enum, [null, 'c0']);
  const input = JSON.parse(result.requests[0].messages.at(-1).content);
  assert.deepEqual(input.continuationChoices, [{ id: 'c0', instruction: action }]);
});

test('continuation candidates retain the full source suffix instead of paraphrases or partial clauses', async () => {
  const action =
    'step onto the surface three times and step away, leaving the other objects unchanged.';
  const result = await trial({
    instruction: `Set brightness to 0.65. Then ${action}`,
    values: { brightness: 0.65 },
    decisions: [
      { afterBuild: 'step onto the surface three times' },
      { afterBuild: 'step away, leaving the other objects unchanged.' },
      { afterBuild: 'c99' },
      { afterBuild: 'c0' },
    ],
  });
  assert.equal(result.requests.length, 4);
  assert.equal(result.reviews.length, 1);
  assert.equal(result.submissions.length, 1);
  assert.equal(result.receipts[0][2], action);
  const field = result.requests[0].tools.find(t => t.function.name === 'finish').function.parameters
    .properties.afterBuild;
  assert.deepEqual(field.enum, [null, 'c0']);
  const buildOnly = await trial({
    instruction: 'Configure the vessel. Keep its position unchanged.',
    decisions: [{ afterBuild: null }],
  });
  assert.equal(buildOnly.receipts[0][2], null);
});

test('temporal continuation precedes constraint sentences without offering mid-sentence conjunction fragments', async () => {
  const action = 'step onto the surface twice and step away, preserving the nearby scenery.';
  const instruction = `Configure the vessel. Keep positions, finish and all other scenery unchanged. Then ${action}`;
  const result = await trial({ instruction, decisions: [{ afterBuild: 'c0' }] });
  const input = JSON.parse(result.requests[0].messages.at(-1).content);
  assert.deepEqual(input.continuationChoices, [
    { id: 'c0', instruction: action },
    {
      id: 'c1',
      instruction: `Keep positions, finish and all other scenery unchanged. Then ${action}`,
    },
  ]);
  assert.equal(input.view.originalOwnerInstruction ?? input.view.instruction, instruction);
  assert.equal(result.receipts[0][2], action);
  const conjunctionOnly = await trial({
    instruction: 'Configure the vessel and step onto the surface twice.',
    decisions: [{ afterBuild: 'c0' }],
  });
  assert.equal(conjunctionOnly.receipts[0][2], 'step onto the surface twice.');
});

test('build-only decisions are explicit and invented or context-stripped continuations never commit', async () => {
  const valid = await trial({
    instruction: 'Change only the vessel color.',
    decisions: [{ afterBuild: null }],
  });
  assert.equal(valid.submissions.length, 1);
  assert.equal(valid.receipts[0][2], null);
  for (const [instruction, action] of [
    ['Configure the vessel.', 'step onto the trigger'],
    ['Configure the vessel, but do not step onto the trigger.', 'step onto the trigger'],
    ['Configure the vessel; if I ask later, step onto the trigger.', 'step onto the trigger'],
    ['Configure the vessel. I said "step onto the trigger" yesterday.', 'step onto the trigger'],
    ["Configure the vessel. I said 'step onto the trigger' yesterday.", 'step onto the trigger'],
  ]) {
    const result = await trial({ instruction, decisions: [{ afterBuild: action }] });
    assert.ok(
      result.submissions.every(s => !s.operations),
      instruction,
    );
    assert.ok(
      result.receipts.every(r => r[1] !== 'complete'),
      instruction,
    );
    const field = result.requests[0].tools.find(t => t.function.name === 'finish').function
      .parameters.properties.afterBuild;
    assert.equal(field.enum, undefined, 'unsafe framing never becomes a bound action candidate');
  }
});

test('explicit no-action cannot discard a known continuation and cancellation prevents publication', async () => {
  const omitted = await trial({
    instruction: 'Configure the die and roll it.',
    decisions: [{ afterBuild: null }],
  });
  assert.ok(omitted.submissions.every(s => !s.operations));
  for (const cancel of [true, 'job']) {
    const cancelled = await trial({
      instruction: 'Configure the vessel then step onto the trigger.',
      decisions: [{ afterBuild: 'step onto the trigger' }],
      cancel,
    });
    assert.deepEqual(cancelled.submissions, []);
    assert.deepEqual(cancelled.receipts, []);
  }
});

test('repairing a draft uses the latest continuation decision rather than the rejected draft decision', async () => {
  const action = 'step onto the nearby surface.';
  const receipts = [],
    submissions = [];
  let proposals = 0,
    reviews = 0,
    ownerReviews = 0;
  const answer = (name, args) =>
    Response.json({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            tool_calls: [{ id: 'choice', function: { name, arguments: JSON.stringify(args) } }],
          },
        },
      ],
    });
  const work = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 6, maxOutputTokens: 512 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    onFinished: (...args) => receipts.push(args),
    tools: {
      call: async (name, args) => {
        if (name !== 'scape_world_work') return {};
        if (args.action === 'inspect')
          return {
            job: 'draft',
            floor: 0,
            step: 0,
            revision: 7,
            build: null,
            chat: true,
            experienceReview: true,
            instruction: `Create a place to watch the birds. Then ${action}`,
            area: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
            items: [],
            palette: [],
            reservedCells: [],
            chatPositions: { speaker: { x: 2, y: 2 }, agent: { x: 2, y: 1 } },
          };
        submissions.push(args);
        return { status: 'complete', revision: 8 };
      },
    },
    fetchImpl: async (_url, options) => {
      const request = JSON.parse(options.body);
      const input = JSON.parse(request.messages.at(-1).content);
      if (request.tools[0].function.name === 'review_owner_request') {
        ownerReviews++;
        assert.equal(input.participantAfterBuild, action);
        assert.equal(reviews, 2, 'the repaired proposal must first pass design review');
        const placed = input.proposedOperations
          .filter(operation => operation.op === 'place')
          .flatMap(operation => operation.items);
        assert.ok(placed.some(item => item.emoji === '🐦'));
        assert.ok(placed.some(item => item.emoji === '🪑'));
        assert.ok(placed.some(item => item.emoji === '🌻'));
        return answer('review_owner_request', {
          verdict: input.final ? 'complete' : 'valid_progress',
        });
      }
      if (request.tools[0].function.name === 'review_design') {
        reviews++;
        if (reviews === 1)
          return answer('review_design', {
            ready: false,
            feedback: 'Add a flower beside the seating.',
            roles: [],
          });
        const stance = input.accessibleStances.find(cell => cell.x === 4 && cell.y === 4).stance;
        return answer('review_design', {
          ready: true,
          feedback: '',
          focalFeature: {
            feature: input.focalActivity.features.find(feature => feature.emoji === '🐦').id,
            stance,
          },
          roles: [{ name: 'observer', stance }],
        });
      }
      proposals++;
      return proposals === 1
        ? answer('place_layout', {
            x: 3,
            y: 3,
            rows: ['..BT', 'C..F'],
            legend: { B: '🐦', T: '🌳', C: '🪑', F: '🌿' },
            afterBuild: null,
          })
        : answer('amend_design', { cells: [{ x: 7, y: 4, emoji: '🌻' }], afterBuild: 'c0' });
    },
  });
  await work(true);
  assert.equal(proposals, 2);
  assert.equal(reviews, 2);
  assert.equal(ownerReviews, 1);
  assert.equal(submissions.length, 1);
  assert.equal(receipts[0][2], action);
});

test('BUG-625: the owner planner commits only after selecting the complete restricted continuation', async () => {
  const action = 'dispatch one sample without warming the chamber again.';
  const instruction = `Set the vessel tint to azure. Do not move nearby tiles. Then ${action}`;
  const result = await trial({
    instruction,
    decisions: [{ afterBuild: 'dispatch one sample' }, { afterBuild: 'c0' }],
  });
  assert.equal(result.requests.length, 2);
  assert.equal(result.reviews.length, 1);
  assert.equal(result.reviews[0].request, instruction);
  assert.equal(result.reviews[0].participantAfterBuild, action);
  assert.equal(result.submissions.length, 1);
  assert.deepEqual(result.submissions[0].operations, [result.operation]);
  assert.equal(result.receipts[0][2], action);
});

test('BUG-625: quoted argument data does not discard a positive restricted continuation', async () => {
  const action = 'activate the "North" control without changing the saved heading.';
  const result = await trial({
    instruction: `Set the heading to "Do not enter". Then ${action}`,
    decisions: [{ afterBuild: 'c0' }],
  });
  assert.equal(result.submissions.length, 1);
  assert.equal(result.reviews.length, 1);
  assert.equal(result.receipts[0][2], action);
});

test('BUG-625: quoted temporal words are data, not continuation boundaries', async () => {
  const action = "dispatch a sample at 'North' without changing the heading.";
  const result = await trial({
    instruction: `Set the heading to 'Then activate the other one. If ready'. Then ${action}`,
    decisions: [{ afterBuild: 'c0' }],
  });
  const input = JSON.parse(result.requests[0].messages.at(-1).content);
  assert.deepEqual(input.continuationChoices, [{ id: 'c0', instruction: action }]);
  assert.equal(result.submissions.length, 1);
  assert.equal(result.reviews.length, 1);
  assert.equal(result.receipts[0][2], action);
});

test('BUG-625: prohibited, conditional and quoted full tails never authorize a partial edit', async () => {
  for (const action of [
    'do not dispatch a sample without warming it.',
    'if I ask, dispatch a sample without warming it.',
    '"dispatch a sample without warming it".',
    "'dispatch a sample without warming it'.",
  ]) {
    const result = await trial({
      instruction: `Configure the vessel. Then ${action}`,
      decisions: [{ afterBuild: action }, { afterBuild: 'c0' }],
    });
    assert.equal(result.reviews.length, 0, action);
    assert.ok(
      result.submissions.every(submission => !submission.operations),
      action,
    );
    assert.ok(
      result.receipts.every(receipt => receipt[1] !== 'complete'),
      action,
    );
  }
});
