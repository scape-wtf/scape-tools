import assert from 'node:assert/strict';
import test from 'node:test';
import {
  makeGathering,
  growGathering,
  observedGathering,
  gatheringRequest,
  gatheringRoles,
  verifyGatheringGrowth,
} from './gathering-design.mjs';
import { projectLayout, checkLayoutAccess } from './layout-access.mjs';
import { ownerWorkHandler } from './world-work.mjs';

const world = {
  revision: 1,
  area: { minX: 45, maxX: 63, minY: 20, maxY: 39 },
  chatPositions: { speaker: { x: 55, y: 30 }, agent: { x: 54, y: 30 } },
  items: [],
  palette: [],
  reservedCells: [{ x: 54, y: 30, reason: 'entrance' }],
};
test('the first gathering saves the focal object and both role cells before reporting usable seats', async () => {
  const view = {
    ...world,
    floor: 0,
    step: 0,
    job: 'venue',
    chat: true,
    experienceReview: true,
    instruction: 'Make us a campfire where we can tell stories.',
  };
  const materials = { form: 'circle', focus: '🔥', seating: '🪑', frame: '🌲', detail: '🪵' };
  const expected = makeGathering(view, undefined, materials);
  const submissions = [],
    speech = [],
    feedback = [];
  const work = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 4, maxOutputTokens: 512 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    tools: {
      async call(name, args) {
        if (name === 'scape_speak') {
          speech.push(args.text);
          return {};
        }
        if (args.action === 'inspect') return view;
        submissions.push(args);
        return { status: 'complete', revision: 2, detail: 'Saved the scene.' };
      },
    },
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      const reviewing = request.tools[0].function.name === 'review_design';
      const input = JSON.parse(request.messages.at(-1).content);
      if (input.feedback) feedback.push(input.feedback);
      const args = reviewing
        ? {
            ready: true,
            feedback: '',
            roles: expected.roles.map(({ name, cell }) => ({
              name,
              stance: input.accessibleStances.find(p => p.x === cell.x && p.y === cell.y).stance,
            })),
          }
        : materials;
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'draft',
                  type: 'function',
                  function: {
                    name: reviewing ? 'review_design' : 'arrange_gathering',
                    arguments: JSON.stringify(args),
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
  assert.equal(submissions.length, 1);
  assert.ok(submissions[0].layoutChecks, JSON.stringify({ submission: submissions[0], feedback }));
  const { focus } = expected.gathering;
  const checked = (cell, emoji) =>
    submissions[0].layoutChecks.some(p => p.x === cell.x && p.y === cell.y && p.emoji === emoji);
  assert.ok(checked(focus, '🔥'));
  assert.ok(expected.roles.every(r => checked(r.cell, null)));
  assert.deepEqual(speech, ['I arranged 4 seats around 🔥. You can walk up beside each seat.']);
});
for (const [form, focus, frame, detail] of [
  ['facing', '🎤', '🎭', '🕯️'],
  ['circle', '🔥', '🪨', '🪵'],
]) {
  test(
    'social ' +
      form +
      ' layout and expansion keep the focus, accessible stations and original items',
    () => {
      const build = makeGathering(world, undefined, { form, focus, frame, detail, seating: '🪑' });
      const g = build.gathering,
        v = { ...world, items: build.operations[0].items };
      assert.equal(
        checkLayoutAccess(projectLayout(world, build.operations), { roles: build.roles }),
        undefined,
      );
      const bounds = { ...v.area };
      assert.equal(observedGathering({ bounds, revision: 2, gathering: g }, v), undefined);
      assert.equal(observedGathering({ bounds, revision: 1, gathering: g }, v), g);
      const grown = growGathering(v, undefined, g, 4);
      assert.equal(grown.operations[0].items.length, 4);
      if (form === 'circle') {
        const added = grown.operations[0].items;
        const side = p => {
          const dx = p.x - g.focus.x,
            dy = p.y - g.focus.y;
          return Math.abs(dx) > Math.abs(dy) ? Math.sign(dx) + 'x' : Math.sign(dy) + 'y';
        };
        const originalSides = new Set(g.seats.map(side));
        assert.ok(
          added.some(p => !originalSides.has(side(p))),
          'expand on a previously empty side of the fire',
        );
      }
      assert.equal(
        checkLayoutAccess(projectLayout(v, grown.operations), { roles: build.roles }),
        undefined,
      );
      const occupied = projectLayout(
        { ...v, chatPositions: { speaker: build.roles[0].cell, agent: world.chatPositions.agent } },
        grown.operations,
      );
      assert.match(checkLayoutAccess(occupied, { roles: build.roles }), /walkable standing/);
      assert.equal(
        checkLayoutAccess(occupied, { roles: gatheringRoles(occupied, build.roles) }),
        undefined,
      );
      assert.equal(verifyGatheringGrowth(v, undefined, g, grown.operations).seats.length, 8);
      assert.throws(
        () =>
          verifyGatheringGrowth(v, undefined, g, [
            { op: 'place', items: [...grown.operations[0].items, { x: 46, y: 20, emoji: '🪧' }] },
          ]),
        /detached/,
      );
      assert.ok(grown.operations.every(o => o.op === 'place'));
      for (const i of grown.operations[0].items)
        assert.ok(!v.items.some(old => old.x === i.x && old.y === i.y));
      assert.throws(
        () =>
          verifyGatheringGrowth(v, undefined, g, [
            { op: 'place', items: [{ x: 45, y: 20, emoji: '🪑' }] },
          ]),
        /detached/,
      );
      assert.throws(
        () =>
          verifyGatheringGrowth(v, undefined, g, [
            { op: 'place', items: [{ x: 46, y: 20, emoji: '🪧' }] },
          ]),
        /detached/,
      );
    },
  );
}
test('optional gathering form handles other venues and avoids constrained or unrelated requests', () => {
  assert.equal(gatheringRequest('Set up a book club!'), 'new');
  assert.equal(gatheringRequest('Create a classroom for a lesson.'), 'new');
  assert.equal(gatheringRequest('Make a pixel portrait of a classroom.'), undefined);
  assert.equal(gatheringRequest('Build a recital using 15 keys.'), undefined);
  assert.equal(
    gatheringRequest('Make the gathering bigger.', { instruction: 'Set up a book club!' }),
    'expand',
  );
  assert.equal(
    gatheringRequest('Make room for more people and add a piano.', {
      instruction: 'Set up a book club!',
    }),
    undefined,
  );
  assert.equal(
    gatheringRequest('Make the gathering bigger to the east.', {
      instruction: 'Set up a book club!',
    }),
    undefined,
  );
  for (const constrained of [
    'Build a theater beside my sculpture.',
    'Make a book club with two reading nooks.',
    'Make another campfire.',
    'Build a theater but leave the central aisle clear.',
    'Set up a classroom using our blue benches.',
    'Find a reference photo of a campfire.',
  ])
    assert.equal(gatheringRequest(constrained), undefined);
});

test('a seat across a separating wall cannot expand the original gathering', () => {
  const focus = { x: 50, y: 27, emoji: '📖' };
  const seats = [{ x: 51, y: 30, emoji: '🪑' }];
  const wall = Array.from({ length: world.area.maxY - world.area.minY + 1 }, (_, row) => ({
    x: 52,
    y: world.area.minY + row,
    emoji: '🧱',
  }));
  const group = {
    form: 'facing',
    focus,
    seats,
    seating: '🪑',
    roles: [{ name: 'reader', cell: { x: 50, y: 28 } }],
  };
  const view = { ...world, items: [focus, ...seats, ...wall] };
  const proposal = x => [{ op: 'place', items: [{ x, y: 31, emoji: '🪑' }] }];
  assert.throws(() => verifyGatheringGrowth(view, undefined, group, proposal(53)), /reachable/);
  assert.equal(verifyGatheringGrowth(view, undefined, group, proposal(50)).seats.length, 2);
});

const theater = { form: 'facing', focus: '🎤', seating: '🪑', frame: '🎭', detail: '🏮' };
const fireside = { form: 'circle', focus: '🔥', seating: '🪑', frame: '🪨', detail: '🏮' };
function clearing(axis, width, focus) {
  const map = (across, depth) => ({
    x: 10 + axis.y * across + axis.x * depth,
    y: 10 - axis.x * across + axis.y * depth,
  });
  const wall = [];
  for (let depth = -10; depth <= 10; depth++)
    for (const side of [-1, 1]) wall.push({ ...map(side * width, depth), emoji: '🧱' });
  return {
    revision: 1,
    area: { minX: 0, maxX: 20, minY: 0, maxY: 20 },
    chatPositions: { speaker: map(0, 7), agent: map(1, 8) },
    items: [{ ...map(0, 0), emoji: focus }, ...wall],
    reservedCells: [{ ...map(0, 9), reason: 'entrance' }],
  };
}
test('the same focal object supports fanned or parallel seating aligned with the actual approach', () => {
  for (const axis of [
    { x: 1, y: 0 },
    { x: 0, y: -1 },
  ]) {
    const span = [];
    for (const width of [5, 3]) {
      const view = clearing(axis, width, theater.focus);
      const plan = makeGathering(view, undefined, theater);
      const { focus, seats, approach } = plan.gathering;
      const along = p => (p.x - focus.x) * axis.x + (p.y - focus.y) * axis.y;
      const across = p => (p.x - focus.x) * axis.y - (p.y - focus.y) * axis.x;
      assert.deepEqual(focus, view.items[0]);
      assert.ok(
        plan.operations[0].items.every(p =>
          view.items.every(existing => p.x !== existing.x || p.y !== existing.y),
        ),
      );
      assert.ok(seats.every(p => along(p) >= 2 && Math.abs(across(p)) < width));
      assert.ok(along(approach) > 0 && across(approach) === 0);
      span.push(new Set(seats.map(p => Math.abs(across(p)))).size);
      const revisedView = { ...view, items: [...view.items, ...plan.operations[0].items] };
      const growth = growGathering(revisedView, undefined, plan.gathering, 3).operations;
      assert.equal(
        verifyGatheringGrowth(revisedView, undefined, plan.gathering, growth).seats.length,
        7,
      );
      assert.ok(growth[0].items.every(p => along(p) >= 2 && across(p) !== 0));
      assert.throws(
        () =>
          verifyGatheringGrowth(revisedView, undefined, plan.gathering, [
            {
              op: 'place',
              items: [{ x: focus.x + 2 * axis.x, y: focus.y + 2 * axis.y, emoji: '🪑' }],
            },
          ]),
        /detached/,
      );
    }
    assert.deepEqual(span, [2, 1], 'outer seats fan out where the ground widens');
  }
});
test('around the same existing fire, a grove can wrap the back and a narrow clearing fits opposing pairs', () => {
  const axis = { x: 0, y: 1 };
  const results = [5, 3].map(width => {
    const view = clearing(axis, width, fireside.focus);
    const plan = makeGathering(view, undefined, fireside);
    assert.deepEqual(plan.gathering.focus, view.items[0]);
    assert.equal(
      checkLayoutAccess(projectLayout(view, plan.operations), { roles: plan.roles }),
      undefined,
    );
    return plan.gathering.seats.map(p => p.y - plan.gathering.focus.y).sort();
  });
  assert.deepEqual(results, [
    [-2, -2, 0, 0],
    [-1, -1, 1, 1],
  ]);
});

test('a moving focal prop or a missing floor tile cannot serve as the gathering site', () => {
  const view = clearing({ x: 0, y: 1 }, 5, fireside.focus);
  view.items[0].conveyorEmoji = '➡️';
  const originalFocus = view.items[0];
  const unavailable = { x: 11, y: 12 };
  view.unavailableCells = [unavailable];
  const plan = makeGathering(view, undefined, fireside);
  assert.ok(plan.operations[0].items.some(p => p.emoji === fireside.focus));
  const planned = [...plan.operations[0].items, ...plan.roles.map(role => role.cell)];
  for (const p of [originalFocus, unavailable])
    assert.ok(planned.every(q => q.x !== p.x || q.y !== p.y));
});
