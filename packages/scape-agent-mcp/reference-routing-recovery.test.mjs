import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runAgentSession } from './runtime.mjs';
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
          tool_calls: [{ id: 'call', function: { name, arguments: JSON.stringify(args) } }],
        },
      },
    ],
  });
const until = async predicate => {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Recovery fixture timed out');
    await delay(5);
  }
};
for (const failure of [
  'incomplete-map',
  'invalid-intent',
  'malformed-json',
  'stale-scope',
  'cancelled-turn',
])
  test(`BUG629: actual runtime remains available after ${failure} and accepts a later valid request`, async () => {
    const stop = new AbortController(),
      calls = [];
    let turn = 0,
      finished = 0,
      observed = 0,
      interrupt;
    let player = {
      id: 'owner',
      name: 'Owner',
      text: '',
      textRevision: 0,
      settled: true,
      floor: 0,
      x: 1,
      y: 1,
    };
    let state = {
      protocol: 1,
      sessionId: 'session',
      revision: 1,
      status: 'connected',
      room: 'room',
      worldEditor: false,
      self: { id: 'agent', name: 'Scout', floor: 0, x: 0, y: 0 },
      players: [player],
      scene: {
        floor: 0,
        sceneRevision: 2,
        objects: [
          { id: 'new', emoji: '🟦', x: 2, y: 1 },
          { id: 'old', emoji: '🟦', x: 4, y: 1 },
        ],
      },
      limits: {
        agentActivity: true,
        heartbeatMs: 1000,
        idleTimeoutMs: 15000,
        maxSpeechLength: 320,
      },
    };
    const policy = createModelPolicy({
      config: parseAgentConfig({
        name: 'Scout',
        provider: { type: 'openrouter', model: 'offline' },
        limits: { minTurnIntervalMs: 500, maxToolRounds: 4, maxModelCalls: 12 },
      }),
      decision: {
        available: true,
        async evaluate() {
          return {
            grounding: { choice: 'supported', probabilities: { supported: 1 } },
            relevance: { choice: 'relevant', probabilities: { relevant: 1 } },
          };
        },
      },
      toolDefinitions: [
        taskTool,
        {
          name: 'scape_speak',
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
          },
        },
      ],
      fetchImpl: async (_url, options) => {
        const body = JSON.parse(options.body),
          name = body.tools[0].function.name,
          input = JSON.parse(body.messages.at(-1).content);
        if (name === 'classify_scenery_request') {
          if (turn === 1 && failure === 'incomplete-map')
            return answer(name, { intent: 'other', references: [] });
          if (turn === 1 && failure === 'invalid-intent')
            return answer(name, { intent: 'nonsense', references: [] });
          if (turn === 1 && failure === 'malformed-json')
            return Response.json({
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    tool_calls: [{ id: 'call', function: { name, arguments: '{invalid' } }],
                  },
                },
              ],
            });
          if (turn === 1 && failure === 'cancelled-turn') interrupt();
          if (turn === 1 && failure === 'stale-scope') {
            state = {
              ...state,
              revision: state.revision + 1,
              scene: { ...state.scene, sceneRevision: 3 },
            };
            await until(() => observed === state.revision);
          }
          return answer(name, {
            intent: 'other',
            references: input.referenceContext.groups.map(group => ({
              group: group.id,
              target: 'q0',
            })),
          });
        }
        if (name === 'agent_review_task')
          return answer(name, {
            verdict: 'complete',
            coverage: input.sourceClauses.map(clause => ({
              clause: clause.id,
              kind: 'action',
              steps: [1],
            })),
          });
        if (body.tools.some(tool => tool.function.name === 'agent_task'))
          return answer('agent_task', { steps: [{ action: 'visit', target: 'o0' }] });
        return answer('scape_speak', { text: 'Which blue square do you mean?' });
      },
    });
    const running = runAgentSession({
      signal: stop.signal,
      initialObservation: structuredClone(state),
      observeWaitMs: 5,
      tickMs: 10,
      tools: {
        async call(name, args) {
          if (name === 'scape_observe') {
            await delay(5);
            return structuredClone(state);
          }
          calls.push({ name, args });
          return name === 'agent_task' ? { accepted: true } : { ok: true };
        },
      },
      createAgent: context => ({
        onObservation(next) {
          observed = next.revision;
        },
        async onTurn(batch, turnContext) {
          if (!batch.events.some(event => event.type === 'speech')) return;
          turn++;
          interrupt = context.interrupt;
          const referenceContext = {
            receipt: { status: 'complete', instruction: 'Place a blue square at (2, 1).' },
            dialogue: [],
            assertCurrent() {
              turnContext.signal.throwIfAborted();
            },
          };
          try {
            await policy.onTurn(
              {
                events: [
                  ...batch.events,
                  {
                    type: 'social',
                    focus: 'owner',
                    routing: 'capabilities',
                    taskPlanning: true,
                    actionScope: 'single',
                    history: [],
                  },
                ],
              },
              {
                ...turnContext,
                referenceContext,
                get observation() {
                  return context.observation;
                },
              },
            );
          } finally {
            finished++;
          }
        },
      }),
    });
    const send = () => {
      player = { ...player, text: 'Visit the blue square.', textRevision: player.textRevision + 1 };
      state = { ...state, revision: state.revision + 1, players: [player] };
    };
    try {
      await until(() => observed === state.revision);
      send();
      await until(() => finished === 1);
      assert.equal(
        calls.some(call => call.name === 'agent_task'),
        false,
      );
      assert.equal(
        calls.some(call => call.name === 'scape_leave'),
        false,
        'rejected interpretation must not stop the session',
      );
      if (!['stale-scope', 'cancelled-turn'].includes(failure))
        assert.ok(calls.some(call => call.name === 'scape_speak' && call.args.text.includes('?')));
      send();
      await until(() => finished === 2);
      assert.equal(calls.filter(call => call.name === 'agent_task').length, 1);
      assert.equal(calls.find(call => call.name === 'agent_task').args.steps[0].target, 'new');
    } finally {
      stop.abort();
      await running;
    }
  });
