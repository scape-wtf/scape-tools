import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorldBehavior, createBehaviorMemory } from './world-behavior.mjs';
import { createModelPolicy } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { taskTool } from './tasks.mjs';

const answer = (name, args) =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          tool_calls: [{ id: 'choice', function: { name, arguments: JSON.stringify(args) } }],
        },
      },
    ],
  });
const definition = name => ({ name, inputSchema: { type: 'object', properties: {} } });

async function trial({
  route = 'edit',
  context = 'complete',
  selection = 'complete',
  change,
  changeReview,
  changeCondition,
  permission = true,
} = {}) {
  let time = 100000,
    phase = 'initial';
  const original = 'Add one blue square at (3, 2).';
  let player = {
    id: 'owner',
    name: 'Owner',
    text: original,
    textRevision: 1,
    editRequest: 'first',
    floor: 0,
    x: 1,
    y: 1,
    settled: true,
  };
  const observation = {
    sessionId: 'session',
    status: 'connected',
    worldEditor: true,
    self: { id: 'agent', name: 'Scout', x: 0, y: 0, floor: 0 },
    players: [player],
    roster: [player],
    appearance: { expressions: ['neutral'] },
    objects: [],
    blocked: [],
    scene: {
      floor: 0,
      sceneRevision: 1,
      objects: [
        { id: 'older-one', emoji: '🟦', x: 5, y: 2, floor: 0 },
        { id: 'older-two', emoji: '🟦', x: 6, y: 2, floor: 0 },
      ],
    },
  };
  const controller = new AbortController(),
    calls = [],
    requests = [],
    tasks = [],
    providerErrors = [];
  const ctx = {
    observation,
    signal: controller.signal,
    interrupt() {},
    requestTurn() {},
    tools: {
      async call(name, args) {
        calls.push({ name, args, phase });
        return { ok: true };
      },
    },
  };
  const decision = {
    semanticScope: true,
    async evaluate({ questions }) {
      if (questions.grounding)
        return {
          grounding: { choice: 'supported', probabilities: { supported: 1 } },
          relevance: { choice: 'relevant', probabilities: { relevant: 1 } },
        };
      return Object.fromEntries(
        Object.entries(questions).map(([key, value]) => [
          key,
          {
            choice: key.endsWith('_action')
              ? 'edit'
              : key.endsWith('_scope')
                ? 'single'
                : key.endsWith('_scenery')
                  ? 'edit'
                  : key === 'activity'
                    ? 'stay'
                    : Object.keys(value.criteria)[0],
          },
        ]),
      );
    },
  };
  const config = parseAgentConfig({
    name: 'Scout',
    provider: { type: 'openrouter', model: 'conversation' },
    models: { planning: 'planning', review: 'review' },
    behavior: { explore: false },
    limits: { minTurnIntervalMs: 500, maxModelCalls: 16, maxToolRounds: 5 },
  });
  const policy = createModelPolicy({
    config,
    decision,
    toolDefinitions: [taskTool, ...['scape_world_work', 'scape_speak'].map(definition)],
    fetchImpl: async (_url, options) => {
      try {
        const body = JSON.parse(options.body),
          names = body.tools.map(t => t.function.name);
        requests.push({ body, phase });
        if (names.includes('classify_scenery_request')) {
          assert.equal(body.model, 'planning');
          if (phase === 'initial') return answer('classify_scenery_request', { intent: 'edit' });
          const input = JSON.parse(body.messages.at(-1).content);
          assert.equal(input.referenceContext.receipt.instruction, original);
          assert.deepEqual(
            input.referenceContext.dialogue,
            input.recent,
            'all downstream reviews retain the exact same-speaker dialogue',
          );
          const candidate = input.referenceContext.objects.find(
            object => object.x === 3 && object.y === 2,
          );
          let references = input.referenceContext.groups.map(group => ({
            group: group.id,
            target: candidate.ref,
          }));
          if (selection === 'missing') references = [];
          if (selection === 'unknown') references[0].target = 'q999';
          if (selection === 'duplicate') references.push(references[0]);
          await change?.({ observation, controller });
          return answer('classify_scenery_request', {
            intent: selection === 'clarify' ? 'clarify' : route,
            references: selection === 'clarify' ? [] : references,
          });
        }
        if (names.includes('continue_condition')) {
          await changeCondition?.({ observation, controller });
          return answer('continue_condition', {});
        }
        if (names.includes('agent_review_task')) {
          const input = JSON.parse(body.messages.at(-1).content);
          assert.equal(tasks.length, 0, 'reference selection is not task acceptance');
          assert.equal(input.referenceContext.receipt.instruction, original);
          await changeReview?.({ observation, controller });
          return answer('agent_review_task', {
            verdict: 'complete',
            coverage: input.sourceClauses.map(clause => ({
              clause: clause.id,
              kind: 'action',
              steps: [1],
            })),
          });
        }
        if (names.includes('agent_task'))
          return answer('agent_task', { steps: [{ action: 'visit', target: 'o2' }] });
        return answer('scape_speak', { text: 'Which blue square do you mean?' });
      } catch (error) {
        providerErrors.push(error.message);
        throw error;
      }
    },
  });
  const behavior = createWorldBehavior({
    config,
    context: ctx,
    policy,
    decision,
    memory: createBehaviorMemory(),
    now: () => time,
    onEvent: event => {
      if (event.type === 'tasks') tasks.push(...event.tasks);
    },
  });
  const send = async () => {
    const event = { type: 'speech', player };
    behavior.onObservation(observation, [event], ctx);
    await behavior.onTurn({ events: [event] }, ctx);
  };
  await send();
  observation.scene.objects.push({ id: 'new-one', emoji: '🟦', x: 3, y: 2, floor: 0 });
  observation.scene.sceneRevision = 2;
  if (context !== 'absent')
    behavior.buildFinished('first', context === 'failed' ? 'blocked' : 'complete', undefined, 2, {
      detail: 'Placed one blue square.',
      placed: { x: 3, y: 2, emoji: '🟦' },
    });
  time += context === 'expired' ? 600001 : 1000;
  phase = 'followup';
  player = {
    ...player,
    text:
      route === 'edit'
        ? 'Move the blue square next to me.'
        : route === 'conditional'
          ? 'If the blue square is visible, visit it.'
          : 'Visit the blue square.',
    textRevision: 2,
    editRequest: 'second',
    ...(context === 'other-speaker' ? { id: 'visitor' } : {}),
    ...(!permission ? { editRequest: undefined } : {}),
  };
  if (!permission) observation.worldEditor = false;
  observation.players = [player];
  observation.roster = [player];
  let error;
  try {
    await send();
  } catch (cause) {
    error = cause;
  }
  let ownerReferences;
  if (!error && calls.some(call => call.phase === 'followup' && call.name === 'scape_world_work')) {
    ownerReferences = behavior.referenceContextForJob('second');
    assert.equal(
      behavior.referenceContextForJob('first'),
      undefined,
      'another job never inherits this context',
    );
  }
  behavior.close();
  assert.equal(
    behavior.referenceContextForJob('second'),
    undefined,
    'closing retires the pending job context',
  );
  return {
    calls: calls.filter(call => call.phase === 'followup'),
    requests: requests.filter(request => request.phase === 'followup'),
    tasks,
    error,
    providerErrors,
    ownerReferences,
  };
}

test('BUG629: a completed same-owner placement grounds a duplicate-object edit follow-up', async () => {
  const result = await trial();
  assert.equal(result.error, undefined);
  assert.deepEqual(
    result.calls.filter(call => call.name === 'scape_world_work').map(call => call.args),
    [{ action: 'from_chat', request: 'second' }],
  );
  assert.equal(
    result.calls.some(call => call.name === 'scape_speak'),
    false,
  );
  assert.equal(result.ownerReferences.receipt.instruction, 'Add one blue square at (3, 2).');
});

for (const route of ['other', 'conditional'])
  test(`BUG629: contextual ${route} references require full native review`, async () => {
    const result = await trial({ route });
    assert.equal(result.error, undefined, JSON.stringify(result.providerErrors));
    assert.ok(result.tasks.some(task => task.steps[0]?.target === 'new-one'));
    assert.equal(
      result.requests.filter(({ body }) =>
        body.tools.some(tool => tool.function.name === 'agent_review_task'),
      ).length,
      1,
    );
    assert.equal(
      result.calls.some(call => call.name === 'scape_world_work'),
      false,
    );
  });
for (const context of ['absent', 'failed', 'expired', 'other-speaker'])
  test(`BUG629: ${context} receipt cannot resolve duplicate identity`, async () => {
    const result = await trial({ context });
    assert.equal(
      result.calls.some(call => call.name === 'scape_world_work'),
      false,
    );
    assert.equal(result.tasks.length, 0);
    assert.equal(
      result.requests.some(({ body }) =>
        body.tools.some(tool => tool.function.name === 'classify_scenery_request'),
      ),
      false,
    );
  });
for (const selection of ['missing', 'unknown', 'duplicate', 'clarify'])
  test(`BUG629: ${selection} reference selection performs nothing`, async () => {
    const result = await trial({ selection });
    assert.equal(
      result.calls.some(call => call.name === 'scape_world_work'),
      false,
    );
    assert.equal(result.tasks.length, 0);
    if (selection === 'clarify')
      assert.ok(
        result.calls.some(call => call.name === 'scape_speak' && call.args.text.includes('?')),
      );
  });
for (const mutation of ['session', 'floor', 'scene', 'identity', 'request', 'grant', 'abort'])
  test(`BUG629: ${mutation} change retires reference selection`, async () => {
    const result = await trial({
      change: ({ observation, controller }) => {
        if (mutation === 'session') observation.sessionId = 'replacement';
        if (mutation === 'floor') observation.self.floor = 1;
        if (mutation === 'scene') observation.scene.sceneRevision++;
        if (mutation === 'identity') observation.scene.objects[2].id = 'replacement';
        if (mutation === 'request')
          observation.players = [{ ...observation.players[0], editRequest: 'replacement' }];
        if (mutation === 'grant') observation.worldEditor = false;
        if (mutation === 'abort') controller.abort();
      },
    });
    assert.equal(
      result.calls.some(call => ['scape_world_work', 'scape_speak'].includes(call.name)),
      false,
    );
    assert.equal(result.tasks.length, 0);
  });
test('BUG629: a map cannot outlive a scene change during independent native review', async () => {
  const result = await trial({
    route: 'other',
    changeReview: ({ observation }) => observation.scene.sceneRevision++,
  });
  assert.equal(result.tasks.length, 0);
  assert.equal(
    result.calls.some(call => call.name === 'scape_world_work'),
    false,
  );
});
test('BUG629: a conditional refresh retires contextual selections and asks before effects', async () => {
  const result = await trial({
    route: 'conditional',
    changeCondition: ({ observation }) => observation.self.x++,
  });
  assert.equal(result.error, undefined, JSON.stringify(result.providerErrors));
  assert.equal(result.tasks.length, 0);
  assert.equal(
    result.calls.some(call => call.name === 'scape_world_work'),
    false,
  );
  assert.ok(result.calls.some(call => call.name === 'scape_speak' && call.args.text.includes('?')));
});

test('BUG629: a prior edit receipt is context for native work after editing permission is revoked', async () => {
  const result = await trial({ route: 'other', permission: false });
  assert.equal(result.error, undefined, JSON.stringify(result.providerErrors));
  assert.ok(result.tasks.some(task => task.steps[0]?.target === 'new-one'));
  assert.equal(
    result.calls.some(call => call.name === 'scape_world_work'),
    false,
  );
});

test('BUG629: a prior edit receipt cannot authorize another edit after permission is revoked', async () => {
  const result = await trial({ permission: false });
  assert.equal(result.error, undefined, JSON.stringify(result.providerErrors));
  assert.equal(result.tasks.length, 0);
  assert.equal(
    result.calls.some(call => call.name === 'scape_world_work'),
    false,
  );
});
