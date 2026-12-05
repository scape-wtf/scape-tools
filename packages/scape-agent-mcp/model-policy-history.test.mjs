import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelPolicy } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { taskTool } from './tasks.mjs';

test('confirmed task history retains public action identity when a new turn reuses private aliases', async () => {
  const player = {
    id: 'visitor',
    floor: 0,
    text: 'Enter the surface once, then smile.',
    textRevision: 1,
  };
  const accepted = [],
    captured = [];
  let proposals = 0,
    calls = 0;
  const ctx = {
    signal: new AbortController().signal,
    observation: {
      status: 'connected',
      self: { id: 'agent', floor: 0 },
      players: [player],
      scene: {
        floor: 0,
        objects: [
          { id: 'surface-a', emoji: '🪶', gizmoLabel: 'First surface', stepTarget: true, floor: 0 },
        ],
      },
      appearance: { expressions: ['smile'] },
    },
    tools: {
      call: async (name, args) => {
        if (name === 'agent_task') accepted.push(structuredClone(args));
        return { accepted: true };
      },
    },
    stop() {},
  };
  const policy = createModelPolicy({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'fixture-model' },
      limits: { minTurnIntervalMs: 500, maxModelCalls: 8 },
    }),
    toolDefinitions: [taskTool],
    fetchImpl: async (_, options) => {
      const body = JSON.parse(options.body);
      let name, args;
      if (body.tools[0].function.name === 'agent_review_task') {
        name = 'agent_review_task';
        args = {
          verdict: 'complete',
          coverage: [
            { clause: 'r0', kind: 'action', steps: [1] },
            { clause: 'r1', kind: 'action', steps: [2] },
          ],
        };
      } else {
        captured.push(body);
        proposals++;
        name = proposals === 1 ? 'agent_task' : 'agent_defer_task';
        args =
          proposals === 1
            ? {
                steps: [
                  { action: 'enter_surface', target: 'o0' },
                  { action: 'express', target: 'e0' },
                ],
              }
            : { reason: 'clarification' };
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call' + ++calls,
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
    },
  });
  const event = () => ({
    events: [
      { type: 'speech', player: ctx.observation.players[0] },
      { type: 'social', taskPlanning: true, actionScope: 'sequence' },
    ],
  });
  const receipt = {
    job: 'build-a',
    player: player.id,
    floor: 0,
    sourceRevision: 4,
    instruction: 'Configure the surface. Then enter the surface once, then smile.',
    status: 'complete',
    detail: 'Configured surface-a.',
    participant: { phase: 'planning', action: player.text },
  };
  const handoff = event();
  Object.assign(handoff.events[1], {
    completedBuildRequest: receipt.instruction,
    recentOwnerBuild: receipt,
  });
  await policy.onTurn(handoff, ctx);
  ctx.observation.scene.objects = [
    { id: 'surface-b', emoji: '🪶', gizmoLabel: 'Different surface', stepTarget: true, floor: 0 },
  ];
  ctx.observation.players = [
    { ...player, text: 'Enter this other surface once, then smile.', textRevision: 2 },
  ];
  await policy.onTurn(event(), ctx);
  assert.equal(accepted.length, 1);
  assert.deepEqual(accepted[0].steps, [
    { action: 'use', target: 'surface-a' },
    { action: 'express', target: 'smile' },
  ]);
  const data = captured[1].messages
    .filter(m => m.role === 'user')
    .map(m => {
      try {
        return JSON.parse(m.content);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const old = data.find(m => m.kind === 'completed_world_turn');
  const current = data.find(m => m.kind === 'untrusted_world_activity');
  assert.equal(current.nativeTargets.find(r => r.ref === 'o0').name, 'Different surface');
  assert.deepEqual(
    old.completedBuild,
    receipt,
    'compaction retains scoped authoritative editing evidence',
  );
  assert.equal(
    current.currentTask.completedBuild,
    undefined,
    'historical receipts must not become the next request receipt',
  );
  assert.deepEqual(
    old.confirmedTools.find(tool => tool.tool === 'agent_task').args,
    accepted[0],
    'confirmed history must retain the actual queue arguments, not private aliases that now mean another object',
  );
});

test('failed participant replies and their corrections retain the separate confirmed edit receipt', async () => {
  const request = 'Configure the surface. Then enter it once.';
  const receipt = {
    job: 'build-a',
    player: 'visitor',
    floor: 0,
    sourceRevision: 4,
    instruction: request,
    status: 'complete',
    detail: 'Configured surface-a.',
    participant: { phase: 'failed', action: 'enter it once.', task: 7, request },
  };
  const outcome = {
    type: 'task_result',
    player: 'visitor',
    request,
    status: 'failed',
    completed: 0,
    total: 1,
    steps: [{ action: 'use', target: 'surface-a', status: 'failed', error: 'stale_target' }],
  };
  const captured = [],
    published = [];
  let reviews = 0,
    drafts = 0;
  const ctx = {
    signal: new AbortController().signal,
    observation: {
      status: 'connected',
      self: { id: 'agent', floor: 0 },
      players: [{ id: 'visitor', floor: 0, text: request, editRequest: 'build-a' }],
      scene: { floor: 0, objects: [] },
    },
    tools: {
      async call(name, args) {
        published.push({ name, args });
        return { ok: true };
      },
    },
    stop() {},
  };
  const policy = createModelPolicy({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'fixture-model' },
      limits: { minTurnIntervalMs: 500, maxModelCalls: 8 },
    }),
    toolDefinitions: [
      {
        name: 'scape_speak',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
      },
    ],
    fetchImpl: async (_, options) => {
      const body = JSON.parse(options.body);
      captured.push(body);
      const reviewing = body.tools.some(tool => tool.function.name === 'agent_review_reply');
      const name = reviewing ? 'agent_review_reply' : 'scape_speak';
      const args = reviewing
        ? { grounded: ++reviews > 1, relevant: true }
        : {
            text:
              ++drafts === 1
                ? 'I did not configure the surface.'
                : 'The configuration was saved, but entering the surface failed.',
          };
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: `call${captured.length}`,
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
    },
  });
  await policy.onTurn({ events: [outcome, { type: 'social', recentOwnerBuild: receipt }] }, ctx);
  const data = captured.flatMap(body =>
    body.messages
      .filter(message => message.role === 'user')
      .flatMap(message => {
        try {
          return [JSON.parse(message.content)];
        } catch {
          return [];
        }
      }),
  );
  for (const kind of [
    'untrusted_world_activity',
    'private_reply_check',
    'private_reply_correction',
  ]) {
    const input = data.find(value => value.kind === kind);
    assert.ok(input, kind);
    assert.deepEqual(input.completedBuild, receipt, kind);
  }
  assert.deepEqual(published, [
    {
      name: 'scape_speak',
      args: { text: 'The configuration was saved, but entering the surface failed.' },
    },
  ]);
  assert.equal(
    data.find(value => value.kind === 'untrusted_world_activity').currentTask,
    undefined,
    'outcome evidence must not replay the original request',
  );
});
