import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import {
  sceneLayout,
  validateDesignExtent,
  validateDesignStripe,
  worldReferences,
} from './world-references.mjs';

function fixture(image, thumb = 'https://imgs.search.brave.com/demo', options = {}) {
  const requests = [];
  const refs = worldReferences({
    braveKey: 'test-key',
    signal: new AbortController().signal,
    fetchImpl: async (url, init) => {
      requests.push({ url: new URL(url), ...init });
      if (new URL(url).hostname === 'api.search.brave.com')
        return Response.json({
          results: [
            { title: 'Sample', url: 'https://example.org/photo', thumbnail: { src: thumb } },
          ],
        });
      return new Response(image, options);
    },
  });
  return { refs, requests };
}
test('Brave key stays at the index, transparent cells are skipped, footprint must be clear and inspected', async () => {
  const image = await sharp(Buffer.from([0, 0, 0, 0, 220, 52, 55, 255]), {
    raw: { width: 2, height: 1, channels: 4 },
  })
    .png()
    .toBuffer();
  const { refs, requests } = fixture(image);
  await refs.search('poppies');
  await refs.inspect(1, 2);
  assert.equal(requests[0].headers['X-Subscription-Token'], 'test-key');
  assert.deepEqual(requests[0].url.searchParams.get('q'), 'poppies');
  assert.equal(requests[1].headers['X-Subscription-Token'], undefined);
  assert.deepEqual(refs.evidence.selected.rows, ['.R']);
  const view = { area: { minX: -1, maxX: 1, minY: -1, maxY: 1 }, items: [{ x: -1, y: 0 }] };
  assert.deepEqual(refs.placements(-1, 0, view), [
    { op: 'place', items: [{ x: 0, y: 0, emoji: '🟥' }] },
  ]);
  assert.throws(() => refs.placements(1, 0, view), /bounds/);
  view.items.push({ x: 0, y: 0 });
  assert.throws(() => refs.placements(-1, 0, view), /overlaps/);
  await refs.search('different subject');
  assert.equal(refs.evidence.selected, undefined);
});
test('untrusted thumbnail URLs, invalid selectors, oversized bodies and non-raster bytes cannot become edits', async () => {
  for (const url of [
    'http://imgs.search.brave.com/x',
    'https://imgs.search.brave.com.evil.invalid/x',
    'https://u@imgs.search.brave.com/x',
    'http://127.0.0.1/x',
  ]) {
    const { refs, requests } = fixture('', url);
    await assert.rejects(refs.search('garden'), /No usable/);
    assert.equal(requests.length, 1);
  }
  for (const [body, options] of [
    ['<svg/>', {}],
    ['', { headers: { 'content-length': '90000000' } }],
    [Buffer.alloc(2000001), {}],
  ]) {
    const { refs } = fixture(body, undefined, options);
    await refs.search('garden');
    await assert.rejects(refs.inspect(0, 10), /Select/);
    await assert.rejects(refs.inspect(1, 100), /size/);
    await assert.rejects(refs.inspect(1, 10), { code: 'reference_error' });
    assert.throws(() => refs.placements(0, 0, {}), /Inspect/);
  }
});

test('interpretive layouts use scene materials, preserving compound emoji and empty cells', () => {
  const view = { area: { minX: 0, minY: 0, maxX: 20, maxY: 20 }, items: [{ x: 1, y: 1 }] };
  const ops = sceneLayout(0, 0, ['🪨🌿', '👨‍🌾.'], view);
  assert.deepEqual(ops, [
    {
      op: 'place',
      items: [
        { x: 0, y: 0, emoji: '🪨' },
        { x: 1, y: 0, emoji: '🌿' },
        { x: 0, y: 1, emoji: '👨‍🌾' },
      ],
    },
  ]);
  assert.throws(() => sceneLayout(0, 0, ['🪨🌿', '🌿'], view), /rectangular/);
});

test('a requested literal material stripe in a new reference design needs connected cells', () => {
  const request = 'Build a tower with ⬜ walls, a 🟥 stripe and a beacon.';
  const red = (x, y) => ({ x, y, emoji: '🟥' });
  assert.throws(() => validateDesignStripe(request, [red(1, 1), red(5, 4)]), /stripe needs/);
  assert.doesNotThrow(() => validateDesignStripe(request, [red(1, 1), red(2, 1)]));
  assert.doesNotThrow(() => validateDesignStripe(request, [red(1, 1), red(2, 2)]));
  assert.throws(
    () => validateDesignStripe('Build it with a 🟥 vertical stripe.', [red(1, 1), red(2, 1)]),
    /vertical stripe/,
  );
  for (const exclusion of [
    'Build it without a 🟥 stripe.',
    'Build a wall, but not with a 🟥 stripe.',
    'If there is enough room, build it with a 🟥 stripe.',
  ])
    assert.doesNotThrow(() => validateDesignStripe(exclusion, [red(1, 1)]));
});

test('an exact design size counts the occupied landmarks, while a permitted area can have margins', () => {
  const cells = [
    { x: 10, y: 3 },
    { x: 14, y: 5 },
  ];
  assert.throws(
    () =>
      validateDesignExtent('Build it 5 tiles wide and 4 tall instead, top left (10, 3).', cells),
    /5 by 4/,
  );
  assert.throws(
    () =>
      validateDesignExtent('Make a design 5 wide and 4 tall.', [
        { x: 11, y: 3 },
        { x: 14, y: 6 },
      ]),
    /5 by 4/,
  );
  assert.doesNotThrow(() =>
    validateDesignExtent('Make a design 5 wide and 4 tall.', [...cells, { x: 12, y: 6 }]),
  );
  assert.doesNotThrow(() =>
    validateDesignExtent('Fit it inside an area 5 wide and 4 tall.', cells),
  );
});

for (const failure of ['empty', 'http', 'aborted'])
  test(`failed replacement image search retires old selection without usable evidence: ${failure}`, async () => {
    const image = await sharp({
      create: { width: 1, height: 1, channels: 4, background: '#ff0000' },
    })
      .png()
      .toBuffer();
    const controller = new AbortController();
    let searches = 0;
    const refs = worldReferences({
      braveKey: 'fixture',
      signal: controller.signal,
      fetchImpl: async url => {
        if (new URL(url).hostname !== 'api.search.brave.com') return new Response(image);
        if (++searches === 1)
          return Response.json({
            results: [
              {
                title: 'Initial',
                url: 'https://example.org/a',
                thumbnail: { src: 'https://imgs.search.brave.com/a' },
              },
            ],
          });
        if (failure === 'aborted') {
          controller.abort(new Error('stop-fixture'));
          throw controller.signal.reason;
        }
        return failure === 'empty'
          ? Response.json({ results: [] })
          : new Response('', { status: 503 });
      },
    });
    await refs.search('initial');
    await refs.inspect(1, 1);
    assert.ok(refs.evidence.selected);
    await assert.rejects(
      refs.search('replacement'),
      failure === 'aborted' ? /stop-fixture/ : /search failed|No usable/,
    );
    assert.equal(refs.evidence, undefined, 'an attempted lookup is not usable reference evidence');
    assert.throws(
      () => refs.placements(0, 0, { area: { minX: 0, minY: 0, maxX: 2, maxY: 2 }, items: [] }),
      /Inspect/,
    );
  });
