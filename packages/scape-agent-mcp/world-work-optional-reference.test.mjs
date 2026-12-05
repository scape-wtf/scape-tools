import assert from 'node:assert/strict';
import test from 'node:test';
import { ownerWorkHandler } from './world-work.mjs';

for (const mode of ['empty', 'http', 'successful-uninspected', 'explicit-reference', 'aborted'])
  test(`owner build reference state preserves bounded recovery and reference obligations: ${mode}`, async () => {
    const controller = new AbortController(),
      wires = [],
      committed = [],
      terminal = [];
    let plans = 0,
      reviews = 0;
    const view = {
      job: 'tiles',
      step: 0,
      revision: 1,
      chat: true,
      floor: 0,
      instruction:
        mode === 'explicit-reference'
          ? 'Find a reference image and add matching blue tiles below the existing ones.'
          : 'Add two blue tiles immediately below the existing two blue tiles.',
      area: { minX: 0, minY: 0, maxX: 10, maxY: 8 },
      items: [
        { id: '3,3,🟦', x: 3, y: 3, emoji: '🟦' },
        { id: '4,3,🟦', x: 4, y: 3, emoji: '🟦' },
      ],
      palette: [],
    };
    const operations = [
      {
        op: 'place',
        items: [
          { x: 3, y: 4, emoji: '🟦' },
          { x: 4, y: 4, emoji: '🟦' },
        ],
      },
    ];
    const work = ownerWorkHandler({
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 1000, maxModelCalls: 3, maxOutputTokens: 512 },
      },
      budget: { calls: 0 },
      signal: controller.signal,
      onFinished() {},
      braveKey: '',
      referenceFetch: async () => {
        if (mode === 'aborted') {
          controller.abort(new Error('cancel-search'));
          throw controller.signal.reason;
        }
        if (mode === 'http') return new Response('', { status: 503 });
        if (mode === 'successful-uninspected')
          return Response.json({
            query: {
              pages: [
                {
                  index: 1,
                  title: 'File:Blue',
                  imageinfo: [
                    {
                      mime: 'image/png',
                      descriptionurl: 'https://commons.wikimedia.org/wiki/File:Blue',
                      thumburl: 'https://upload.wikimedia.org/blue.png',
                    },
                  ],
                },
              ],
            },
          });
        return Response.json({ query: { pages: [] } });
      },
      tools: {
        call: async (name, args) => {
          if (name === 'scape_speak') return {};
          if (args.action === 'inspect') return view;
          if (args.operations) committed.push(args.operations);
          if (args.status) terminal.push(args.status);
          return { status: args.status ?? 'complete', revision: 2 };
        },
      },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        wires.push(body);
        const names = body.tools.map(t => t.function.name);
        let name, args;
        if (names.includes('review_owner_request')) {
          reviews++;
          name = 'review_owner_request';
          args = { verdict: 'complete' };
        } else if (++plans === 1) {
          assert.ok(names.includes('search_images'));
          name = 'search_images';
          args = { query: 'blue tiles', provider: 'commons' };
        } else if (['empty', 'http'].includes(mode)) {
          assert.ok(
            names.includes('extend_tile_pattern'),
            'failed optional lookup restores compact skill on the next planning turn',
          );
          name = 'extend_tile_pattern';
          args = { x: 3, y: 3, width: 2, height: 1, side: 'south', depth: 1, afterBuild: null };
        } else {
          assert.ok(!names.includes('extend_tile_pattern'));
          name = 'finish';
          args = { operations, more: false, afterBuild: null };
        }
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: [{ id: 'r', function: { name, arguments: JSON.stringify(args) } }],
              },
            },
          ],
        });
      },
    });
    await work(true);
    if (mode === 'aborted') {
      assert.equal(controller.signal.aborted, true);
      assert.equal(controller.signal.reason.message, 'cancel-search');
      assert.deepEqual(
        terminal,
        [],
        'cancelled handler retires without submitting a replacement status',
      );
    }
    if (['empty', 'http'].includes(mode)) {
      assert.equal(plans, 2);
      assert.equal(reviews, 1);
      assert.deepEqual(committed, [operations]);
      assert.equal(wires.length, 3);
    } else {
      assert.deepEqual(committed, []);
      assert.equal(reviews, 0);
      if (mode === 'aborted') assert.equal(plans, 1);
      else assert.ok(terminal.includes('blocked'));
    }
  });
