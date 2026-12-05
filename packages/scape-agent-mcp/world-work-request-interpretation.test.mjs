import assert from 'node:assert/strict';
import test from 'node:test';
import { ownerWorkHandler } from './world-work.mjs';
import { requestInterpretationInstructions } from './social-decisions.mjs';

const response = (name, args) =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          tool_calls: [{ id: 'fixture', function: { name, arguments: JSON.stringify(args) } }],
        },
      },
    ],
  });

for (const compact of [false, true]) {
  test(`owner ${compact ? 'compact design' : 'general'} planning preserves an open brief and the addressed agent identity`, async () => {
    const instruction = 'Build some shit chucky';
    const requests = [];
    const submissions = [];
    const view = {
      job: 'creative-request',
      chat: true,
      step: 0,
      revision: 1,
      floor: 0,
      instruction,
      agentName: 'Other display name',
      experienceReview: compact,
      area: { minX: 0, minY: 0, maxX: 12, maxY: 12 },
      items: [],
      palette: [],
    };
    const operations = [
      {
        op: 'place',
        items: [
          { emoji: '🌷', x: 2, y: 2 },
          { emoji: '🌷', x: 4, y: 2 },
          { emoji: '🌷', x: 2, y: 4 },
          { emoji: '🌷', x: 4, y: 4 },
        ],
      },
    ];
    // The fixture chooses a layout only to test planning/review plumbing; it is
    // not a recommended theme or proof of a model's creative judgement.
    const work = ownerWorkHandler({
      config: {
        name: 'Chucky',
        provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
        limits: { turnTimeoutMs: 1000, maxModelCalls: 8, maxOutputTokens: 2048 },
      },
      budget: { calls: 0 },
      signal: new AbortController().signal,
      log() {},
      onFinished() {},
      tools: {
        async call(name, args) {
          if (name === 'scape_speak') return { ok: true };
          if (args.action === 'inspect') return view;
          submissions.push(args);
          return {
            status: args.status ?? 'complete',
            revision: 2,
            detail: 'Saved the chosen design.',
          };
        },
      },
      fetchImpl: async (_url, options) => {
        const wire = JSON.parse(options.body);
        const input = JSON.parse(wire.messages.at(-1).content);
        const toolNames = wire.tools.map(tool => tool.function.name);
        requests.push({ input, prompt: wire.messages[0].content, toolNames });
        if (toolNames.includes('review_owner_request'))
          return response('review_owner_request', { verdict: 'complete' });
        if (toolNames.includes('review_design'))
          return response('review_design', {
            ready: true,
            roles: [
              {
                name: 'visitor',
                stance: input.accessibleStances.find(stance => stance.x === 3 && stance.y === 3)
                  .stance,
              },
            ],
          });
        return compact
          ? response('place_layout', {
              x: 2,
              y: 2,
              rows: ['F.F', '...', 'F.F'],
              legend: { F: '🌷' },
              designExperience: true,
              more: false,
              afterBuild: null,
            })
          : response('finish', { operations, more: false, afterBuild: null });
      },
    });
    await work(true);
    assert.equal(submissions.length, 1);
    assert.equal(
      submissions[0].status,
      undefined,
      JSON.stringify({ submissions, feedback: requests.map(request => request.input.feedback) }),
    );
    assert.ok(submissions[0].operations?.length);
    assert.ok(requests.some(request => request.toolNames.includes('review_owner_request')));
    if (compact) assert.ok(requests.some(request => request.toolNames.includes('review_design')));
    for (const { input, prompt } of requests) {
      assert.ok(
        prompt.includes(requestInterpretationInstructions),
        'all planner and reviewer variants receive the same identity and creative-discretion contract',
      );
      assert.deepEqual(input.requestInterpretation, {
        originalText: instruction,
        agentName: 'Chucky',
        addressedToThisAgent: true,
        requestText: 'Build some shit',
      });
      assert.equal(
        input.request ?? input.instruction ?? input.view?.instruction,
        instruction,
        'identity context must not rewrite the authoritative source request',
      );
    }
  });
}

test('owner planning preserves a short clarification for an essential missing target', async () => {
  const instruction = 'Move it over there, Chucky.';
  const inputs = [];
  const submissions = [];
  const work = ownerWorkHandler({
    config: {
      name: 'Chucky',
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { turnTimeoutMs: 1000, maxModelCalls: 4, maxOutputTokens: 512 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    onFinished() {},
    tools: {
      async call(name, args) {
        if (name === 'scape_speak') return { ok: true };
        if (args.action === 'inspect')
          return {
            job: 'ambiguous',
            chat: true,
            step: 0,
            revision: 1,
            instruction,
            items: [],
            palette: [],
          };
        submissions.push(args);
        return { status: 'blocked', revision: 1, detail: args.detail };
      },
    },
    fetchImpl: async (_url, options) => {
      const wire = JSON.parse(options.body);
      inputs.push(JSON.parse(wire.messages.at(-1).content));
      return response('blocked', {
        detail: 'Which object should I move, and where?',
        afterBuild: null,
      });
    },
  });
  await work(true);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].requestInterpretation?.originalText, instruction);
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].status, 'blocked');
  assert.equal(submissions[0].operations, undefined);
  assert.match(submissions[0].detail, /Which object.*where/);
});
