import assert from 'node:assert/strict';
import test from 'node:test';
import { ownerWorkHandler } from './world-work.mjs';

const items = [
  {
    id: '1,2,🪶',
    objectId: 'stored-trigger',
    x: 1,
    y: 2,
    emoji: '🪶',
    connections: [{ output: 'entered', target: 'stored-light', input: 'pulse' }],
  },
  {
    id: '3,2,🪔',
    objectId: 'stored-light',
    x: 3,
    y: 2,
    emoji: '🪔',
    configuration: { label: 's0', target: 's99' },
  },
];
const view = () => ({
  job: 'current-job',
  build: 'installed-build',
  step: 0,
  revision: 7,
  chat: true,
  instruction: 'Configure the label s0 and connect the existing objects. Keep s99 as literal text.',
  items: structuredClone(items),
  palette: [],
});
function handler({
  call,
  propose,
  review = () => assert.fail('Invalid alias proposals must not reach review'),
  finished = () => {},
}) {
  return ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 5, maxOutputTokens: 512 },
    },
    signal: new AbortController().signal,
    budget: { calls: 0 },
    log() {},
    onFinished: finished,
    tools: { call: async (name, args) => (name === 'scape_world_work' ? call(args) : {}) },
    fetchImpl: async (_url, init) => {
      const request = JSON.parse(init.body);
      const input = JSON.parse(request.messages.at(-1).content);
      const [name, args] =
        request.tools[0].function.name === 'review_owner_request'
          ? ['review_owner_request', { verdict: await review(input) }]
          : await propose(input);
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
}

test('owner planner aliases are presented and decoded while prose and configuration stay literal', async () => {
  const requests = [],
    reviews = [],
    inspections = [],
    submissions = [],
    receipts = [];
  const values = { label: 's0', target: 's99', id: '1,2,🪶' };
  const work = handler({
    call: async args => {
      if (args.action === 'inspect') {
        inspections.push(args);
        return view();
      }
      submissions.push(args);
      return { status: 'complete', revision: 8 };
    },
    finished: (...args) => receipts.push(args),
    review: input => {
      reviews.push(input);
      assert.equal(input.request, view().instruction);
      assert.deepEqual(input.proposedOperations, [
        { op: 'configure', id: 's1', values },
        { op: 'connect', source: 's0', targets: ['s1'], output: 'entered', input: 'pulse' },
      ]);
      assert.equal(input.participantAfterBuild, null);
      return input.final ? 'complete' : 'valid_progress';
    },
    propose: input => {
      requests.push(input);
      if (requests.length === 1) return ['inspect_area', { x: 3, y: 2, target: 's1' }];
      return [
        'finish',
        {
          operations: JSON.stringify([
            { op: 'configure', id: 's1', values },
            { op: 'connect', source: 's0', targets: ['s1'], output: 'entered', input: 'pulse' },
          ]),
          more: false,
          afterBuild: null,
        },
      ];
    },
  });
  await work(true);
  assert.equal(requests.length, 2);
  assert.equal(reviews.length, 1);
  assert.deepEqual(
    requests[0].editTargets.map(row => row.ref),
    ['s0', 's1'],
  );
  assert.equal(requests[0].view.items[0].id, 's0');
  assert.equal(requests[0].view.items[0].connections[0].target, 's1');
  assert.deepEqual(requests[0].view.items[1].configuration, items[1].configuration);
  assert.equal(requests[0].view.instruction, view().instruction);
  assert.equal(inspections[1].target, items[1].id);
  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0].operations, [
    { op: 'configure', id: items[1].id, values },
    {
      op: 'connect',
      source: items[0].id,
      targets: [items[1].id],
      output: 'entered',
      input: 'pulse',
    },
  ]);
  assert.equal(submissions[0].job, 'current-job');
  assert.equal(submissions[0].build, 'installed-build');
  assert.equal(submissions[0].revision, 7);
  assert.equal(receipts[0][1], 'complete');
});

test('unknown and retired aliases cannot submit an edit after inspection changes', async () => {
  for (const retired of [false, true]) {
    const submissions = [],
      requests = [];
    let inspections = 0;
    const work = handler({
      call: async args => {
        if (args.action !== 'inspect') {
          submissions.push(args);
          return { status: 'complete' };
        }
        inspections++;
        if (inspections > (retired ? 2 : 1)) return { ...view(), job: 'replacement-job' };
        return inspections === 1 ? view() : { ...view(), revision: 8, items: [items[0]] };
      },
      propose: input => {
        requests.push(input);
        if (retired && requests.length === 1) return ['inspect_area', { x: 1, y: 2, target: 's0' }];
        return [
          'finish',
          {
            operations: [{ op: 'configure', id: retired ? 's1' : 's99', values: {} }],
            more: false,
            afterBuild: null,
          },
        ];
      },
    });
    await work(true);
    assert.deepEqual(submissions, []);
    if (retired)
      assert.deepEqual(
        requests[1].editTargets.map(row => row.ref),
        ['s0'],
      );
  }
});

test('a pending alias proposal retains its inspected revision and cannot mutate a changed job', async () => {
  const attempted = [],
    mutations = [],
    receipts = [],
    reviews = [];
  let changed = false;
  const work = handler({
    call: async args => {
      if (args.action === 'inspect')
        return changed ? { ...view(), job: 'replacement-job', revision: 8 } : view();
      attempted.push(args);
      if (changed) throw Object.assign(new Error('The scene changed.'), { code: 'stale_scene' });
      mutations.push(args);
      return { status: 'complete' };
    },
    finished: (...args) => receipts.push(args),
    review: input => {
      reviews.push(input);
      assert.equal(input.currentScene.job, 'current-job');
      assert.equal(input.currentScene.revision, 7);
      assert.deepEqual(input.proposedOperations, [
        { op: 'configure', id: 's1', values: { label: 's0' } },
      ]);
      assert.equal(input.currentScene.items[1].configuration.target, 's99');
      assert.deepEqual(input.currentScene.items[0].connections, [
        { output: 'entered', target: 's1', input: 'pulse' },
      ]);
      return input.final ? 'complete' : 'valid_progress';
    },
    propose: () => {
      changed = true;
      return [
        'finish',
        {
          operations: [{ op: 'configure', id: 's1', values: { label: 's0' } }],
          more: false,
          afterBuild: null,
        },
      ];
    },
  });
  await work(true);
  assert.equal(reviews.length, 1);
  assert.deepEqual(attempted, [], 'a newer assignment observed after review blocks submission');
  assert.deepEqual(mutations, []);
  assert.deepEqual(receipts, []);
});
