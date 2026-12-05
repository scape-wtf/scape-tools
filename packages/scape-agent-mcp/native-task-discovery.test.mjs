import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelPolicy } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { taskTool } from './tasks.mjs';

const response = (name, args) =>
  new Response(
    JSON.stringify({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'fixture-call',
                type: 'function',
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
        },
      ],
    }),
    { headers: { 'Content-Type': 'application/json' } },
  );
const inspect = {
  name: 'scape_inspect_gizmo',
  inputSchema: {
    type: 'object',
    properties: { target: { type: 'string' } },
    additionalProperties: false,
  },
};
const speak = { name: 'scape_speak', inputSchema: { type: 'object' } };
const fixture = (limits = {}) => {
  const controller = new AbortController();
  const player = { id: 'visitor', text: 'Make the beacon alternate once.' };
  return {
    controller,
    player,
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'fixture' },
      limits: { minTurnIntervalMs: 500, maxToolRounds: 4, maxModelCalls: 5, ...limits },
    }),
    context: {
      signal: controller.signal,
      observation: {
        status: 'connected',
        self: { id: 'agent' },
        players: [player],
        scene: {
          objects: [{ id: 'observed-loom', emoji: '🧶', gizmoLabel: 'Signal loom', floor: 0 }],
        },
      },
      tools: { call() {} },
      stop() {},
    },
    turn: {
      events: [
        { type: 'speech', player },
        { type: 'social', taskPlanning: true, actionScope: 'sequence' },
      ],
    },
  };
};

test('native planning forwards a targetless catalogue request without resolving an object alias', async () => {
  const f = fixture({ maxToolRounds: 1, maxModelCalls: 1 });
  const effects = [];
  f.context.tools.call = async (name, args) => {
    effects.push({ name, args });
    return { installed: [] };
  };
  const policy = createModelPolicy({
    config: f.config,
    toolDefinitions: [taskTool, inspect],
    fetchImpl: async () => response('scape_inspect_gizmo', {}),
  });
  await policy.onTurn(f.turn, f.context);
  assert.deepEqual(
    effects.filter(effect => effect.name !== 'scape_speak'),
    [{ name: 'scape_inspect_gizmo', args: {} }],
  );
});

test('targetless installed catalog remains available to native planning and grounds an unfamiliar full task', async () => {
  const f = fixture();
  const effects = [];
  let plans = 0,
    reviews = 0;
  const token = 'a'.repeat(64);
  f.context.tools.call = async (name, args) => {
    effects.push({ name, args });
    if (name === 'scape_inspect_gizmo') {
      if (args.target === undefined)
        return {
          installed: [
            { label: 'Signal loom', hint: 'Its Weave control alternates a beacon once.' },
          ],
        };
      assert.equal(args.target, 'observed-loom');
      return { choices: [{ choice: token, label: 'Weave', fields: [] }] };
    }
    assert.equal(name, 'agent_task');
    return { accepted: true };
  };
  const policy = createModelPolicy({
    config: f.config,
    toolDefinitions: [taskTool, inspect],
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      if (request.tools[0].function.name === 'agent_review_task') {
        reviews++;
        assert.deepEqual(
          effects.map(entry => entry.name),
          ['scape_inspect_gizmo', 'scape_inspect_gizmo'],
        );
        return response('agent_review_task', {
          verdict: 'complete',
          coverage: [{ clause: 'r0', kind: 'action', steps: [1] }],
        });
      }
      plans++;
      if (plans === 1) return response('agent_defer_task', { reason: 'unsupported' });
      if (plans === 2) {
        assert.match(JSON.stringify(request.messages), /successful mechanics discovery/);
        const schema = request.tools.find(tool => tool.function.name === 'scape_inspect_gizmo')
          .function.parameters;
        assert.ok(!schema.required.includes('target'));
        return response('scape_inspect_gizmo', {});
      }
      if (plans === 3) {
        assert.match(JSON.stringify(request.messages), /Weave control alternates/);
        assert.ok(
          !request.tools
            .find(tool => tool.function.name === 'agent_task')
            .function.parameters.properties.steps.items.anyOf.some(variant =>
              variant.properties.action.enum.includes('operate_control'),
            ),
          'catalogue does not mint participant choices',
        );
        return response('scape_inspect_gizmo', { target: 'o0' });
      }
      return response('agent_task', {
        steps: [{ action: 'operate_control', target: 'o0', choice: 'c0' }],
      });
    },
  });
  await policy.onTurn(f.turn, f.context);
  assert.equal(reviews, 1);
  assert.deepEqual(effects, [
    { name: 'scape_inspect_gizmo', args: {} },
    { name: 'scape_inspect_gizmo', args: { target: 'observed-loom' } },
    {
      name: 'agent_task',
      args: { steps: [{ action: 'use', target: 'observed-loom', choice: token }] },
    },
  ]);
});

for (const mode of [
  'empty',
  'failed',
  'malformed',
  'cancelled',
  'guide',
  'no_tools',
  'required_target',
  'call_limit',
]) {
  test(`unsupported discovery stays bounded and truthful: ${mode}`, async () => {
    const f = fixture({ maxToolRounds: 3, maxModelCalls: mode === 'call_limit' ? 1 : 3 });
    const events = [],
      effects = [];
    let requests = 0;
    const tools = [
      taskTool,
      speak,
      ...(mode === 'no_tools'
        ? []
        : mode === 'guide'
          ? [{ name: 'scape_guide', inputSchema: { type: 'object' } }]
          : [
              {
                ...inspect,
                inputSchema: {
                  ...inspect.inputSchema,
                  ...(mode === 'required_target' ? { required: ['target'] } : {}),
                },
              },
            ]),
    ];
    f.context.tools.call = async (name, args) => {
      effects.push({ name, args });
      assert.notEqual(name, 'agent_task');
      if (name === 'scape_speak') return { published: true };
      if (mode === 'failed') throw new Error('Unavailable catalog');
      if (mode === 'cancelled') f.controller.abort();
      if (mode === 'malformed') return { ok: true };
      return mode === 'guide' ? { reviewed: true, entries: [] } : { installed: [] };
    };
    const policy = createModelPolicy({
      config: f.config,
      toolDefinitions: tools,
      onEvent: event => events.push(event),
      fetchImpl: async () => {
        requests++;
        if (requests === 2)
          return mode === 'guide'
            ? response('scape_guide', { query: 'alternating a beacon' })
            : response('scape_inspect_gizmo', {});
        return response('agent_defer_task', { reason: 'unsupported' });
      },
    });
    if (mode === 'cancelled')
      await assert.rejects(policy.onTurn(f.turn, f.context), { name: 'AbortError' });
    else if (mode === 'call_limit')
      await assert.rejects(policy.onTurn(f.turn, f.context), /budget reached/);
    else await policy.onTurn(f.turn, f.context);
    const deferrals = events.filter(
      event => event.event === 'task_defer' && event.outcome === 'deferred',
    );
    assert.equal(
      deferrals.length,
      ['empty', 'guide', 'no_tools', 'required_target'].includes(mode) ? 1 : 0,
    );
    assert.ok(requests <= 3);
    if (['no_tools', 'required_target', 'call_limit'].includes(mode)) assert.equal(requests, 1);
    assert.equal(
      effects.filter(effect => ['scape_inspect_gizmo', 'scape_guide'].includes(effect.name)).length,
      ['no_tools', 'required_target', 'call_limit'].includes(mode) ? 0 : 1,
    );
  });
}
