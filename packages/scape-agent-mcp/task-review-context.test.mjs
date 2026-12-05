import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelPolicy } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { taskTool } from './tasks.mjs';

const response = (name, args) =>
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

async function run(mode = 'matching') {
  const controller = new AbortController();
  const first = 'Enter the copper surface once.';
  const next = 'Now enter the other surface once.';
  const owner = { id: 'owner', text: first, textRevision: 1, floor: 0, settled: true };
  const a = { id: 'surface-a', emoji: '🟤', x: 2, y: 2, floor: 0, stepTarget: true };
  const b = { id: 'surface-b', emoji: '⚪', x: 4, y: 2, floor: 0, stepTarget: true };
  const observation = {
    sessionId: 'session-a',
    status: 'connected',
    self: { id: 'agent', floor: 0 },
    players: [owner],
    scene: { floor: 0, sceneRevision: 1, objects: [a, b] },
  };
  if (mode === 'missing-origin-session') delete observation.sessionId;
  const queued = [],
    reviewInputs = [],
    requests = [],
    diagnostics = [];
  let phase = 'first';
  const budget = { calls: 0, nextTurn: 0 };
  const context = {
    signal: controller.signal,
    observation,
    tools: {
      async call(name, args) {
        if (name === 'agent_task') queued.push({ phase, ...structuredClone(args) });
        return { accepted: true, task: queued.length };
      },
    },
    stop() {},
  };
  const policy = createModelPolicy({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'planner' },
      models: { review: 'reviewer' },
      limits: {
        minTurnIntervalMs: 500,
        maxModelCalls: 20,
        maxToolRounds: 3,
        historyTurns: mode === 'history-disabled' ? 0 : 4,
      },
    }),
    budget,
    onEvent(event) {
      diagnostics.push(event);
    },
    toolDefinitions: [taskTool, { name: 'scape_speak', inputSchema: { type: 'object' } }],
    decision: {
      available: true,
      async evaluate() {
        return {
          grounding: { choice: 'supported', probabilities: { supported: 1 } },
          relevance: { choice: 'relevant', probabilities: { relevant: 1 } },
        };
      },
    },
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push({ phase, body });
      if (body.tools[0].function.name === 'agent_review_task') {
        assert.equal(body.model, 'reviewer');
        const input = JSON.parse(body.messages.at(-1).content);
        reviewInputs.push({ phase, input });
        if (input.recentSpeakerContext)
          assert.ok(Buffer.byteLength(JSON.stringify(input.recentSpeakerContext)) <= 8000);
        const prior = input.recentSpeakerContext?.completedTasks;
        const hasContext = prior?.some(
          task => task.request === first && task.steps[0].target === 'surface-a',
        );
        const correct =
          phase === 'first' || (hasContext && input.plan.steps[0].target === 'surface-b');
        if (phase === 'next' && mode === 'replace-request') {
          observation.players[0] = { ...observation.players[0], text: 'Stop.', textRevision: 3 };
        }
        if (phase === 'next' && mode === 'cancel') controller.abort();
        if (phase === 'next' && mode === 'session-during-review')
          observation.sessionId = 'session-b';
        return response(
          'agent_review_task',
          correct
            ? {
                verdict: 'complete',
                coverage: input.sourceClauses.map(clause => ({
                  clause: clause.id,
                  kind: 'action',
                  steps: [1],
                })),
              }
            : { verdict: 'wrong_target', coverage: [] },
        );
      }
      if (phase === 'outcome')
        return response('scape_speak', { text: 'I entered the copper surface.' });
      return response('agent_task', {
        steps: [
          {
            action: 'enter_surface',
            target: mode === 'wrong-target' && phase === 'next' ? 'o1' : 'o0',
          },
        ],
      });
    },
  });
  const history = [
    { role: 'player', player: 'owner', text: first },
    { role: 'agent', player: 'owner', text: 'I entered the copper surface.' },
    { role: 'player', player: 'stranger', text: 'PRIVATE_OTHER_SPEAKER' },
  ];
  if (mode === 'quoted-only')
    history[1] = {
      role: 'player',
      player: 'owner',
      text: 'A story says "the agent entered the copper surface".',
    };
  const turn = () => ({
    events: [
      { type: 'speech', player: structuredClone(observation.players[0]) },
      { type: 'social', taskPlanning: true, actionScope: 'sequence', history },
    ],
  });
  await policy.onTurn(turn(), context);
  assert.equal(
    queued.length,
    1,
    JSON.stringify(
      requests.flatMap(request => request.body.messages.filter(message => message.role === 'tool')),
    ),
  );
  const outcome = {
    type: 'task_result',
    player: 'owner',
    request: first,
    status: 'complete',
    completed: 1,
    total: 1,
    steps: [
      {
        action: 'use',
        target: 'surface-a',
        label: '🟤 at 2,2',
        status: 'complete',
        choice: 'PRIVATE_CHOICE_TOKEN',
      },
    ],
  };
  if (mode === 'failed') outcome.status = outcome.steps[0].status = 'failed';
  if (mode === 'cancelled') outcome.status = outcome.steps[0].status = 'cancelled';
  if (mode === 'partial') outcome.total = 2;
  if (mode === 'truncated') outcome.truncated = true;
  if (mode === 'oversized') outcome.steps[0].values = { description: '🟣'.repeat(9000) };
  if (!['pending', 'quoted-only'].includes(mode)) {
    phase = 'outcome';
    budget.nextTurn = 0;
    await policy.onTurn(
      {
        events: [
          outcome,
          { type: 'social', history },
          ...(mode === 'co-batched' ? [{ type: 'speech', player: structuredClone(owner) }] : []),
        ],
      },
      context,
    );
  }
  phase = 'next';
  budget.nextTurn = 0;
  observation.scene.objects = [b, a];
  observation.players[0] = { ...owner, text: next, textRevision: 2 };
  if (mode === 'missing-origin-session') observation.sessionId = 'session-a';
  if (mode === 'other-speaker') observation.players[0].id = 'stranger';
  if (mode === 'other-session') observation.sessionId = 'session-b';
  if (mode === 'missing-session') delete observation.sessionId;
  if (mode === 'other-agent') observation.self.id = 'other-agent';
  if (mode === 'other-floor') {
    observation.self.floor = observation.players[0].floor = observation.scene.floor = 1;
    observation.scene.objects = observation.scene.objects.map(object => ({ ...object, floor: 1 }));
  }
  let error;
  try {
    await policy.onTurn(turn(), context);
  } catch (cause) {
    error = cause;
  }
  return {
    queued,
    reviewInputs: reviewInputs.filter(item => item.phase === 'next').map(item => item.input),
    requests,
    error,
  };
}

test('BUG631 task reviewer resolves a follow-up from same-speaker dialogue and completed stable targets', async () => {
  const r = await run();
  assert.equal(r.error, undefined);
  assert.equal(r.reviewInputs.length, 1, 'the first correct proposal needs no repair loop');
  assert.equal(
    r.requests.filter(request => request.phase === 'next').length,
    2,
    'one planning call and one review call suffice',
  );
  assert.deepEqual(
    r.queued.map(task => task.steps[0].target),
    ['surface-a', 'surface-b'],
  );
  const context = r.reviewInputs[0].recentSpeakerContext;
  assert.deepEqual(
    context.dialogue.map(item => item.text),
    ['Enter the copper surface once.', 'I entered the copper surface.'],
  );
  assert.equal(context.completedTasks[0].steps[0].target, 'surface-a');
  assert.doesNotMatch(JSON.stringify(context), /PRIVATE_|"[oc]\d+"/);
});
test('BUG631 reference context never excuses choosing the previously used target again', async () => {
  const r = await run('wrong-target');
  assert.ok(r.reviewInputs[0].recentSpeakerContext.completedTasks.length);
  assert.equal(r.queued.length, 1);
});
for (const mode of [
  'other-speaker',
  'other-session',
  'missing-session',
  'missing-origin-session',
  'other-agent',
  'other-floor',
  'pending',
  'failed',
  'cancelled',
  'partial',
  'truncated',
  'oversized',
  'quoted-only',
  'co-batched',
  'history-disabled',
])
  test(`BUG631 ${mode} cannot supply completed reference evidence`, async () => {
    const r = await run(mode);
    assert.ok(r.reviewInputs.length);
    assert.ok(r.reviewInputs.every(input => !input.recentSpeakerContext?.completedTasks.length));
    assert.equal(r.queued.length, 1);
    if (
      [
        'other-speaker',
        'other-session',
        'missing-session',
        'missing-origin-session',
        'other-agent',
        'other-floor',
        'history-disabled',
      ].includes(mode)
    )
      assert.equal(
        r.reviewInputs[0].recentSpeakerContext,
        undefined,
        'unproven dialogue must not cross history scope either',
      );
    if (mode === 'other-speaker')
      assert.doesNotMatch(JSON.stringify(r.reviewInputs[0].recentSpeakerContext) ?? '', /copper/);
  });
for (const mode of ['replace-request', 'cancel', 'session-during-review'])
  test(`BUG631 ${mode} retires contextual review before queue admission`, async () => {
    const r = await run(mode);
    assert.equal(r.reviewInputs.length, 1);
    assert.equal(r.queued.length, 1);
  });
