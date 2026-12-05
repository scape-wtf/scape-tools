import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelPolicy } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { replyFallback } from './reply-review.mjs';
import { runAgentSession } from './runtime.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const answer = (name, args) =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          tool_calls: [{ id: 'call', function: { name, arguments: JSON.stringify(args) } }],
        },
      },
    ],
  });

async function run(mode = 'matching', maxModelCalls = 6) {
  const controller = new AbortController();
  const request = 'Set the signal to violet, then activate it twice.';
  const draft =
    mode === 'reject'
      ? 'I moved a different signal upstairs and activated it.'
      : 'The signal is violet, and I activated it twice.';
  const receipt = {
    job: 'job',
    player: 'owner',
    floor: 0,
    sourceRevision: 4,
    instruction: request,
    status: 'complete',
    detail: 'Configured signal to violet.',
    participant: { phase: 'complete', task: 7, request, action: 'activate it twice.' },
  };
  const outcome = {
    type: 'task_result',
    player: 'owner',
    request,
    status: 'complete',
    completed: 2,
    total: 2,
    steps: [
      { action: 'use', target: 'signal', status: 'complete' },
      { action: 'use', target: 'signal', status: 'complete' },
    ],
  };
  if (mode === 'wrong-owner') receipt.player = 'other';
  if (mode === 'wrong-job') receipt.job = 'other';
  if (mode === 'wrong-request') receipt.instruction = 'Set another signal.';
  if (mode === 'wrong-floor') receipt.floor = 1;
  if (mode === 'failed-edit') receipt.status = 'failed';
  if (mode === 'failed-task') outcome.status = receipt.participant.phase = 'failed';
  if (mode === 'partial-task') outcome.steps[1].status = 'failed';
  if (mode === 'pending-task') outcome.status = receipt.participant.phase = 'queued';
  if (mode === 'truncated-task') outcome.truncated = true;
  if (mode === 'hidden-step') outcome.total = outcome.completed = 3;
  const observation = {
    sessionId: 'session',
    status: 'connected',
    self: { id: 'agent', floor: 0 },
    players: [{ id: 'owner', text: request, textRevision: 4, floor: 0, editRequest: 'job' }],
    scene: {
      floor: 0,
      sceneRevision: 7,
      objects: [{ id: 'signal', emoji: '🚦', x: 3, y: 2, floor: 0 }],
    },
  };
  const context = {
    signal: controller.signal,
    observation,
    tools: {
      async call(name, args) {
        published.push({ name, args });
        return { ok: true };
      },
    },
    stop() {},
  };
  const calls = [],
    decisions = [],
    reviews = [],
    published = [];
  let liveState,
    observedRevision = 0;
  const until = async predicate => {
    const deadline = Date.now() + 3000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('Observation fixture timed out');
      await delay(5);
    }
  };
  const policy = createModelPolicy({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'draft-model' },
      models: { review: 'review-model' },
      limits: { minTurnIntervalMs: 500, maxModelCalls, maxToolRounds: 4 },
    }),
    toolDefinitions: [{ name: 'scape_speak', inputSchema: { type: 'object' } }],
    decision: {
      async evaluate({ state }) {
        decisions.push(structuredClone(state));
        if (mode === 'stale-before-review') observation.players[0].editRequest = 'replacement';
        if (mode === 'receipt-before-review')
          events[1].recentOwnerBuild = { ...receipt, job: 'replacement' };
        if (mode === 'outcome-before-review') events[0] = { ...outcome, request: 'Another task.' };
        if (mode === 'cancel-before-review') controller.abort();
        if (mode === 'revision-during-review') observation.scene.sceneRevision++;
        if (mode === 'bubble-during-review') {
          observation.players[0].text = '';
          observation.players[0].textRevision++;
        }
        if (mode === 'material-during-review') observation.scene.objects[0].x++;
        if (mode === 'activity-during-review') observation.interacting = true;
        const supported = mode === 'supported';
        return {
          grounding: {
            choice: supported ? 'supported' : 'unsupported',
            probabilities: { supported: supported ? 0.99 : 0.04 },
          },
          relevance: { choice: 'relevant', probabilities: { relevant: 0.98 } },
        };
      },
    },
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      calls.push(body);
      if (body.tools[0].function.name === 'agent_review_reply') {
        assert.equal(body.model, 'review-model');
        const state = JSON.parse(body.messages.at(-1).content);
        reviews.push(state);
        assert.deepEqual(
          state,
          JSON.parse(JSON.stringify(decisions.at(-1))),
          'independent review must receive the exact decision state and draft',
        );
        assert.deepEqual(
          body.tools.map(t => t.function.name),
          ['agent_review_reply'],
        );
        if (mode === 'stale-after-review') {
          observation.players[0].text = 'Do something else.';
          observation.players[0].textRevision++;
        }
        if (mode === 'session-after-review') observation.sessionId = 'replacement-session';
        if (mode === 'floor-after-review') observation.self.floor = 1;
        if (mode === 'owner-floor-after-review') observation.players[0].floor = 1;
        if (mode === 'owner-missing-after-review') observation.players.length = 0;
        if (mode === 'receipt-after-review')
          events[1].recentOwnerBuild = { ...receipt, job: 'replacement' };
        if (mode === 'outcome-after-review') events[0] = { ...outcome, request: 'Another task.' };
        if (mode === 'identity-after-review') observation.scene.objects[0].x++;
        if (mode === 'cancel-after-review') controller.abort();
        if (mode === 'invalid-review')
          return answer('agent_review_reply', { grounded: 'yes', relevant: true });
        return answer('agent_review_reply', { grounded: mode !== 'reject', relevant: true });
      }
      assert.equal(body.model, 'draft-model');
      if (mode === 'scene-during-draft') {
        observation.scene.sceneRevision++;
        observation.scene.objects.push({ id: 'unrelated', emoji: '🌲', x: 8, y: 8, floor: 0 });
      }
      if (mode === 'bubble-during-draft') {
        observation.players[0].text = '';
        observation.players[0].textRevision++;
        delete observation.players[0].editRequest;
      }
      if (mode === 'pipeline-catchup') {
        liveState = {
          ...liveState,
          revision: 2,
          scene: {
            ...liveState.scene,
            sceneRevision: 8,
            objects: [
              ...liveState.scene.objects,
              { id: 'unrelated', emoji: '🌲', x: 8, y: 8, floor: 0 },
            ],
          },
          players: liveState.players.map(player => ({ ...player, text: '', textRevision: 5 })),
        };
        await until(() => observedRevision === 2);
      }
      return answer('scape_speak', { text: draft });
    },
  });
  const events = [
    outcome,
    { type: 'social', ...(mode === 'missing' ? {} : { recentOwnerBuild: receipt }) },
  ];
  if (mode === 'fresh-speech') {
    observation.players[0].text = 'Hello.';
    events.push({ type: 'speech', player: { ...observation.players[0] } });
  }
  let error;
  try {
    if (mode === 'pipeline-catchup') {
      liveState = {
        ...observation,
        protocol: 1,
        revision: 1,
        room: 'room',
        limits: { heartbeatMs: 1000, idleTimeoutMs: 15000, maxSpeechLength: 320 },
      };
      let finished = false;
      const running = runAgentSession({
        signal: controller.signal,
        initialObservation: structuredClone(liveState),
        observeWaitMs: 5,
        tickMs: 10,
        tools: {
          async call(name, args) {
            if (name === 'scape_observe') {
              await delay(5);
              return structuredClone(liveState);
            }
            return context.tools.call(name, args);
          },
        },
        createAgent: session => ({
          onObservation(state) {
            observedRevision = state.revision;
          },
          async onTurn(batch, turnContext) {
            if (!batch.events.some(event => event.type === 'ready')) return;
            try {
              await policy.onTurn(
                { events },
                {
                  ...turnContext,
                  get observation() {
                    return session.observation;
                  },
                },
              );
            } finally {
              finished = true;
            }
          },
        }),
      });
      try {
        await until(() => finished);
      } finally {
        controller.abort();
        await running;
      }
    } else await policy.onTurn({ events }, context);
  } catch (cause) {
    error = cause;
  }
  return { calls, decisions, reviews, published, error, draft };
}

test('BUG630 confident rejection of a completed mixed outcome gets one configured same-state review', async () => {
  const r = await run();
  assert.equal(r.error, undefined);
  assert.equal(r.calls.length, 2);
  assert.equal(r.reviews.length, 1);
  assert.deepEqual(r.published, [{ name: 'scape_speak', args: { text: r.draft } }]);
});
test('BUG630 supported outcomes preserve the no-extra-review fast path', async () => {
  const r = await run('supported');
  assert.equal(r.calls.length, 1);
  assert.equal(r.reviews.length, 0);
  assert.equal(r.published[0].args.text, r.draft);
});
test('BUG630 semantic rejection still permits only one rewrite and then a truthful fallback', async () => {
  const r = await run('reject');
  assert.equal(r.reviews.length, 2);
  assert.equal(r.calls.length, 4);
  assert.deepEqual(r.published, [{ name: 'scape_speak', args: { text: replyFallback } }]);
});
for (const mode of [
  'missing',
  'wrong-owner',
  'wrong-job',
  'wrong-request',
  'wrong-floor',
  'failed-edit',
  'failed-task',
  'partial-task',
  'pending-task',
  'truncated-task',
  'hidden-step',
  'fresh-speech',
])
  test(`BUG630 ${mode} cannot enable confident-rejection adjudication`, async () => {
    const r = await run(mode);
    assert.equal(r.reviews.length, 0);
    assert.ok(r.published.every(p => p.args.text !== r.draft));
  });
for (const mode of [
  'stale-before-review',
  'stale-after-review',
  'identity-after-review',
  'cancel-before-review',
  'cancel-after-review',
  'receipt-before-review',
  'receipt-after-review',
  'outcome-before-review',
  'outcome-after-review',
  'session-after-review',
  'floor-after-review',
  'owner-floor-after-review',
  'owner-missing-after-review',
  'material-during-review',
  'activity-during-review',
])
  test(`BUG630 ${mode} retires the outcome without publication`, async () => {
    const r = await run(mode);
    assert.deepEqual(r.published, []);
    assert.equal(
      r.reviews.length,
      mode.endsWith('before-review') ||
        ['material-during-review', 'activity-during-review'].includes(mode)
        ? 0
        : 1,
    );
  });
test('BUG630 adjudication shares the existing provider-call budget', async () => {
  const r = await run('matching', 1);
  assert.equal(r.calls.length, 1);
  assert.equal(r.reviews.length, 0);
  assert.ok(r.published.every(p => p.args.text !== r.draft));
});
for (const mode of [
  'scene-during-draft',
  'bubble-during-draft',
  'revision-during-review',
  'bubble-during-review',
  'pipeline-catchup',
])
  test(`BUG630 historical outcome survives benign ${mode}`, async () => {
    const r = await run(mode);
    assert.equal(r.error, undefined);
    assert.equal(r.reviews.length, 1);
    assert.deepEqual(
      r.published.filter(p => p.name === 'scape_speak').map(p => p.args.text),
      [r.draft],
    );
    if (mode === 'pipeline-catchup') {
      assert.equal(r.decisions[0].observation.players[0].text, '');
      assert.ok(r.decisions[0].observation.scene.objects.some(object => object.id === 'unrelated'));
    }
  });
test('BUG630 malformed semantic review cannot publish the disputed claim', async () => {
  const r = await run('invalid-review');
  assert.equal(r.calls.length, 2);
  assert.equal(r.reviews.length, 1);
  assert.deepEqual(r.published, [{ name: 'scape_speak', args: { text: replyFallback } }]);
});
