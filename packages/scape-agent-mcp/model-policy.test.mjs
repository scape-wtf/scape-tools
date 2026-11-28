import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelPolicy as createPolicy, withDirectedChat } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { TaskPlanError } from './task-plans.mjs';
import { MAX_STATUS_TEXT_LENGTH } from './contracts.mjs';
import { Client } from '@modelcontextprotocol/client';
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
        assert.equal(schema.properties.commandId.pattern, '^[A-Za-z0-9_-]{16,80}$');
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
    await policy.onTurn(
      { events: [{ type: 'speech', player: { id: 'visitor', text: 'Again' } }] },
      c,
    );
    assert.equal(actions.length, 2);
    assert.equal(requests.length, 4);
    const body = requests[1].body;
    assert.ok(JSON.stringify(body).includes('call-1'));
    assert.ok(JSON.stringify(body).includes('ok'));
    assert.ok(!body.tools.some(t => (t.function?.name ?? t.name) === 'scape_pair'));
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
    const turn = {
      events: [{ type: 'speech', player: { ...c.observation.players[0], text: 'Hi!' } }],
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
