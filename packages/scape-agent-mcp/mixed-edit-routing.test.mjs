import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelPolicy } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { taskTool } from './tasks.mjs';
import { perceiveSocialTurn } from './social-decisions.mjs';
import { createWorldBehavior, createBehaviorMemory } from './world-behavior.mjs';
import { ownerWorkHandler } from './world-work.mjs';

const answer = (name, args) =>
  new Response(
    JSON.stringify({
      choices: [
        {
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
          finish_reason: 'tool_calls',
        },
      ],
    }),
    { headers: { 'Content-Type': 'application/json' } },
  );
const definition = name => ({ name, inputSchema: { type: 'object', properties: {} } });
const mixedText = 'Set the machine label to NORTH, then wait one second.';
function fixture({
  text = mixedText,
  route = 'edit',
  decision = true,
  mixed = true,
  change,
  changeBranch,
  changeNative,
  limits = {},
  expectHistory = true,
  classification = {},
} = {}) {
  const player = {
    id: 'owner',
    name: 'Owner',
    text,
    textRevision: 2,
    floor: 0,
    settled: true,
    editRequest: 'fresh-request',
  };
  const controller = new AbortController();
  const observation = {
    sessionId: 'session',
    status: 'connected',
    self: { id: 'agent', floor: 0, x: 0, y: 0 },
    players: [player],
    worldEditor: true,
    scene: { objects: [], editCapabilities: { canPlace: false } },
  };
  const calls = [],
    requests = [];
  const context = {
    signal: controller.signal,
    observation,
    tools: {
      async call(name, args) {
        calls.push({ name, args });
        return { accepted: true };
      },
    },
  };
  const history = [
    { player: 'owner', role: 'player', text: 'Use my chosen label, then wait.' },
    { player: 'owner', role: 'agent', text: 'Which label should I use?' },
    { player: 'stranger', role: 'player', text: 'UNRELATED_PRIVATE_LABEL' },
  ];
  const config = parseAgentConfig({
    name: 'Scout',
    provider: { type: 'openrouter', model: 'fixture-model' },
    limits: { minTurnIntervalMs: 500, maxToolRounds: 1, ...limits },
  });
  const policy = createModelPolicy({
    config,
    decision: decision
      ? { available: true, ...(route === 'invalid' ? { evaluate: async () => null } : {}) }
      : undefined,
    toolDefinitions: [taskTool, definition('scape_world_work'), definition('scape_speak')],
    fetchImpl: async (_url, options) => {
      const request = JSON.parse(options.body);
      requests.push(request);
      const names = request.tools.map(tool => tool.function.name);
      if (names.includes('agent_classify_turn')) {
        const input = JSON.parse(request.messages.find(message => message.role === 'user').content);
        const values = classify(input, classification);
        return answer(
          'agent_classify_turn',
          Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.choice])),
        );
      }
      if (names.includes('classify_scenery_request')) {
        assert.deepEqual(names, ['classify_scenery_request']);
        const input = JSON.parse(request.messages.find(message => message.role === 'user').content);
        assert.equal(input.message, text);
        assert.equal(input.ownerGrantedEditing, true);
        if (expectHistory)
          assert.deepEqual(
            input.recent,
            history.slice(0, 2).map(({ role, text }) => ({ role, text })),
          );
        assert.ok(!JSON.stringify(input).includes('fresh-request'));
        await change?.({ context, player, controller });
        return answer(
          'classify_scenery_request',
          route === 'invalid' ? { intent: 'edit', extra: true } : { intent: route },
        );
      }
      if (route === 'invalid') {
        if (names.includes('agent_review_reply'))
          return answer('agent_review_reply', { grounded: true, relevant: true });
        assert.deepEqual(names, ['scape_speak'], 'malformed routing offers clarification only');
        return answer('scape_speak', { text: 'Which machine should I change?' });
      }
      if (route === 'conditional') {
        await changeBranch?.({ context, player, controller });
        assert.ok(names.includes('edit_from_chat'));
        assert.ok(!names.includes('agent_task'));
        return answer('edit_from_chat', {});
      }
      if (route === 'other') {
        if (!names.includes('agent_review_task')) assert.ok(names.includes('agent_task'));
        assert.ok(!names.includes('edit_from_chat'));
        if (names.includes('agent_review_task'))
          return answer('agent_review_task', {
            verdict: 'complete',
            coverage: [
              { clause: 'r0', kind: 'action', steps: [1] },
              { clause: 'r1', kind: 'action', steps: [2] },
            ],
          });
        await changeNative?.({ context, player, controller });
        return answer('agent_task', {
          steps: [
            { action: 'wait', milliseconds: 1000 },
            { action: 'wait', milliseconds: 2000 },
          ],
        });
      }
      assert.fail(
        'Mixed request reached native planning without resolving its editing obligation.',
      );
    },
  });
  const run = () =>
    policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          {
            type: 'social',
            taskPlanning: true,
            actionScope: 'sequence',
            ...(mixed ? { routing: 'capabilities' } : {}),
            history,
          },
        ],
      },
      context,
    );
  return { run, calls, requests, context, player, controller, policy, config };
}
for (const decision of [true, false])
  test(`BUG-621: mixed owner request resolves editing before participant planning (${decision ? 'external' : 'policy'} routing)`, async () => {
    const f = fixture({ decision });
    await f.run();
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.calls, [
      { name: 'scape_world_work', args: { action: 'from_chat', request: 'fresh-request' } },
    ]);
  });

test('BUG-621: a false-positive edit hint still permits a complete participant-only plan', async () => {
  const f = fixture({ text: 'Wait one second, then wait two seconds.', route: 'other' });
  await f.run();
  assert.equal(
    f.requests.filter(r => r.tools.some(t => t.function.name === 'classify_scenery_request'))
      .length,
    1,
  );
  assert.deepEqual(f.calls, [
    {
      name: 'agent_task',
      args: {
        steps: [
          { action: 'wait', milliseconds: 1000 },
          { action: 'wait', milliseconds: 2000 },
        ],
      },
    },
  ]);
});
test('BUG-621: conditional routing retains observed-branch editing instead of queuing a partial task', async () => {
  const f = fixture({
    text: 'If there are no plants here, place a flower, then wait one second.',
    route: 'conditional',
  });
  await f.run();
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.calls, [
    { name: 'scape_world_work', args: { action: 'from_chat', request: 'fresh-request' } },
  ]);
});
test('BUG-621: malformed mixed-route adjudication cannot execute a partial plan', async () => {
  const f = fixture({ route: 'invalid' });
  await f.run();
  assert.equal(
    f.requests.filter(request => request.tools[0].function.name === 'classify_scenery_request')
      .length,
    1,
  );
  assert.equal(f.requests.length, 3, 'one route, one question, one independent reply review');
  assert.deepEqual(f.calls, [
    { name: 'scape_speak', args: { text: 'Which machine should I change?' } },
  ]);
});
for (const change of [
  'text',
  'revision',
  'directed',
  'unsettled',
  'request',
  'speaker',
  'speakerFloor',
  'agentFloor',
  'agent',
  'session',
  'grant',
  'abort',
])
  test('BUG-621: mixed routing rechecks ' + change + ' after latency', async () => {
    const f = fixture({
      change: ({ context, player, controller }) => {
        const state = context.observation;
        if (change === 'text') state.players = [{ ...player, text: 'Stop.' }];
        if (change === 'revision') state.players = [{ ...player, textRevision: 3 }];
        if (change === 'directed') state.players = [{ ...player, directedMessage: 'replacement' }];
        if (change === 'unsettled') state.players = [{ ...player, settled: false }];
        if (change === 'request')
          state.players = [{ ...player, editRequest: 'replacement-request' }];
        if (change === 'speaker') state.players = [];
        if (change === 'speakerFloor') state.players = [{ ...player, floor: 1 }];
        if (change === 'agentFloor') state.self = { ...state.self, floor: 1 };
        if (change === 'agent') state.self = { ...state.self, id: 'replacement' };
        if (change === 'session') state.sessionId = 'replacement';
        if (change === 'grant') state.worldEditor = false;
        if (change === 'abort') controller.abort();
      },
    });
    if (change === 'abort') await assert.rejects(f.run(), { name: 'AbortError' });
    else await f.run();
    assert.deepEqual(f.calls, []);
    assert.equal(f.requests.length, 1);
  });
test('BUG-621: a revoked grant cannot be restored by a mixed routing hint', async () => {
  const f = fixture();
  f.context.observation.worldEditor = false;
  await f.run();
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.calls, []);
});
test('BUG-621: route inference shares the existing model-call budget', async () => {
  const f = fixture({
    limits: { maxModelCalls: 1 },
    route: 'other',
    text: 'Wait one second, then wait two seconds.',
  });
  await assert.rejects(f.run());
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.calls, []);
});

const classify = (
  { questions },
  { action = 'gizmo', scenery = 'edit', scope = 'sequence', confidence, actionConfidence } = {},
) =>
  Object.fromEntries(
    Object.entries(questions).map(([key, q]) => [
      key,
      {
        type: 'choice',
        choice: key.endsWith('_action')
          ? action
          : key.endsWith('_scenery')
            ? scenery
            : key.endsWith('_scope')
              ? scope
              : key === 'activity'
                ? 'stay'
                : Object.keys(q.criteria)[0],
        ...(key.endsWith('_scenery') && confidence !== undefined
          ? { probabilities: { edit: confidence, other: 1 - confidence } }
          : {}),
        ...(key.endsWith('_action') && actionConfidence !== undefined
          ? { probabilities: { [action]: actionConfidence, reply: 1 - actionConfidence } }
          : {}),
      },
    ]),
  );
for (const scenario of [
  { name: 'mixed', text: mixedText },
  { name: 'low confidence', text: mixedText, confidence: 0.51 },
  { name: 'participant-only', text: 'Operate the machine twice. Preserve all saved settings.' },
  {
    name: 'question',
    text: 'Explain how to change the machine label and operate it.',
    scope: 'conversation',
  },
  {
    name: 'quotation',
    text: 'Explain the instruction “set the label and operate the machine”.',
    scope: 'conversation',
  },
  { name: 'guest', text: mixedText, guest: true },
  { name: 'coherent native', text: 'Operate the machine twice.', scenery: 'other' },
  { name: 'coherent edit', text: mixedText, action: 'edit' },
])
  test(
    'BUG-621: social normalization preserves advisory mixed intent: ' + scenario.name,
    async () => {
      const player = {
        id: 'owner',
        text: scenario.text,
        ...(!scenario.guest ? { editRequest: 'fresh-request' } : {}),
      };
      const result = await perceiveSocialTurn({
        config: { name: 'Scout' },
        turn: { events: [{ type: 'speech', player }] },
        observation: { self: { id: 'agent', x: 0, y: 0, floor: 0 }, players: [player] },
        client: { semanticScope: true, evaluate: async request => classify(request, scenario) },
      });
      const reading = result.people[0];
      assert.equal(
        reading.routing === 'capabilities',
        ['mixed', 'low confidence', 'participant-only', 'coherent edit'].includes(scenario.name),
      );
      if (reading.routing === 'capabilities' && scenario.action !== 'edit')
        assert.equal(
          reading.action,
          'gizmo',
          'an advisory edit vote never directly promotes the request to editing',
        );
    },
  );

for (const source of ['external', 'policy'])
  test(
    'BUG-621: real behavior passes mixed obligations to the bounded route (' + source + ')',
    async () => {
      const f = fixture({ decision: source === 'external', expectHistory: false });
      let external = 0;
      f.context.interrupt = () => {};
      f.context.requestTurn = () => {};
      const behavior = createWorldBehavior({
        config: f.config,
        context: f.context,
        policy: f.policy,
        memory: createBehaviorMemory(),
        now: () => 100000,
        ...(source === 'external'
          ? {
              decision: {
                available: true,
                semanticScope: true,
                async evaluate(request) {
                  external++;
                  return classify(request);
                },
              },
            }
          : {}),
      });
      const events = [{ type: 'speech', player: f.player }];
      behavior.onObservation(f.context.observation, events, f.context);
      await behavior.onTurn({ observation: f.context.observation, events }, f.context);
      assert.equal(external, source === 'external' ? 1 : 0);
      assert.equal(
        f.requests.filter(request => request.tools[0].function.name === 'agent_classify_turn')
          .length,
        source === 'policy' ? 1 : 0,
        'do not recursively repeat general classification',
      );
      assert.equal(
        f.requests.filter(request => request.tools[0].function.name === 'classify_scenery_request')
          .length,
        1,
      );
      assert.deepEqual(
        f.calls.filter(call => call.name === 'scape_world_work'),
        [{ name: 'scape_world_work', args: { action: 'from_chat', request: 'fresh-request' } }],
      );
      assert.ok(
        !f.calls.some(call =>
          ['agent_task', 'scape_use_gizmo', 'scape_approach', 'scape_interact'].includes(call.name),
        ),
        'no participant effects before owner edit receipt',
      );
    },
  );
test('BUG-621: coherent native planning retains its existing fast route', async () => {
  const f = fixture({
    mixed: false,
    route: 'other',
    text: 'Wait one second, then wait two seconds.',
  });
  await f.run();
  assert.ok(
    f.requests.every(request => request.tools[0].function.name !== 'classify_scenery_request'),
  );
  assert.deepEqual(
    f.calls.map(call => call.name),
    ['agent_task'],
  );
});

test('BUG-621: conditional edit cannot outlive a revoked grant during branch evaluation', async () => {
  const f = fixture({
    text: 'If no plants are nearby, place a flower, then wait one second.',
    route: 'conditional',
    changeBranch: ({ context }) => {
      context.observation.worldEditor = false;
    },
  });
  await f.run();
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.calls, []);
});
test('BUG-621: guest participant requests do not require an owner editing adjudication', async () => {
  const f = fixture({
    text: 'Wait one second, then wait two seconds.',
    route: 'other',
    mixed: false,
  });
  delete f.player.editRequest;
  f.context.observation.worldEditor = false;
  await f.run();
  assert.ok(
    f.requests.every(request => request.tools[0].function.name !== 'classify_scenery_request'),
  );
  assert.deepEqual(
    f.calls.map(call => call.name),
    ['agent_task'],
  );
});

test('BUG-621: an already replaced signed request cannot downgrade into a native task', async () => {
  const f = fixture({ text: 'Wait one second, then wait two seconds.', route: 'other' });
  f.context.observation.players = [{ ...f.player, editRequest: 'replacement-request' }];
  await f.run();
  assert.deepEqual(f.calls, []);
  assert.equal(f.requests.length, 0, 'scope must be checked before any new inference');
});

test('BUG-621: mixed native planning cannot outlive signed-scope replacement after adjudication', async () => {
  const f = fixture({
    text: 'Wait one second, then wait two seconds.',
    route: 'other',
    changeNative: ({ context, player }) => {
      context.observation.players = [{ ...player, editRequest: 'replacement-request' }];
    },
  });
  await f.run();
  assert.deepEqual(f.calls, []);
  assert.equal(
    f.requests.filter(request => request.tools[0].function.name === 'classify_scenery_request')
      .length,
    1,
  );
});

function mechanicsFixture({
  editing = false,
  changeInspection,
  changeRoute,
  many = 2,
  background = 0,
  failInspection = false,
  oversized = false,
} = {}) {
  const text = editing
    ? 'Set the saved heading on Opal unit to NORTH, then activate Mica unit.'
    : 'Activate Mica unit, then dispense 2 units at Opal unit. Keep all saved settings unchanged.';
  const player = {
    id: 'owner',
    name: 'Owner',
    text,
    textRevision: 1,
    floor: 0,
    settled: true,
    editRequest: 'mechanics-request',
  };
  const objects = Array.from({ length: many }, (_, i) => ({
    id: 'instance-' + i,
    gizmoLabel: i === 0 ? 'Mica unit' : i === 1 ? 'Opal unit' : 'Extra unit ' + i,
    emoji: '⚙️',
    x: i,
    y: 1,
    floor: 0,
  }));
  if (many > 2)
    player.text =
      (editing ? 'Set the saved heading on Opal unit to NORTH. ' : '') +
      objects.map(o => o.gizmoLabel).join(', ') +
      ': operate each; preserve other configuration.';
  const calls = [],
    requests = [];
  const controller = new AbortController();
  const context = {
    signal: controller.signal,
    observation: {
      sessionId: 'room-session',
      status: 'connected',
      self: { id: 'agent', floor: 0, x: 0, y: 0 },
      players: [player],
      worldEditor: true,
      scene: {
        sceneRevision: 7,
        objects: [
          ...objects,
          ...Array.from({ length: background }, (_, i) => ({
            id: 'UNRELATED_ID_' + i,
            gizmoLabel: 'UNRELATED_LABEL_' + i,
            emoji: '⚙️',
            x: 20,
            y: 20,
            floor: 0,
          })),
        ],
      },
    },
    tools: {
      async call(name, args) {
        calls.push({ name, args });
        if (name === 'scape_inspect_gizmo') {
          const object = objects.find(item => item.id === args.target);
          assert.ok(object);
          await changeInspection?.({ context, player, controller });
          if (failInspection)
            throw Object.assign(new Error('Unavailable inspection'), { code: 'inspection_failed' });
          return {
            title: object.gizmoLabel,
            description: oversized ? 'x'.repeat(7000) : 'Participant form',
            mechanics: {
              label: object.gizmoLabel,
              hint: 'Controls update runtime counters and produced records; saved heading is separate.',
            },
            choices: [
              {
                label: object.id === 'instance-0' ? 'Activate' : 'Dispense',
                choice: (object.id === 'instance-0' ? 'a' : 'b').repeat(64),
                binding: 'PRIVATE_BINDING',
                bindingVersion: 2,
                fields:
                  object.id === 'instance-0'
                    ? []
                    : [{ id: 'units', kind: 'number', label: 'Units', min: 1, max: 4, step: 1 }],
              },
            ],
          };
        }
        return { accepted: true };
      },
    },
  };
  const policy = createModelPolicy({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'conversation-fixture' },
      models: { planning: 'planning-fixture', review: 'review-fixture' },
      limits: { minTurnIntervalMs: 500, maxToolRounds: 1 },
    }),
    decision: { available: true },
    toolDefinitions: [
      taskTool,
      definition('scape_world_work'),
      definition('scape_inspect_gizmo'),
      definition('scape_use_gizmo'),
    ],
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      const names = body.tools.map(t => t.function.name);
      if (names.includes('classify_scenery_request')) {
        assert.equal(
          body.model,
          'planning-fixture',
          'mixed capability arbitration belongs to the configured planning role',
        );
        const input = JSON.parse(body.messages.find(message => message.role === 'user').content);
        assert.equal(input.capabilities.participantGizmoControls, true);
        assert.ok(!JSON.stringify(input).includes('UNRELATED_'));
        assert.ok(Object.values(input.capabilities).every(value => typeof value === 'boolean'));
        assert.equal(input.gizmoEvidence.savedConfigurationSchema, 'not_observed');
        assert.equal(input.gizmoEvidence.objects.length, Math.min(many, 4));
        assert.equal(input.gizmoEvidence.omitted, Math.max(0, many - 4));
        if (!failInspection && !oversized) {
          assert.equal(input.gizmoEvidence.objects[0].participantControls[0].label, 'Activate');
          assert.deepEqual(input.gizmoEvidence.objects[1].participantControls[0].fields, [
            { id: 'units', kind: 'number', label: 'Units', min: 1, max: 4, step: 1 },
          ]);
        } else
          assert.ok(
            input.gizmoEvidence.objects.every(
              item => item.status === (oversized ? 'too_large' : 'unavailable'),
            ),
          );
        assert.equal(input.gizmoEvidence.uninspectedCapabilities, 'unknown');
        assert.ok(!JSON.stringify(input).includes('PRIVATE_BINDING'));
        assert.ok(!JSON.stringify(input).includes('a'.repeat(64)));
        assert.match(body.messages[0].content, /runtime state/i);
        assert.match(body.tools[0].function.description, /participant/i);
        await changeRoute?.({ context, player, controller });
        return answer('classify_scenery_request', { intent: editing ? 'edit' : 'other' });
      }
      if (names.includes('agent_review_task'))
        return answer('agent_review_task', {
          verdict: 'complete',
          coverage: [
            { clause: 'r0', kind: 'action', steps: [1] },
            { clause: 'r1', kind: 'action', steps: [2] },
            { clause: 'r2', kind: 'constraint', steps: [] },
          ],
        });
      assert.ok(names.includes('agent_task'));
      return answer('agent_task', {
        steps: [
          { action: 'operate_control', target: 'o0', choice: 'c0' },
          { action: 'operate_control', target: 'o1', choice: 'c1', values: { units: 2 } },
        ],
      });
    },
  });
  const run = () =>
    policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          { type: 'social', taskPlanning: true, actionScope: 'sequence', routing: 'capabilities' },
        ],
      },
      context,
    );
  return { run, calls, requests, context, player };
}
for (const editing of [false, true])
  test(
    'BUG-621: observed participant forms distinguish live effects from ' +
      (editing ? 'an actual saved-property edit' : 'persistent editing'),
    async () => {
      const f = mechanicsFixture({ editing });
      await f.run();
      assert.deepEqual(
        f.calls.filter(c => c.name !== 'scape_inspect_gizmo').map(c => c.name),
        [editing ? 'scape_world_work' : 'agent_task'],
      );
      if (!editing)
        assert.deepEqual(f.calls.at(-1).args.steps, [
          { action: 'use', target: 'instance-0', choice: 'a'.repeat(64) },
          { action: 'use', target: 'instance-1', choice: 'b'.repeat(64), values: { units: 2 } },
        ]);
    },
  );

for (const failure of ['failed', 'oversized'])
  test('BUG-621: ' + failure + ' discovery remains unknown and cannot force editing', async () => {
    const f = mechanicsFixture({
      failInspection: failure === 'failed',
      oversized: failure === 'oversized',
    });
    await f.run();
    assert.deepEqual(
      f.calls.filter(call => call.name !== 'scape_inspect_gizmo'),
      [
        {
          name: 'scape_speak',
          args: { text: 'I’m having trouble replying right now. Please try again.' },
        },
      ],
    );
  });
test('BUG-621: mixed-route inspection has a fixed target bound and reports omitted capability as unknown', async () => {
  const f = mechanicsFixture({ editing: true, many: 7 });
  await f.run();
  assert.equal(f.calls.filter(call => call.name === 'scape_inspect_gizmo').length, 4);
  assert.deepEqual(
    f.calls.filter(call => call.name !== 'scape_inspect_gizmo').map(call => call.name),
    ['scape_world_work'],
  );
});
for (const change of ['abort', 'token', 'object', 'revision'])
  test('BUG-621: routing discovery rechecks ' + change + ' before classification', async () => {
    const f = mechanicsFixture({
      changeInspection: ({ context, player, controller }) => {
        if (change === 'abort') controller.abort();
        if (change === 'token')
          context.observation.players = [{ ...player, editRequest: 'replacement' }];
        if (change === 'object')
          context.observation.scene.objects = context.observation.scene.objects.map((o, i) =>
            i === 0 ? { ...o, x: o.x + 1 } : o,
          );
        if (change === 'revision') context.observation.scene.sceneRevision++;
      },
    });
    if (change === 'abort') await assert.rejects(f.run(), { name: 'AbortError' });
    else await f.run();
    assert.equal(f.requests.length, 0);
    assert.deepEqual(
      f.calls.map(call => call.name),
      ['scape_inspect_gizmo'],
    );
  });
test('BUG-621: inspection evidence cannot outlive object movement during classification', async () => {
  const f = mechanicsFixture({
    changeRoute: ({ context }) => {
      context.observation.scene.objects = context.observation.scene.objects.map((o, i) =>
        i === 0 ? { ...o, x: o.x + 1 } : o,
      );
    },
  });
  await f.run();
  assert.equal(f.requests.length, 1);
  assert.ok(f.calls.every(call => call.name === 'scape_inspect_gizmo'));
});

test('BUG-621: unrelated large inventories cannot inflate mixed routing capability evidence', async () => {
  const f = mechanicsFixture({ background: 200 });
  await f.run();
  assert.equal(f.calls.filter(call => call.name === 'scape_inspect_gizmo').length, 2);
  assert.equal(f.calls.at(-1).name, 'agent_task');
});

for (const scope of ['single', 'sequence'])
  test(
    'BUG-624: low-confidence coherent edit receives bounded adjudication (' + scope + ')',
    async () => {
      const interpretation = { action: 'edit', scope, confidence: 0.61, actionConfidence: 0.55 };
      const f = fixture({ classification: interpretation, expectHistory: false });
      f.context.interrupt = () => {};
      f.context.requestTurn = () => {};
      let readings = 0;
      const behavior = createWorldBehavior({
        config: f.config,
        context: f.context,
        policy: f.policy,
        memory: createBehaviorMemory(),
        now: () => 100000,
        decision: {
          available: true,
          semanticScope: true,
          async evaluate(request) {
            readings++;
            return classify(request, interpretation);
          },
        },
      });
      const events = [{ type: 'speech', player: f.player }];
      behavior.onObservation(f.context.observation, events, f.context);
      await behavior.onTurn({ observation: f.context.observation, events }, f.context);
      assert.equal(readings, 1);
      assert.equal(f.requests.length, 1);
      assert.equal(f.requests[0].tools[0].function.name, 'classify_scenery_request');
      assert.deepEqual(
        f.calls.filter(call => !['scape_set_mood', 'scape_speak'].includes(call.name)),
        [{ name: 'scape_world_work', args: { action: 'from_chat', request: 'fresh-request' } }],
      );
      assert.ok(
        !f.calls.some(call => call.name === 'scape_speak' && call.args.text),
        'complete answered request must not be replaced by a promise or redundant confirmation',
      );
    },
  );

for (const useDecision of [false, true])
  test(
    'BUG-624: speech-only unresolved actions supply no-queued-work evidence and repair a promise to a question (' +
      (useDecision ? 'decision' : 'review') +
      ')',
    async () => {
      const player = {
        id: 'owner',
        text: 'Use my chosen duration.',
        textRevision: 1,
        floor: 0,
        settled: true,
      };
      const context = {
        signal: new AbortController().signal,
        observation: { self: { id: 'agent', floor: 0 }, players: [player] },
        tools: {
          async call(name, args) {
            published.push({ name, args });
            return { ok: true };
          },
        },
      };
      const published = [];
      let drafts = 0,
        reviews = 0;
      const policy = createModelPolicy({
        config: parseAgentConfig({
          name: 'Scout',
          provider: { type: 'openrouter', model: 'fixture' },
          limits: { minTurnIntervalMs: 500, maxToolRounds: 2 },
        }),
        toolDefinitions: [definition('scape_speak')],
        decision: useDecision
          ? {
              available: true,
              async evaluate({ state }) {
                reviews++;
                assert.deepEqual(state.taskDeferral, { reason: 'clarification', queued: false });
                return {
                  grounding: {
                    type: 'choice',
                    choice:
                      state.draft === 'Which duration do you mean?' ? 'supported' : 'unsupported',
                  },
                  relevance: { type: 'choice', choice: 'relevant' },
                };
              },
            }
          : undefined,
        fetchImpl: async (_url, options) => {
          const body = JSON.parse(options.body);
          const names = body.tools.map(tool => tool.function.name);
          if (names.includes('agent_review_reply')) {
            reviews++;
            const state = JSON.parse(
              body.messages.find(message => message.role === 'user').content,
            );
            assert.deepEqual(state.taskDeferral, { reason: 'clarification', queued: false });
            const pending =
              state.taskDeferral?.reason === 'clarification' && state.taskDeferral.queued === false;
            return answer('agent_review_reply', {
              grounded: !pending || state.draft === 'Which duration do you mean?',
              relevant: true,
            });
          }
          drafts++;
          return answer('scape_speak', {
            text: drafts === 1 ? 'I will do that now.' : 'Which duration do you mean?',
          });
        },
      });
      await policy.onTurn(
        {
          events: [
            { type: 'speech', player },
            { type: 'social', clarify: true, actionScope: 'single' },
          ],
        },
        context,
      );
      assert.equal(drafts, 2);
      assert.equal(reviews, 2);
      assert.deepEqual(published, [
        { name: 'scape_speak', args: { text: 'Which duration do you mean?' } },
      ]);
    },
  );

test('BUG-624: a genuinely missing owner value still reaches the owner planner and publishes its blocked question', async () => {
  const f = fixture({
    text: 'Set the machine label to my chosen label, then wait one second.',
    expectHistory: false,
  });
  const bubbles = [],
    submissions = [];
  const question = 'Which label should I use?';
  const work = ownerWorkHandler({
    config: f.config,
    budget: { calls: 0 },
    signal: f.controller.signal,
    log() {},
    onFinished() {},
    tools: {
      async call(name, args) {
        if (name === 'scape_speak') {
          bubbles.push(args.text);
          return {};
        }
        if (args.action === 'inspect')
          return {
            job: 'missing-label',
            step: 0,
            revision: 1,
            chat: true,
            instruction: f.player.text,
            items: [],
            palette: [],
          };
        submissions.push(args);
        assert.equal(args.status, 'blocked');
        assert.ok(!args.operations?.length);
        return { status: 'blocked', step: 0, revision: 1, detail: args.detail };
      },
    },
    fetchImpl: async () => answer('blocked', { detail: question, afterBuild: null }),
  });
  const original = f.context.tools.call;
  f.context.tools.call = async (name, args) => {
    const result = await original(name, args);
    if (name === 'scape_world_work') await work(true);
    return result;
  };
  f.context.interrupt = () => {};
  f.context.requestTurn = () => {};
  const behavior = createWorldBehavior({
    config: f.config,
    context: f.context,
    policy: f.policy,
    memory: createBehaviorMemory(),
    now: () => 100000,
    decision: {
      available: true,
      semanticScope: true,
      evaluate: async request =>
        classify(request, { action: 'edit', confidence: 0.61, actionConfidence: 0.55 }),
    },
  });
  const events = [{ type: 'speech', player: f.player }];
  behavior.onObservation(f.context.observation, events, f.context);
  await behavior.onTurn({ observation: f.context.observation, events }, f.context);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(bubbles, [question]);
  assert.equal(submissions.length, 1);
  assert.ok(!f.calls.some(call => call.name === 'agent_task'));
});

test('BUG-624: true duplicate-target ambiguity remains a question despite the uncertain owner-edit hint', async () => {
  const player = {
    id: 'owner',
    name: 'Owner',
    text: 'Activate the Switch.',
    editRequest: 'signed-duplicate',
    textRevision: 1,
    floor: 0,
    settled: true,
  };
  const calls = [],
    requests = [];
  const config = parseAgentConfig({
    name: 'Scout',
    provider: { type: 'openrouter', model: 'fixture' },
    limits: { minTurnIntervalMs: 500, maxToolRounds: 1 },
  });
  const context = {
    signal: new AbortController().signal,
    observation: {
      status: 'connected',
      self: { id: 'agent', x: 0, y: 0, floor: 0 },
      worldEditor: true,
      players: [player],
      scene: {
        objects: [
          { id: 'one', gizmoLabel: 'Switch', emoji: '🎛️', x: 1, y: 1, floor: 0 },
          { id: 'two', gizmoLabel: 'Switch', emoji: '🎛️', x: 3, y: 1, floor: 0 },
        ],
      },
    },
    interrupt() {},
    requestTurn() {},
    tools: {
      async call(name, args) {
        calls.push({ name, args });
        return {};
      },
    },
  };
  const policy = createModelPolicy({
    config,
    decision: {
      available: true,
      async evaluate() {
        return null;
      },
    },
    toolDefinitions: [definition('scape_world_work'), definition('scape_speak'), taskTool],
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      const names = body.tools.map(tool => tool.function.name);
      assert.ok(!names.includes('classify_scenery_request'));
      if (names.includes('agent_review_reply')) {
        const state = JSON.parse(body.messages.find(message => message.role === 'user').content);
        assert.deepEqual(state.taskDeferral, { reason: 'clarification', queued: false });
        return answer('agent_review_reply', { grounded: true, relevant: true });
      }
      assert.deepEqual(names, ['scape_speak']);
      return answer('scape_speak', { text: 'Which Switch do you mean?' });
    },
  });
  const behavior = createWorldBehavior({
    config,
    context,
    policy,
    memory: createBehaviorMemory(),
    now: () => 100000,
    decision: {
      available: true,
      semanticScope: true,
      evaluate: async request =>
        classify(request, { action: 'edit', confidence: 0.61, actionConfidence: 0.55 }),
    },
  });
  const events = [{ type: 'speech', player }];
  behavior.onObservation(context.observation, events, context);
  await behavior.onTurn({ observation: context.observation, events }, context);
  assert.deepEqual(
    calls.filter(call => !['scape_set_mood'].includes(call.name)),
    [{ name: 'scape_speak', args: { text: 'Which Switch do you mean?' } }],
  );
  assert.equal(requests.length, 2);
});

for (const scenario of [
  {
    name: 'uncertain edit',
    action: 'edit',
    confidence: 0.61,
    actionConfidence: 0.55,
    signed: true,
    expected: true,
  },
  { name: 'actual missing-input verdict', action: 'clarify', confidence: 0.61, signed: true },
  {
    name: 'conversation scope',
    action: 'edit',
    scope: 'conversation',
    confidence: 0.61,
    actionConfidence: 0.55,
    signed: true,
  },
  {
    name: 'quoted discussion',
    action: 'edit',
    scope: 'conversation',
    text: 'Explain the instruction “set a label then operate it”.',
    confidence: 0.61,
    actionConfidence: 0.55,
    signed: true,
  },
  { name: 'guest', action: 'edit', confidence: 0.61, actionConfidence: 0.55 },
  { name: 'confident edit', action: 'edit', signed: true },
])
  test('BUG-624: uncertainty advice does not override ' + scenario.name, async () => {
    const player = {
      id: 'owner',
      text: scenario.text ?? mixedText,
      ...(scenario.signed ? { editRequest: 'request' } : {}),
    };
    const result = await perceiveSocialTurn({
      config: { name: 'Scout' },
      turn: { events: [{ type: 'speech', player }] },
      observation: { self: { id: 'agent', x: 0, y: 0, floor: 0 }, players: [player] },
      client: { semanticScope: true, evaluate: async request => classify(request, scenario) },
    });
    const reading = result.people[0];
    assert.equal(
      reading.routing === 'capabilities',
      ['uncertain edit', 'guest', 'confident edit'].includes(scenario.name),
    );
    if (scenario.expected) {
      assert.equal(reading.action, 'clarify');
      assert.equal(reading.uncertain, true);
      assert.equal(reading.actionConfidence, 0.55);
      assert.equal(reading.sceneryConfidence, 0.61);
      assert.equal(reading.scopeConfidence, undefined);
    }
  });

test('BUG-624: ordinary future plans do not acquire a false task deferral', async () => {
  const player = { id: 'friend', text: 'Could we spend time together later?', settled: true };
  const bubbles = [];
  const context = {
    signal: new AbortController().signal,
    observation: { self: { id: 'agent' }, players: [player] },
    tools: {
      async call(name, args) {
        assert.equal(name, 'scape_speak');
        bubbles.push(args.text);
        return {};
      },
    },
  };
  const policy = createModelPolicy({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'fixture' },
      limits: { minTurnIntervalMs: 500, maxToolRounds: 1 },
    }),
    toolDefinitions: [definition('scape_speak')],
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      if (body.tools.some(tool => tool.function.name === 'agent_review_reply')) {
        const state = JSON.parse(body.messages.find(message => message.role === 'user').content);
        assert.equal(state.taskDeferral, undefined);
        return answer('agent_review_reply', { grounded: true, relevant: true });
      }
      return answer('scape_speak', { text: 'I would like that.' });
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        { type: 'social', clarify: true, conversationOnly: true, actionScope: 'conversation' },
      ],
    },
    context,
  );
  assert.deepEqual(bubbles, ['I would like that.']);
});
