import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewDesign } from './design-review.mjs';
import { projectLayout } from './layout-access.mjs';

const rain = 'Make me a quiet place to watch the rain.';
const pair = [
  { x: 52, y: 31, emoji: '🚪' },
  { x: 53, y: 34, emoji: '🛋️' },
];
function review(
  instruction,
  items = [],
  select = input => input.focalActivity?.features[0],
  additions = pair,
) {
  const view = {
    instruction,
    items,
    area: { minX: 45, minY: 27, maxX: 61, maxY: 40 },
    chatPositions: { speaker: { x: 54, y: 30 } },
    palette: [],
  };
  const projection = projectLayout(view, [{ op: 'place', items: additions }]);
  return reviewDesign({
    view,
    projection,
    budget: { calls: 0 },
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 2000, maxOutputTokens: 512 },
    },
    fetchImpl: async (_, req) => {
      const input = JSON.parse(JSON.parse(req.body).messages.at(-1).content);
      const feature = select(input);
      const stance = input.accessibleStances.find(s => s.x === 53 && s.y === 33)?.stance ?? 0;
      const args = {
        ready: true,
        feedback: '',
        roles: [{ name: 'visitor', stance }],
        focalFeature: { feature: feature?.id ?? -1, stance },
      };
      return Response.json({
        choices: [
          {
            message: {
              role: 'assistant',
              tool_calls: [
                { id: 'v', function: { name: 'review_design', arguments: JSON.stringify(args) } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      });
    },
  });
}
test('saved Scout sofa and door have an accessible seat but no visible subject for the rain-watching brief', async () => {
  await assert.rejects(review(rain), /focal feature/i);
});
test('a nearby existing view and a planned sound source each support a new venue', async () => {
  assert.equal(
    (await review('Build us a place to observe the birds.', [{ x: 54, y: 33, emoji: '🦜' }]))
      .length,
    1,
  );
  assert.equal(
    (
      await review('Build a listening nook where we can listen to music.', [], undefined, [
        ...pair,
        { x: 54, y: 33, emoji: '📻' },
      ])
    ).length,
    1,
  );
});
test('a distant window and a claimed feature outside the measured stance cannot supply evidence', async () => {
  await assert.rejects(review(rain, [{ x: 61, y: 40, emoji: '🪟' }]), /focal feature/i);
  await assert.rejects(
    review(rain, [{ x: 54, y: 33, emoji: '🪟' }], () => ({ id: 42 })),
    /focal feature/i,
  );
});
test('a simple furniture request or depiction needs no focal-feature evidence', async () => {
  for (const prompt of [
    'Just put a chair here so I can watch the rain.',
    'Make me a quiet seating area.',
    'Draw a picture of a place to observe the birds.',
    'Build a mural of a cozy place to watch trains.',
  ])
    assert.equal((await review(prompt)).length, 1);
});
