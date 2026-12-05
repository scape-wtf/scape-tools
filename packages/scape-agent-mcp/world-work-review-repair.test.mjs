import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { reviewOwnerRequest } from './world-work-review.mjs';
import { ownerWorkHandler } from './world-work.mjs';

const config = {
  provider: { type: 'openrouter', model: 'conversation-fixture', baseUrl: 'https://model.invalid' },
  models: { review: 'anthropic/claude-sonnet-5.5' },
  limits: { turnTimeoutMs: 1000, maxOutputTokens: 2048, maxModelCalls: 6 },
};
const view = {
  job: 'format-repair',
  step: 0,
  revision: 1,
  floor: 0,
  build: null,
  chat: true,
  instruction: 'Place flowers at (2, 3) and (3, 3).',
  area: { minX: 0, minY: 0, maxX: 8, maxY: 8 },
  items: [],
  palette: [],
};
const operations = [
  {
    op: 'place',
    items: [
      { emoji: '🌷', x: 2, y: 3 },
      { emoji: '🌷', x: 3, y: 3 },
    ],
  },
];
const payload = (args, name = 'review_owner_request') => ({
  choices: [
    {
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        tool_calls: [{ id: 'fixture', function: { name, arguments: JSON.stringify(args) } }],
      },
    },
  ],
  usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.01 },
});
const missing = {
  choices: [
    {
      finish_reason: 'stop',
      message: { role: 'assistant', content: 'PRIVATE unstructured review.' },
    },
  ],
  usage: { prompt_tokens: 8, completion_tokens: 3, cost: 0.02 },
};
function fixture(responses, overrides = {}) {
  const wires = [],
    events = [],
    budget = { calls: 0 };
  const options = {
    view,
    request: view.instruction,
    operations,
    afterBuild: null,
    committedGroups: [],
    historyComplete: true,
    config,
    budget,
    signal: new AbortController().signal,
    onDiagnostic: (event, fields) => events.push({ event, ...fields }),
    fetchImpl: async (_url, init) => {
      wires.push(JSON.parse(init.body));
      return Response.json(responses[Math.min(wires.length - 1, responses.length - 1)]);
    },
    ...overrides,
  };
  return { wires, events, budget, options, run: () => reviewOwnerRequest(options) };
}

test('owner review format repair preserves the exact proposal and saves after one planner call', async () => {
  const wires = [],
    submissions = [],
    events = [],
    budget = { calls: 0 };
  let plans = 0,
    reviews = 0;
  const handler = ownerWorkHandler({
    config,
    budget,
    signal: new AbortController().signal,
    onFinished() {},
    onDiagnostic: (event, fields) => events.push({ event, ...fields }),
    tools: {
      async call(name, args) {
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect') return view;
        submissions.push(args);
        return { status: 'complete', revision: 2, detail: 'Saved.' };
      },
    },
    async fetchImpl(_url, init) {
      const wire = JSON.parse(init.body);
      if (wire.tools[0].function.name === 'review_owner_request') {
        wires.push(wire);
        reviews++;
        return Response.json(reviews === 1 ? missing : payload({ verdict: 'complete' }));
      }
      plans++;
      return Response.json(payload({ operations, more: false, afterBuild: null }, 'finish'));
    },
  });
  await handler(true);
  assert.equal(plans, 1, 'a protocol failure does not ask the planner to change a proposal');
  assert.equal(reviews, 2);
  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0].operations, operations);
  assert.equal(wires[0].messages.at(-1).content, wires[1].messages.at(-1).content);
  assert.equal(wires[1].tool_choice, 'auto');
  assert.equal(wires[1].max_tokens, 2048);
  assert.equal(wires[1].model, 'anthropic/claude-sonnet-5.5');
  assert.doesNotMatch(JSON.stringify(wires[1]), /PRIVATE unstructured/);
  assert.equal(budget.calls, 3);
  const terminal = events.filter(
    e => e.event === 'world_work_review' && ['complete', 'failed'].includes(e.phase),
  );
  assert.deepEqual(
    terminal.map(e => e.request),
    [2, 3],
  );
  assert.deepEqual(
    terminal.map(e => e.usage.costUsd),
    [0.02, 0.01],
  );
});

for (const invalid of [
  missing,
  payload({}, 'wrong_tool'),
  payload({ verdict: 'not-a-verdict' }),
  payload({ verdict: 'complete', extra: true }),
  payload({ verdict: 'complete', reason: 'PRIVATE\nTEXT' }),
]) {
  test(`owner review permits only one format repair (${JSON.stringify(invalid).slice(0, 90)})`, async () => {
    const f = fixture([invalid]);
    await assert.rejects(
      f.run(),
      error => error.code === 'invalid_edit' && !error.message.includes('PRIVATE'),
    );
    assert.equal(f.wires.length, 2);
    assert.equal(f.budget.calls, 2);
    assert.ok(!JSON.stringify(f.events).includes('PRIVATE'));
  });
}

for (const verdict of [
  'missing_edits',
  'constraint_violation',
  'insufficient_evidence',
  'valid_progress',
]) {
  test(`owner review never retries a substantive verdict (${verdict})`, async () => {
    const f = fixture([payload({ verdict }), payload({ verdict: 'complete' })]);
    await assert.rejects(f.run(), { code: 'invalid_edit' });
    assert.equal(f.wires.length, 1);
  });
}

test('owner review repair cannot exceed budget or continue cancelled/stale scope', async () => {
  const spent = fixture([missing], { budget: { calls: 5 } });
  await assert.rejects(spent.run(), { code: 'invalid_edit' });
  assert.equal(spent.wires.length, 1);
  const controller = new AbortController();
  let calls = 0;
  const aborted = fixture([], {
    signal: controller.signal,
    fetchImpl: async () => {
      calls++;
      controller.abort();
      return Response.json(missing);
    },
  });
  await assert.rejects(aborted.run(), { name: 'AbortError' });
  assert.equal(calls, 1);
  const stale = fixture([missing], {
    beforeRepair() {
      throw Object.assign(new Error('Retired'), { code: 'request_superseded' });
    },
  });
  await assert.rejects(stale.run(), { code: 'request_superseded' });
  assert.equal(stale.wires.length, 1);
});

test('owner review does not retry provider HTTP or output-limit failures', async () => {
  for (const mode of ['http', 'output']) {
    let calls = 0;
    const f = fixture([], {
      fetchImpl: async () => {
        calls++;
        return mode === 'http'
          ? new Response('', { status: 503 })
          : Response.json({
              choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '' } }],
            });
      },
    });
    await assert.rejects(f.run(), { code: 'provider_unavailable' });
    assert.equal(calls, 1);
  }
});

test('owner review repair shares the original deadline rather than resetting it', async t => {
  let now = 1000,
    calls = 0,
    secondAborted = false;
  t.mock.method(Date, 'now', () => now);
  const f = fixture([], {
    config: { ...config, limits: { ...config.limits, turnTimeoutMs: 1000 } },
    fetchImpl: async (_url, init) => {
      calls++;
      if (calls === 1) {
        now += 999;
        return Response.json(missing);
      }
      return new Promise((_, reject) =>
        init.signal.addEventListener(
          'abort',
          () => {
            secondAborted = true;
            reject(init.signal.reason);
          },
          { once: true },
        ),
      );
    },
  });
  const rejected = assert.rejects(f.run(), {
    code: 'provider_unavailable',
    reason: 'request_timeout',
  });
  await delay(25);
  assert.equal(secondAborted, true, 'only the remaining deadline is available to the repair');
  await rejected;
  assert.equal(calls, 2);
});

test('owner review malformed JSON and extra calls remain protocol failures, not accepted verdicts', async () => {
  const json = payload({ verdict: 'complete' });
  json.choices[0].message.tool_calls[0].function.arguments = '{"verdict":';
  const extra = payload({ verdict: 'complete' });
  extra.choices[0].message.tool_calls.push({
    id: 'extra',
    function: { name: 'review_owner_request', arguments: '{"verdict":"complete"}' },
  });
  for (const response of [json, extra]) {
    const f = fixture([response]);
    await assert.rejects(f.run(), { code: 'invalid_edit' });
    assert.equal(f.budget.calls, 2);
    assert.equal(
      f.events.some(event => event.outcome === 'accepted'),
      false,
    );
  }
});

test('a valid semantic rejection after format repair stops without another reviewer call', async () => {
  const f = fixture([
    missing,
    payload({ verdict: 'missing_edits', reason: 'A required edit remains.' }),
    payload({ verdict: 'complete' }),
  ]);
  await assert.rejects(
    f.run(),
    error =>
      error.code === 'invalid_edit' && error.message === 'missing_edits: A required edit remains.',
  );
  assert.equal(f.wires.length, 2);
  assert.equal(f.events.at(-1).outcome, 'rejected');
});

test('repaired owner review still rechecks the authoritative scene before any save', async () => {
  let current = { ...view },
    reviews = 0;
  const submissions = [],
    budget = { calls: 0 };
  const bounded = { ...config, limits: { ...config.limits, maxModelCalls: 3 } };
  const handler = ownerWorkHandler({
    config: bounded,
    budget,
    signal: new AbortController().signal,
    onFinished() {},
    tools: {
      async call(name, args) {
        if (name === 'scape_speak') return {};
        if (args.action === 'inspect') return current;
        submissions.push(args);
        return {
          status: args.status === 'blocked' ? 'blocked' : 'complete',
          revision: current.revision,
          detail: 'Fixture result.',
        };
      },
    },
    async fetchImpl(_url, init) {
      const wire = JSON.parse(init.body);
      if (wire.tools[0].function.name === 'review_owner_request') {
        reviews++;
        if (reviews === 1) {
          current = { ...view, revision: 2 };
          return Response.json(missing);
        }
        return Response.json(payload({ verdict: 'complete' }));
      }
      return Response.json(payload({ operations, more: false, afterBuild: null }, 'finish'));
    },
  });
  await handler(true);
  assert.equal(reviews, 2);
  assert.equal(budget.calls, 3);
  assert.equal(
    submissions.some(s => s.operations?.length),
    false,
    'a repaired verdict cannot save against a changed authority revision',
  );
});

for (const [provider, model, base, cap, effort] of [
  ['openrouter', 'anthropic/claude-sonnet-5.5', 2048, 4096, 'medium'],
  ['openrouter', 'anthropic/claude-sonnet-5.5', 4096, undefined, 'medium'],
  ['openrouter', 'anthropic/claude-sonnet-5.5', 2048, 2048, 'low'],
  ['openrouter', 'anthropic/claude-sonnet-5.5', 2048, 4095, 'low'],
  ['openrouter', 'anthropic/claude-sonnet-5.5', 2048, 4097, undefined],
  ['openrouter', 'anthropic/claude-sonnet-5.5:other', 2048, 4096, undefined],
  ['openrouter', 'openai/gpt-6-luna', 2048, 4096, undefined],
  ['anthropic', 'claude-sonnet-5.5', 2048, 4096, undefined],
])
  test(`owner reviewer effective output cap and exact reasoning boundary ${provider}/${model}/${base}/${cap}`, async () => {
    const override = {
      ...config,
      provider: { ...config.provider, type: provider },
      models: { review: model },
      limits: {
        ...config.limits,
        maxOutputTokens: base,
        ...(cap === undefined ? {} : { maxReviewOutputTokens: cap }),
      },
    };
    const result =
      provider === 'anthropic'
        ? {
            stop_reason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'r',
                name: 'review_owner_request',
                input: { verdict: 'complete' },
              },
            ],
          }
        : payload({ verdict: 'complete' });
    const f = fixture([result], { config: override, apiKey: 'UNCHANGED_KEY' });
    await f.run();
    assert.equal(f.wires[0].max_tokens, cap ?? base);
    assert.deepEqual(f.wires[0].reasoning, effort ? { effort } : undefined);
    assert.equal(f.wires[0].model, model);
    assert.equal(f.budget.calls, 1);
  });
test('both format-repair attempts retain explicit review cap and shared request budget', async () => {
  const f = fixture([missing, payload({ verdict: 'complete' })], {
    config: {
      ...config,
      limits: {
        ...config.limits,
        maxOutputTokens: 2048,
        maxReviewOutputTokens: 4096,
        maxModelCalls: 2,
      },
    },
  });
  await f.run();
  assert.deepEqual(
    f.wires.map(w => w.max_tokens),
    [4096, 4096],
  );
  assert.deepEqual(
    f.wires.map(w => w.reasoning),
    [{ effort: 'medium' }, { effort: 'medium' }],
  );
  assert.equal(f.budget.calls, 2);
});
