import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentConfig } from './runner-config.mjs';
import { reviewOwnerRequest } from './world-work-review.mjs';

const response = verdict =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          tool_calls: [
            {
              id: 'review-fixture',
              function: {
                name: 'review_owner_request',
                arguments: JSON.stringify({ verdict }),
              },
            },
          ],
        },
      },
    ],
  });

function fixture({
  request,
  afterBuild = null,
  verdict = 'complete',
  inspect,
  budget,
  signal,
} = {}) {
  const calls = [];
  const options = {
    view: { revision: 1, items: [], palette: [] },
    request,
    operations: [{ op: 'place', items: [{ emoji: '💡', x: 2, y: 3 }] }],
    afterBuild,
    committedGroups: [],
    historyComplete: true,
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'review-fixture' },
      limits: { maxModelCalls: 2, turnTimeoutMs: 2000 },
    }),
    budget: budget ?? { calls: 0 },
    signal: signal ?? new AbortController().signal,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      await inspect?.(body);
      return response(verdict);
    },
  };
  return { calls, options, run: () => reviewOwnerRequest(options) };
}

function assertContinuationRubric(body) {
  const instructions = body.messages.find(message => message.role === 'system').content;
  // Check the actual provider contract, not a local language classifier. The
  // fake verdict below does not establish a real model's semantic accuracy.
  assert.match(
    instructions,
    /Distinguish the constructed artifact's behavior from an instruction for the agent to perform/u,
  );
  assert.match(instructions, /relative clause.*does not by itself request.*participant action/u);
  assert.match(
    instructions,
    /explicit requests to.*ride.*play.*show.*remain participant requirements/u,
  );
  assert.match(instructions, /Preserve the scope of conditions, negation and quotations/u);
}

for (const request of [
  'Build out a piano on a conveyor that plays a long song from Bach',
  'Install a lamp that flashes when someone steps on the pad.',
  'Create a gate which opens automatically after a visitor activates its switch.',
]) {
  test(
    'BUG635 artifact behavior with null continuation reaches the reviewer intact: ' + request,
    async () => {
      const trial = fixture({
        request,
        inspect(body) {
          assertContinuationRubric(body);
          const input = JSON.parse(body.messages.at(-1).content);
          assert.equal(input.request, request);
          assert.equal(input.participantAfterBuild, null);
          assert.equal(input.participantScore, null);
          assert.deepEqual(input.proposedOperations, trial.options.operations);
        },
      });
      await trial.run();
      assert.equal(trial.calls.length, 1);
      assert.equal(trial.options.budget.calls, 1);
    },
  );
}

for (const continuation of [
  'then ride it once.',
  'then play it twice.',
  'then show me it works.',
]) {
  test(
    'BUG635 explicit participant work still requires reviewer coverage: ' + continuation,
    async () => {
      const request = 'Construct the mechanism; ' + continuation;
      const missing = fixture({
        request,
        verdict: 'missing_continuation',
        inspect: assertContinuationRubric,
      });
      await assert.rejects(missing.run(), { code: 'invalid_edit' });
      assert.equal(missing.calls.length, 1);
      const retained = fixture({
        request,
        afterBuild: continuation,
        inspect(body) {
          const input = JSON.parse(body.messages.at(-1).content);
          assert.equal(input.request, request);
          assert.equal(input.participantAfterBuild, continuation);
        },
      });
      await retained.run();
      assert.equal(retained.calls.length, 1);
    },
  );
}

test('BUG635 conditions, negation and quoted data stay exact; unsupported continuation is not overridden', async () => {
  const request =
    'Build a lamp that flashes if a visitor arrives. Do not activate it. Label it "then play twice".';
  const trial = fixture({
    request,
    afterBuild: 'then play twice',
    verdict: 'unsupported_addition',
    inspect(body) {
      assertContinuationRubric(body);
      const input = JSON.parse(body.messages.at(-1).content);
      assert.equal(input.request, request);
      assert.equal(input.participantAfterBuild, 'then play twice');
    },
  });
  await assert.rejects(trial.run(), { code: 'invalid_edit' });
  const conditional = fixture({
    request: 'Build the lamp, then activate it only if I ask.',
    afterBuild: 'then activate it only if I ask.',
    inspect(body) {
      assertContinuationRubric(body);
      assert.equal(
        JSON.parse(body.messages.at(-1).content).participantAfterBuild,
        conditional.options.afterBuild,
      );
    },
  });
  await conditional.run();
});

test('BUG635 guidance grants no extra budget or cancellation exemption', async () => {
  const exhausted = fixture({ request: 'Build a lamp that flashes.', budget: { calls: 2 } });
  await assert.rejects(exhausted.run(), { code: 'invalid_edit' });
  assert.equal(exhausted.calls.length, 0);
  const controller = new AbortController();
  const cancelled = fixture({
    request: 'Build a lamp that flashes.',
    signal: controller.signal,
    inspect() {
      controller.abort();
    },
  });
  await assert.rejects(cancelled.run(), { name: 'AbortError' });
  assert.equal(cancelled.calls.length, 1);
});

test('whole-request review emits its validated fixed verdict without input or feedback', async () => {
  for (const verdict of ['complete', 'missing_continuation', 'unsupported_addition']) {
    const events = [];
    const trial = fixture({ request: 'PRIVATE_OWNER_REQUEST', verdict });
    trial.options.onDiagnostic = (event, fields) => events.push({ event, ...fields });
    if (verdict === 'complete') await trial.run();
    else await assert.rejects(trial.run(), { code: 'invalid_edit' });
    const completed = events.find(event => event.phase === 'complete');
    assert.equal(completed.verdict, verdict);
    assert.equal(completed.outcome, verdict === 'complete' ? 'accepted' : 'rejected');
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE_|participantAfterBuild|feedback/);
  }
});
