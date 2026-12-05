import assert from 'node:assert/strict';
import test from 'node:test';
import { ownerWorkHandler } from './world-work.mjs';

for (const mutation of [
  'none',
  'retired',
  'cancelled',
  'scene',
  'before-inspection',
  'multi-group',
])
  test(`BUG629: private owner reference evidence survives review only while ${mutation}`, async () => {
    const referenceContext = {
      admissionRevision: 2,
      receipt: {
        instruction: 'Place a blue square at (2, 2).',
        status: 'complete',
        job: 'prior',
        player: 'owner',
        floor: 0,
        sourceRevision: 2,
      },
      groups: [{ id: 'r0', phrase: 'blue square', candidates: ['q0', 'q1'] }],
      objects: [
        { ref: 'q0', x: 2, y: 2, emoji: '🟦' },
        { ref: 'q1', x: 5, y: 2, emoji: '🟦' },
      ],
      selections: [{ group: 'r0', target: 'q0' }],
    };
    const instruction =
        mutation === 'multi-group'
          ? 'Move the blue square two tiles east.'
          : 'Move the blue square one tile east.',
      calls = [],
      requests = [];
    let live = true,
      revision = mutation === 'before-inspection' ? 3 : 2,
      step = 0,
      done = false;
    const controller = new AbortController();
    const work = ownerWorkHandler({
      config: {
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { maxModelCalls: 5, maxOutputTokens: 512, turnTimeoutMs: 1000 },
      },
      budget: { calls: 0 },
      signal: controller.signal,
      log() {},
      onFinished() {},
      referenceContextForJob: job => (job === 'current' && live ? referenceContext : undefined),
      tools: {
        async call(name, args) {
          if (args.action === 'inspect')
            return done
              ? {}
              : {
                  job: 'current',
                  chat: true,
                  step,
                  revision,
                  instruction,
                  items: [
                    { id: `${2 + step},2,🟦`, x: 2 + step, y: 2, emoji: '🟦' },
                    { id: '5,2,🟦', x: 5, y: 2, emoji: '🟦' },
                  ],
                  palette: [],
                };
          calls.push(args);
          done = !args.more;
          step++;
          revision++;
          return { status: args.status ?? (args.more ? 'working' : 'complete'), revision };
        },
      },
      fetchImpl: async (_url, options) => {
        const body = JSON.parse(options.body),
          name = body.tools[0].function.name,
          input = JSON.parse(body.messages.at(-1).content);
        requests.push(name);
        if (name === 'review_owner_request') {
          assert.deepEqual(input.currentScene.referenceContext, referenceContext);
          assert.equal(input.request, instruction);
          assert.equal(input.committedGroups.length, step);
          if (mutation === 'retired') live = false;
          if (mutation === 'cancelled') controller.abort();
          if (mutation === 'scene') revision++;
        } else assert.deepEqual(input.view.referenceContext, referenceContext);
        const args =
          name === 'review_owner_request'
            ? { verdict: input.final ? 'complete' : 'valid_progress' }
            : {
                operations: [{ op: 'move', ids: ['s0'], dx: 1, dy: 0 }],
                more: mutation === 'multi-group' && step === 0,
                afterBuild: null,
              };
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'choice',
                    function: {
                      name: name === 'review_owner_request' ? name : 'finish',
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
    await work(true).catch(error => {
      if (['none', 'multi-group'].includes(mutation)) throw error;
    });
    if (mutation === 'multi-group') await work(true);
    if (mutation !== 'before-inspection') assert.ok(requests.includes('review_owner_request'));
    assert.equal(
      calls.filter(call => call.operations?.length).length,
      mutation === 'none' ? 1 : mutation === 'multi-group' ? 2 : 0,
    );
  });
