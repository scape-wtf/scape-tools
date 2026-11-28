import assert from 'node:assert/strict';
import test from 'node:test';
import { ownerWorkHandler } from './world-work.mjs';
import { requestedProject, historyRequest } from './project-reference.mjs';
const garden = {
  id: 'first',
  instruction: 'Build a sunrise garden',
  updatedAt: 10,
  bounds: { minX: 40, minY: 16, maxX: 42, maxY: 19 },
};
const market = { ...garden, id: 'second', instruction: 'Build a night market', updatedAt: 20 };
const other = {
  ...garden,
  id: 'third',
  instruction: 'Build a sunset garden',
  updatedAt: 30,
  bounds: { minX: 18, minY: 12, maxX: 20, maxY: 15 },
};

test('historical names resolve before placement or additional materials', () => {
  assert.deepEqual(
    requestedProject('Extend the sunrise garden we built yesterday with a market stall', [
      garden,
      market,
    ]),
    { id: 'first' },
  );
  for (const records of [[], [garden], [market, garden]]) {
    assert.match(
      requestedProject('Expand that observatory from yesterday with flowers', records).question,
      /couldn’t match/,
    );
  }
  assert.deepEqual(requestedProject('Resume the garden', [garden, other]).choices, [
    'third',
    'first',
  ]);
  assert.equal(requestedProject('Place a tree near me', [garden]), undefined);
  assert.equal(historyRequest('If I say undo your last build, what happens?'), undefined);
  assert.equal(historyRequest('Undo the sunrise garden, except the lamps'), undefined);
});

// Construct a fresh handler each turn. No in-process build, project, owner or model state survives.
async function run(instruction, projects, opts = {}) {
  const calls = [],
    spoken = [],
    turns = [];
  const handler = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 3, maxOutputTokens: 512 },
    },
    signal: new AbortController().signal,
    budget: { calls: 0 },
    log() {},
    tools: {
      call: async (name, args) => {
        if (name === 'scape_speak') {
          spoken.push(args.text);
          return {};
        }
        calls.push(args);
        if (args.action === 'inspect') {
          const project = args.project && projects.find(p => p.id === args.project);
          return {
            job: 'job',
            step: 0,
            revision: 35,
            chat: true,
            agentName: 'Scout',
            floor: 0,
            build: null,
            selectedProject: opts.selected,
            instruction,
            projects,
            assignmentHistory: projects,
            ...(project ? { project: { ...project, revision: 35, current: !opts.changed } } : {}),
            area: project
              ? { minX: 31, minY: 7, maxX: 51, maxY: 27 }
              : { minX: -9, minY: -9, maxX: 11, maxY: 11 },
            items: [],
            palette: [],
            reservedCells: [],
          };
        }
        if (opts.conflict && args.operations)
          throw Object.assign(Error('The item at (40, 16) changed.'), { code: 'history_conflict' });
        return {
          status: args.status ?? 'complete',
          detail: args.detail ?? 'Edits verified',
          revision: 36,
        };
      },
    },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      turns.push(JSON.parse(body.messages.at(-1).content));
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
                      operations: [{ op: 'place', items: [{ x: 43, y: 16, emoji: '🌻' }] }],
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
  await handler(true);
  return { calls, spoken, turns, submits: calls.filter(c => c.action === 'submit') };
}
test('fresh runner resolves named work away from the speaker and uses current signed evidence', async () => {
  const { calls, submits, turns } = await run(
    'Continue the sunrise garden we built yesterday with a sunflower',
    [garden, market],
  );
  assert.deepEqual(calls.slice(0, 2), [
    { action: 'inspect' },
    { action: 'inspect', project: 'first' },
  ]);
  assert.equal(turns[0].view.area.minX, 31);
  assert.deepEqual(submits[0].operations, [
    { op: 'place', items: [{ x: 43, y: 16, emoji: '🌻' }] },
  ]);
  for (const options of [{ changed: true }, { selected: 'first', changed: true }]) {
    const stale = await run('Continue the sunrise garden', [garden], options);
    assert.equal(stale.turns.length, 0);
    assert.match(stale.spoken[0], /changed/);
    assert.equal(stale.submits[0].operations, undefined);
  }
});
test('fresh runners speak ambiguity, accept an authority-resolved chat answer and report conflicts', async () => {
  const asked = await run('Scout, undo the garden', [garden, other]);
  assert.deepEqual(asked.submits[0].projectChoices, ['third', 'first']);
  assert.match(asked.spoken[0], /Reply with its number/);
  assert.equal(asked.turns.length, 0);
  const answered = await run('Scout, undo the garden', [garden, other], { selected: 'first' });
  assert.deepEqual(answered.submits[0].operations, [{ op: 'undo_assignment', id: 'first' }]);
  const blocked = await run('Undo your last build', [garden], { conflict: true });
  assert.equal(blocked.submits.length, 2);
  assert.equal(blocked.submits[1].status, 'blocked');
  assert.match(blocked.spoken[0], /changed/);
  const reviewed = await run('What did you change in the sunrise garden?', [garden, market]);
  assert.deepEqual(reviewed.submits[0].operations, [{ op: 'review_assignment', id: 'first' }]);
});
