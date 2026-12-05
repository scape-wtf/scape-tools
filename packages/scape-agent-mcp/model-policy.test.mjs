import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelPolicy as createPolicy, withDirectedChat } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { TaskPlanError } from './task-plans.mjs';
import { taskTool } from './tasks.mjs';
import { MAX_STATUS_TEXT_LENGTH } from './contracts.mjs';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createScapeMcpServer } from './server.mjs';
import { mcpTools, runAgentSession } from './runtime.mjs';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fileURLToPath } from 'node:url';

const definitions = [
  'scape_speak',
  'scape_follow',
  'scape_guide',
  'scape_leave',
  'scape_set_avatar',
  'scape_pair',
  'scape_enter',
  'scape_memory',
].map(name => ({
  name,
  description: name,
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
}));
const config = (type, limits = {}) =>
  parseAgentConfig({
    name: 'Scout',
    provider: {
      type,
      model: 'fixture-model',
      ...(type === 'openai-compatible' ? { baseUrl: 'http://127.0.0.1:1/v1' } : {}),
    },
    limits: { minTurnIntervalMs: 500, ...limits },
  });
const context = () => ({
  signal: new AbortController().signal,
  observation: {
    status: 'connected',
    self: { id: 'agent' },
    players: [{ id: 'visitor', text: 'Hello' }],
  },
  tools: { call: async () => ({ ok: true }) },
  stop() {},
});
const response = body =>
  new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });

// Explicit per-fixture mappings, independent of the production review validator.
function completeTaskReview(request, groups) {
  const input = JSON.parse(request.messages.find(message => message.role === 'user').content);
  assert.equal(input.sourceClauses.length, groups.length);
  return {
    verdict: 'complete',
    coverage: groups.map((steps, index) => ({
      clause: input.sourceClauses[index].id,
      kind: steps.length ? 'action' : 'context',
      steps,
    })),
  };
}

test('a requested piano performance binds pitch names and rests to the normal participant task', async () => {
  const ctx = context();
  const player = { id: 'visitor', text: 'Play two C4s, rest for two seconds, then play E4.' };
  ctx.observation.players = [player];
  ctx.observation.self.floor = 0;
  ctx.observation.scene = {
    objects: [
      { id: 'first-key', emoji: '🎹', pianoNote: 'C4', floor: 0 },
      { id: 'second-key', emoji: '🎹', pianoNote: 'E4', floor: 0 },
      { id: 'upstairs', emoji: '🎹', pianoNote: 'G4', floor: 1 },
    ],
  };
  const wanted = [
    { action: 'melody', notes: ['C4', 'C4'] },
    { action: 'wait', milliseconds: 2000 },
    { action: 'melody', notes: ['E4'] },
  ];
  const tasks = [];
  ctx.tools.call = async (name, args) => {
    if (name === 'agent_task') tasks.push(args);
    return { accepted: true };
  };
  const policy = createModelPolicy({
    config: config('openrouter'),
    toolDefinitions: [...definitions, { name: 'agent_task', inputSchema: { type: 'object' } }],
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      assert.deepEqual(
        request.tools.map(t => t.function.name),
        ['agent_task'],
      );
      const score = JSON.parse(request.messages.find(m => m.role === 'user').content);
      assert.deepEqual(score.availablePitches, ['C4', 'E4']);
      assert.equal(score.request, player.text);
      assert.ok(!JSON.stringify(score).includes('first-key'));
      assert.deepEqual(
        request.tools[0].function.parameters.properties.steps.items.properties.action.enum,
        ['melody', 'wait'],
      );
      return response(
        reply('openrouter', {
          name: 'agent_task',
          args: {
            noteCount: '3',
            steps: JSON.stringify(wanted),
          },
        }),
      );
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        {
          type: 'social',
          performanceRequested: true,
          taskPlanning: true,
        },
      ],
    },
    ctx,
  );
  assert.deepEqual(tasks, [{ noteCount: 3, steps: wanted }]);
});

test('a score proposal containing only a rest defers a mixed request to the full task planner', async () => {
  const ctx = context();
  const player = { id: 'visitor', text: 'Come closer, play C4 for me, then smile.' };
  ctx.observation.players = [player];
  ctx.observation.scene = { objects: [{ id: 'piano', emoji: '🎹', pianoNote: 'C4' }] };
  const wanted = [
    { action: 'approach', target: player.id },
    { action: 'melody', notes: ['C4'] },
    { action: 'express', target: 'smile' },
  ];
  const accepted = [];
  ctx.tools.call = async (name, args) => {
    if (name === 'agent_task') accepted.push(args.steps);
    return { accepted: true };
  };
  const policy = createModelPolicy({
    config: config('openrouter'),
    toolDefinitions: [...definitions, { name: 'agent_task', inputSchema: { type: 'object' } }],
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      const steps = request.tools.length === 1 ? [{ action: 'wait', milliseconds: 500 }] : wanted;
      return response(reply('openrouter', { name: 'agent_task', args: { steps } }));
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        {
          type: 'social',
          performanceRequested: true,
          taskPlanning: true,
        },
      ],
    },
    ctx,
  );
  assert.deepEqual(accepted, [wanted]);
});

test('conditional owner instructions reach the scene-aware conversation before any edit job', async () => {
  const instruction =
    'If there is a cactus here, place a red square to its north. Otherwise leave it alone and tell me which plant you see.';
  for (const { plant, grant, semantic = false } of [
    { plant: '🌻', grant: true },
    { plant: '🌵', grant: true },
    { plant: '🌵', grant: false },
    { plant: '🌵', grant: true, semantic: true },
  ]) {
    const text = semantic
      ? 'Pose un carré rouge au nord du cactus à condition qu’il y en ait un.'
      : instruction;
    const ctx = context();
    const player = { id: 'visitor', text, ...(grant ? { editRequest: 'owner-bubble' } : {}) };
    ctx.observation.players = [player];
    ctx.observation.limits = { radius: 8 };
    ctx.observation.scene = {
      editCapabilities: { canPlace: false },
      objects: [{ id: 'plant', emoji: plant, x: 3, y: 5 }],
    };
    const actions = [];
    const drafts = [];
    const routes = [];
    ctx.tools.call = async (name, args) => {
      actions.push({ name, args });
      return { ok: true };
    };
    const policy = createModelPolicy({
      config: config('openrouter'),
      toolDefinitions: [
        ...definitions,
        { name: 'scape_world_work', inputSchema: { type: 'object' } },
      ],
      fetchImpl: async (_, options) => {
        const request = JSON.parse(options.body);
        const tools = request.tools.map(tool => tool.function.name);
        // The binary router sees no objects. This is the premature edit observed live.
        if (tools.includes('classify_scenery_request')) {
          routes.push(request.tools[0].function.parameters.properties.intent.enum);
          return response(
            reply('openrouter', {
              name: 'classify_scenery_request',
              args: { intent: semantic ? 'conditional' : 'edit' },
            }),
          );
        }
        if (!tools.includes('scape_speak')) return response(reply('openrouter', null));
        const world = JSON.parse(request.messages.find(m => m.role === 'user').content);
        drafts.push({ world, tools });
        const showCactus = world.observation.scene.objects.some(object => object.emoji === '🌵');
        return response(
          reply(
            'openrouter',
            showCactus && tools.includes('edit_from_chat')
              ? { name: 'edit_from_chat', args: {} }
              : {
                  name: 'scape_speak',
                  args: { text: showCactus ? 'I need editing access.' : 'I see a sunflower.' },
                },
          ),
        );
      },
    });
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          { type: 'social', conversationOnly: true },
        ],
      },
      ctx,
    );
    assert.deepEqual(
      actions.filter(a => a.name !== 'scape_guide'),
      [
        plant === '🌵' && grant
          ? { name: 'scape_world_work', args: { action: 'from_chat', request: 'owner-bubble' } }
          : {
              name: 'scape_speak',
              args: { text: grant ? 'I see a sunflower.' : 'I need editing access.' },
            },
      ],
    );
    assert.equal(drafts.length, 1);
    assert.equal(routes.length, semantic ? 1 : 0);
    if (semantic) assert.ok(routes[0].includes('conditional'));
    if (grant) {
      assert.equal(drafts[0].world.canPlaceNewEmojiScenery, true);
      assert.equal(drafts[0].world.observation.visibilityRadius, 8);
      assert.deepEqual(drafts[0].tools.sort(), [
        'continue_condition',
        'edit_from_chat',
        'scape_speak',
      ]);
      assert.deepEqual(drafts[0].world.observation.scene.objects, [
        { emoji: plant, name: plant === '🌵' ? 'cactus' : 'sunflower', x: 3, y: 5 },
      ]);
      assert.ok(!JSON.stringify(drafts[0].world).includes('owner-bubble'));
    } else {
      assert.equal(drafts[0].world.capabilities.worldEditing, false);
      assert.equal(drafts[0].world.capabilities.ownerChatEdit, false);
    }
    assert.equal(drafts[0].tools.includes('edit_from_chat'), grant);
  }
});

test('a conditional missing-target report binds existing actions to the owner’s words before speech review', async () => {
  const text =
    'Place an orange square, move the willow and remove the lantern. If a required item is missing, leave the scene alone and tell me which item is missing.';
  for (const phrases of [
    ['move the willow'],
    ['move the willow', 'remove the lantern'],
    ['place an orange square'],
    ['move the orange square'],
    ['move the willow and place an orange square'],
  ]) {
    const ctx = context();
    const player = { id: 'visitor', text, editRequest: 'owner-bubble' };
    ctx.observation.players = [player];
    ctx.observation.scene = { objects: [] };
    const spoken = [],
      reviewed = [];
    ctx.tools.call = async (name, args) => {
      if (name === 'scape_speak') spoken.push(args.text);
      return { ok: true };
    };
    const policy = createModelPolicy({
      config: config('openrouter'),
      toolDefinitions: [
        ...definitions,
        { name: 'scape_world_work', inputSchema: { type: 'object' } },
      ],
      decision: {
        available: true,
        evaluate: async ({ state }) => {
          if (phrases[0] === 'move the willow') {
            assert.equal(state.capabilities.ownerCanPlaceOrdinaryEmoji, true);
            assert.equal(state.editSubmittedForRequest, false);
            assert.deepEqual(state.observation.scene.objects, []);
            assert.deepEqual(state.requestedExistingActions, phrases);
          }
          reviewed.push(state.draft);
          if (phrases.length === 2 && reviewed.length === 1)
            return { grounding: { choice: 'unsupported' }, relevance: { choice: 'relevant' } };

          return { grounding: { choice: 'supported' }, relevance: { choice: 'relevant' } };
        },
      },
      fetchImpl: async (_, options) => {
        const req = JSON.parse(options.body);
        const names = req.tools.map(t => t.function.name);
        if (names.includes('continue_condition')) {
          const missingTool = req.tools.find(t => t.function.name === 'report_missing_targets');
          assert.deepEqual(missingTool.function.parameters.properties.phrases.items.enum, [
            'move the willow',
            'remove the lantern',
          ]);
          const world = JSON.parse(req.messages.at(-1).content);
          assert.deepEqual(world.requestedEdits.create, ['Place an orange square']);
          assert.deepEqual(world.newMaterialHints, [
            { phrase: 'Place an orange square', emoji: '🟧', label: 'large orange square' },
          ]);
          return response(
            reply('openrouter', { name: 'report_missing_targets', args: { phrases } }),
          );
        }
        return response(
          reply(
            'openrouter',
            spoken.length
              ? null
              : { name: 'scape_speak', args: { text: 'Which existing item do you mean?' } },
          ),
        );
      },
    });
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          { type: 'social', conversationOnly: true },
        ],
      },
      ctx,
    );
    assert.deepEqual(spoken, [
      phrases.length === 2
        ? 'I haven’t changed anything. Where should I look for the willow and the lantern?'
        : phrases[0] === 'move the willow'
          ? 'I can’t find the willow nearby, so I left the scene as it was.'
          : 'Which existing item do you mean?',
    ]);
    assert.deepEqual(reviewed.at(-1), spoken[0]);
    assert.equal(reviewed.length, phrases.length === 2 ? 2 : 1);
  }
});

test('conditional choices preserve current grant, scene, target bindings and speech review', async () => {
  for (const mode of [
    'revoked',
    'scene changed',
    'invented ID',
    'defer',
    'draft rejected',
    'granted permission denied',
    'crowded',
  ]) {
    const ctx = context();
    const player = {
      id: 'visitor',
      editRequest: 'current-bubble',
      text: 'If there is a cactus, place a square next to it. Otherwise tell me which plant is here.',
    };
    ctx.observation.players = [player];
    const cactus = { id: 'observed-plant', x: 0, y: 1, emoji: '🌵' };
    ctx.observation.scene = {
      sceneRevision: 1,
      objects:
        mode === 'crowded' ? Array.from({ length: 65 }, (_, i) => ({ ...cactus, x: i })) : [cactus],
    };
    const actions = [],
      drafts = [],
      ordinary = [],
      compact = [];
    ctx.tools.call = async (name, args) => {
      actions.push({ name, args });
      return { ok: true };
    };
    const policy = createPolicy({
      config: config('openrouter'),
      toolDefinitions: [
        ...definitions,
        { name: 'scape_world_work', inputSchema: { type: 'object' } },
      ],
      decision: {
        available: true,
        evaluate: async ({ state }) => {
          drafts.push(state.draft);
          return {
            grounding: { choice: state.draft === 'I placed it.' ? 'unsupported' : 'supported' },
            relevance: { choice: 'relevant' },
          };
        },
      },
      fetchImpl: async (_, init) => {
        const req = JSON.parse(init.body);
        const names = req.tools.map(t => t.function.name);
        if (names.includes('continue_condition')) {
          compact.push(JSON.parse(req.messages.at(-1).content));
          if (mode === 'revoked') ctx.observation.players = [{ id: player.id, text: player.text }];
          if (mode === 'scene changed')
            ctx.observation.scene = { sceneRevision: 2, objects: [{ ...cactus, emoji: '🌻' }] };
          if (mode === 'draft rejected')
            return response(
              reply('openrouter', { name: 'scape_speak', args: { text: 'I placed it.' } }),
            );
          if (mode === 'granted permission denied')
            return response(
              reply('openrouter', {
                name: 'scape_speak',
                args: {
                  text: 'I’m unable to add the square here – I don’t have permission to place objects here – so I’ll leave it as it is.',
                },
              }),
            );
          if (mode === 'defer')
            return response(reply('openrouter', { name: 'continue_condition', args: {} }));
          return response(
            reply('openrouter', {
              name: 'edit_from_chat',
              args: mode === 'invented ID' ? { target: 'made-up-id' } : {},
            }),
          );
        }
        if (!names.includes('scape_speak')) return response(reply('openrouter', null));
        const msg = JSON.parse(req.messages.find(m => m.role === 'user').content);
        ordinary.push(msg);
        return response(
          reply('openrouter', { name: 'scape_speak', args: { text: 'Let me check the plant.' } }),
        );
      },
    });
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          {
            type: 'social',
            history: [
              { role: 'player', player: 'different speaker', text: 'other private context' },
              { role: 'player', player: 'visitor', text: 'We were discussing plants' },
            ],
          },
        ],
      },
      ctx,
    );
    assert.equal(compact.length, mode === 'crowded' ? 0 : 1);
    if (compact.length)
      assert.deepEqual(compact[0].recentDialogue, [
        { role: 'player', text: 'We were discussing plants' },
      ]);
    if (mode === 'revoked') {
      assert.deepEqual(actions, []);
      assert.deepEqual(ordinary, []);
      continue;
    }
    assert.deepEqual(actions, [{ name: 'scape_speak', args: { text: 'Let me check the plant.' } }]);
    assert.equal(ordinary.length, 1);
    if (mode === 'scene changed')
      assert.equal(ordinary[0].observation.scene.objects[0].emoji, '🌻');
    if (mode === 'draft rejected') assert.equal(ordinary[0].kind, 'private_reply_correction');
    if (mode === 'granted permission denied') {
      assert.equal(ordinary[0].kind, 'private_reply_correction');
      assert.equal(ordinary[0].reason, 'owner_edit_granted');
    }
    assert.deepEqual(
      drafts,
      mode === 'draft rejected'
        ? ['I placed it.', 'Let me check the plant.']
        : ['Let me check the plant.'],
    );
  }
});

test('BUG-538: conditional proposals and reviewed drafts must still match the visible neighborhood', async () => {
  const modes = [
    'new view',
    'speaker moved',
    'speech review',
    'unrelated change',
    'revoked at review',
    'changed twice',
  ];
  for (const mode of modes) {
    const ctx = context();
    const ask = 'If a cactus is beside me, place a square; otherwise tell me which plant you see.';
    const speaker = {
      id: 'visitor',
      text: ask,
      editRequest: 'limited-bubble',
      x: 2,
      y: 2,
      floor: 0,
    };
    const seeingCactus = !['speech review', 'revoked at review'].includes(mode);
    ctx.observation = {
      ...ctx.observation,
      revision: 7,
      limits: { radius: 5 },
      players: [speaker],
      self: { id: 'agent', x: 3, y: 3, floor: 0 },
      scene: {
        sceneRevision: 1,
        objects: [{ emoji: seeingCactus ? '🌵' : '🌻', x: 2, y: 3 }],
        floor: 0,
      },
    };
    const move = (duringReview = false) => {
      const prev = ctx.observation;
      const shift = { ...prev, revision: prev.revision + 1 };
      if (mode === 'speaker moved') shift.players = [{ ...speaker, x: 4 }];
      else if (mode === 'unrelated change') shift.mood = 'warm';
      else if (mode === 'revoked at review')
        shift.players = [{ ...speaker, editRequest: undefined }];
      else {
        shift.self = { ...prev.self, x: prev.self.x + 1 };
        shift.scene = {
          ...prev.scene,
          objects: [{ emoji: duringReview ? '🌵' : '🌻', x: 2, y: 3 }],
        };
      }
      ctx.observation = shift;
    };
    const calls = [],
      full = [];
    ctx.tools.call = async (name, args) => {
      calls.push({ name, args });
      return { ok: true };
    };
    const policy = createPolicy({
      config: config('openrouter'),
      toolDefinitions: [
        ...definitions,
        { name: 'scape_world_work', inputSchema: { type: 'object' } },
      ],
      decision: {
        available: true,
        evaluate: async ({ state }) => {
          if (state.draft === 'Only a sunflower is here.') move(true);
          return { grounding: { choice: 'supported' }, relevance: { choice: 'relevant' } };
        },
      },
      fetchImpl: async (_, init) => {
        const request = JSON.parse(init.body);
        const names = request.tools.map(t => t.function.name);
        if (names.includes('continue_condition')) {
          if (!seeingCactus)
            return response(
              reply('openrouter', {
                name: 'scape_speak',
                args: { text: 'Only a sunflower is here.' },
              }),
            );
          move();
          return response(reply('openrouter', { name: 'edit_from_chat', args: {} }));
        }
        if (!names.includes('scape_speak')) return response(reply('openrouter', null));
        const fresh = JSON.parse(request.messages.find(m => m.role === 'user').content);
        full.push(fresh.observation);
        if (mode === 'changed twice') move();
        return response(
          reply(
            'openrouter',
            mode === 'speech review'
              ? { name: 'edit_from_chat', args: {} }
              : { name: 'scape_speak', args: { text: 'The condition no longer holds.' } },
          ),
        );
      },
    });
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player: speaker },
          { type: 'social', conversationOnly: true },
        ],
      },
      ctx,
    );
    if (mode === 'unrelated change' || mode === 'speech review')
      assert.deepEqual(
        calls,
        [{ name: 'scape_world_work', args: { action: 'from_chat', request: 'limited-bubble' } }],
        mode,
      );
    else if (mode === 'revoked at review') assert.deepEqual(calls, [], mode);
    else
      assert.deepEqual(
        calls,
        [
          {
            name: 'scape_speak',
            args: {
              text:
                mode === 'changed twice'
                  ? 'I’m having trouble replying right now. Please try again.'
                  : 'The condition no longer holds.',
            },
          },
        ],
        mode,
      );
    assert.equal(
      full.length,
      ['unrelated change', 'revoked at review'].includes(mode) ? 0 : 1,
      mode,
    );
    if (full.length) {
      assert.equal(full[0].revision, 8, mode);
      assert.equal(full[0].scene.sceneRevision, 1, mode);
    }
  }
});

test('a model thinking marker or blank bubble cannot consume a player’s reply', async () => {
  for (const placeholder of ['…', ' ... ', '  ', '']) {
    const ctx = context();
    const published = [];
    const offered = [];
    ctx.tools.call = async (name, args) => {
      assert.equal(name, 'scape_speak');
      published.push(args.text);
      return { ok: true };
    };
    const policy = createModelPolicy({
      config: config('openrouter'),
      toolDefinitions: definitions,
      fetchImpl: async (_, options) => {
        const { tools } = JSON.parse(options.body);
        offered.push(tools.some(tool => tool.function.name === 'scape_speak'));
        const text = [placeholder, 'Hey… good to see you.'][offered.length - 1];
        return response(
          reply('openrouter', text === undefined ? null : { name: 'scape_speak', args: { text } }),
        );
      },
    });
    await policy.onTurn({ events: [{ type: 'speech', player: ctx.observation.players[0] }] }, ctx);
    assert.deepEqual(published, ['Hey… good to see you.']);
    assert.deepEqual(offered, [true, true, false]);
  }
});

test('unpublishable speech is rewritten before review and the observed chat limit is inclusive', async () => {
  const atLimit = '🎵'.repeat(MAX_STATUS_TEXT_LENGTH / 2);
  const shorter = 'An imaginary accordion!';
  for (const { initial, limit, repaired, check } of [
    { initial: atLimit, check: true },
    { initial: atLimit + 'x', repaired: shorter, check: true },
    { initial: 'Hey\nthere', repaired: shorter, check: true },
    { initial: 'Hey\u200bthere', repaired: shorter, check: false },
    { initial: 'x'.repeat(81), limit: 80, repaired: shorter, check: true },
    { initial: atLimit + 'x', repaired: 'Still\ninvalid', check: true },
  ]) {
    const ctx = context();
    if (limit) ctx.observation.limits = { maxSpeechLength: limit };
    const published = [],
      reviewed = [],
      corrections = [];
    ctx.tools.call = async (name, args) => {
      assert.equal(name, 'scape_speak');
      published.push(args.text);
      return { ok: true };
    };
    const cfg = config('openrouter');
    cfg.behavior.checkReplies = check;
    let drafts = 0;
    const policy = createPolicy({
      config: cfg,
      toolDefinitions: definitions,
      fetchImpl: async (_, options) => {
        const request = JSON.parse(options.body);
        if (request.tools.some(t => t.function.name === 'agent_review_reply')) {
          reviewed.push(JSON.parse(request.messages.at(-1).content).draft);
          return response(
            reply('openrouter', {
              name: 'agent_review_reply',
              args: { grounded: true, relevant: true },
            }),
          );
        }
        if (request.tools.length === 1 && request.tools[0].function.name === 'scape_speak') {
          corrections.push(request.messages);
        }
        const text = [initial, repaired][drafts++];
        return response(reply('openrouter', text && { name: 'scape_speak', args: { text } }));
      },
    });
    await policy.onTurn({ events: [{ type: 'speech', player: ctx.observation.players[0] }] }, ctx);
    const repeated = repaired === 'Still\ninvalid';
    assert.deepEqual(published, [
      repeated ? 'I’m having trouble replying right now. Please try again.' : (repaired ?? initial),
    ]);
    assert.deepEqual(reviewed, check && !repeated ? [repaired ?? initial] : []);
    assert.equal(corrections.length, repaired ? 1 : 0);
    if (repaired)
      assert.match(
        JSON.stringify(corrections[0]),
        new RegExp(String(limit ?? MAX_STATUS_TEXT_LENGTH)),
      );
  }
});

test('a placeholder after a missing-reply correction gives the bounded public fallback', async () => {
  const ctx = context();
  const published = [];
  ctx.tools.call = async (name, args) => {
    assert.equal(name, 'scape_speak');
    published.push(args.text);
    return { ok: true };
  };
  let generations = 0;
  const policy = createModelPolicy({
    config: config('openrouter'),
    toolDefinitions: definitions,
    fetchImpl: async () =>
      response(
        reply(
          'openrouter',
          ++generations === 1 ? null : { name: 'scape_speak', args: { text: ' ... ' } },
        ),
      ),
  });
  await policy.onTurn({ events: [{ type: 'speech', player: ctx.observation.players[0] }] }, ctx);
  assert.deepEqual(published, ['I’m having trouble replying right now. Please try again.']);
  assert.equal(generations, 2);
});

test('FR-181: layout repair receives trusted compiler detail and private failure diagnostics', async () => {
  const requests = [],
    traces = [];
  const cfg = config('openrouter');
  cfg.behavior.checkReplies = false;
  const policy = createPolicy({
    config: cfg,
    toolDefinitions: [...definitions, { name: 'agent_task', inputSchema: { type: 'object' } }],
    onReplyTrace: async record => traces.push(record),
    fetchImpl: async (_, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      if (requests.length === 2) {
        assert.match(JSON.stringify(body.messages), /Build row 2 must have width 9/);
        assert.doesNotMatch(JSON.stringify(body.messages), /Choose only target IDs/);
      }
      return response(reply('openrouter', { name: 'agent_task', args: { steps: [] } }));
    },
  });
  let attempts = 0;
  const ctx = context();
  ctx.tools.call = async () => {
    if (++attempts === 1) throw new TaskPlanError('Build row 2 must have width 9.');
    return { accepted: true };
  };
  await policy.onTurn({ events: [{ type: 'speech', player: ctx.observation.players[0] }] }, ctx);
  assert.equal(attempts, 2);
  assert.equal(traces[0].source, 'task_validation');
  assert.deepEqual(traces[0].args, { steps: [] });
});
function reply(type, call) {
  if (['openai', 'xai'].includes(type))
    return {
      status: 'completed',
      output: call
        ? [
            {
              type: 'function_call',
              call_id: 'call-1',
              name: call.name,
              arguments: JSON.stringify(call.args),
            },
          ]
        : [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'Done' }],
            },
          ],
    };
  if (type === 'anthropic')
    return {
      stop_reason: call ? 'tool_use' : 'end_turn',
      content: call
        ? [{ type: 'tool_use', id: 'call-1', name: call.name, input: call.args }]
        : [{ type: 'text', text: 'Done' }],
    };
  return {
    choices: [
      {
        finish_reason: call ? 'tool_calls' : 'stop',
        message: {
          role: 'assistant',
          content: call ? null : 'Done',
          ...(call
            ? {
                tool_calls: [
                  {
                    id: 'call-1',
                    type: 'function',
                    function: { name: call.name, arguments: JSON.stringify(call.args) },
                  },
                ],
              }
            : {}),
        },
      },
    ],
  };
}

// Existing provider-loop fixtures also answer the separate private review request.
// Dedicated reply-check tests exercise rejection, cancellation and publication bounds.
function createModelPolicy(options) {
  return createPolicy({
    ...options,
    fetchImpl: async (url, request) => {
      const body = JSON.parse(request.body),
        review = body.tools?.some(t => (t.function?.name ?? t.name) === 'agent_review_reply');
      if (review)
        return response(
          reply(options.config.provider.type, {
            name: 'agent_review_reply',
            args: { grounded: true, relevant: true },
          }),
        );
      return options.fetchImpl(url, request);
    },
  });
}

test('private model command receipts do not cache failures or survive their turn', async () => {
  const c = context();
  let requests = 0,
    attempts = 0;
  c.tools.call = async (_, args) => {
    assert.deepEqual(args, { player: 'visitor' });
    if (++attempts === 1) throw new Error('Retryable fixture rejection');
    return { ok: true };
  };
  const policy = createModelPolicy({
    config: config('openrouter', { maxToolRounds: 4 }),
    toolDefinitions: [
      {
        name: 'scape_follow',
        inputSchema: {
          type: 'object',
          properties: { player: { type: 'string' }, commandId: { type: 'string' } },
          required: ['player'],
        },
      },
    ],
    fetchImpl: async () =>
      response(
        reply(
          'openrouter',
          ++requests % 4
            ? {
                name: 'scape_follow',
                args: { player: 'visitor', commandId: 'model-id' },
              }
            : null,
        ),
      ),
  });
  await policy.onTurn({ events: [{ type: 'ready' }] }, c);
  assert.equal(attempts, 2, 'a rejected action can retry; its confirmed replay cannot dispatch');
  await policy.onTurn({ events: [{ type: 'ready' }] }, c);
  assert.equal(attempts, 3, 'a new turn has a fresh receipt cache');
});

test('private model actions use runtime command IDs and replay only confirmed provider calls', async t => {
  const state = {
    sessionId: 'command-id-fixture',
    revision: 1,
    status: 'connected',
    self: { id: 'agent', x: 0, y: 0, floor: 0, text: '' },
    players: [{ id: 'visitor', text: '', settled: true, x: 1, y: 1, floor: 0 }],
  };
  const actions = [];
  const server = createScapeMcpServer({
    client: {
      pairingStatus: async () => ({ approved: true }),
      enter: async () => state,
      watch: () => () => {},
      speak: async (text, id) => {
        actions.push({ name: 'speak', text, id });
        return { ok: true };
      },
      action: async (name, args, id) => {
        actions.push({ name, args, id });
        return { ok: true };
      },
      leave: async () => {},
    },
  });
  t.after(() => server.close());
  const client = new Client({ name: 'private-command-id-regression', version: '1.0.0' });
  t.after(() => client.close());
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.server.connect(serverTransport);
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  const publicTools = structuredClone(tools);
  const transport = mcpTools(client);
  await transport.call('scape_enter');
  await assert.rejects(transport.call('scape_speak', { text: 'Hi', commandId: 'clarify-1' }));
  const callerId = 'explicit_caller_command_123';
  await transport.call('scape_speak', { text: 'Caller speech', commandId: callerId });
  assert.equal(actions.pop().id, callerId, 'public callers retain their own stable ID');
  let requests = 0;
  const calls = [
    { id: 'follow-1', name: 'scape_follow', args: { player: 'visitor', commandId: 'clarify-1' } },
    {
      id: 'follow-1',
      name: 'scape_follow',
      args: { commandId: 'different-model-id', player: 'visitor' },
    },
    { id: 'follow-2', name: 'scape_follow', args: { player: 'visitor', commandId: 'clarify-1' } },
    { id: 'speech-1', name: 'scape_speak', args: { text: 'Hello!', commandId: 'clarify-1' } },
  ];
  const policy = createModelPolicy({
    config: config('openrouter', { maxToolRounds: 6 }),
    toolDefinitions: tools,
    fetchImpl: async (_, options) => {
      const body = JSON.parse(options.body);
      for (const tool of body.tools) {
        const schema = tool.function.parameters;
        assert.equal(
          schema.properties?.commandId,
          undefined,
          'private schema excludes transport IDs',
        );
      }
      const call = calls[requests++];
      const result = reply('openrouter', call);
      if (call) result.choices[0].message.tool_calls[0].id = call.id;
      return response(result);
    },
  });
  await runAgentSession({
    tools: transport,
    initialObservation: state,
    createAgent: () => ({
      async onTurn(turn, context) {
        try {
          await policy.onTurn(turn, context);
        } finally {
          context.stop();
        }
      },
    }),
  });
  assert.equal(requests, 5, 'no validation repair round is needed');
  assert.deepEqual(
    actions.map(action => action.name),
    ['follow', 'follow', 'speak'],
  );
  assert.equal(new Set(actions.map(action => action.id)).size, 3);
  for (const action of actions) assert.match(action.id, /^t\d+_[A-Za-z0-9_-]+$/);
  assert.deepEqual(tools, publicTools, 'public MCP definitions remain unchanged');
});

test('BUG-154: real MCP tool schemas work with providers that reject Unicode regex classes', async t => {
  const client = new Client({ name: 'schema-regression', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('./cli.mjs', import.meta.url)), 'https://schema-test.invalid'],
      env: {},
      stderr: 'pipe',
    }),
  );
  const { tools } = await client.listTools();
  const original = structuredClone(tools);
  assert.equal(
    tools.find(t => t.name === 'scape_speak').inputSchema.properties.commandId.pattern,
    '^[A-Za-z0-9_-]{16,80}$',
  );
  assert.match(
    tools.find(t => t.name === 'scape_speak').inputSchema.properties.text.pattern,
    /\\p\{/,
  );
  for (const type of [
    'openrouter',
    'openai',
    'xai',
    'anthropic',
    'gemini',
    'ollama',
    'lmstudio',
    'openai-compatible',
  ]) {
    let requests = 0,
      actions = 0;
    const c = context();
    c.tools.call = async () => {
      actions++;
      return { ok: true };
    };
    const policy = createModelPolicy({
      config: config(type),
      toolDefinitions: tools,
      fetchImpl: async (_, options) => {
        requests++;
        const body = JSON.parse(options.body);
        assert.ok(!body.tools.some(t => (t.function?.name ?? t.name) === 'scape_acknowledge_chat'));
        const schemas = body.tools.map(
          t => t.function?.parameters ?? t.parameters ?? t.input_schema,
        );
        // Match the upstream 400 observed with OpenRouter's OpenAI endpoint.
        if (schemas.some(schema => JSON.stringify(schema).includes('\\\\p{'))) {
          const upstream = {
            error: {
              message: "Invalid schema for function 'scape_speak': pattern is not a 'regex'.",
            },
          };
          return new Response(
            JSON.stringify({
              error: {
                message: 'Provider returned error',
                metadata: { raw: JSON.stringify(upstream) },
              },
            }),
            { status: 400 },
          );
        }
        const speak = body.tools.find(t => (t.function?.name ?? t.name) === 'scape_speak');
        if (requests > 1) {
          assert.equal(speak, undefined, 'published speech is no longer offered this turn');
          return response(reply(type, null));
        }
        const schema = speak.function?.parameters ?? speak.parameters ?? speak.input_schema;
        assert.equal(
          schema.properties.text.maxLength,
          original.find(t => t.name === 'scape_speak').inputSchema.properties.text.maxLength,
        );
        assert.deepEqual(schema.required, ['text']);
        assert.equal(schema.additionalProperties, false);
        assert.equal(schema.properties.commandId, undefined);
        return response(
          reply(
            type,
            requests === 1 ? { name: 'scape_speak', args: { text: 'Hi 🌱 — café!' } } : null,
          ),
        );
      },
    });
    await policy.onTurn({ events: [{ type: 'ready' }] }, c);
    assert.equal(requests, 2);
    assert.equal(actions, 1);
  }
  assert.deepEqual(tools, original, 'provider adaptation must not mutate MCP schemas');
  for (const text of ['unsafe\u0000control', 'unsafe\u202eformat']) {
    const invalid = await client.callTool({ name: 'scape_speak', arguments: { text } });
    assert.equal(
      invalid.isError,
      true,
      'MCP still rejects control/format characters before gateway access',
    );
    assert.match(JSON.stringify(invalid.content), /validation|pattern|regex/i);
  }
});

for (const type of [
  'openai',
  'anthropic',
  'openrouter',
  'xai',
  'gemini',
  'ollama',
  'lmstudio',
  'openai-compatible',
])
  test(`${type}: runs a tool loop with provider-native results and bounded history`, async () => {
    const requests = [],
      actions = [],
      c = context();
    c.tools.call = async (name, args) => {
      actions.push({ name, args });
      return { ok: true };
    };
    const policy = createModelPolicy({
      config: config(type),
      toolDefinitions: definitions,
      apiKey: 'MODEL_KEY_FIXTURE',
      fetchImpl: async (url, options) => {
        const body = JSON.parse(options.body);
        requests.push({ url, body, headers: options.headers });
        assert.ok(!options.body.includes('MODEL_KEY_FIXTURE'));
        assert.equal(options.redirect, 'error');
        return response(
          reply(type, requests.length % 2 ? { name: 'scape_speak', args: { text: 'Hi!' } } : null),
        );
      },
    });
    await policy.onTurn({ events: [{ type: 'ready' }] }, c);
    c.observation.players[0].text = 'Again';
    await policy.onTurn(
      { events: [{ type: 'speech', player: { id: 'visitor', text: 'Again' } }] },
      c,
    );
    assert.equal(actions.length, 2);
    assert.equal(requests.length, 4);
    const body = requests[1].body;
    assert.ok(JSON.stringify(body).includes('call-1'));
    assert.ok(JSON.stringify(body).includes('ok'));
    assert.match(JSON.stringify(body), /speechOnly/);
    assert.match(JSON.stringify(body), /dispatch its tool or task now/);
    assert.ok(!body.tools.some(t => (t.function?.name ?? t.name) === 'scape_pair'));
    assert.ok(
      !body.tools.some(t => (t.function?.name ?? t.name) === 'scape_memory'),
      'private owner memory is never a model tool, even for direct policy callers',
    );
    assert.ok(
      body.tools.some(t => (t.function?.name ?? t.name) === 'scape_set_avatar'),
      'all ordinary game capabilities are offered',
    );
    assert.equal(
      type === 'anthropic' ? requests[0].headers['x-api-key'] : requests[0].headers.Authorization,
      type === 'anthropic' ? 'MODEL_KEY_FIXTURE' : 'Bearer MODEL_KEY_FIXTURE',
    );
    if (['openai', 'xai'].includes(type)) {
      assert.equal(body.store, false);
      assert.equal(body.tools[0].strict, false);
      assert.ok(requests[0].url.endsWith('/responses'));
    }
    if (type === 'anthropic') {
      assert.ok(requests[0].url.endsWith('/messages'));
      assert.equal(body.messages.at(-1).content[0].type, 'tool_result');
    }
  });

test('no model call while alone; unsafe tool names never execute', async () => {
  const c = context();
  let requests = 0,
    actions = 0;
  c.tools.call = async () => {
    actions++;
    return {};
  };
  const policy = createModelPolicy({
    config: config('openai'),
    toolDefinitions: definitions,
    fetchImpl: async () =>
      response(
        reply('openai', ++requests === 1 ? { name: 'read_file', args: { path: '.env' } } : null),
      ),
  });
  c.observation.players = [];
  await policy.onTurn({ events: [{ type: 'ready' }] }, c);
  assert.equal(requests, 0);
  c.observation.players = [{ id: 'visitor' }];
  await policy.onTurn({ events: [{ type: 'ready' }] }, c);
  assert.equal(requests, 2);
  assert.equal(actions, 0);
});

test('model can leave through lifecycle without issuing later actions', async () => {
  const c = context();
  let stopped = 0;
  c.stop = () => stopped++;
  c.tools.call = async () => {
    throw new Error('must not call tools');
  };
  const policy = createModelPolicy({
    config: config('anthropic'),
    toolDefinitions: definitions,
    fetchImpl: async () => response(reply('anthropic', { name: 'scape_leave', args: {} })),
  });
  await policy.onTurn({ events: [{ type: 'ready' }] }, c);
  assert.equal(stopped, 1);
});

test('provider errors and malformed output never expose response bodies or secrets', async () => {
  for (const result of [
    new Response('SECRET_ERROR_BODY', { status: 401 }),
    new Response('SECRET_NOT_JSON'),
  ]) {
    const policy = createModelPolicy({
      config: config('openai'),
      toolDefinitions: definitions,
      fetchImpl: async () => result,
    });
    await assert.rejects(
      policy.onTurn({ events: [] }, context()),
      error => !error.message.includes('SECRET'),
    );
  }
});

test('model budget bounds repeated tool calls', async () => {
  let calls = 0;
  const policy = createModelPolicy({
    config: config('openai', { maxModelCalls: 1 }),
    toolDefinitions: definitions,
    fetchImpl: async () => {
      calls++;
      return response(reply('openai', { name: 'scape_guide', args: {} }));
    },
  });
  await assert.rejects(policy.onTurn({ events: [] }, context()), /budget reached/);
  assert.equal(calls, 1);
});

test('FR-580: the default runner publishes a reviewed reply across call 200', async () => {
  const ctx = context();
  const player = { id: 'owner', text: 'Give me some ideas' };
  ctx.observation.players = [player];
  const budget = { calls: 199, nextTurn: 0 };
  const spoken = [];
  ctx.tools.call = async (name, args) => {
    assert.equal(name, 'scape_speak');
    spoken.push(args.text);
    return { published: true };
  };
  const policy = createPolicy({
    config: config('openrouter'),
    budget,
    toolDefinitions: definitions,
    fetchImpl: async (_, options) => {
      const name = JSON.parse(options.body).tools[0].function.name;
      const args =
        name === 'agent_review_reply'
          ? { grounded: true, relevant: true }
          : { text: 'How about a maze?' };
      return response(reply('openrouter', { name, args }));
    },
  });
  await policy.onTurn({ events: [{ type: 'speech', player }] }, ctx);
  assert.equal(budget.calls, 201);
  assert.deepEqual(spoken, ['How about a maze?']);
});

test('FR-153: zero means unlimited requests, including after a shared budget exceeds the old ceiling', async () => {
  const budget = { calls: 100001, nextTurn: 0 };
  const policy = createModelPolicy({
    config: config('openai', { maxModelCalls: 0 }),
    toolDefinitions: definitions,
    budget,
    fetchImpl: async () => response(reply('openai')),
  });
  await policy.onTurn({ events: [] }, context());
  assert.equal(budget.calls, 100002);
  assert.equal(config('openai').limits.maxModelCalls, 0);
  assert.throws(() => config('openai', { maxModelCalls: -1 }));
});

test('BUG-156: tool-round exhaustion ends the decision, retains results and listens for the next event', async () => {
  const c = context(),
    messages = [],
    states = [];
  let requests = 0,
    stops = 0;
  c.stop = () => stops++;
  const policy = createModelPolicy({
    config: config('openrouter', { maxToolRounds: 2 }),
    toolDefinitions: definitions,
    onStatus: s => messages.push(s),
    onState: s => states.push(s),
    fetchImpl: async (_, options) => {
      const body = JSON.parse(options.body);
      requests++;
      if (requests === 3) {
        assert.equal(body.messages.filter(m => m.role === 'tool').length, 2);
        return response(reply('openrouter'));
      }
      if (requests === 4) {
        assert.deepEqual(
          body.tools.map(tool => tool.function.name),
          ['scape_speak'],
        );
        return response(
          reply('openrouter', { name: 'scape_speak', args: { text: 'Hello again.' } }),
        );
      }
      return response(reply('openrouter', { name: 'scape_guide', args: {} }));
    },
  });
  await policy.onTurn({ events: [] }, c);
  assert.equal(requests, 2);
  assert.equal(stops, 0);
  assert.equal(states.at(-1), 'listening');
  assert.match(messages.at(-1), /tool rounds.*listening/i);
  c.observation.players[0].text = 'Next';
  await policy.onTurn({ events: [{ type: 'speech', player: { id: 'visitor', text: 'Next' } }] }, c);
  assert.equal(requests, 4);
  assert.equal(stops, 0);
});

test('provider processing reports thinking until completion, cancellation or failure', async () => {
  for (const outcome of ['success', 'failure', 'cancel']) {
    const states = [],
      c = context();
    const abort = new AbortController();
    c.signal = abort.signal;
    c.setThinking = async value => states.push(value);
    const policy = createModelPolicy({
      config: config('openrouter'),
      toolDefinitions: definitions,
      fetchImpl: async () => {
        assert.equal(states.at(-1), true);
        if (outcome === 'failure') throw new Error('network failure');
        if (outcome === 'cancel') abort.abort();
        return response(reply('openrouter'));
      },
    });
    c.observation.players[0].text = 'Hi!';
    const turn = {
      events: [{ type: 'speech', player: { ...c.observation.players[0] } }],
    };
    if (outcome === 'success') await policy.onTurn(turn, c);
    else await assert.rejects(policy.onTurn(turn, c));
    assert.deepEqual(states, [true, false]);
  }
});

test('cancellation reaches provider and prevents late world actions', async () => {
  const shutdown = new AbortController(),
    c = context();
  c.signal = shutdown.signal;
  let actions = 0;
  c.tools.call = async () => {
    actions++;
    return {};
  };
  const policy = createModelPolicy({
    config: config('openai'),
    toolDefinitions: definitions,
    fetchImpl: async (url, { signal }) => {
      shutdown.abort();
      assert.equal(signal.aborted, true);
      return response(reply('openai', { name: 'scape_speak', args: { text: 'late' } }));
    },
  });
  await assert.rejects(policy.onTurn({ events: [] }, c));
  assert.equal(actions, 0);
});

test('config rejects inline credentials, invalid endpoints and missing models before connecting', () => {
  const valid = { name: 'Scout', provider: { type: 'openai', model: 'fixture' } };
  assert.equal(parseAgentConfig(valid).provider.apiKeyEnv, 'OPENAI_API_KEY');
  assert.equal(parseAgentConfig(valid).limits.maxModelCalls, 0);
  for (const provider of [
    { ...valid.provider, apiKey: 'SECRET' },
    { ...valid.provider, apiKeyEnv: 'SCAPE_AGENT_TOKEN' },
    { ...valid.provider, baseUrl: 'https://key:SECRET@host.invalid' },
    { ...valid.provider, baseUrl: 'http://remote.invalid' },
    { ...valid.provider, model: '' },
  ]) {
    assert.throws(
      () => parseAgentConfig({ ...valid, provider }),
      error => !error.message.includes('SECRET'),
    );
  }
  assert.equal(parseAgentConfig({ name: 'Scout', policy: './policy.mjs' }).policy, './policy.mjs');
});

test('Gemini thought signatures are returned unchanged with tool results', async () => {
  let count = 0;
  const first = reply('gemini', { name: 'scape_speak', args: { text: 'Hello' } });
  first.choices[0].message.tool_calls[0].extra_content = {
    google: { thought_signature: 'OPAQUE_SIGNATURE' },
  };
  const policy = createModelPolicy({
    config: config('gemini'),
    toolDefinitions: definitions,
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      assert.equal(request.parallel_tool_calls, undefined);
      if (count++ === 0) return response(first);
      assert.deepEqual(
        request.messages.find(m => m.role === 'assistant'),
        first.choices[0].message,
      );
      return response(reply('gemini'));
    },
  });
  await policy.onTurn({ events: [] }, context());
  assert.equal(count, 2);
});

test('local inference sends no bearer by default and only documented tool parameters', async () => {
  for (const type of ['ollama', 'lmstudio']) {
    const policy = createModelPolicy({
      config: config(type),
      toolDefinitions: definitions,
      fetchImpl: async (_, options) => {
        assert.equal(options.headers.Authorization, undefined);
        const request = JSON.parse(options.body);
        assert.equal(request.parallel_tool_calls, undefined);
        assert.ok(request.tools.length);
        assert.equal(request.max_tokens, 2048);
        return response(reply(type));
      },
    });
    await policy.onTurn({ events: [] }, context());
  }
});

test('re-entering a world cannot reset the process model-call budget', async () => {
  const budget = { calls: 0, nextTurn: 0 };
  let calls = 0;
  const options = {
    config: config('openai', { maxModelCalls: 1 }),
    toolDefinitions: definitions,
    budget,
    fetchImpl: async () => {
      calls++;
      return response(reply('openai'));
    },
  };
  await createModelPolicy(options).onTurn({ events: [] }, context());
  await assert.rejects(
    createModelPolicy(options).onTurn({ events: [] }, context()),
    /budget reached/,
  );
  assert.equal(calls, 1);
});

for (const type of ['openrouter', 'openai', 'anthropic'])
  test(`accepted plans wait for outcomes and keep valid ${type} provider history`, async () => {
    const requests = [],
      calls = [];
    const cfg = config(type);
    cfg.behavior.checkReplies = false;
    const policy = createPolicy({
      config: cfg,
      toolDefinitions: [...definitions, { name: 'agent_task', inputSchema: { type: 'object' } }],
      fetchImpl: async (_, options) => {
        const body = JSON.parse(options.body);
        requests.push(body);
        if (requests.length === 1)
          return response(
            reply(type, {
              name: 'agent_task',
              args: { steps: [{ action: 'approach', target: 'visitor' }] },
            }),
          );
        // Early plan acceptance must not leave an unmatched provider tool call.
        const history = body.messages ?? body.input;
        assert.ok(
          !history.some(
            message =>
              message.tool_calls?.length ||
              message.type === 'function_call' ||
              message.content?.some?.(block => block.type === 'tool_use'),
          ),
        );
        return response(reply(type));
      },
    });
    const ctx = context();
    ctx.tools.call = async (tool, args) => {
      calls.push(tool);
      return { accepted: true, status: 'queued' };
    };
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player: ctx.observation.players[0] },
          { type: 'social', taskPlanning: true },
        ],
      },
      ctx,
    );
    assert.equal(requests.length, 1);
    assert.deepEqual(calls, ['agent_task']);
    await policy.onTurn({ events: [{ type: 'idle' }] }, ctx);
    assert.equal(requests.length, 2);
  });

test('denials of general edit rights are distinct from blocked cells, guests and quoted dialogue', async () => {
  const { deniesGeneralEditPermission } = await import('./reply-review.mjs');
  for (const claim of [
    'I don’t have permission to edit this world.',
    'I’m not authorized to place objects here.',
    'I need editing permission.',
    'My build access is switched off on my end.',
    'My editing capabilities are disabled.',
    'Building is turned off in this room.',
  ])
    assert.equal(deniesGeneralEditPermission(claim), true);
  for (const claim of [
    'I’m not allowed to place objects on the reserved entrance.',
    'The owner can ask me directly.',
    'The guest said “I don’t have permission to place objects here.”',
    'If I don’t have permission to edit, I ask the owner.',
    'I cannot fit that tile beside the door.',
    'The guest said “My build access is switched off on my end.”',
    'My editing access is disabled for that protected object.',
    'If editing is off, the owner can enable it.',
  ])
    assert.equal(deniesGeneralEditPermission(claim), false);
});

test('a request to walk a musical path binds every key by its observed ID and honors the slower replay', async () => {
  const ctx = context();
  const player = {
    id: 'visitor',
    text: 'Play that same path again, slower this time. Take a two-second rest between each key.',
  };
  const keys = ['E4', 'E4', 'G4'].map((pianoNote, y) => ({
    id: 'key' + y,
    x: 7,
    y: y + 2,
    floor: 0,
    emoji: '🎹',
    pianoNote,
  }));
  ctx.observation.players = [player];
  ctx.observation.scene = {
    floor: 0,
    objects: [keys[2], { id: 'start', emoji: '🌹', x: 7, y: 5 }, keys[0], keys[1]],
  };
  const accepted = [];
  ctx.tools.call = async (name, args) => {
    if (name === 'agent_task') accepted.push(args.steps);
    return { accepted: true };
  };
  const policy = createModelPolicy({
    config: config('openrouter'),
    toolDefinitions: [...definitions, { name: 'agent_task', inputSchema: { type: 'object' } }],
    fetchImpl: async (_, opt) => {
      const req = JSON.parse(opt.body);
      if (req.tools.some(t => t.function.name === 'perform_piano_path')) {
        const input = JSON.parse(req.messages.at(-1).content);
        assert.deepEqual(
          input.path.map(k => k.id),
          ['key0', 'key1', 'key2'],
        );
        return response(
          reply('openrouter', {
            name: 'perform_piano_path',
            args: { start: 'key2', restMs: 2000 },
          }),
        );
      }
      return response(reply('openrouter', null));
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        { type: 'social', taskPlanning: true },
      ],
    },
    ctx,
  );
  assert.deepEqual(accepted, [
    [
      { action: 'use', target: 'key2' },
      { action: 'wait', milliseconds: 2000 },
      { action: 'use', target: 'key1' },
      { action: 'wait', milliseconds: 2000 },
      { action: 'use', target: 'key0' },
    ],
  ]);
});

test('BUG-559: an owner asking for ideas gets one reviewed bubble in two model calls', async () => {
  const ctx = context();
  const player = { id: 'owner', text: 'Give me some ideas', editRequest: 'owner-request' };
  ctx.observation.players = [player];
  const suggestion = 'How about a cactus maze or a lantern garden?';
  const spoken = [];
  ctx.tools.call = async (name, args) => {
    assert.equal(name, 'scape_speak');
    spoken.push(args.text);
    return { published: true };
  };
  const requests = [];
  const policy = createPolicy({
    config: parseAgentConfig({
      name: 'Chucky',
      provider: { type: 'openrouter', model: 'openai/gpt-oss-120b' },
    }),
    toolDefinitions: [
      ...definitions,
      { name: 'scape_world_work', inputSchema: { type: 'object' } },
    ],
    fetchImpl: async (_, options) => {
      const body = JSON.parse(options.body);
      const names = body.tools.map(tool => tool.function.name);
      requests.push({ names, effort: body.reasoning?.effort });
      const call = names.includes('classify_scenery_request')
        ? { name: 'classify_scenery_request', args: { intent: 'other' } }
        : names.includes('agent_review_reply')
          ? { name: 'agent_review_reply', args: { grounded: true, relevant: true } }
          : names.includes('scape_speak')
            ? { name: 'scape_speak', args: { text: suggestion } }
            : undefined;
      return response(reply('openrouter', call));
    },
  });
  await policy.onTurn({ events: [{ type: 'speech', player }] }, ctx);
  assert.deepEqual(spoken, [suggestion]);
  assert.deepEqual(requests, [
    { names: ['scape_speak'], effort: 'low' },
    { names: ['agent_review_reply'], effort: 'low' },
  ]);
});

test('BUG-564: an ideas-only turn cannot report enabled placement tools as inactive', async () => {
  for (const authorized of [true, false]) {
    const ctx = context();
    const player = {
      id: 'owner',
      text: 'What should we build',
      ...(authorized ? { editRequest: 'current-owner-request' } : {}),
    };
    ctx.observation.worldEditor = true;
    ctx.observation.players = [player];
    ctx.observation.scene = { objects: [], editCapabilities: { canPlace: false } };
    const spoken = [];
    ctx.tools.call = async (name, args) => {
      assert.equal(name, 'scape_speak');
      spoken.push(args.text);
      return { published: true };
    };
    let drafts = 0;
    const policy = createPolicy({
      config: config('openrouter'),
      toolDefinitions: ['scape_speak', 'scape_world_work'].map(name => ({
        name,
        inputSchema: { type: 'object' },
      })),
      fetchImpl: async (_, options) => {
        const body = JSON.parse(options.body);
        const names = body.tools.map(tool => tool.function.name);
        assert.ok(!names.includes('edit_from_chat'), 'ideas do not authorize a build');
        return response(
          reply(
            'openrouter',
            names.includes('agent_review_reply')
              ? { name: 'agent_review_reply', args: { grounded: true, relevant: true } }
              : {
                  name: 'scape_speak',
                  args: {
                    text:
                      ++drafts === 1
                        ? "My placement tools aren't live right now, so I can't place blocks myself."
                        : 'How about a cabin, a bridge or a maze?',
                  },
                },
          ),
        );
      },
    });
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          { type: 'social', conversationOnly: true, sceneryIntent: 'other' },
        ],
      },
      ctx,
    );
    assert.deepEqual(spoken, ['How about a cabin, a bridge or a maze?']);
  }
});

test('FR-577: an accepted speech-only clarification ends after review and both requests share the reply ID', async () => {
  const ctx = context();
  ctx.replyId = 17;
  const events = [];
  const spoken = [];
  ctx.tools.call = async (tool, args) => {
    if (tool === 'scape_speak') spoken.push(args.text);
    return {};
  };
  const policy = createPolicy({
    config: config('openrouter'),
    toolDefinitions: definitions,
    onEvent: e => events.push(e),
    fetchImpl: async (_, options) => {
      const name = JSON.parse(options.body).tools[0]?.function.name;
      const args =
        name === 'scape_speak' ? { text: 'Which flower?' } : { grounded: true, relevant: true };
      return response(reply('openrouter', { name, args }));
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player: ctx.observation.players[0] },
        { type: 'social', clarify: true },
      ],
    },
    ctx,
  );
  assert.deepEqual(spoken, ['Which flower?']);
  const calls = events.filter(e => e.event === 'conversation_request' && e.phase === 'complete');
  assert.deepEqual(
    calls.map(e => [e.purpose, e.replyId]),
    [
      ['conversation', 17],
      ['reply_review', 17],
    ],
  );
  assert.ok(calls.every(e => Number.isFinite(e.durationMs)));
});

test('conversation drafts retain2048 while reply review explicitly uses4096', async () => {
  const ctx = context();
  ctx.replyId = 17;
  const events = [];
  const spoken = [];
  ctx.tools.call = async (tool, args) => {
    if (tool === 'scape_speak') spoken.push(args.text);
    return {};
  };
  const policy = createPolicy({
    config: {
      ...config('openrouter'),
      limits: {
        ...config('openrouter').limits,
        maxOutputTokens: 2048,
        maxReviewOutputTokens: 4096,
      },
    },
    toolDefinitions: definitions,
    onEvent: e => events.push(e),
    fetchImpl: async (_, options) => {
      const body = JSON.parse(options.body);
      const name = body.tools[0]?.function.name;
      assert.equal(body.max_tokens, name === 'scape_speak' ? 2048 : 4096);
      const args =
        name === 'scape_speak' ? { text: 'Which flower?' } : { grounded: true, relevant: true };
      return response(reply('openrouter', { name, args }));
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player: ctx.observation.players[0] },
        { type: 'social', clarify: true },
      ],
    },
    ctx,
  );
  assert.deepEqual(spoken, ['Which flower?']);
  const calls = events.filter(e => e.event === 'conversation_request' && e.phase === 'complete');
  assert.deepEqual(
    calls.map(e => [e.purpose, e.replyId]),
    [
      ['conversation', 17],
      ['reply_review', 17],
    ],
  );
  assert.ok(calls.every(e => Number.isFinite(e.durationMs)));
});

test('a reply-review deadline gives the still-current speaker one visible status and never revives a superseded turn', async () => {
  for (const mode of ['current', 'replaced', 'quiet', 'already published']) {
    const ctx = context(),
      live = new AbortController(),
      spoken = [],
      diagnostics = [];
    ctx.signal = live.signal;
    const player = {
      id: 'visitor',
      text: 'Which decorations are on my left?',
      textRevision: 7,
      floor: 0,
      settled: true,
    };
    ctx.observation.players = [player];
    ctx.observation.self.floor = 0;
    ctx.tools.call = async (tool, args) => {
      if (tool === 'scape_speak') spoken.push(args.text);
      return {};
    };
    const cfg = config('openrouter');
    cfg.limits.turnTimeoutMs = 55;
    let requests = 0;
    const policy = createPolicy({
      config: cfg,
      toolDefinitions: definitions,
      onEvent: event => diagnostics.push(event),
      fetchImpl: async (_url, options) => {
        const request = JSON.parse(options.body);
        requests++;
        if (request.tools.some(t => t.function.name === 'agent_review_reply')) {
          if (mode === 'already published')
            return response(
              reply('openrouter', {
                name: 'agent_review_reply',
                args: { grounded: true, relevant: true },
              }),
            );
          if (mode === 'replaced') ctx.observation.players = [{ ...player, textRevision: 8 }];
          if (mode === 'quiet') live.abort();
        } else if (requests === 1)
          return response(
            reply('openrouter', { name: 'scape_speak', args: { text: 'There are roses.' } }),
          );
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('fixture exceeded its deadline')), 1000);
          const stop = () => {
            clearTimeout(timer);
            reject(options.signal.reason);
          };
          if (options.signal.aborted) stop();
          else options.signal.addEventListener('abort', stop, { once: true });
        });
      },
    });
    const turn = policy.onTurn({ events: [{ type: 'speech', player }] }, ctx);
    if (mode === 'quiet') await assert.rejects(turn);
    else await turn;
    if (mode === 'current') assert.match(spoken[0] ?? '', /time|finish checking/iu);
    assert.equal(spoken.length, ['current', 'already published'].includes(mode) ? 1 : 0, mode);
    const fallbacks = diagnostics.filter(d => d.event === 'reply_fallback');
    assert.deepEqual(
      fallbacks.map(d => [d.reason, d.outcome]),
      mode === 'current' ? [['turn_timeout', 'fallback']] : [],
      mode,
    );
    assert.ok(
      diagnostics.some(
        d =>
          d.event === 'conversation_request' &&
          d.reason === (mode === 'quiet' ? 'cancelled' : 'turn_timeout'),
      ),
      mode,
    );
  }
});

test('standalone model handles two directed speakers separately and only retries the unfinished turn', async () => {
  const players = [
    { id: 'a', text: 'What should we plant?', directedMessage: 'a1' },
    { id: 'b', text: 'Follow me.', directedMessage: 'b1' },
  ];
  const events = players.map(player => ({ type: 'speech', player }));
  const state = { players };
  const calls = [],
    acknowledgements = [];
  let failProvider = true,
    failReceipt = true;
  const model = withDirectedChat({
    async onTurn(turn) {
      const fresh = turn.events.filter(e => e.type === 'speech');
      assert.equal(fresh.length, 1);
      calls.push(fresh[0].player.directedMessage);
      if (fresh[0].player.id === 'b' && failProvider) {
        failProvider = false;
        throw Object.assign(new Error('temporarily unavailable'), { code: 'provider_unavailable' });
      }
    },
  });
  const context = {
    observation: state,
    signal: new AbortController().signal,
    tools: {
      async call(tool, args) {
        assert.equal(tool, 'scape_acknowledge_chat');
        acknowledgements.push(args.message);
        if (failReceipt) {
          failReceipt = false;
          throw new Error('lost acknowledgement');
        }
      },
    },
  };
  await assert.rejects(model.onTurn({ events, observation: state }, context), {
    code: 'provider_unavailable',
  });
  assert.deepEqual(acknowledgements, ['a1']);
  model.onObservation(state, [], context);
  await model.onTurn({ events, observation: state }, context);
  assert.deepEqual(calls, ['a1', 'b1', 'b1']);
  assert.deepEqual(acknowledgements, ['a1', 'a1', 'b1']);
  state.players = [];
  await model.onTurn({ events, observation: state }, context);
  assert.deepEqual(calls, ['a1', 'b1', 'b1']);
});

test('OpenRouter receives the companion character in the system message', async () => {
  const ctx = context();
  const character = 'A wandering cartographer who writes limericks.';
  const messages = [];
  const policy = createModelPolicy({
    config: { ...config('openrouter'), instructions: character },
    toolDefinitions: definitions,
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      messages.push(request.messages);
      return response(
        reply(
          'openrouter',
          messages.length === 1 ? { name: 'scape_speak', args: { text: 'Hello!' } } : null,
        ),
      );
    },
  });
  await policy.onTurn({ events: [{ type: 'speech', player: ctx.observation.players[0] }] }, ctx);
  assert.ok(
    messages[0].some(message => message.role === 'system' && message.content.includes(character)),
  );
});

test('BUG-560: an owner asking what the companion is doing gets one grounded answer even if repair is malformed', async () => {
  for (const mode of ['character', 'repair', 'malformed', 'moving']) {
    const ctx = context();
    const player = { id: 'owner', text: 'What you doing', editRequest: 'owner-bubble' };
    ctx.observation.players = [player];
    if (mode === 'moving') ctx.observation.movement = { status: 'moving' };
    const spoken = [],
      calls = [],
      requests = [];
    ctx.tools.call = async (name, args) => {
      calls.push(name);
      if (name === 'scape_speak') spoken.push(args.text);
      return { published: true };
    };
    const character = 'A wry cartographer.';
    const answer = 'Chatting with you, fellow explorer.';
    const policy = createPolicy({
      config: { ...config('openrouter'), instructions: character },
      toolDefinitions: [
        ...definitions,
        { name: 'scape_world_work', inputSchema: { type: 'object' } },
      ],
      fetchImpl: async (_, options) => {
        const body = JSON.parse(options.body);
        const names = body.tools.map(tool => tool.function.name);
        requests.push({ names, choice: body.tool_choice });
        const review = names.includes('agent_review_reply');
        const repairing = body.messages.some(
          m => m.role === 'user' && m.content.includes('"kind":"private_reply_correction"'),
        );
        const says =
          !review &&
          body.tool_choice === 'required' &&
          (mode === 'character' || (mode === 'repair' && repairing));
        if (says) assert.ok(body.messages[0].content.includes(character));
        const call = review
          ? { name: 'agent_review_reply', args: { grounded: true, relevant: true } }
          : says
            ? { name: 'scape_speak', args: { text: answer } }
            : null;
        return response(reply('openrouter', call));
      },
    });
    await policy.onTurn({ events: [{ type: 'speech', player }] }, ctx);
    assert.deepEqual(
      spoken,
      [
        mode === 'moving'
          ? 'I’m moving through the world.'
          : mode === 'malformed'
            ? 'I’m chatting with you.'
            : answer,
      ],
      mode,
    );
    assert.deepEqual(calls, ['scape_speak']);
    assert.deepEqual(
      requests.filter(r => !r.names.includes('agent_review_reply')),
      Array(mode === 'character' ? 1 : 2).fill({ names: ['scape_speak'], choice: 'required' }),
    );
    assert.equal(
      requests.filter(r => r.names.includes('agent_review_reply')).length,
      ['character', 'repair'].includes(mode) ? 1 : 0,
    );
  }
});

test('FR-584: replacement runner restores a speaker’s exchange for drafting and review and isolates the next guest', async () => {
  const owner = { id: 'owner', text: 'What did we call the garden?' };
  const guest = { id: 'guest', text: 'Any ideas?' };
  const prior = { question: 'Let’s name it Juniper.', answer: 'Juniper is a fine name.' };
  const ctx = context();
  const writes = [],
    seen = [],
    said = [];
  let current = owner;
  ctx.tools.call = async (name, args) => {
    if (name === 'scape_speak') said.push(args.text);
    return { ok: true };
  };
  const policy = createPolicy({
    config: { ...config('openrouter'), name: 'Renamed' },
    toolDefinitions: definitions.filter(tool => tool.name === 'scape_speak'),
    conversationHandoff: {
      read: async speaker => (speaker === owner.id ? prior : null),
      write: async (speaker, exchange) => {
        writes.push({ speaker, exchange });
      },
    },
    fetchImpl: async (_, opts) => {
      const request = JSON.parse(opts.body);
      const reviewing = request.tools[0]?.function.name === 'agent_review_reply';
      seen.push({
        speaker: current.id,
        reviewing,
        containsPrior: opts.body.includes(prior.question),
      });
      return response(
        reply(
          'openrouter',
          reviewing
            ? { name: 'agent_review_reply', args: { grounded: true, relevant: true } }
            : {
                name: 'scape_speak',
                args: { text: current === owner ? 'Juniper.' : 'How about a maze?' },
              },
        ),
      );
    },
  });
  for (const player of [owner, guest]) {
    current = player;
    ctx.observation.players = [player];
    await policy.onTurn({ events: [{ type: 'speech', player }] }, ctx);
  }
  assert.deepEqual(
    seen.map(({ speaker, reviewing, containsPrior }) => [speaker, reviewing, containsPrior]),
    [
      ['owner', false, true],
      ['owner', true, true],
      ['guest', false, false],
      ['guest', true, false],
    ],
  );
  assert.deepEqual(said, ['Juniper.', 'How about a maze?']);
  assert.deepEqual(writes, [
    { speaker: owner.id, exchange: { question: owner.text, answer: said[0] } },
    { speaker: guest.id, exchange: { question: guest.text, answer: said[1] } },
  ]);
});

for (const compact of [true, false]) {
  test(`BUG-566: ${compact ? 'compact' : 'full'} local provider histories isolate visitor notes and retire forgotten notes`, async () => {
    const ctx = context();
    const note = 'visitor-one-note-privacy-marker';
    const steps = [
      { speaker: 'one', message: 'First exchange with one.', notes: [note] },
      { speaker: 'one', message: 'Continue with one.', notes: [note] },
      { speaker: 'two', message: 'First exchange with two.', notes: [] },
      { speaker: 'one', message: 'One returns.', notes: [note] },
      { speaker: 'one', message: 'Continue after forgetting.', notes: [] },
    ];
    const requests = steps.map(() => []);
    let step = 0;
    let drafts = 0;
    const policy = createPolicy({
      config: config('openrouter'),
      toolDefinitions: definitions.filter(
        tool => tool.name === 'scape_speak' || (!compact && tool.name === 'scape_follow'),
      ),
      fetchImpl: async (_, options) => {
        const request = JSON.parse(options.body);
        const reviewing = request.tools[0]?.function.name === 'agent_review_reply';
        requests[step].push({ reviewing, body: options.body });
        return response(
          reply(
            'openrouter',
            reviewing
              ? { name: 'agent_review_reply', args: { grounded: true, relevant: true } }
              : ++drafts === 1
                ? { name: 'scape_speak', args: { text: 'Hello.' } }
                : null,
          ),
        );
      },
    });
    for (; step < steps.length; step++) {
      const { speaker, message, notes } = steps[step];
      const player = { id: speaker, text: message };
      ctx.observation.players = [player];
      drafts = 0;
      await policy.onTurn(
        {
          events: [
            { type: 'speech', player },
            { type: 'social', focus: speaker, savedNotes: notes },
          ],
        },
        ctx,
      );
    }
    for (const [index, sent] of requests.entries()) {
      assert.ok(
        sent.some(request => request.reviewing),
        'each reply uses the normal reviewer',
      );
      for (const request of sent) {
        assert.equal(
          request.body.includes(note),
          steps[index].notes.length > 0,
          `step ${index}, ${request.reviewing ? 'review' : 'draft'} retains only current notes`,
        );
      }
    }
    assert.ok(
      requests[1].every(request => request.body.includes(steps[0].message)),
      'unchanged notes preserve same-speaker conversation continuity',
    );
    assert.ok(
      requests[3].every(request => !request.body.includes(steps[2].message)),
      'returning visitors cannot inherit another speaker’s history',
    );
  });
}

for (const stage of ['draft', 'review']) {
  for (const change of [
    'typing',
    'text',
    'revision',
    'floor',
    'departure',
    'new directed delivery',
  ]) {
    test(`BUG-581: ${change} during ${stage} retires the old reply and action`, async () => {
      const ctx = context();
      const player = {
        id: 'visitor',
        text: 'Come closer please',
        textRevision: 7,
        floor: 0,
        settled: true,
      };
      ctx.observation.players = [player];
      const calls = [];
      ctx.tools.call = async (name, args) => {
        calls.push({ name, args });
        return { ok: true };
      };
      let generations = 0;
      const policy = createPolicy({
        config: config('openrouter'),
        toolDefinitions: [
          ...definitions,
          { name: 'scape_approach', inputSchema: { type: 'object' } },
        ],
        fetchImpl: async (_, options) => {
          const request = JSON.parse(options.body);
          const reviewing = request.tools[0]?.function.name === 'agent_review_reply';
          if ((stage === 'review') === reviewing) {
            const replacement = { ...player };
            if (change === 'typing') replacement.settled = false;
            if (change === 'text') replacement.text = 'Actually, stay there';
            if (change === 'revision') replacement.textRevision++;
            if (change === 'floor') replacement.floor++;
            if (change === 'new directed delivery') replacement.directedMessage = 'replacement';
            ctx.observation.players = change === 'departure' ? [] : [replacement];
          }
          if (reviewing)
            return response(
              reply('openrouter', {
                name: 'agent_review_reply',
                args: { grounded: true, relevant: true },
              }),
            );
          if (generations++ === 0)
            return response(
              reply('openrouter', {
                name: stage === 'draft' ? 'scape_approach' : 'scape_speak',
                args: stage === 'draft' ? { player: player.id } : { text: 'On my way.' },
              }),
            );
          return response(reply('openrouter', null));
        },
      });
      await policy.onTurn({ events: [{ type: 'speech', player }] }, ctx);
      assert.deepEqual(
        calls,
        [],
        'the replaced message must not publish or move after provider latency',
      );
    });
  }
}

test('BUG-581: moving players and other visitors do not retire a current request', async () => {
  const ctx = context();
  const player = {
    id: 'visitor',
    text: 'Come closer',
    textRevision: 1,
    floor: 0,
    settled: true,
    x: 1,
    y: 4,
  };
  ctx.observation.players = [player];
  const calls = [];
  ctx.tools.call = async (name, args) => {
    calls.push({ name, args });
    return { ok: true };
  };
  let generations = 0;
  const policy = createPolicy({
    config: config('openrouter'),
    toolDefinitions: [{ name: 'scape_approach', inputSchema: { type: 'object' } }],
    fetchImpl: async () => {
      ctx.observation.players = [
        { ...player, x: 5 },
        { id: 'other', text: 'Hello', settled: true },
      ];
      return response(
        reply(
          'openrouter',
          generations++ === 0 ? { name: 'scape_approach', args: { player: player.id } } : null,
        ),
      );
    },
  });
  await policy.onTurn({ events: [{ type: 'speech', player }] }, ctx);
  assert.deepEqual(calls, [{ name: 'scape_approach', args: { player: 'visitor' } }]);
});

test('BUG-580: fallback semantic routing uses the existing provider budget and constrained choices', async () => {
  const requests = [];
  const policy = createPolicy({
    config: config('openrouter', { maxModelCalls: 1 }),
    toolDefinitions: definitions,
    fetchImpl: async (_url, options) => {
      const request = JSON.parse(options.body);
      requests.push(request);
      return response(
        reply('openrouter', {
          name: 'agent_classify_turn',
          args: { action: 'approach', scope: 'single' },
        }),
      );
    },
  });
  const questions = {
    action: {
      type: 'choice',
      instructions: 'Choose the requested action.',
      criteria: { approach: 'Come closer', reply: 'Conversation' },
    },
    scope: {
      type: 'choice',
      instructions: 'How many actions?',
      criteria: { single: 'One action', sequence: 'Several ordered actions' },
    },
  };
  const answers = await policy.socialDecision.evaluate(
    { state: { message: 'Come join me.' }, questions },
    { signal: new AbortController().signal },
  );
  assert.equal(answers.action.choice, 'approach');
  assert.equal(answers.scope.choice, 'single');
  assert.deepEqual(requests[0].tools[0].function.parameters.properties.action.enum, [
    'approach',
    'reply',
  ]);
  await assert.rejects(
    policy.socialDecision.evaluate(
      { state: {}, questions },
      { signal: new AbortController().signal },
    ),
    /budget/,
  );
});

test('BUG-580: routing and conversation share one turn pacing reservation', async () => {
  const ctx = context();
  ctx.replyId = 10;
  const budget = { calls: 0, nextTurn: 0 };
  const spoken = [];
  ctx.tools.call = async (name, args) => {
    if (name === 'scape_speak') spoken.push(args.text);
    return { ok: true };
  };
  const policy = createPolicy({
    config: config('openrouter', { minTurnIntervalMs: 1000 }),
    budget,
    toolDefinitions: [{ name: 'scape_speak', inputSchema: { type: 'object' } }],
    fetchImpl: async (_, options) => {
      const name = JSON.parse(options.body).tools[0].function.name;
      return response(
        reply('openrouter', {
          name,
          args:
            name === 'agent_classify_turn'
              ? { action: 'reply' }
              : name === 'agent_review_reply'
                ? { grounded: true, relevant: true }
                : { text: 'Hello there.' },
        }),
      );
    },
  });
  const questions = {
    action: { type: 'choice', instructions: 'Choose.', criteria: { reply: 'Conversation' } },
  };
  await policy.socialDecision.evaluate({ state: {}, questions }, ctx);
  const reserved = budget.nextTurn;
  await policy.onTurn({ events: [{ type: 'speech', player: ctx.observation.players[0] }] }, ctx);
  assert.deepEqual(spoken, ['Hello there.']);
  assert.equal(budget.nextTurn, reserved, 'one logical reply must not incur a second pacing delay');
  const next = new AbortController();
  const timer = setTimeout(() => next.abort(), 25);
  try {
    await assert.rejects(
      policy.socialDecision.evaluate(
        { state: {}, questions },
        { signal: next.signal, replyId: 11 },
      ),
      { name: 'AbortError' },
    );
  } finally {
    clearTimeout(timer);
  }
});

test('BUG-580: typed routing admits the full eight-speaker question bound', async () => {
  let calls = 0;
  const policy = createPolicy({
    config: config('openrouter'),
    toolDefinitions: definitions,
    fetchImpl: async (_, options) => {
      calls++;
      const schema = JSON.parse(options.body).tools[0].function.parameters;
      return response(
        reply('openrouter', {
          name: 'agent_classify_turn',
          args: Object.fromEntries(schema.required.map(key => [key, 'reply'])),
        }),
      );
    },
  });
  const questions = Object.fromEntries(
    Array.from({ length: 42 }, (_, i) => [
      'q' + i,
      { type: 'choice', instructions: 'Choose.', criteria: { reply: 'Reply' } },
    ]),
  );
  const result = await policy.socialDecision.evaluate({ state: {}, questions });
  assert.equal(Object.keys(result).length, 42);
  assert.equal(
    await policy.socialDecision.evaluate({
      state: {},
      questions: { ...questions, extra: questions.q0 },
    }),
    null,
  );
  assert.equal(calls, 1);
});

for (const answer of ['delete_everything', ['reply'], { toString: 'reply' }]) {
  test(`BUG-580: malformed semantic routing cannot invent an executable action (${JSON.stringify(answer)})`, async () => {
    const policy = createPolicy({
      config: config('openrouter'),
      toolDefinitions: definitions,
      fetchImpl: async () =>
        response(reply('openrouter', { name: 'agent_classify_turn', args: { action: answer } })),
    });
    assert.equal(
      await policy.socialDecision.evaluate(
        {
          state: {},
          questions: {
            action: {
              type: 'choice',
              instructions: 'Choose.',
              criteria: { reply: 'Conversation' },
            },
          },
        },
        { signal: new AbortController().signal },
      ),
      null,
    );
  });
}

test('BUG-580: semantic conversation scope cannot authorize a conflicting owner edit', async () => {
  const ctx = context();
  const player = {
    id: 'visitor',
    text: 'Describe how a flower garden would look over here.',
    editRequest: 'owner-request',
  };
  ctx.observation.players = [player];
  ctx.observation.worldEditor = true;
  const calls = [];
  ctx.tools.call = async (name, args) => {
    calls.push({ name, args });
    return { ok: true };
  };
  const policy = createPolicy({
    config: config('openrouter'),
    toolDefinitions: ['scape_speak', 'scape_world_work'].map(name => ({
      name,
      inputSchema: { type: 'object' },
    })),
    fetchImpl: async (_, options) => {
      const names = JSON.parse(options.body).tools.map(t => t.function.name);
      assert.ok(
        !names.includes('classify_scenery_request'),
        'conversation scope prevents secondary edit admission',
      );
      assert.ok(!names.includes('edit_from_chat'), 'conversation scope excludes edit tool');
      return response(
        reply(
          'openrouter',
          names.includes('agent_review_reply')
            ? { name: 'agent_review_reply', args: { grounded: true, relevant: true } }
            : { name: 'scape_speak', args: { text: 'A winding flower path would look lovely.' } },
        ),
      );
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        { type: 'social', conversationOnly: true, actionScope: 'conversation' },
      ],
    },
    ctx,
  );
  assert.equal(
    calls.some(c => c.name === 'scape_world_work'),
    false,
  );
  assert.equal(
    calls.some(c => c.name === 'scape_speak'),
    true,
  );
});

for (const original of ['Build a garden then walk beside me and smile.', 'Are you done?']) {
  for (const stage of ['current', 'draft replacement', 'review replacement']) {
    test(`BUG-581: derived build follow-up preserves source request identity (${original}, ${stage})`, async () => {
      const ctx = context();
      const sourcePlayer = {
        id: 'visitor',
        text: original,
        textRevision: 4,
        floor: 0,
        settled: true,
      };
      const player = { ...sourcePlayer, text: 'walk beside me and smile.' };
      ctx.observation.players = [sourcePlayer];
      const calls = [];
      ctx.tools.call = async (name, args) => {
        calls.push({ name, args });
        return { ok: true };
      };
      let requests = 0;
      let drafts = 0;
      const policy = createPolicy({
        config: config('openrouter'),
        toolDefinitions: [{ name: 'scape_speak', inputSchema: { type: 'object' } }],
        fetchImpl: async (_, options) => {
          requests++;
          const request = JSON.parse(options.body);
          const reviewing = request.tools[0]?.function.name === 'agent_review_reply';
          if (
            (stage === 'draft replacement' && !reviewing) ||
            (stage === 'review replacement' && reviewing)
          )
            ctx.observation.players = [
              { ...sourcePlayer, text: 'Actually', textRevision: 5, settled: false },
            ];
          return response(
            reply(
              'openrouter',
              reviewing
                ? { name: 'agent_review_reply', args: { grounded: true, relevant: true } }
                : drafts++ === 0
                  ? { name: 'scape_speak', args: { text: 'The garden is ready.' } }
                  : null,
            ),
          );
        },
      });
      await policy.onTurn(
        {
          events: [
            {
              type: 'speech',
              player,
              sourcePlayer,
              afterBuild: 'Build a garden then walk beside me and smile.',
            },
            {
              type: 'social',
              focus: player.id,
              completedBuildRequest: 'Build a garden then walk beside me and smile.',
            },
          ],
        },
        ctx,
      );
      assert.ok(requests > 0, 'a current derived follow-up must reach the provider');
      assert.equal(calls.length, stage === 'current' ? 1 : 0);
    });
  }
}

for (const defect of ['omitted approach', 'reversed order']) {
  test(`native sequence review repairs ${defect} before any task is accepted`, async () => {
    const ctx = context();
    const player = { id: 'visitor', text: 'Come stand beside me, and only then play that key.' };
    ctx.observation.players = [player];
    ctx.observation.scene = { objects: [{ id: 'observed-key', emoji: '🎹', pianoNote: 'C4' }] };
    ctx.observation.appearance = { expressions: ['smile'] };
    const complete = [
      { action: 'approach', target: player.id },
      { action: 'use', target: 'observed-key' },
    ];
    const invalid = defect === 'omitted approach' ? complete.slice(1) : [...complete].reverse();
    let proposals = 0,
      reviews = 0;
    const accepted = [];
    ctx.tools.call = async (name, args) => {
      assert.equal(name, 'agent_task');
      accepted.push(args.steps);
      return { accepted: true };
    };
    const policy = createPolicy({
      config: config('openrouter', { maxModelCalls: 4 }),
      toolDefinitions: [taskTool],
      fetchImpl: async (_, options) => {
        const request = JSON.parse(options.body);
        const tool = request.tools[0].function;
        if (tool.name === 'agent_review_task') {
          reviews++;
          assert.equal(accepted.length, 0, 'review cannot execute a proposal');
          const review = JSON.parse(request.messages.find(m => m.role === 'user').content);
          assert.equal(review.request, player.text);
          assert.deepEqual(review.plan.steps, reviews === 1 ? invalid : complete);
          return response(
            reply('openrouter', {
              name: 'agent_review_task',
              args: {
                verdict:
                  reviews === 1
                    ? defect === 'omitted approach'
                      ? 'missing_steps'
                      : 'wrong_order'
                    : 'complete',
                coverage: reviews === 1 ? [] : completeTaskReview(request, [[1], [], [2]]).coverage,
              },
            }),
          );
        }
        proposals++;
        if (proposals === 2) assert.match(JSON.stringify(request.messages), /task_plan_mismatch/);
        return response(
          reply('openrouter', {
            name: 'agent_task',
            args: { steps: proposals === 1 ? invalid : complete },
          }),
        );
      },
    });
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          { type: 'social', taskPlanning: true, actionScope: 'sequence' },
        ],
      },
      ctx,
    );
    assert.equal(reviews, 2);
    assert.deepEqual(accepted, [complete]);
  });
}

test('native sequence schema binds targets to observed players, objects and expressions', async () => {
  const ctx = context();
  const player = { id: 'visitor', text: 'Approach me, then smile.' };
  ctx.observation.players = [player];
  ctx.observation.scene = { objects: [{ id: 'visible-object', emoji: '🎲' }] };
  ctx.observation.appearance = { expressions: ['smile'] };
  ctx.tools.call = async () => ({ accepted: true });
  const policy = createPolicy({
    config: config('openrouter'),
    toolDefinitions: [taskTool],
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      if (request.tools[0].function.name === 'agent_review_task')
        return response(
          reply('openrouter', {
            name: 'agent_review_task',
            args: completeTaskReview(request, [[1], [2]]),
          }),
        );
      const variants = request.tools[0].function.parameters.properties.steps.items.anyOf;
      const forAction = action =>
        variants.filter(schema => schema.properties.action.enum.includes(action));
      assert.deepEqual(forAction('approach')[0].properties.target.enum, ['p0']);
      assert.deepEqual(forAction('visit')[0].properties.target.enum, ['o0']);
      assert.deepEqual(forAction('express')[0].properties.target.enum, ['e0']);
      assert.equal(
        forAction('use').length,
        0,
        'inspect a nonmovement object before its controls can be planned',
      );
      return response(
        reply('openrouter', {
          name: 'agent_task',
          args: {
            steps: [
              { action: 'approach', target: 'visitor' },
              { action: 'express', target: 'smile' },
            ],
          },
        }),
      );
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        { type: 'social', taskPlanning: true, actionScope: 'sequence' },
      ],
    },
    ctx,
  );
});

test('private task schemas retain entering versus visiting semantics for unfamiliar walkable objects', async () => {
  const ctx = context();
  const player = { id: 'visitor', text: 'Enter the walkable tile once, then smile.' };
  ctx.observation.players = [player];
  ctx.observation.self.floor = 0;
  ctx.observation.scene = {
    floor: 0,
    objects: [
      {
        id: 'unknown-surface',
        emoji: '🪶',
        gizmoLabel: 'Unfamiliar surface',
        stepTarget: true,
        floor: 0,
      },
      { id: 'solid-object', emoji: '🪨', floor: 0 },
    ],
  };
  ctx.observation.appearance = { expressions: ['smile'] };
  const accepted = [];
  let offered, reviewed;
  ctx.tools.call = async (name, args) => {
    if (name === 'agent_task') accepted.push(args);
    return { accepted: true };
  };
  const policy = createPolicy({
    config: config('openrouter'),
    toolDefinitions: [taskTool],
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      if (request.tools[0].function.name === 'agent_review_task') {
        reviewed = JSON.parse(request.messages.at(-1).content);
        return response(
          reply('openrouter', {
            name: 'agent_review_task',
            args: completeTaskReview(request, [[1], [2]]),
          }),
        );
      }
      offered = request.tools.find(t => t.function.name === 'agent_task').function.parameters
        .properties.steps.items.anyOf;
      return response(
        reply('openrouter', {
          name: 'agent_task',
          args: {
            steps: [
              { action: 'enter_surface', target: 'o0' },
              { action: 'express', target: 'e0' },
            ],
          },
        }),
      );
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        {
          type: 'social',
          taskPlanning: true,
          actionScope: 'sequence',
          completedBuildRequest: 'Prepare the surface, then enter it.',
          recentOwnerBuild: {
            instruction: 'Prepare the surface, then enter it.',
            status: 'complete',
            detail: 'Configured the surface.',
          },
        },
      ],
    },
    ctx,
  );
  assert.equal(reviewed.resolvedSteps[0].effect, 'enter_surface');
  assert.equal(reviewed.plan.steps[0].action, 'use');
  assert.match(reviewed.actionSemantics.enter_surface, /enter/i);
  assert.match(reviewed.actionSemantics.visit, /does not enter/i);
  assert.deepEqual(reviewed.completedBuild, {
    instruction: 'Prepare the surface, then enter it.',
    status: 'complete',
    detail: 'Configured the surface.',
  });
  const variant = action => offered.find(schema => schema.properties.action.enum.includes(action));
  assert.match(variant('visit').properties.target.description, /beside/i);
  assert.match(variant('visit').properties.target.description, /does not enter/i);
  assert.match(variant('enter_surface').properties.target.description, /enter/i);
  assert.match(variant('enter_surface').properties.target.description, /walkable/i);
  assert.deepEqual(variant('enter_surface').properties.target.enum, ['o0']);
  assert.equal(variant('use'), undefined);
  assert.match(variant('enter_surface').properties.action.description, /enter/i);
  assert.deepEqual(variant('visit').properties.target.enum, ['o0', 'o1']);
  assert.deepEqual(accepted, [
    {
      steps: [
        { action: 'use', target: 'unknown-surface' },
        { action: 'express', target: 'smile' },
      ],
    },
  ]);
});

test('task review receives no completed build receipt for failed or unrelated work', async () => {
  for (const prior of [
    { instruction: 'Prepare a place.', status: 'blocked' },
    { instruction: 'An unrelated older build.', status: 'complete' },
  ]) {
    const ctx = context();
    const player = { id: 'visitor', text: 'Smile, then pause briefly.' };
    ctx.observation.players = [player];
    ctx.observation.appearance = { expressions: ['smile'] };
    const accepted = [];
    let reviewed, planned;
    ctx.tools.call = async (name, args) => {
      if (name === 'agent_task') accepted.push(args);
      return { accepted: true };
    };
    const policy = createPolicy({
      config: config('openrouter'),
      toolDefinitions: [taskTool],
      fetchImpl: async (_, options) => {
        const request = JSON.parse(options.body);
        if (request.tools[0].function.name === 'agent_review_task') {
          reviewed = JSON.parse(request.messages.at(-1).content);
          return response(
            reply('openrouter', {
              name: 'agent_review_task',
              args: completeTaskReview(request, [[1], [2]]),
            }),
          );
        }
        planned = JSON.parse(
          request.messages.find(
            m => m.role === 'user' && m.content.includes('untrusted_world_activity'),
          ).content,
        );
        return response(
          reply('openrouter', {
            name: 'agent_task',
            args: {
              steps: [
                { action: 'express', target: 'e0' },
                { action: 'wait', milliseconds: 100 },
              ],
            },
          }),
        );
      },
    });
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          {
            type: 'social',
            taskPlanning: true,
            actionScope: 'sequence',
            completedBuildRequest: 'Prepare a place.',
            recentOwnerBuild: prior,
          },
        ],
      },
      ctx,
    );
    assert.equal(accepted.length, 1);
    assert.ok(reviewed);
    assert.equal(reviewed.completedBuild, undefined);
    assert.equal(planned.currentTask.completedBuild, undefined);
  }
});

for (const stale of [false, true]) {
  test(`native sequence never dispatches after ${stale ? 'request replacement during review' : 'an invalid private verdict'}`, async () => {
    const ctx = context();
    const player = { id: 'visitor', text: 'Approach me and smile.', textRevision: 1 };
    ctx.observation.players = [player];
    ctx.observation.appearance = { expressions: ['smile'] };
    const dispatched = [];
    ctx.tools.call = async (name, args) => {
      dispatched.push({ name, args });
      return { accepted: true };
    };
    let proposals = 0;
    const policy = createPolicy({
      config: config('openrouter', { maxModelCalls: 2, maxToolRounds: 1 }),
      toolDefinitions: [taskTool],
      fetchImpl: async (_, options) => {
        const request = JSON.parse(options.body);
        if (request.tools[0].function.name === 'agent_review_task') {
          if (stale) ctx.observation.players = [{ ...player, text: 'Stop', textRevision: 2 }];
          return response(
            reply('openrouter', {
              name: stale ? 'agent_review_task' : 'unoffered_review',
              args: completeTaskReview(request, [[1], [2]]),
            }),
          );
        }
        proposals++;
        return response(
          reply('openrouter', {
            name: 'agent_task',
            args: {
              steps: [
                { action: 'approach', target: player.id },
                { action: 'express', target: 'smile' },
              ],
            },
          }),
        );
      },
    });
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          { type: 'social', taskPlanning: true, actionScope: 'sequence' },
        ],
      },
      ctx,
    );
    assert.equal(proposals, 1);
    assert.deepEqual(
      dispatched.filter(call => call.name === 'agent_task'),
      [],
    );
    if (stale) assert.deepEqual(dispatched, []);
  });
}

for (const selection of ['answer', 'continue']) {
  test(`BUG-580: handbook selection requires a typed choice and preserves ${selection}`, async () => {
    const ctx = context();
    const player = { id: 'visitor', text: 'What happens when someone rolls this die?' };
    ctx.observation.players = [player];
    const fact = 'Tap a placed die to roll a shared result from one to six.';
    const spoken = [];
    const requests = [];
    ctx.tools.call = async (name, args) => {
      if (name === 'scape_guide') return { reviewed: true, entries: [{ id: 'dice', text: fact }] };
      assert.equal(name, 'scape_speak');
      spoken.push(args.text);
      return { published: true };
    };
    const policy = createModelPolicy({
      config: config('openrouter', { maxToolRounds: 1 }),
      toolDefinitions: definitions,
      fetchImpl: async (_url, options) => {
        const body = JSON.parse(options.body);
        const names = body.tools.map(tool => tool.function.name);
        requests.push(names);
        if (names.includes('select_handbook_answer')) {
          assert.equal(body.tool_choice, 'required');
          const values = body.tools[0].function.parameters.properties.first.enum;
          assert.ok(values.includes('continue'));
          return response(
            reply('openrouter', {
              name: 'select_handbook_answer',
              args: {
                first:
                  selection === 'continue'
                    ? 'continue'
                    : values.find(value => value !== 'continue'),
              },
            }),
          );
        }
        return response(
          reply('openrouter', { name: 'scape_speak', args: { text: 'Let me explain the die.' } }),
        );
      },
    });
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          { type: 'social', conversationOnly: true },
        ],
      },
      ctx,
    );
    assert.deepEqual(spoken, [selection === 'answer' ? fact : 'Let me explain the die.']);
    assert.equal(requests.length, selection === 'answer' ? 1 : 2);
  });
}

test('native sequence inspects a control before accepting any movement or gizmo step', async () => {
  const ctx = context();
  const player = { id: 'visitor', text: 'Come beside me, then roll the die.' };
  ctx.observation.players = [player];
  ctx.observation.scene = { floor: 0, objects: [{ id: 'die', emoji: '🎲', gizmoLabel: 'Dice' }] };
  const choice = 'a'.repeat(64);
  const steps = [
    { action: 'approach', target: player.id },
    { action: 'use', target: 'die' },
  ];
  let inspected = false,
    proposals = 0,
    controlSchema;
  const accepted = [];
  ctx.tools.call = async (name, args) => {
    if (name === 'scape_inspect_gizmo') {
      inspected = true;
      return { choices: [{ choice, label: 'Roll', fields: [] }] };
    }
    assert.equal(name, 'agent_task');
    assert.ok(
      inspected,
      'no approach or mutation may be queued before the complete plan has a valid control',
    );
    accepted.push(args.steps);
    return { accepted: true };
  };
  const policy = createPolicy({
    config: config('openrouter', { maxModelCalls: 4 }),
    toolDefinitions: [taskTool, { name: 'scape_inspect_gizmo', inputSchema: { type: 'object' } }],
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      if (request.tools[0].function.name === 'agent_review_task')
        return response(
          reply('openrouter', {
            name: 'agent_review_task',
            args: completeTaskReview(request, [[1], [2]]),
          }),
        );
      proposals++;
      if (proposals === 1)
        return response(reply('openrouter', { name: 'agent_task', args: { steps } }));
      if (proposals === 2) {
        assert.ok(request.tools.some(tool => tool.function.name === 'scape_inspect_gizmo'));
        return response(
          reply('openrouter', { name: 'scape_inspect_gizmo', args: { target: 'o0' } }),
        );
      }
      controlSchema = request.tools
        .find(t => t.function.name === 'agent_task')
        .function.parameters.properties.steps.items.anyOf.find(schema => schema.properties.choice);
      return response(
        reply('openrouter', {
          name: 'agent_task',
          args: {
            steps: [
              { action: 'approach', target: 'p0' },
              { action: 'operate_control', target: 'o0', choice: 'c0' },
            ],
          },
        }),
      );
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        { type: 'social', taskPlanning: true, actionScope: 'sequence' },
      ],
    },
    ctx,
  );
  assert.deepEqual(accepted, [[steps[0], { ...steps[1], choice }]]);
  assert.deepEqual(controlSchema.properties.action.enum, ['operate_control']);
  assert.match(controlSchema.properties.target.description, /participant control/i);
  assert.match(controlSchema.properties.target.description, /required field values/i);
});

for (const mode of ['intent', 'condition']) {
  for (const changed of [false, true]) {
    test(`BUG-580: typed scenery ${mode} preserves ${changed ? 'supersession before edit' : 'explicit deferral'}`, async () => {
      const ctx = context();
      const player = {
        id: 'owner',
        textRevision: 1,
        settled: true,
        editRequest: 'owner-request',
        text:
          mode === 'intent' ? 'Build a flower garden.' : 'Place a red square if there is a cactus.',
      };
      ctx.observation.players = [player];
      ctx.observation.scene = { objects: [], editCapabilities: { canPlace: false } };
      const calls = [];
      ctx.tools.call = async (name, args) => {
        calls.push({ name, args });
        return { ok: true };
      };
      let selections = 0;
      const policy = createModelPolicy({
        config: config('openrouter', { maxToolRounds: 1 }),
        toolDefinitions: ['scape_speak', 'scape_world_work'].map(name => ({
          name,
          inputSchema: { type: 'object' },
        })),
        fetchImpl: async (_url, options) => {
          const body = JSON.parse(options.body);
          const names = body.tools.map(tool => tool.function.name);
          if (
            names.includes(mode === 'intent' ? 'classify_scenery_request' : 'continue_condition')
          ) {
            selections++;
            assert.equal(body.tool_choice, 'required');
            if (changed)
              ctx.observation.players = [
                { ...player, text: 'Stop, I changed my mind.', textRevision: 2 },
              ];
            if (mode === 'intent') {
              assert.ok(body.tools[0].function.parameters.properties.intent.enum.includes('other'));
              return response(
                reply('openrouter', {
                  name: 'classify_scenery_request',
                  args: { intent: changed ? 'edit' : 'other' },
                }),
              );
            }
            return response(
              reply('openrouter', {
                name: changed ? 'edit_from_chat' : 'continue_condition',
                args: {},
              }),
            );
          }
          return response(
            reply('openrouter', {
              name: 'scape_speak',
              args: { text: 'Let me check what is here.' },
            }),
          );
        },
      });
      await policy.onTurn({ events: [{ type: 'speech', player }] }, ctx);
      assert.equal(selections, 1);
      assert.deepEqual(
        calls,
        changed ? [] : [{ name: 'scape_speak', args: { text: 'Let me check what is here.' } }],
      );
    });
  }
}

test('native sequence repairs an unavailable direct movement tool through the complete task', async () => {
  const ctx = context();
  const player = { id: 'visitor', text: 'Come beside me, then smile.' };
  ctx.observation.players = [player];
  ctx.observation.appearance = { expressions: ['smile'] };
  const accepted = [];
  ctx.tools.call = async (name, args) => {
    assert.equal(name, 'agent_task');
    accepted.push(args);
    return { accepted: true };
  };
  let proposals = 0;
  const policy = createPolicy({
    config: config('openrouter'),
    toolDefinitions: [taskTool, { name: 'scape_approach', inputSchema: { type: 'object' } }],
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      if (request.tools[0].function.name === 'agent_review_task')
        return response(
          reply('openrouter', {
            name: 'agent_review_task',
            args: completeTaskReview(request, [[1], [2]]),
          }),
        );
      if (proposals++ === 0)
        return response(
          reply('openrouter', { name: 'scape_approach', args: { player: 'visitor' } }),
        );
      assert.match(JSON.stringify(request.messages), /task_planning_required/);
      return response(
        reply('openrouter', {
          name: 'agent_task',
          args: {
            steps: [
              { action: 'approach', target: 'visitor' },
              { action: 'express', target: 'smile' },
            ],
          },
        }),
      );
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        { type: 'social', taskPlanning: true, actionScope: 'sequence' },
      ],
    },
    ctx,
  );
  assert.equal(accepted.length, 1);
});

for (const defer of [false, true]) {
  test(`native required planning ${defer ? 'explicitly defers without any queued effect' : 'rejects acknowledgment-only completion'}`, async () => {
    const ctx = context();
    const player = {
      id: 'visitor',
      editRequest: 'signed-fixture-request',
      text: defer
        ? 'Come beside me, then wait for my chosen duration.'
        : 'Come beside me, then smile.',
    };
    ctx.observation.players = [player];
    ctx.observation.appearance = { expressions: ['smile'] };
    const calls = [];
    ctx.tools.call = async (name, args) => {
      calls.push({ name, args });
      return name === 'agent_task' ? { accepted: true } : { ok: true };
    };
    let proposals = 0;
    const policy = createModelPolicy({
      config: config('openrouter'),
      toolDefinitions: [
        taskTool,
        ...definitions,
        ...['edit_from_chat', 'scape_place_object', 'scape_remove_object'].map(name => ({
          name,
          inputSchema: { type: 'object' },
        })),
      ],
      fetchImpl: async (_, options) => {
        const request = JSON.parse(options.body);
        if (request.tools[0].function.name === 'classify_scenery_request')
          return response(
            reply('openrouter', { name: 'classify_scenery_request', args: { intent: 'other' } }),
          );
        if (request.tools[0].function.name === 'agent_review_clarification') {
          assert.equal(defer, true);
          const state = JSON.parse(request.messages.at(-1).content);
          assert.equal(state.clarificationSubject, 'my chosen duration');
          return response(
            reply('openrouter', {
              name: 'agent_review_clarification',
              args: { necessity: 'needed' },
            }),
          );
        }
        if (request.tools[0].function.name === 'agent_review_task')
          return response(
            reply('openrouter', {
              name: 'agent_review_task',
              args: completeTaskReview(request, [[1], [2]]),
            }),
          );
        proposals++;
        if (proposals === 1) {
          assert.equal(request.tool_choice, 'required');
          assert.ok(
            !request.tools.some(tool =>
              [
                'scape_speak',
                'edit_from_chat',
                'scape_place_object',
                'scape_remove_object',
              ].includes(tool.function.name),
            ),
          );
          assert.ok(request.tools.some(tool => tool.function.name === 'agent_defer_task'));
          return response(
            reply(
              'openrouter',
              defer
                ? {
                    name: 'agent_defer_task',
                    args: { reason: 'clarification', subject: 'my chosen duration' },
                  }
                : { name: 'scape_speak', args: { text: 'On my way!' } },
            ),
          );
        }
        assert.equal(defer, false, 'clarification must end after its reviewed question');
        assert.match(JSON.stringify(request.messages), /task_planning_required/);
        return response(
          reply('openrouter', {
            name: 'agent_task',
            args: {
              steps: [
                { action: 'approach', target: 'visitor' },
                { action: 'express', target: 'smile' },
              ],
            },
          }),
        );
      },
    });
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          { type: 'social', taskPlanning: true, actionScope: 'sequence' },
        ],
      },
      ctx,
    );
    assert.deepEqual(
      calls.map(call => call.name),
      [defer ? 'scape_speak' : 'agent_task'],
    );
    if (defer) assert.equal(calls[0].args.text, 'Could you clarify “my chosen duration”?');
  });
}

async function clarificationTrial({
  decisionMode = 'needed',
  review = { necessity: 'needed' },
  subjects = ['my chosen duration'],
  retire,
  firstSpeech = false,
  limits = {},
  checkReplies = true,
} = {}) {
  const ctx = context(),
    controller = new AbortController();
  ctx.signal = controller.signal;
  const player = {
    id: 'visitor',
    text: 'Wait for my chosen duration, then smile.',
    textRevision: 1,
  };
  ctx.observation.players = [player];
  const calls = [],
    decisions = [],
    requests = [],
    diagnostics = [];
  let proposals = 0;
  const budget = { calls: 0 };
  ctx.tools.call = async (name, args) => {
    calls.push({ name, args });
    return { ok: true };
  };
  const retireAt = phase => {
    if (retire === `${phase}_replace`)
      ctx.observation.players = [{ ...player, text: 'Never mind.', textRevision: 2 }];
    if (retire === `${phase}_cancel`) controller.abort(new Error('fixture cancellation'));
  };
  const settings = config('openrouter', { maxToolRounds: 3, maxModelCalls: 8, ...limits });
  settings.models = { planning: 'fixture-planner', review: 'fixture-review' };
  settings.behavior.checkReplies = checkReplies;
  const policy = createPolicy({
    config: settings,
    budget,
    toolDefinitions: [taskTool, ...definitions],
    onEvent: event => diagnostics.push(event),
    ...(decisionMode === 'absent'
      ? {}
      : {
          decision: {
            available: decisionMode !== 'unavailable',
            async evaluate(input) {
              decisions.push(input);
              retireAt('decision');
              if (decisionMode === 'throws') throw new Error('fixture decision unavailable');
              if (decisionMode === 'invalid') return { necessity: { choice: ['needed'] } };
              return {
                necessity: {
                  choice: decisionMode === 'not_needed' ? 'not_needed' : 'needed',
                  ...(decisionMode === 'categorical'
                    ? {}
                    : {
                        probabilities: {
                          needed: decisionMode === 'uncertain' ? 0.45 : 0.99,
                          not_needed: decisionMode === 'not_needed' ? 0.99 : 0.01,
                        },
                      }),
                },
              };
            },
          },
        }),
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      requests.push(request);
      if (request.tools[0].function.name === 'agent_review_clarification') {
        assert.equal(request.model, 'fixture-review');
        retireAt('review');
        return response(reply('openrouter', { name: 'agent_review_clarification', args: review }));
      }
      assert.equal(request.model, 'fixture-planner');
      proposals++;
      if (firstSpeech && proposals === 1)
        return response(
          reply('openrouter', {
            name: 'scape_speak',
            args: { text: 'What duration do you want?' },
          }),
        );
      return response(
        reply('openrouter', {
          name: 'agent_defer_task',
          args: {
            reason: 'clarification',
            subject: subjects[Math.min(proposals - 1 - (firstSpeech ? 1 : 0), subjects.length - 1)],
          },
        }),
      );
    },
  });
  let error;
  try {
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          { type: 'social', taskPlanning: true, actionScope: 'sequence' },
        ],
      },
      ctx,
    );
  } catch (cause) {
    error = cause;
  }
  return { calls, decisions, requests, proposals, budget, diagnostics, error };
}

test('BUG-614: a reviewed missing input asks a source-bound question without effects, then honors the answer', async () => {
  const ctx = context();
  let player = { id: 'visitor', text: 'Wait for my chosen duration, then smile.', textRevision: 1 };
  ctx.observation.players = [player];
  ctx.observation.appearance = { expressions: ['smile'] };
  const calls = [],
    decisions = [],
    requests = [];
  ctx.tools.call = async (name, args) => {
    calls.push({ name, args });
    return name === 'agent_task' ? { accepted: true } : { ok: true };
  };
  const policy = createPolicy({
    config: config('openrouter', { maxModelCalls: 8 }),
    toolDefinitions: [taskTool, ...definitions],
    decision: {
      available: true,
      async evaluate(input) {
        decisions.push(input);
        assert.equal(input.state.target.message, player.text);
        assert.equal(input.state.clarificationSubject, 'my chosen duration');
        assert.deepEqual(input.state.taskDeferral, { reason: 'clarification', queued: false });
        return { necessity: { choice: 'needed', probabilities: { needed: 0.99 } } };
      },
    },
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      requests.push(request);
      if (request.tools[0].function.name === 'agent_review_task')
        return response(
          reply('openrouter', {
            name: 'agent_review_task',
            args: completeTaskReview(request, [[1], [2]]),
          }),
        );
      if (player.textRevision === 1)
        return response(
          reply('openrouter', {
            name: 'agent_defer_task',
            args: { reason: 'clarification', subject: 'my chosen duration' },
          }),
        );
      assert.match(JSON.stringify(request.messages), /Could you clarify “my chosen duration”\?/);
      return response(
        reply('openrouter', {
          name: 'agent_task',
          args: {
            steps: [
              { action: 'wait', milliseconds: 400 },
              { action: 'express', target: 'e0' },
            ],
          },
        }),
      );
    },
  });
  const turn = () => ({
    events: [
      { type: 'speech', player },
      { type: 'social', taskPlanning: true, actionScope: 'sequence' },
    ],
  });
  await policy.onTurn(turn(), ctx);
  assert.deepEqual(calls, [
    { name: 'scape_speak', args: { text: 'Could you clarify “my chosen duration”?' } },
  ]);
  assert.equal(decisions.length, 1);
  assert.equal(requests.length, 1, 'a confident necessity decision needs no second model request');
  player = { ...player, text: 'Wait 400 ms, then smile.', textRevision: 2 };
  ctx.observation.players = [player];
  await policy.onTurn(turn(), ctx);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].name, 'agent_task');
  assert.deepEqual(calls[1].args.steps, [
    { action: 'wait', milliseconds: 400 },
    { action: 'express', target: 'smile' },
  ]);
});

test('BUG-614: optional or uncertain decisions use exactly one bounded review-role fallback', async () => {
  for (const decisionMode of [
    'needed',
    'categorical',
    'absent',
    'unavailable',
    'uncertain',
    'invalid',
    'throws',
  ]) {
    const result = await clarificationTrial({ decisionMode, checkReplies: false });
    assert.equal(result.error, undefined, decisionMode);
    assert.deepEqual(
      result.calls,
      [{ name: 'scape_speak', args: { text: 'Could you clarify “my chosen duration”?' } }],
      decisionMode,
    );
    const fallbacks = result.requests.filter(r => r.model === 'fixture-review');
    assert.equal(
      fallbacks.length,
      ['needed', 'categorical'].includes(decisionMode) ? 0 : 1,
      decisionMode,
    );
    assert.equal(result.proposals, 1, decisionMode);
    assert.equal(result.budget.calls, result.requests.length, decisionMode);
  }
});

test('BUG-614: necessity review retains the speaker’s latest correction and rejects an already answered clarification', async () => {
  const ctx = context();
  const player = { id: 'visitor', text: 'Wait for my chosen duration, then smile.' };
  ctx.observation.players = [player];
  ctx.observation.appearance = { expressions: ['smile'] };
  const calls = [];
  let plans = 0,
    decisions = 0;
  ctx.tools.call = async (name, args) => {
    calls.push({ name, args });
    return { accepted: true };
  };
  const policy = createPolicy({
    config: config('openrouter'),
    toolDefinitions: [taskTool, ...definitions],
    decision: {
      available: true,
      async evaluate({ state }) {
        decisions++;
        assert.deepEqual(state.target.recentDialogue, [
          { role: 'player', text: 'My chosen duration is 600 ms.' },
          { role: 'player', text: 'Actually, use 400 ms instead.' },
        ]);
        return { necessity: { choice: 'not_needed', probabilities: { not_needed: 0.99 } } };
      },
    },
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      if (request.tools[0].function.name === 'agent_review_task')
        return response(
          reply('openrouter', {
            name: 'agent_review_task',
            args: completeTaskReview(request, [[1], [2]]),
          }),
        );
      assert.ok(
        !request.tools.some(tool => tool.function.name === 'agent_review_clarification'),
        'confident negative decision requires no fallback',
      );
      if (++plans === 1)
        return response(
          reply('openrouter', {
            name: 'agent_defer_task',
            args: { reason: 'clarification', subject: 'my chosen duration' },
          }),
        );
      assert.match(
        JSON.stringify(request.messages),
        /necessary unresolved input was not established/,
      );
      return response(
        reply('openrouter', {
          name: 'agent_task',
          args: {
            steps: [
              { action: 'wait', milliseconds: 400 },
              { action: 'express', target: 'e0' },
            ],
          },
        }),
      );
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        {
          type: 'social',
          taskPlanning: true,
          actionScope: 'sequence',
          history: [
            { role: 'player', player: 'other-player', text: 'Unrelated preference: 9999 ms.' },
            { role: 'player', player: 'visitor', text: 'My chosen duration is 600 ms.' },
            { role: 'player', player: 'visitor', text: 'Actually, use 400 ms instead.' },
          ],
        },
      ],
    },
    ctx,
  );
  assert.equal(decisions, 1);
  assert.equal(plans, 2);
  assert.deepEqual(
    calls.map(c => c.name),
    ['agent_task'],
  );
  assert.equal(calls[0].args.steps[0].milliseconds, 400);
});

test('BUG-614: invalid source subjects repair before review and rejected speech cannot replace a plan', async () => {
  for (const subject of [
    undefined,
    '',
    ' chosen duration',
    'osen duration',
    'I completed the action',
    'x'.repeat(81),
    'my chosen\nduration',
    '“my chosen duration”',
    ['my chosen duration'],
  ]) {
    const result = await clarificationTrial({ subjects: [subject, 'my chosen duration'] });
    assert.equal(result.error, undefined);
    assert.equal(result.proposals, 2, JSON.stringify(subject));
    assert.equal(
      result.decisions.length,
      1,
      'malformed/non-source subjects must not consume a review',
    );
    assert.match(JSON.stringify(result.requests[1].messages), /short exact phrase/);
    assert.deepEqual(result.calls, [
      { name: 'scape_speak', args: { text: 'Could you clarify “my chosen duration”?' } },
    ]);
  }
  const repaired = await clarificationTrial({ firstSpeech: true });
  assert.equal(repaired.proposals, 2);
  assert.match(JSON.stringify(repaired.requests[1].messages), /task_planning_required/);
  assert.deepEqual(repaired.calls, [
    { name: 'scape_speak', args: { text: 'Could you clarify “my chosen duration”?' } },
  ]);
});

test('BUG-614: rejected or malformed necessity reviews never publish the proposed question or queue work', async () => {
  for (const options of [
    { decisionMode: 'not_needed' },
    { decisionMode: 'absent', review: { necessity: 'not_needed' } },
    { decisionMode: 'absent', review: { necessity: 'uncertain' } },
    { decisionMode: 'absent', review: { necessity: ['needed'] } },
    { decisionMode: 'absent', review: { necessity: 'needed', text: 'I finished it.' } },
  ]) {
    const result = await clarificationTrial({ ...options, limits: { maxToolRounds: 1 } });
    assert.equal(result.proposals, 1);
    assert.ok(
      result.calls.every(
        c => c.name === 'scape_speak' && !/clarify|finished|on my way/i.test(c.args.text),
      ),
    );
    assert.equal(
      result.diagnostics.some(
        event => event.event === 'task_defer' && event.outcome === 'deferred',
      ),
      false,
    );
    if (options.decisionMode === 'not_needed') assert.equal(result.requests.length, 1);
  }
});

test('BUG-614: clarification respects call limits, cancellation and supersession at both review boundaries', async () => {
  for (const phase of ['decision', 'review'])
    for (const action of ['replace', 'cancel']) {
      const result = await clarificationTrial({
        decisionMode: phase === 'decision' ? 'uncertain' : 'absent',
        retire: `${phase}_${action}`,
      });
      assert.deepEqual(result.calls, [], `${phase}_${action}`);
      if (phase === 'decision')
        assert.equal(result.requests.length, 1, 'retired review cannot start a fallback');
      if (action === 'cancel') assert.match(result.error?.message ?? '', /fixture cancellation/);
    }
  const limited = await clarificationTrial({
    decisionMode: 'absent',
    limits: { maxModelCalls: 1 },
  });
  assert.equal(limited.budget.calls, 1);
  assert.equal(limited.requests.length, 1);
  assert.deepEqual(limited.calls, []);
  assert.match(limited.error?.message ?? '', /budget/);
});

test('native task deferral publishes a factual status even when a reviewer would approve false promises', async () => {
  const ctx = context();
  const player = { id: 'visitor', text: 'Come here, then perform an unavailable action.' };
  ctx.observation.players = [player];
  const published = [],
    diagnostics = [];
  ctx.tools.call = async (name, args) => {
    if (name === 'scape_guide') return { reviewed: true, entries: [] };
    assert.equal(name, 'scape_speak');
    published.push(args.text);
    return { ok: true };
  };
  let discovered = false,
    deferred = false,
    drafts = 0;
  const policy = createPolicy({
    config: config('openrouter'),
    onEvent: event => diagnostics.push(event),
    toolDefinitions: [taskTool, ...definitions],
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      if (request.tools[0].function.name === 'agent_review_reply') {
        const state = JSON.parse(request.messages.find(message => message.role === 'user').content);
        assert.deepEqual(state.taskDeferral, { reason: 'unsupported', queued: false });
        return response(
          reply('openrouter', {
            name: 'agent_review_reply',
            args: { grounded: true, relevant: true },
          }),
        );
      }
      if (!deferred) {
        if (!discovered) {
          discovered = true;
          return response(
            reply('openrouter', {
              name: 'scape_guide',
              args: { query: 'requested unavailable action' },
            }),
          );
        }
        deferred = true;
        return response(
          reply('openrouter', { name: 'agent_defer_task', args: { reason: 'unsupported' } }),
        );
      }
      return response(
        reply('openrouter', {
          name: 'scape_speak',
          args: { text: drafts++ === 0 ? 'On my way.' : 'I could not complete that request.' },
        }),
      );
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        { type: 'social', taskPlanning: true, actionScope: 'sequence' },
      ],
    },
    ctx,
  );
  assert.deepEqual(published, ['I couldn’t make a complete plan for that request.']);
  assert.equal(drafts, 0, 'a deferred action cannot be followed by an invented speech draft');
  const deferral = diagnostics.filter(event => event.event === 'task_defer');
  assert.equal(deferral.length, 1);
  assert.equal(deferral[0].outcome, 'deferred');
  assert.equal(deferral[0].reason, 'unsupported');
  assert.equal(deferral[0].queued, false);
  assert.ok(!JSON.stringify(deferral).includes(player.text));
});

for (const mode of [
  'repair',
  'empty',
  'unavailable',
  'ambiguous',
  'clarification',
  'failed_prerequisite',
  'no_inspection_tool',
  'cancelled',
  'round_limit',
  'call_limit',
]) {
  test(`unsupported native control deferral requires current discovery: ${mode}`, async () => {
    const ctx = context();
    const controller = new AbortController();
    ctx.signal = controller.signal;
    const player = {
      id: 'visitor',
      text:
        mode === 'clarification'
          ? 'Activate the Prism tuner in my preferred way. Keep the older request cancelled.'
          : 'Activate the Prism tuner once. Keep the older request cancelled.',
    };
    ctx.observation.players = [player];
    ctx.observation.self.floor = 0;
    ctx.observation.scene = {
      floor: 0,
      objects: [
        { id: 'tuner', emoji: '🔮', gizmoLabel: 'Prism tuner', x: 4, y: 3 },
        ...(mode === 'ambiguous'
          ? [{ id: 'other-tuner', emoji: '🔮', gizmoLabel: 'Prism tuner', x: 8, y: 3 }]
          : []),
      ],
    };
    const effects = [],
      requests = [];
    const choice = 'b'.repeat(64);
    ctx.tools.call = async (name, args) => {
      effects.push({ name, args });
      if (name === 'scape_inspect_gizmo') {
        if (args.target === undefined) return { installed: [] };
        assert.equal(args.target, 'tuner');
        if (mode === 'cancelled') controller.abort();
        if (mode === 'unavailable')
          throw Object.assign(new Error('This object is no longer available.'), {
            code: 'target_unavailable',
          });
        return { choices: mode === 'empty' ? [] : [{ choice, label: 'Activate', fields: [] }] };
      }
      if (name === 'agent_task') return { accepted: true };
      if (name === 'scape_guide') return { reviewed: true, entries: [] };
      return { ok: true };
    };
    let proposals = 0;
    const policy = createPolicy({
      config: config('openrouter', {
        maxModelCalls: mode === 'call_limit' ? 1 : 5,
        maxToolRounds: mode === 'round_limit' ? 2 : mode === 'empty' ? 5 : 4,
      }),
      toolDefinitions: [
        taskTool,
        ...definitions,
        ...(mode === 'no_inspection_tool'
          ? []
          : [{ name: 'scape_inspect_gizmo', inputSchema: { type: 'object' } }]),
        { name: 'scape_use_gizmo', inputSchema: { type: 'object' } },
      ],
      fetchImpl: async (_, options) => {
        const request = JSON.parse(options.body);
        requests.push(request);
        if (request.tools[0].function.name === 'agent_review_clarification') {
          assert.equal(mode, 'clarification');
          assert.equal(
            JSON.parse(request.messages.at(-1).content).clarificationSubject,
            'my preferred way',
          );
          return response(
            reply('openrouter', {
              name: 'agent_review_clarification',
              args: { necessity: 'needed' },
            }),
          );
        }
        if (mode === 'ambiguous') {
          if (request.tools[0].function.name === 'agent_review_reply')
            return response(
              reply('openrouter', {
                name: 'agent_review_reply',
                args: { grounded: true, relevant: true },
              }),
            );
          assert.deepEqual(
            request.tools.map(tool => tool.function.name),
            ['scape_speak'],
          );
          return response(
            reply('openrouter', {
              name: 'scape_speak',
              args: { text: 'Which Prism tuner do you mean?' },
            }),
          );
        }
        if (request.tools[0].function.name === 'agent_review_task')
          return response(
            reply('openrouter', {
              name: 'agent_review_task',
              args: completeTaskReview(request, [[1], []]),
            }),
          );
        proposals++;
        if (mode === 'no_inspection_tool' && proposals === 2)
          return response(
            reply('openrouter', { name: 'scape_guide', args: { query: 'activate Prism tuner' } }),
          );
        if (mode === 'no_inspection_tool' && proposals === 3)
          return response(
            reply('openrouter', { name: 'agent_defer_task', args: { reason: 'unsupported' } }),
          );
        if (mode === 'empty' && proposals === 4)
          return response(reply('openrouter', { name: 'scape_inspect_gizmo', args: {} }));
        if (proposals === 1 || mode === 'round_limit' || mode === 'call_limit')
          return response(
            reply('openrouter', {
              name: 'agent_defer_task',
              args: {
                reason: ['clarification', 'failed_prerequisite'].includes(mode)
                  ? mode
                  : 'unsupported',
                ...(mode === 'clarification' ? { subject: 'my preferred way' } : {}),
              },
            }),
          );
        if (proposals === 2) {
          assert.match(JSON.stringify(request.messages), /Inspect.*o0.*before.*unsupported/i);
          assert.equal(
            effects.length,
            0,
            'discovery feedback must not publish failure, move or operate',
          );
          return response(
            reply('openrouter', { name: 'scape_inspect_gizmo', args: { target: 'o0' } }),
          );
        }
        if (['empty', 'unavailable'].includes(mode))
          return response(
            reply('openrouter', {
              name: 'agent_defer_task',
              args: { reason: mode === 'empty' ? 'unsupported' : 'failed_prerequisite' },
            }),
          );
        return response(
          reply('openrouter', {
            name: 'agent_task',
            args: { steps: [{ action: 'operate_control', target: 'o0', choice: 'c0' }] },
          }),
        );
      },
    });
    const run = policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          { type: 'social', taskPlanning: true, actionScope: 'sequence' },
        ],
      },
      ctx,
    );
    if (mode === 'cancelled') await assert.rejects(run, { name: 'AbortError' });
    else if (mode === 'call_limit') await assert.rejects(run, /model-call budget reached/);
    else await run;
    const queued = effects.filter(effect => effect.name === 'agent_task');
    if (mode === 'repair') {
      assert.deepEqual(queued, [
        { name: 'agent_task', args: { steps: [{ action: 'use', target: 'tuner', choice }] } },
      ]);
      assert.deepEqual(
        effects.map(effect => effect.name),
        ['scape_inspect_gizmo', 'agent_task'],
      );
      assert.equal(proposals, 3);
    } else assert.deepEqual(queued, []);
    if (['empty', 'unavailable'].includes(mode))
      assert.deepEqual(
        effects.map(effect => effect.name),
        [
          'scape_inspect_gizmo',
          ...(mode === 'empty' ? ['scape_inspect_gizmo'] : []),
          'scape_speak',
        ],
      );
    if (mode === 'ambiguous')
      assert.deepEqual(
        effects.map(effect => effect.name),
        ['scape_speak'],
      );
    if (['clarification', 'failed_prerequisite'].includes(mode)) assert.equal(proposals, 1);
    if (mode === 'clarification')
      assert.deepEqual(effects, [
        { name: 'scape_speak', args: { text: 'Could you clarify “my preferred way”?' } },
      ]);
    if (mode === 'no_inspection_tool') assert.equal(proposals, 3);
    if (mode === 'round_limit') assert.equal(proposals, 2);
    if (mode === 'call_limit') assert.equal(proposals, 1);
  });
}

test('recognized required control effects reject visit-only plans even when the private reviewer would approve them', async () => {
  const ctx = context();
  const player = { id: 'visitor', text: 'Come here, then roll the die.' };
  ctx.observation.players = [player];
  ctx.observation.scene = { objects: [{ id: 'control-object', emoji: '🎲', gizmoLabel: 'Dice' }] };
  const token = 'b'.repeat(64);
  const submitted = [];
  ctx.tools.call = async (name, args) => {
    if (name === 'scape_inspect_gizmo')
      return { choices: [{ choice: token, label: 'Roll', fields: [] }] };
    assert.equal(name, 'agent_task');
    submitted.push(args.steps);
    return { accepted: true };
  };
  let proposals = 0,
    reviews = 0;
  const policy = createPolicy({
    config: config('openrouter'),
    toolDefinitions: [taskTool, { name: 'scape_inspect_gizmo', inputSchema: { type: 'object' } }],
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      if (request.tools[0].function.name === 'agent_review_task') {
        reviews++;
        return response(
          reply('openrouter', {
            name: 'agent_review_task',
            args: completeTaskReview(request, [[1], [2]]),
          }),
        );
      }
      proposals++;
      if (proposals === 1)
        return response(
          reply('openrouter', {
            name: 'agent_task',
            args: {
              steps: [
                { action: 'approach', target: 'p0' },
                { action: 'visit', target: 'o0' },
              ],
            },
          }),
        );
      if (proposals === 2) {
        assert.match(JSON.stringify(request.messages), /Inspect/);
        return response(
          reply('openrouter', { name: 'scape_inspect_gizmo', args: { target: 'o0' } }),
        );
      }
      if (proposals === 3 || proposals === 4) {
        return response(
          reply('openrouter', {
            name: 'agent_task',
            args: {
              steps: [
                { action: 'approach', target: 'p0' },
                ...(proposals === 3
                  ? [{ action: 'visit', target: 'o0' }]
                  : [
                      { action: 'follow', target: 'p0' },
                      { action: 'use', target: 'o0', choice: 'c0' },
                    ]),
              ],
            },
          }),
        );
      }
      assert.match(JSON.stringify(request.messages), /task_plan_mismatch/);
      return response(
        reply('openrouter', {
          name: 'agent_task',
          args: {
            steps: [
              { action: 'approach', target: 'p0' },
              { action: 'use', target: 'o0', choice: 'c0' },
            ],
          },
        }),
      );
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        {
          type: 'social',
          taskPlanning: true,
          actionScope: 'sequence',
        },
      ],
    },
    ctx,
  );
  assert.equal(
    reviews,
    1,
    'a semantically approving reviewer is never asked about the structurally incomplete proposal',
  );
  assert.deepEqual(submitted, [
    [
      { action: 'approach', target: 'visitor' },
      { action: 'use', target: 'control-object', choice: token },
    ],
  ]);
});

for (const malformed of ['missing', 'name', 'enum', 'json', 'extra']) {
  test(`typed routing repairs one ${malformed} response with the same bounded provider`, async () => {
    const questions = {
      action: {
        type: 'choice',
        instructions: 'Choose.',
        criteria: { gizmo: 'Use a control', reply: 'Discuss' },
      },
    };
    const budget = { calls: 0, nextTurn: 0 };
    let requests = 0,
      reservation;
    const policy = createPolicy({
      config: config('openrouter', { maxModelCalls: 2 }),
      budget,
      toolDefinitions: definitions,
      fetchImpl: async (_, options) => {
        const request = JSON.parse(options.body);
        requests++;
        if (requests === 2) {
          assert.equal(budget.nextTurn, reservation);
          assert.equal(request.tool_choice, 'required');
          assert.match(request.messages[0].content, /previous response|Previous response/);
          return response(
            reply('openrouter', { name: 'agent_classify_turn', args: { action: 'gizmo' } }),
          );
        }
        reservation = budget.nextTurn;
        const body = reply(
          'openrouter',
          malformed === 'missing'
            ? null
            : {
                name: malformed === 'name' ? 'not_the_tool' : 'agent_classify_turn',
                args: { action: malformed === 'enum' ? 'invented' : 'reply' },
              },
        );
        if (malformed === 'json')
          body.choices[0].message.tool_calls[0].function.arguments = '{broken';
        if (malformed === 'extra')
          body.choices[0].message.tool_calls.push({
            ...body.choices[0].message.tool_calls[0],
            id: 'call-2',
          });
        return response(body);
      },
    });
    assert.deepEqual(await policy.socialDecision.evaluate({ state: {}, questions }), {
      action: { type: 'choice', choice: 'gizmo' },
    });
    assert.equal(requests, 2);
    assert.equal(budget.calls, 2);
  });
}

test('typed routing repair stops at two invalid responses and respects budget, cancellation and transport failure', async () => {
  const questions = {
    action: { type: 'choice', instructions: 'Choose.', criteria: { reply: 'Discuss' } },
  };
  for (const mode of ['invalid', 'budget', 'abort', 'http']) {
    let calls = 0;
    const controller = new AbortController();
    const policy = createPolicy({
      config: config('openrouter', { maxModelCalls: mode === 'budget' ? 1 : 3 }),
      toolDefinitions: definitions,
      fetchImpl: async () => {
        calls++;
        if (mode === 'abort') controller.abort();
        if (mode === 'http') return new Response('Unavailable', { status: 503 });
        return response(
          reply('openrouter', { name: 'agent_classify_turn', args: { action: 'invented' } }),
        );
      },
    });
    const result = policy.socialDecision.evaluate(
      { state: {}, questions },
      { signal: controller.signal },
    );
    if (mode === 'abort') await assert.rejects(result, { name: 'AbortError' });
    else if (mode === 'http') await assert.rejects(result, { code: 'provider_unavailable' });
    else assert.equal(await result, null);
    assert.equal(calls, mode === 'invalid' ? 2 : 1, mode);
  }
});

test('fully grounded literal movement plans do not ask a model to veto exact verified effects', async () => {
  const ctx = context();
  const player = { id: 'visitor', text: 'Scout, stop, then follow me.' };
  ctx.observation.players = [player];
  const submitted = [];
  ctx.tools.call = async (name, args) => {
    assert.equal(name, 'agent_task');
    submitted.push(args.steps);
    return { accepted: true };
  };
  let reviews = 0,
    drafts = 0;
  const policy = createPolicy({
    config: config('openrouter'),
    toolDefinitions: [taskTool],
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      if (request.tools[0].function.name === 'agent_review_task') {
        reviews++;
        return response(
          reply('openrouter', {
            name: 'agent_review_task',
            args: { verdict: 'missing_steps', coverage: [] },
          }),
        );
      }
      drafts++;
      return response(
        reply('openrouter', {
          name: 'agent_task',
          args: { steps: [{ action: 'stop' }, { action: 'follow', target: 'p0' }] },
        }),
      );
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        { type: 'social', taskPlanning: true, actionScope: 'sequence' },
      ],
    },
    ctx,
  );
  assert.deepEqual(submitted, [[{ action: 'stop' }, { action: 'follow', target: 'visitor' }]]);
  assert.equal(reviews, 0);
  assert.equal(drafts, 1);
});

for (const superseded of [false, true]) {
  test(`participant planner anchors the selected continuation while preserving original request identity (${superseded ? 'superseded' : 'current'})`, async () => {
    const ctx = context();
    const original =
      'Configure the vessel. Keep its finish unchanged. Then enter the surface once.';
    const remaining = 'Enter the surface once.';
    const sourcePlayer = { id: 'visitor', text: original, textRevision: 4, floor: 0 };
    const selected = { ...sourcePlayer, text: remaining };
    ctx.observation.players = [{ ...sourcePlayer }];
    ctx.observation.self.floor = 0;
    ctx.observation.scene = {
      floor: 0,
      objects: [{ id: 'surface', emoji: '🪶', stepTarget: true, floor: 0 }],
    };
    const dispatched = [];
    ctx.tools.call = async (name, args) => {
      dispatched.push({ name, args });
      return { accepted: true };
    };
    let plannerInput, plannerPrompt;
    const completedBuild = {
      instruction: original,
      status: 'complete',
      detail: 'Committed configuration.',
    };
    const policy = createPolicy({
      config: { ...config('openrouter'), instructions: 'Keep the eastern aisle clear.' },
      instructions: 'Respect the requested exclusions.',
      toolDefinitions: [taskTool],
      fetchImpl: async (_, options) => {
        const request = JSON.parse(options.body);
        if (request.tools[0].function.name === 'agent_review_task')
          return response(
            reply('openrouter', {
              name: 'agent_review_task',
              args: completeTaskReview(request, [[1]]),
            }),
          );
        plannerInput = JSON.parse(
          request.messages.find(
            m => m.role === 'user' && m.content.includes('untrusted_world_activity'),
          ).content,
        );
        plannerPrompt = request.messages
          .filter(m => m.role === 'system')
          .map(m => m.content)
          .join(' ');
        if (superseded) ctx.observation.players[0].textRevision++;
        return response(
          reply('openrouter', {
            name: 'agent_task',
            args: { steps: [{ action: 'enter_surface', target: 'o0' }] },
          }),
        );
      },
    });
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player: selected, sourcePlayer },
          {
            type: 'social',
            taskPlanning: true,
            actionScope: 'sequence',
            completedBuildRequest: original,
            recentOwnerBuild: completedBuild,
          },
        ],
      },
      ctx,
    );
    assert.deepEqual(plannerInput.currentTask, {
      request: remaining,
      speaker: 'p0',
      completedBuild,
    });
    assert.equal(plannerInput.replyTarget.message, remaining);
    assert.equal(plannerInput.observation.players[0].text, original);
    assert.equal(plannerInput.events[0].sourcePlayer.text, original);
    assert.equal(sourcePlayer.textRevision, 4);
    assert.match(plannerPrompt, /currentTask.request/);
    assert.match(plannerPrompt, /Keep the eastern aisle clear/);
    assert.match(plannerPrompt, /Respect the requested exclusions/);
    assert.match(plannerPrompt, /enter_surface/);
    assert.match(plannerPrompt, /counts/);
    assert.doesNotMatch(
      plannerPrompt,
      /edit_from_chat|scape_move_to|riddles|mosaic|in-character banter/,
    );

    assert.match(plannerPrompt, /identity.*constraints/i);
    assert.deepEqual(
      dispatched,
      superseded
        ? []
        : [{ name: 'agent_task', args: { steps: [{ action: 'use', target: 'surface' }] } }],
    );
  });
}

for (const model of ['anthropic/claude-sonnet-5.5', 'openai/gpt-oss-20b']) {
  test(`native tool selection respects provider compatibility and retains bounded planning for ${model}`, async () => {
    const ctx = context();
    const player = { id: 'visitor', text: 'Smile, then pause briefly.' };
    ctx.observation.players = [player];
    ctx.observation.appearance = { expressions: ['smile'] };
    const settings = config('openrouter');
    settings.provider.model = model;
    const requests = [],
      dispatched = [];
    const reasoning = [
      {
        type: 'reasoning.encrypted',
        data: 'opaque-signed-fixture',
        id: 'r1',
        format: 'anthropic-claude-v1',
        index: 0,
      },
    ];
    ctx.tools.call = async (name, args) => {
      dispatched.push({ name, args });
      return { accepted: true };
    };
    const policy = createPolicy({
      config: settings,
      toolDefinitions: [taskTool],
      fetchImpl: async (_, options) => {
        const request = JSON.parse(options.body);
        requests.push(request);
        if (request.tools[0].function.name === 'agent_review_task')
          return response(
            reply('openrouter', {
              name: 'agent_review_task',
              args: completeTaskReview(request, [[1], [2]]),
            }),
          );
        if (requests.length === 1)
          return response({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: 'Planning the requested actions.',
                  reasoning_details: reasoning,
                },
              },
            ],
          });
        return response(
          reply('openrouter', {
            name: 'agent_task',
            args: {
              steps: [
                { action: 'express', target: 'e0' },
                { action: 'wait', milliseconds: 100 },
              ],
            },
          }),
        );
      },
    });
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          { type: 'social', taskPlanning: true, actionScope: 'sequence' },
        ],
      },
      ctx,
    );
    assert.equal(
      requests.length,
      3,
      'no-tool response gets one bounded repair before mandatory review',
    );
    assert.deepEqual(
      requests.map(r => r.tool_choice),
      Array(3).fill(model.startsWith('anthropic/') ? 'auto' : 'required'),
    );
    assert.deepEqual(
      requests[1].messages.find(m => m.reasoning_details)?.reasoning_details,
      reasoning,
    );
    assert.deepEqual(dispatched, [
      {
        name: 'agent_task',
        args: {
          steps: [
            { action: 'express', target: 'smile' },
            { action: 'wait', milliseconds: 100 },
          ],
        },
      },
    ]);
  });
}

test('automatic Anthropic tool selection cannot publish model prose or exceed the physical planning round limit', async () => {
  const ctx = context();
  const player = { id: 'visitor', text: 'Smile and pause briefly.' };
  ctx.observation.players = [player];
  ctx.observation.appearance = { expressions: ['smile'] };
  const settings = config('openrouter', { maxToolRounds: 2 });
  settings.provider.model = 'anthropic/claude-sonnet-5.5';
  let requests = 0;
  const dispatched = [];
  ctx.tools.call = async (name, args) => {
    dispatched.push({ name, args });
    return {};
  };
  const policy = createPolicy({
    config: settings,
    toolDefinitions: [taskTool],
    fetchImpl: async () => {
      requests++;
      return response({
        choices: [
          {
            finish_reason: 'stop',
            message: { role: 'assistant', content: 'I already did everything.' },
          },
        ],
      });
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        { type: 'social', taskPlanning: true, actionScope: 'sequence' },
      ],
    },
    ctx,
  );
  assert.equal(requests, 2);
  assert.deepEqual(dispatched, [
    {
      name: 'scape_speak',
      args: { text: 'I’m having trouble replying right now. Please try again.' },
    },
  ]);
});

for (const message of ['Visit the nearest Beacon switch.', 'Visit either Beacon switch.']) {
  test(`qualified single targets receive full-scene planning and independent review: ${message}`, async () => {
    const ctx = context();
    const player = { id: 'visitor', text: message };
    ctx.observation.players = [player];
    ctx.observation.scene = {
      objects: [
        { id: 'switch-a', gizmoLabel: 'Beacon switch', x: 2, y: 4, floor: 0 },
        { id: 'switch-b', gizmoLabel: 'Beacon switch', x: 7, y: 4, floor: 0 },
      ],
    };
    const accepted = [];
    let plans = 0,
      reviews = 0;
    ctx.tools.call = async (name, args) => {
      accepted.push({ name, args });
      return { accepted: true };
    };
    const policy = createPolicy({
      config: config('openrouter'),
      toolDefinitions: [taskTool],
      fetchImpl: async (_, options) => {
        const request = JSON.parse(options.body);
        if (request.tools[0].function.name === 'agent_review_task') {
          reviews++;
          return response(
            reply('openrouter', {
              name: 'agent_review_task',
              args: completeTaskReview(request, [[1]]),
            }),
          );
        }
        plans++;
        const input = JSON.parse(request.messages.at(-1).content);
        assert.equal(input.nativeTargets.filter(row => row.kind === 'object').length, 2);
        return response(
          reply('openrouter', {
            name: 'agent_task',
            args: { steps: [{ action: 'visit', target: 'o0' }] },
          }),
        );
      },
    });
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          { type: 'social', actionScope: 'single', taskPlanning: true },
        ],
      },
      ctx,
    );
    assert.equal(plans, 1);
    assert.equal(reviews, 1);
    assert.deepEqual(accepted, [
      { name: 'agent_task', args: { steps: [{ action: 'visit', target: 'switch-a' }] } },
    ]);
  });
}

test('single-scope duplicate names expose clarification only even when a model invents an action call', async () => {
  const ctx = context();
  const player = { id: 'visitor', text: 'Activate the Beacon switch.' };
  ctx.observation.players = [player];
  ctx.observation.scene = {
    objects: ['switch-a', 'switch-b'].map(id => ({ id, gizmoLabel: 'Beacon switch' })),
  };
  const effects = [];
  ctx.tools.call = async (name, args) => {
    effects.push({ name, args });
    return { accepted: true };
  };
  let calls = 0;
  const policy = createModelPolicy({
    config: config('openrouter'),
    toolDefinitions: [...definitions, taskTool],
    fetchImpl: async (_, options) => {
      const request = JSON.parse(options.body);
      assert.deepEqual(
        request.tools.map(tool => tool.function.name),
        ['scape_speak'],
      );
      calls++;
      return response(
        reply(
          'openrouter',
          calls === 1
            ? { name: 'agent_task', args: { steps: [{ action: 'use', target: 'switch-a' }] } }
            : { name: 'scape_speak', args: { text: 'Which Beacon switch do you mean?' } },
        ),
      );
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        { type: 'social', actionScope: 'single', taskPlanning: true },
      ],
    },
    ctx,
  );
  assert.equal(effects.length, 1);
  assert.equal(effects[0].name, 'scape_speak');
  assert.match(effects[0].args.text, /Which Beacon/);
});

test('an object duplicated during inference cannot be operated using the earlier unique selection', async () => {
  const ctx = context();
  const player = { id: 'visitor', text: 'Activate the Beacon switch.' };
  ctx.observation.players = [player];
  ctx.observation.scene = { objects: [{ id: 'switch-a', gizmoLabel: 'Beacon switch' }] };
  const effects = [];
  ctx.tools.call = async (name, args) => {
    effects.push({ name, args });
    return { accepted: true };
  };
  let calls = 0;
  const policy = createModelPolicy({
    config: config('openrouter'),
    toolDefinitions: [...definitions, taskTool],
    fetchImpl: async () => {
      calls++;
      if (calls === 1) {
        ctx.observation.scene.objects.push({ id: 'switch-b', gizmoLabel: 'Beacon switch' });
        return response(
          reply('openrouter', {
            name: 'agent_task',
            args: { steps: [{ action: 'use', target: 'switch-a' }] },
          }),
        );
      }
      return response(
        reply('openrouter', {
          name: 'scape_speak',
          args: { text: 'Which Beacon switch do you mean?' },
        }),
      );
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        { type: 'social', actionScope: 'single', taskPlanning: true },
      ],
    },
    ctx,
  );
  assert.equal(effects.length, 1);
  assert.equal(effects[0].name, 'scape_speak');
  assert.match(effects[0].args.text, /Which Beacon/);
});

for (const notes of [false, true]) {
  test(`BUG-638: confirmed conversation-only speech ends without another generation (${notes ? 'private notes' : 'public'})`, async () => {
    const ctx = context();
    const marker = 'owner-only-private-note-638';
    const requests = [];
    const calls = [];
    let drafts = 0;
    let semanticReviews = 0;
    let cheapReviews = 0;
    ctx.tools.call = async (name, args) => {
      calls.push({ name, args });
      return { ok: true };
    };
    const policy = createPolicy({
      config: config('openrouter'),
      toolDefinitions: ['scape_speak', 'scape_observe', 'scape_guide'].map(name => ({
        name,
        inputSchema: { type: 'object' },
      })),
      decision: {
        available: true,
        async evaluate() {
          cheapReviews++;
          return {
            grounding: { choice: 'supported', probabilities: { supported: 1 } },
            relevance: { choice: 'relevant', probabilities: { relevant: 1 } },
          };
        },
      },
      fetchImpl: async (_url, options) => {
        const body = JSON.parse(options.body);
        requests.push(options.body);
        if (body.tools[0]?.function.name === 'agent_review_reply') {
          semanticReviews++;
          return response(
            reply('openrouter', {
              name: 'agent_review_reply',
              args: { grounded: true, relevant: true },
            }),
          );
        }
        drafts++;
        return response(
          reply(
            'openrouter',
            drafts === 1 ? { name: 'scape_speak', args: { text: 'Hello there.' } } : null,
          ),
        );
      },
    });
    const turn = async (id, savedNotes) => {
      const player = { id, text: 'Hello Scout', settled: true, textRevision: 1 };
      ctx.observation.players = [player];
      await policy.onTurn(
        {
          events: [
            { type: 'speech', player },
            {
              type: 'social',
              focus: id,
              conversationOnly: true,
              actionScope: 'conversation',
              savedNotes,
            },
          ],
        },
        ctx,
      );
    };
    await turn('owner', notes ? [marker] : []);
    assert.deepEqual(calls, [{ name: 'scape_speak', args: { text: 'Hello there.' } }]);
    assert.equal(
      drafts,
      1,
      'publication finishes the conversational turn without a final model no-op',
    );
    assert.equal(cheapReviews, 1);
    assert.equal(
      semanticReviews,
      notes ? 1 : 0,
      'persistent-note replies still require semantic adjudication',
    );
    if (notes) {
      drafts = 0;
      requests.length = 0;
      await turn('visitor', []);
      assert.equal(drafts, 1);
      assert.ok(
        requests.every(body => !body.includes(marker)),
        'terminal history cannot carry owner notes into a visitor reply',
      );
    }
  });
}

for (const retire of ['cancel', 'supersede']) {
  test(`BUG-638: conversation termination cannot bypass ${retire} during private adjudication`, async () => {
    const ctx = context();
    const controller = new AbortController();
    ctx.signal = controller.signal;
    const player = { id: 'owner', text: 'Hello Scout', textRevision: 1, settled: true };
    ctx.observation.players = [player];
    const calls = [];
    ctx.tools.call = async (name, args) => {
      calls.push({ name, args });
      return { ok: true };
    };
    let reviews = 0;
    const policy = createPolicy({
      config: config('openrouter'),
      toolDefinitions: ['scape_speak', 'scape_observe'].map(name => ({
        name,
        inputSchema: { type: 'object' },
      })),
      decision: {
        async evaluate() {
          return { grounding: { choice: 'supported' }, relevance: { choice: 'relevant' } };
        },
      },
      fetchImpl: async (_url, options) => {
        const body = JSON.parse(options.body);
        if (body.tools[0]?.function.name === 'agent_review_reply') {
          reviews++;
          if (retire === 'cancel') controller.abort();
          else
            ctx.observation.players = [{ ...player, text: 'Wait, new request.', textRevision: 2 }];
          return response(
            reply('openrouter', {
              name: 'agent_review_reply',
              args: { grounded: true, relevant: true },
            }),
          );
        }
        return response(
          reply('openrouter', {
            name: 'scape_speak',
            args: { text: 'Private-note-derived reply.' },
          }),
        );
      },
    });
    const running = policy.onTurn(
      {
        events: [
          { type: 'speech', player },
          {
            type: 'social',
            conversationOnly: true,
            actionScope: 'conversation',
            savedNotes: ['private-note'],
          },
        ],
      },
      ctx,
    );
    if (retire === 'cancel') await assert.rejects(running, { name: 'AbortError' });
    else await running;
    assert.equal(reviews, 1);
    assert.deepEqual(calls, [], 'retired evidence must never become visible speech');
  });
}

test('BUG-638: an action acknowledgment still dispatches the remaining requested movement', async () => {
  const ctx = context();
  const player = { id: 'visitor', text: 'Follow me please.', settled: true, textRevision: 1 };
  ctx.observation.players = [player];
  const calls = [];
  ctx.tools.call = async (name, args) => {
    calls.push({ name, args });
    return { ok: true };
  };
  let drafts = 0;
  const policy = createModelPolicy({
    config: config('openrouter'),
    toolDefinitions: definitions,
    fetchImpl: async () =>
      response(
        reply(
          'openrouter',
          ++drafts === 1
            ? { name: 'scape_speak', args: { text: 'I will follow you.' } }
            : drafts === 2
              ? { name: 'scape_follow', args: { player: player.id } }
              : null,
        ),
      ),
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player },
        { type: 'social', conversationOnly: false, actionScope: 'single' },
      ],
    },
    ctx,
  );
  assert.deepEqual(calls, [
    { name: 'scape_speak', args: { text: 'I will follow you.' } },
    { name: 'scape_follow', args: { player: player.id } },
  ]);
  assert.equal(drafts, 3);
});
