import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorldBehavior, createBehaviorMemory } from './world-behavior.mjs';
import { createModelPolicy } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { taskTool } from './tasks.mjs';

const reply = (name, args) =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'fixture',
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
      },
    ],
  });
const definition = name => ({ name, inputSchema: { type: 'object' } });
async function trial({
  grant = false,
  confidence = 0.51,
  action = 'edit',
  scope = 'sequence',
  route = 'other',
  ambiguous = false,
  change,
  missing = false,
  maxModelCalls = 8,
  requestText,
  refreshConditional = false,
} = {}) {
  const request =
    requestText ??
    (missing
      ? 'Activate Signal console using my preferred pattern.'
      : 'At Signal console, select pattern rain and activate it 3 times.');
  const player = {
    id: 'owner',
    name: 'Visitor',
    text: request,
    textRevision: 1,
    settled: true,
    x: 0,
    y: 1,
    floor: 0,
    ...(grant ? { editRequest: 'signed-request' } : {}),
  };
  const observation = {
    sessionId: 'test-session',
    status: 'connected',
    self: { id: 'agent', name: 'Scout', x: 0, y: 0, floor: 0 },
    players: [player],
    roster: [player],
    worldEditor: grant,
    appearance: { expressions: ['neutral'] },
    objects: [],
    blocked: [],
    scene: {
      floor: 0,
      sceneRevision: 1,
      editCapabilities: { canPlace: false },
      objects: [
        { id: 'console-first', gizmoLabel: 'Signal console', emoji: '📡', x: 1, y: 0, floor: 0 },
        ...(ambiguous
          ? [
              {
                id: 'console-second',
                gizmoLabel: 'Signal console',
                emoji: '📡',
                x: 2,
                y: 0,
                floor: 0,
              },
            ]
          : []),
      ],
    },
  };
  const controller = new AbortController(),
    calls = [],
    requests = [],
    diagnostics = [],
    records = [];
  const context = {
    observation,
    signal: controller.signal,
    interrupt() {},
    requestTurn() {},
    stop() {},
    tools: {
      async call(name, args) {
        calls.push({ name, args });
        if (name === 'scape_inspect_gizmo')
          return {
            title: 'Signal console',
            choices: [
              {
                choice: 'a'.repeat(64),
                label: 'Emit',
                fields: [
                  { id: 'pattern', kind: 'text' },
                  { id: 'count', kind: 'number' },
                ],
              },
            ],
          };
        return { ok: true };
      },
    },
  };
  const config = parseAgentConfig({
    name: 'Scout',
    provider: { type: 'openrouter', model: 'fixture-conversation' },
    models: { planning: 'fixture-planning', review: 'fixture-review' },
    behavior: { explore: false },
    limits: { minTurnIntervalMs: 500, maxToolRounds: 5, maxModelCalls },
  });
  let conditionRefreshOccurred = false,
    refreshedInspection = false;
  const decision = {
    semanticScope: true,
    async evaluate({ questions }) {
      if (questions.grounding) {
        if (refreshConditional) {
          refreshConditional = false;
          conditionRefreshOccurred = true;
          observation.self = { ...observation.self, x: observation.self.x + 1 };
        }
        return {
          grounding: { choice: 'supported', probabilities: { supported: 1, unsupported: 0 } },
          relevance: { choice: 'relevant', probabilities: { relevant: 1, irrelevant: 0 } },
        };
      }
      if (questions.necessity)
        return { necessity: { choice: 'needed', probabilities: { needed: 1, not_needed: 0 } } };
      return Object.fromEntries(
        Object.entries(questions).map(([key, q]) => [
          key,
          {
            choice: key.endsWith('_action')
              ? action
              : key.endsWith('_scope')
                ? scope
                : key.endsWith('_scenery')
                  ? 'edit'
                  : key.endsWith('_object')
                    ? 'o0'
                    : key === 'activity'
                      ? 'stay'
                      : Object.keys(q.criteria)[0],
            ...(key.endsWith('_action')
              ? { probabilities: { [action]: confidence, reply: 1 - confidence } }
              : {}),
            ...(key.endsWith('_scope') ? { probabilities: { [scope]: 1 } } : {}),
          },
        ]),
      );
    },
  };
  const policy = createModelPolicy({
    onEvent: event => diagnostics.push(event),
    config,
    decision,
    toolDefinitions: [
      taskTool,
      ...['scape_inspect_gizmo', 'scape_speak', 'scape_world_work'].map(definition),
    ],
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      const names = body.tools.map(t => t.function.name);
      if (names.includes('continue_condition'))
        return refreshConditional
          ? reply('scape_speak', { text: 'The console is visible.' })
          : reply('continue_condition', {});
      if (names.includes('classify_scenery_request')) {
        assert.equal(body.model, 'fixture-planning');
        const input = JSON.parse(body.messages.at(-1).content);
        assert.equal(input.message, request);
        assert.equal(input.capabilities.ownerChatEdit, grant);
        assert.equal(input.gizmoEvidence.objects[0].participantControls[0].fields[0].id, 'pattern');
        assert.ok(!JSON.stringify(input).includes('a'.repeat(64)));
        await change?.({ observation, controller });
        return reply('classify_scenery_request', { intent: route });
      }
      if (names.includes('agent_review_task')) {
        assert.equal(body.model, 'fixture-review');
        const input = JSON.parse(body.messages.at(-1).content);
        assert.equal(records.flat().length, 0, 'no queue before complete review');
        return reply('agent_review_task', {
          verdict: 'complete',
          coverage: input.sourceClauses.map(clause => ({
            clause: clause.id,
            kind: 'action',
            steps: [1],
          })),
        });
      }
      if (names.includes('agent_review_clarification'))
        return reply('agent_review_clarification', { needed: true });
      if (names.length === 1 && names[0] === 'scape_speak')
        return reply('scape_speak', {
          text:
            route === 'edit'
              ? 'The owner needs to grant editing access for saved configuration changes.'
              : 'Which Signal console do you mean?',
        });
      if (route === 'edit') {
        assert.deepEqual(names, ['scape_speak']);
        return reply('scape_speak', {
          text: 'The owner needs to grant editing access for saved configuration changes.',
        });
      }
      if (route === 'conditional' && !names.includes('agent_defer_task'))
        return reply('agent_task', {
          steps: [
            {
              action: 'use',
              target: 'console-first',
              choice: 'a'.repeat(64),
              values: { pattern: 'rain', count: 3 },
            },
          ],
        });
      assert.equal(body.model, 'fixture-planning');
      assert.ok(names.includes('agent_task'));
      if (conditionRefreshOccurred && !refreshedInspection) {
        refreshedInspection = true;
        return reply('scape_inspect_gizmo', { target: 'o0' });
      }
      if (missing)
        return reply('agent_defer_task', { reason: 'clarification', subject: 'preferred pattern' });
      return reply('agent_task', {
        steps: [
          {
            action: 'operate_control',
            target: 'o0',
            choice: refreshedInspection ? 'c1' : 'c0',
            values: { pattern: 'rain', count: 3 },
          },
        ],
      });
    },
  });
  const behavior = createWorldBehavior({
    onDiagnostic: (event, data) => diagnostics.push({ event, ...data }),
    config,
    context,
    policy,
    decision,
    memory: createBehaviorMemory(),
    now: () => 100000,
    onEvent: event => {
      if (event.type === 'tasks') records.push(structuredClone(event.tasks));
    },
  });
  const events = [{ type: 'speech', player }];
  behavior.onObservation(observation, events, context);
  let error;
  try {
    await behavior.onTurn({ events }, context);
  } catch (cause) {
    error = cause;
  }
  return { calls, requests, records, diagnostics, error };
}

for (const grant of [false, true])
  for (const confidence of [0.44, 0.67, 0.98])
    test(`BUG626 participant forms survive edit advice with grant=${grant} confidence=${confidence}`, async () => {
      const result = await trial({ grant, confidence });
      assert.equal(result.error, undefined);
      assert.equal(
        result.diagnostics.find(event => event.event === 'social_decision')?.routing,
        'capabilities',
      );
      assert.equal(
        result.requests.filter(r => r.tools[0].function.name === 'classify_scenery_request').length,
        1,
      );
      const task = result.records.flat().find(t => t.steps.length === 1);
      assert.ok(task, 'fully reviewed participant plan reaches native queue');
      assert.equal(task.steps[0].target, 'console-first');
      assert.ok(!result.calls.some(c => c.name === 'scape_world_work'));
    });

test('BUG626 low-confidence native advice resolves capabilities rather than inventing missing input', async () => {
  const result = await trial({ action: 'gizmo', scope: 'single', confidence: 0.45 });
  assert.equal(result.error, undefined);
  assert.ok(result.records.flat().some(t => t.steps.length === 1));
});

for (const grant of [false, true])
  test(`BUG626 conditional participant actions keep whole-plan review with grant=${grant}`, async () => {
    const result = await trial({
      grant,
      route: 'conditional',
      requestText: 'If Signal console is visible, select pattern rain and activate it 3 times.',
    });
    assert.equal(result.error, undefined);
    assert.equal(
      result.requests.filter(body => body.tools.some(t => t.function.name === 'agent_review_task'))
        .length,
      1,
    );
    assert.ok(result.records.flat().some(task => task.steps[0]?.target === 'console-first'));
    assert.ok(!result.calls.some(call => call.name === 'scape_world_work'));
  });

test('BUG626 a condition refreshed during reply review restores required participant planning', async () => {
  const result = await trial({
    grant: true,
    route: 'conditional',
    refreshConditional: true,
    requestText: 'If Signal console is visible, select pattern rain and activate it 3 times.',
  });
  assert.equal(result.error, undefined);
  assert.equal(
    result.requests.filter(body => body.tools.some(t => t.function.name === 'agent_review_task'))
      .length,
    1,
    'refreshed native work must pass complete review',
  );
  assert.ok(result.records.flat().some(task => task.steps[0]?.target === 'console-first'));
  assert.ok(
    !result.calls.some(call => ['scape_world_work', 'scape_speak'].includes(call.name)),
    'stale selected reply is not published and no edit is submitted',
  );
});

test('BUG626 actual editing without a signed grant remains speech-only after capability resolution', async () => {
  const result = await trial({
    route: 'edit',
    confidence: 0.9,
    requestText: 'Change the saved heading on Signal console to NORTH.',
  });
  assert.equal(result.error, undefined);
  assert.equal(
    result.requests.filter(r => r.tools[0].function.name === 'classify_scenery_request').length,
    1,
  );
  assert.deepEqual(result.records, []);
  assert.deepEqual(
    result.calls.filter(c => c.name === 'scape_speak').map(c => c.args.text),
    ['The owner needs to grant editing access for saved configuration changes.'],
    'permission explanation passes ordinary speech review after actual capability resolution',
  );
  assert.ok(
    result.calls.every(c =>
      ['scape_inspect_gizmo', 'scape_speak', 'scape_expression'].includes(c.name),
    ),
  );
});

test('BUG626 actual editing with a current signed grant uses only the owner-work path', async () => {
  const result = await trial({
    grant: true,
    route: 'edit',
    confidence: 0.9,
    requestText: 'Change the saved heading on Signal console to NORTH.',
  });
  assert.equal(result.error, undefined);
  assert.deepEqual(
    result.calls.filter(c => c.name === 'scape_world_work'),
    [{ name: 'scape_world_work', args: { action: 'from_chat', request: 'signed-request' } }],
  );
  assert.deepEqual(result.records, []);
  assert.equal(
    result.requests.length,
    1,
    'even coherent edits now get one bounded capability-informed planning call',
  );
});

test('BUG626 a newly granted scope cannot replace an unsigned request while routing', async () => {
  const result = await trial({
    change: ({ observation }) => {
      observation.worldEditor = true;
      observation.players = [{ ...observation.players[0], editRequest: 'new-grant-request' }];
    },
  });
  assert.deepEqual(result.records, []);
  assert.ok(
    !result.calls.some(c =>
      ['scape_world_work', 'scape_use_gizmo', 'scape_speak'].includes(c.name),
    ),
  );
});

test('BUG626 confidence resolution shares the existing model-request budget', async () => {
  const result = await trial({ maxModelCalls: 1 });
  assert.match(result.error?.message ?? '', /model-call budget/);
  assert.equal(result.requests.length, 1);
  assert.deepEqual(result.records, []);
});

test('BUG626 simple native movement retains its zero-provider-call path', async () => {
  const result = await trial({
    action: 'approach',
    confidence: 1,
    scope: 'single',
    requestText: 'Come here.',
  });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.requests, []);
  assert.ok(result.calls.some(c => c.name === 'scape_approach'));
});

test('BUG626 quoted discussion cannot become capability routing or physical work', async () => {
  const result = await trial({
    action: 'edit',
    confidence: 0.5,
    scope: 'conversation',
    requestText: 'Explain the phrase “set a pattern and activate the console”.',
  });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.records, []);
  assert.ok(!result.calls.some(c => ['scape_inspect_gizmo', 'scape_world_work'].includes(c.name)));
  assert.ok(result.requests.every(r => r.tools.every(t => t.function.name === 'scape_speak')));
});

test('BUG626 true duplicate identity remains a question before inspection or task effects', async () => {
  const result = await trial({ ambiguous: true });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.records, []);
  assert.ok(!result.calls.some(c => c.name === 'scape_inspect_gizmo'));
  assert.ok(result.calls.some(c => c.name === 'scape_speak' && c.args.text.includes('?')));
});

test('BUG626 a missing participant form input still asks a checked source-bound question', async () => {
  const result = await trial({ missing: true });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.records, []);
  assert.ok(
    result.calls.some(c => c.name === 'scape_speak' && c.args.text.includes('preferred pattern')),
  );
});

for (const mutate of [
  'grant',
  'revoked-request',
  'request',
  'text',
  'session',
  'agent',
  'floor',
  'scene',
  'abort',
])
  test(`BUG626 capability routing retires after ${mutate} changes`, async () => {
    const result = await trial({
      grant: true,
      change: ({ observation, controller }) => {
        if (mutate === 'grant') observation.worldEditor = false;
        if (mutate === 'revoked-request') {
          observation.worldEditor = false;
          observation.players = [{ ...observation.players[0], editRequest: 'replacement' }];
        }
        if (mutate === 'request')
          observation.players = [{ ...observation.players[0], editRequest: 'replacement' }];
        if (mutate === 'text') observation.players = [{ ...observation.players[0], text: 'Stop.' }];
        if (mutate === 'session') observation.sessionId = 'replacement';
        if (mutate === 'agent') observation.self = { ...observation.self, id: 'replacement' };
        if (mutate === 'floor') observation.self = { ...observation.self, floor: 1 };
        if (mutate === 'scene') observation.scene.sceneRevision++;
        if (mutate === 'abort') controller.abort();
      },
    });
    assert.deepEqual(result.records, []);
    assert.ok(
      !result.calls.some(c =>
        ['scape_world_work', 'scape_use_gizmo', 'scape_speak'].includes(c.name),
      ),
    );
  });
