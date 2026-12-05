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

test('a finish property is not a request to resume a saved project', () => {
  const saved = { ...garden, instruction: 'Build a blue cabinet with a matte finish' };
  for (const instruction of [
    'Change the cabinet color. Keep its brightness, finish, position and wiring unchanged.',
    'Change the cabinet color and keep its finish unchanged.',
    'Keep the cabinet brightness, finish and position unchanged.',
    'Paint the finish line blue.',
  ])
    assert.equal(requestedProject(instruction, [saved]), undefined, instruction);
  for (const instruction of [
    'Finish the sunrise garden.',
    'Please finish the sunrise garden.',
    'Could you please finish the sunrise garden?',
    'Finish it.',
    'Resume the sunrise garden we built yesterday.',
  ])
    assert.deepEqual(requestedProject(instruction, [garden]), { id: garden.id }, instruction);
});

test('addressed finish commands normalize only the known agent name', () => {
  for (const [instruction, agentName] of [
    ['Chucky, finish the sunrise garden.', 'Chucky'],
    ['CHUCKY: please finish the sunrise garden.', 'Chucky · AI'],
    ['Chucky, could you please finish the sunrise garden?', 'Chucky'],
    ['Chucky finish it.', 'Chucky'],
  ])
    assert.deepEqual(requestedProject(instruction, [garden], agentName), { id: garden.id });
  for (const instruction of [
    'Alex, finish the sunrise garden.',
    'Chuckys, finish the sunrise garden.',
    'Chucky, change the sunrise garden color and keep its finish unchanged.',
  ])
    assert.equal(requestedProject(instruction, [garden], 'Chucky'), undefined, instruction);
  assert.equal(requestedProject('Chucky, finish the sunrise garden.', [garden]), undefined);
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
            agentName: opts.agentName ?? 'Scout',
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
            items: opts.items ?? [],
            palette: opts.palette ?? [],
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
                      operations: opts.operations ?? [
                        { op: 'place', items: [{ x: 43, y: 16, emoji: '🌻' }] },
                      ],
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
test('ordinary property revision inspects current objects despite a changed saved project', async () => {
  const instruction =
    'Change only the color of that Amber vessel to #ef4444. Keep its brightness, finish, position and wiring unchanged, and leave everything else alone. Afterwards step away from the Lumen reed and back onto it once to demonstrate the new color.';
  const prior = {
    ...garden,
    instruction:
      "Use the existing Lumen reed to make the existing Amber vessel light up #3b82f6 at brightness 0.65 whenever someone steps onto the trigger. Keep their positions, the light's finish and all other scenery unchanged. Then step onto the trigger once to show me it works.",
  };
  const values = { color: '#3b82f6', brightness: 0.65, finish: 'etched' };
  const operation = { op: 'configure', id: '3,2,🧊', values: { color: '#ef4444' } };
  const result = await run(instruction, [prior], {
    changed: true,
    items: [{ id: operation.id, x: 3, y: 2, emoji: '🧊', configuration: values }],
    operations: [operation],
  });
  assert.equal(result.turns.length, 1, 'ordinary current-object edit must reach its planner');
  assert.ok(result.calls.filter(c => c.action === 'inspect').every(c => c.project === undefined));
  assert.deepEqual(result.turns[0].view.items[0].configuration, values);
  assert.equal(result.submits.length, 1);
  assert.deepEqual(result.submits[0].operations, [operation]);
  assert.equal(result.submits[0].revision, 35);
  const stale = await run('Finish the sunrise garden.', [garden], { changed: true });
  assert.equal(
    stale.turns.length,
    0,
    'real project continuation still requires matching saved state',
  );
  assert.equal(stale.submits[0].operations, undefined);
  assert.match(stale.spoken[0], /changed/);
});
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

test('addressed finish routes to its saved project and retains the stale-state gate', async () => {
  const current = await run('Chucky, finish the sunrise garden.', [garden], {
    agentName: 'Chucky',
  });
  assert.deepEqual(current.calls.slice(0, 2), [
    { action: 'inspect' },
    { action: 'inspect', project: garden.id },
  ]);
  assert.equal(current.turns.length, 1);
  const stale = await run('Chucky, finish the sunrise garden.', [garden], {
    agentName: 'Chucky',
    changed: true,
  });
  assert.equal(stale.turns.length, 0);
  assert.equal(stale.submits[0].operations, undefined);
  assert.match(stale.spoken[0], /changed/);
  const property = await run(
    'Chucky, change the sunrise garden color and keep its finish unchanged.',
    [garden],
    {
      agentName: 'Chucky',
      changed: true,
    },
  );
  assert.ok(property.calls.filter(c => c.action === 'inspect').every(c => c.project === undefined));
  assert.equal(property.turns.length, 1);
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
