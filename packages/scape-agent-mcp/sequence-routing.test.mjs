import test from 'node:test';
import assert from 'node:assert/strict';
import { perceiveSocialTurn } from './social-decisions.mjs';
import { createWorldBehavior } from './world-behavior.mjs';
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
const followup =
  'My choice is zigzag. Prepare that pattern on Pattern mill, then archive 3 copies at Record desk (4, 2); preserve all old records.';
const answers = ({ scope = 'sequence', confidence = 0.95 } = {}) => ({
  activity: { choice: 'stay' },
  mood: { choice: 'neutral' },
  p0_action: { choice: 'gizmo', probabilities: { gizmo: 0.9, clarify: 0.1 } },
  p0_scope: { choice: scope, probabilities: { [scope]: confidence } },
  p0_object: { choice: 'o0', probabilities: { o0: 0.5, o1: 0.5, none: 0 } },
  p0_tone: { choice: 'neutral' },
});

for (const [scope, confidence, expected] of [
  ['sequence', 0.95, 'gizmo'],
  ['single', 0.95, 'clarify'],
  ['sequence', 0.59, 'clarify'],
]) {
  test(`BUG616 split object confidence respects ${scope}/${confidence} scope`, async () => {
    const player = { id: 'owner', text: followup };
    const history = [
      { player: 'owner', role: 'agent', text: 'Which pattern would you like?' },
      { player: 'owner', role: 'player', text: followup },
    ];
    const result = await perceiveSocialTurn({
      config: { name: 'Scout' },
      turn: { events: [{ type: 'speech', player }] },
      history,
      observation: {
        self: { x: 1, y: 1, floor: 0 },
        players: [player],
        scene: {
          objects: [
            { id: 'mill', x: 2, y: 2, gizmoLabel: 'Pattern mill' },
            { id: 'desk', x: 4, y: 2, gizmoLabel: 'Record desk' },
          ],
        },
      },
      client: {
        semanticScope: true,
        evaluate: async input => {
          assert.deepEqual(input.state.history, history);
          assert.equal(input.state.speakers[0].text, followup);
          return answers({ scope, confidence });
        },
      },
    });
    assert.equal(result.people[0].action, expected);
    assert.equal(result.people[0].uncertain, expected === 'clarify');
  });
}

for (const ambiguous of [false, true]) {
  test(`BUG616 real behavior/model policy ${ambiguous ? 'blocks ambiguous duplicate targets' : 'plans a resolved two-object preference followup'}`, async () => {
    let time = 100000,
      phase = 0,
      proposals = 0,
      reviews = 0,
      initialCalls = 0;
    const effects = [],
      taskRecords = [],
      requests = [];
    const player = {
      id: 'owner',
      name: 'Tester',
      floor: 0,
      x: 1,
      y: 2,
      text: 'Ask me which pattern I want.',
      settled: true,
      textRevision: 1,
    };
    const config = parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'fixture' },
      limits: { minTurnIntervalMs: 500, maxModelCalls: 8, maxToolRounds: 5 },
      behavior: { explore: false },
    });
    let observation = {
      status: 'connected',
      sessionId: 'fixture',
      self: { id: 'agent', name: 'Scout', x: 1, y: 1, floor: 0, text: '' },
      players: [player],
      roster: [player],
      appearance: { expressions: ['neutral'] },
      objects: [],
      blocked: [],
      scene: {
        floor: 0,
        objects: [
          { id: 'mill', emoji: '🧶', gizmoLabel: 'Pattern mill', x: 2, y: 2, floor: 0 },
          { id: 'desk', emoji: '📋', gizmoLabel: 'Record desk', x: 4, y: 2, floor: 0 },
          { id: 'other-desk', emoji: '📋', gizmoLabel: 'Record desk', x: 5, y: 2, floor: 0 },
        ],
      },
    };
    const context = {
      get observation() {
        return observation;
      },
      signal: new AbortController().signal,
      requestTurn() {},
      interrupt() {},
      stop() {},
      tools: {
        async call(name, args) {
          effects.push({ name, args });
          if (name === 'scape_inspect_gizmo') {
            assert.ok(['mill', 'desk'].includes(args.target));
            return {
              choices: [
                {
                  choice: args.target === 'mill' ? 'a'.repeat(64) : 'b'.repeat(64),
                  label: args.target === 'mill' ? 'Prepare' : 'Archive',
                  fields: [
                    {
                      id: args.target === 'mill' ? 'pattern' : 'copies',
                      kind: args.target === 'mill' ? 'text' : 'number',
                    },
                  ],
                },
              ],
            };
          }
          return { ok: true };
        },
      },
    };
    const decision = {
      semanticScope: true,
      async evaluate({ state, questions }) {
        if (questions.grounding)
          return { grounding: { choice: 'supported' }, relevance: { choice: 'relevant' } };
        if (!phase)
          return {
            ...answers(),
            p0_action: { choice: 'reply' },
            p0_scope: { choice: 'conversation' },
            p0_object: { choice: 'none' },
          };
        assert.ok(
          state.history.some(
            row => row.role === 'agent' && row.text === 'Which pattern would you like?',
          ),
        );
        assert.equal(state.speakers[0].text, observation.players[0].text);
        return answers();
      },
    };
    const policy = createModelPolicy({
      config,
      decision,
      toolDefinitions: [
        taskTool,
        {
          name: 'scape_inspect_gizmo',
          inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
        },
        { name: 'scape_speak', inputSchema: { type: 'object' } },
      ],
      fetchImpl: async (_url, options) => {
        const request = JSON.parse(options.body);
        requests.push(request);
        if (!phase)
          return ++initialCalls === 1
            ? response('scape_speak', { text: 'Which pattern would you like?' })
            : Response.json({
                choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: null } }],
              });
        if (ambiguous) {
          assert.deepEqual(
            request.tools.map(t => t.function.name),
            ['scape_speak'],
          );
          return response('scape_speak', { text: 'Which Record desk do you mean?' });
        }
        if (request.tools[0].function.name === 'agent_review_task') {
          reviews++;
          const input = JSON.parse(request.messages.at(-1).content);
          assert.equal(input.request, followup);
          assert.deepEqual(
            input.plan.steps.map(step => step.target),
            ['mill', 'desk'],
          );
          assert.deepEqual(
            input.plan.steps.map(step => step.values),
            [{ pattern: 'zigzag' }, { copies: 3 }],
          );
          return response('agent_review_task', {
            verdict: 'complete',
            coverage: input.sourceClauses.map((clause, index) => ({
              clause: clause.id,
              kind: index === 0 || index === 3 ? 'context' : 'action',
              steps: index === 1 ? [1] : index === 2 ? [2] : [],
            })),
          });
        }
        if (!request.tools.some(t => t.function.name === 'agent_task'))
          return response('scape_speak', { text: 'Should I inspect the machines?' });
        proposals++;
        if (proposals === 1) return response('scape_inspect_gizmo', { target: 'o0' });
        if (proposals === 2) return response('scape_inspect_gizmo', { target: 'o1' });
        return response('agent_task', {
          steps: [
            {
              action: 'operate_control',
              target: 'o0',
              choice: 'c0',
              values: { pattern: 'zigzag' },
            },
            { action: 'operate_control', target: 'o1', choice: 'c1', values: { copies: 3 } },
          ],
        });
      },
    });
    const agent = createWorldBehavior({
      config,
      context,
      policy,
      decision,
      now: () => time,
      onEvent: event => {
        if (event.type === 'tasks') taskRecords.push(structuredClone(event.tasks));
      },
    });
    agent.onObservation(observation, [], context);
    await agent.onTurn({ events: [{ type: 'speech', player }] }, context);
    phase = 1;
    time += 20000;
    const current = {
      ...player,
      text: ambiguous ? followup.replace(' (4, 2)', '') : followup,
      textRevision: 2,
    };
    observation = { ...observation, players: [current], roster: [current] };
    agent.onObservation(observation, [{ type: 'speech', player: current }], context);
    await agent.onTurn({ events: [{ type: 'speech', player: current }] }, context);
    if (ambiguous) {
      assert.equal(reviews, 0);
      assert.equal(proposals, 0);
      assert.equal(taskRecords.flat().length, 0);
      assert.ok(!effects.some(e => e.name === 'scape_inspect_gizmo'));
      assert.equal(
        effects.filter(e => e.name === 'scape_speak').at(-1).args.text,
        'Which Record desk do you mean?',
      );
    } else {
      assert.equal(reviews, 1);
      const task = taskRecords.flat().find(task => task.steps.length === 2);
      assert.ok(task, 'complete reviewed task reaches actual queue');
      assert.equal(task.player, 'owner');
      assert.equal(task.request, followup);
      assert.deepEqual(
        task.steps.map(({ action, target }) => ({ action, target })),
        [
          { action: 'use', target: 'mill' },
          { action: 'use', target: 'desk' },
        ],
      );
      assert.deepEqual(
        effects.filter(e => e.name === 'scape_inspect_gizmo').map(e => e.args.target),
        ['mill', 'mill', 'desk'],
        'native preflight may inspect the first target; the planner then inspects both controls',
      );
    }
  });
}
