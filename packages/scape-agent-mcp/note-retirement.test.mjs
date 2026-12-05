import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openConversationNotes } from './notes.mjs';
import { createWorldBehavior, createBehaviorMemory } from './world-behavior.mjs';
import { createModelPolicy } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { runAgent } from './runner.mjs';

const identity = { origin: 'https://scape.wtf', room: 'garden', agent: 'Scout' };
const marker = 'violet-memory-marker';
const paraphrase = 'violet-acknowledgment-marker';
const response = text =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          tool_calls: [
            {
              id: 'speech',
              function: {
                name: 'scape_speak',
                arguments: JSON.stringify({ text }),
              },
            },
          ],
        },
      },
    ],
  });

async function fixture(
  t,
  {
    compact = true,
    duringDraft,
    duringReview,
    duringPublish,
    duringRouting,
    routingAction = 'reply',
    duringPolicy,
    draftText,
  } = {},
) {
  const directory = await mkdtemp(path.join(tmpdir(), 'scape-note-retirement-'));
  let noteTime = Date.now();
  const store = await openConversationNotes({ directory, now: () => noteTime });
  let time = 100000;
  let state = {
    sessionId: 'session',
    status: 'connected',
    room: 'garden',
    self: { id: 'agent', name: 'Scout', x: 1, y: 1, floor: 0, text: '' },
    players: [],
    roster: [],
    objects: [],
    blocked: [],
    movement: null,
    appearance: { expressions: [] },
  };
  let phase = '',
    draft = 0;
  const inputs = [],
    behaviorEvents = [],
    publications = [],
    turns = [];
  const controller = new AbortController();
  const config = parseAgentConfig({
    name: 'Scout',
    provider: { type: 'openrouter', model: 'test' },
    memory: { conversationNotes: true },
    behavior: { explore: false },
    limits: { minTurnIntervalMs: 500, maxModelCalls: 100 },
  });
  const budget = { calls: 0, nextTurn: 0 };
  const decision = {
    async evaluate(input) {
      if (input.questions.grounding) {
        inputs.push({ phase, kind: 'review', body: JSON.stringify(input) });
        await duringReview?.({ phase, store });
        return {
          grounding: { choice: 'supported', probabilities: { supported: 1 } },
          relevance: { choice: 'relevant', probabilities: { relevant: 1 } },
        };
      }
      inputs.push({ phase, kind: 'routing', body: JSON.stringify(input) });
      const routed = await duringRouting?.({ phase, store });
      if (routed !== undefined) return routed;
      return Object.fromEntries(
        Object.keys(input.questions).map(key => [
          key,
          {
            type: 'choice',
            choice: key.endsWith('_action') ? routingAction : key === 'mood' ? 'warm' : 'stay',
          },
        ]),
      );
    },
  };
  const policy = createModelPolicy({
    config,
    budget,
    decision,
    toolDefinitions: [
      { name: 'scape_speak', inputSchema: { type: 'object' } },
      ...(!compact ? [{ name: 'scape_follow', inputSchema: { type: 'object' } }] : []),
    ],
    async fetchImpl(_url, options) {
      const wire = JSON.parse(options.body);
      if (wire.tools[0].function.name === 'agent_review_reply') {
        inputs.push({ phase, kind: 'semantic-review', body: options.body });
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'semantic-review',
                    function: {
                      name: 'agent_review_reply',
                      arguments: JSON.stringify({ grounded: true, relevant: true }),
                    },
                  },
                ],
              },
            },
          ],
        });
      }
      inputs.push({ phase, kind: 'draft', body: options.body });
      await duringDraft?.({ phase, store });
      if (!compact && draft++ > 0)
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Done.' } }],
        });
      return response(draftText?.(phase) ?? (phase === 'remember' ? paraphrase : 'Understood.'));
    },
  });
  const context = {
    get observation() {
      return state;
    },
    signal: controller.signal,
    tools: {
      async call(name, args) {
        if (name === 'scape_speak' && args.text) publications.push({ phase, text: args.text });
        if (name === 'scape_speak' && args.text) await duringPublish?.({ phase, store });
        return { ok: true };
      },
    },
    interrupt() {},
    requestTurn() {},
    stop() {},
  };
  const agent = createWorldBehavior({
    config,
    context,
    decision,
    now: () => time,
    memory: createBehaviorMemory({ notes: store.scope(identity) }),
    onEvent: event => behaviorEvents.push({ phase, ...event }),
    policy: {
      ...policy,
      async onTurn(turn, ctx) {
        turns.push({ phase, events: structuredClone(turn.events) });
        await duringPolicy?.({ phase, context: ctx });
        return policy.onTurn(turn, ctx);
      },
    },
  });
  t.after(async () => {
    agent.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    store,
    inputs,
    publications,
    turns,
    config,
    behaviorEvents,
    directory,
    advanceNotes(ms) {
      noteTime += ms;
    },
    advanceDialogue(ms) {
      time += ms;
    },
    observeGuest(id, text = 'Hello.') {
      const guest = { id, name: id, x: 5, y: 1, floor: 0, settled: true, text, textRevision: 1 };
      state = {
        ...state,
        players: [state.players[0], guest],
        roster: [
          { ...state.players[0], encounterKey: state.players[0].id },
          { ...guest, encounterKey: id },
        ],
      };
      agent.onObservation(state, [{ type: 'speech', player: guest }]);
    },
    async idle() {
      phase = 'idle';
      draft = 0;
      budget.nextTurn = 0;
      time += 10000;
      return agent.onTurn({ observation: state, events: [{ type: 'idle' }] }, context);
    },
    async say(nextPhase, text, id = 'owner') {
      phase = nextPhase;
      draft = 0;
      budget.nextTurn = 0;
      time += 10000;
      const player = {
        id,
        name: id,
        x: 3,
        y: 1,
        floor: 0,
        settled: true,
        text,
        textRevision: time,
      };
      state = { ...state, players: [player], roster: [{ ...player, encounterKey: id }] };
      const events = [{ type: 'speech', player }];
      agent.onObservation(state, events);
      return agent.onTurn({ observation: state, events }, context);
    },
  };
}

for (const compact of [true, false])
  test(`BUG632: ${compact ? 'compact' : 'full'} policy retires forgotten source and acknowledged dialogue`, async t => {
    const f = await fixture(t, { compact });
    await f.say('remember', `Scout, remember that ${marker}`);
    await f.say('forget', 'Scout, forget my notes');
    await f.say('next', 'Scout, tell me something new');
    assert.equal(
      f.turns
        .find(turn => turn.phase === 'forget')
        .events.find(event => event.type === 'memory_result').status,
      'forgotten',
    );
    assert.deepEqual(f.store.scope(identity).list('owner'), []);
    for (const input of f.inputs.filter(input => ['forget', 'next'].includes(input.phase))) {
      assert.ok(
        !input.body.includes(marker),
        `${input.phase}/${input.kind} retained the removed note`,
      );
      assert.ok(
        !input.body.includes(paraphrase),
        `${input.phase}/${input.kind} retained the prior acknowledgment`,
      );
    }
    assert.ok(
      f.publications.some(row => row.phase === 'forget'),
      'the successful forget turn can acknowledge its own result',
    );
  });

test('BUG632: empty-save-forget between turns still retires retained dialogue', async t => {
  const f = await fixture(t);
  await f.say('remember', 'Scout, tell me something');
  const notes = f.store.scope(identity);
  await notes.remember('owner', marker);
  await notes.forget('owner');
  await f.say('next', 'Scout, tell me something new');
  for (const input of f.inputs.filter(input => input.phase === 'next'))
    assert.ok(!input.body.includes(paraphrase), input.kind);
});

test('BUG632: partial dashboard deletion preserves other notes and other visitors', async t => {
  const f = await fixture(t);
  const notes = f.store.scope(identity);
  await notes.remember('owner', 'retained-owner-preference');
  await notes.remember('guest', 'private-guest-preference');
  await f.say('guest', 'Scout, hello from guest', 'guest');
  await f.say('remember', `Scout, remember that ${marker}`);
  await f.store.forget(f.store.list().find(note => note.text === marker).id);
  await f.say('next', 'Scout, tell me something new');
  assert.deepEqual(notes.list('owner'), ['retained-owner-preference']);
  assert.deepEqual(notes.list('guest'), ['private-guest-preference']);
  const social = f.turns.at(-1).events.find(event => event.type === 'social');
  assert.ok(
    social.history.some(entry => entry.player === 'guest'),
    'other visitor dialogue is retained',
  );
  for (const input of f.inputs.filter(input => input.phase === 'next')) {
    assert.ok(!input.body.includes(marker));
    assert.ok(!input.body.includes(paraphrase));
  }
});

for (const removal of ['expiry', 'eviction'])
  test(`BUG632: ${removal} retires old note dialogue`, async t => {
    const f = await fixture(t);
    await f.say('remember', `Scout, remember that ${marker}`);
    if (removal === 'expiry') f.advanceNotes(30 * 86400000);
    else
      for (let index = 0; index < 20; index++)
        await f.store.scope(identity).remember('owner', `New preference ${index}`);
    await f.say('next', 'Scout, tell me something new');
    assert.ok(!f.store.scope(identity).list('owner').includes(marker));
    for (const input of f.inputs.filter(input => input.phase === 'next')) {
      assert.ok(!input.body.includes(marker), input.kind);
      assert.ok(!input.body.includes(paraphrase), input.kind);
    }
  });

test('BUG632: delayed accepted publication cannot repopulate removed context', async t => {
  const f = await fixture(t, {
    duringPublish: async ({ phase, store }) => {
      if (phase === 'remember') await store.scope(identity).forget('owner');
    },
  });
  await f.say('remember', `Scout, remember that ${marker}`);
  await f.say('next', 'Scout, tell me something new');
  assert.equal(
    f.publications.filter(row => row.phase === 'remember').length,
    1,
    'already accepted speech is not replayed or retrospectively erased',
  );
  for (const input of f.inputs.filter(input => input.phase === 'next')) {
    assert.ok(!input.body.includes(marker));
    assert.ok(!input.body.includes(paraphrase));
  }
});

test('BUG632: failed deletion reports unavailable and keeps persisted notes', async t => {
  const f = await fixture(t);
  await f.say('remember', `Scout, remember that ${marker}`);
  const file = path.join(f.directory, '.scape-notes', 'notes.json');
  await rename(file, file + '.saved');
  await mkdir(file);
  await f.say('forget', 'Scout, forget my notes');
  assert.equal(
    f.turns.at(-1).events.find(event => event.type === 'memory_result').status,
    'unavailable',
  );
  assert.deepEqual(f.store.scope(identity).list('owner'), [marker]);
  await rm(file, { recursive: true });
  await rename(file + '.saved', file);
  await f.say('next', 'Scout, tell me something new');
  assert.ok(
    f.inputs
      .filter(input => input.phase === 'next' && input.kind === 'draft')
      .every(input => input.body.includes(marker)),
  );
});

for (const stage of ['Draft', 'Review'])
  test(`BUG632: dashboard removal during ${stage.toLowerCase()} retires the old reply and history`, async t => {
    const f = await fixture(t, {
      [`during${stage}`]: async ({ phase, store }) => {
        if (phase === 'pending') await store.forget(store.list()[0].id);
      },
    });
    await f.say('remember', `Scout, remember that ${marker}`);
    await f.say('pending', 'Scout, tell me about my preference');
    await f.say('next', 'Scout, tell me something new');
    assert.ok(
      !f.publications.some(row => row.phase === 'pending'),
      'a deleted-memory draft must not publish',
    );
    for (const input of f.inputs.filter(input => input.phase === 'next')) {
      assert.ok(!input.body.includes(marker));
      assert.ok(!input.body.includes(paraphrase));
    }
  });

test('BUG632: notes and resumable handoffs fail closed before runner or policy effects', async () => {
  const config = parseAgentConfig({
    name: 'Scout',
    provider: { type: 'ollama', model: 'test' },
    memory: { conversationNotes: true },
  });
  const conversationHandoff = {
    async read() {
      throw new Error('must not read');
    },
    async write() {
      throw new Error('must not write');
    },
  };
  assert.throws(
    () => createModelPolicy({ config, toolDefinitions: [], conversationHandoff }),
    /notes.*handoff/i,
  );
  const events = [];
  await assert.rejects(
    runAgent({
      origin: 'https://scape.wtf',
      config,
      conversationHandoff,
      onEvent: event => events.push(event),
    }),
    /notes.*handoff/i,
  );
  assert.deepEqual(events, []);
  const ordinary = { ...config, memory: { enabled: true, conversationNotes: false } };
  const policy = createModelPolicy({ config: ordinary, toolDefinitions: [], conversationHandoff });
  assert.throws(
    () =>
      createWorldBehavior({
        config: ordinary,
        policy,
        memory: createBehaviorMemory({ notes: { watch() {} } }),
      }),
    /notes.*handoff/i,
  );
  assert.throws(
    () =>
      createWorldBehavior({
        config: ordinary,
        policy: { onTurn() {} },
        memory: createBehaviorMemory({
          notes: {
            list() {
              return [];
            },
          },
        }),
      }),
    /require watch/i,
  );
});

for (const route of ['fallback', 'approach'])
  test(`BUG632: removal during ${route} classification cannot admit stale work`, async t => {
    const f = await fixture(t, {
      routingAction: route === 'approach' ? 'approach' : 'reply',
      duringRouting: async ({ phase, store }) => {
        if (phase !== 'pending') return;
        await store.scope(identity).forget('owner');
        if (route === 'fallback') return null;
      },
    });
    await f.say('remember', `Scout, remember that ${marker}`);
    await f.say('pending', 'Scout, join me when you have a moment');
    assert.ok(!f.inputs.some(input => input.phase === 'pending' && input.kind === 'draft'));
    assert.ok(!f.publications.some(row => row.phase === 'pending'));
    assert.ok(
      !f.behaviorEvents.some(
        event => event.phase === 'pending' && event.type === 'tasks' && event.tasks.length,
      ),
      'retire classification before queue admission, not merely before its first tool',
    );
  });

test('BUG632: removing note dialogue preserves confirmed physical action evidence', async t => {
  const f = await fixture(t, {
    duringPolicy: async ({ phase, context }) => {
      if (phase === 'physical')
        await context.tools.call('scape_expression', { expression: 'neutral' });
    },
  });
  await f.say('remember', `Scout, remember that ${marker}`);
  await f.say('physical', 'Scout, nod once');
  await f.say('forget', 'Scout, forget my notes');
  const social = f.turns.at(-1).events.find(event => event.type === 'social');
  assert.ok(social.recentActions.some(action => action.tool === 'scape_expression'));
});

for (const compact of [true, false])
  test(`BUG632: cross-speaker deletion retires ${compact ? 'compact' : 'full'} dependent drafts and retained history`, async t => {
    const f = await fixture(t, {
      compact,
      draftText: phase => (['remember', 'guest'].includes(phase) ? paraphrase : 'Understood.'),
      duringDraft: async ({ phase, store }) => {
        if (phase === 'guest') await store.scope(identity).forget('owner');
      },
    });
    await f.say('remember', `Scout, remember that ${marker}`);
    await f.say('guest', 'Scout, tell me something', 'guest');
    await f.say('next', 'Scout, tell me something new', 'guest');
    assert.ok(
      f.inputs.some(
        input =>
          input.phase === 'guest' && input.kind === 'draft' && input.body.includes(paraphrase),
      ),
      'shared historical dialogue is usable before its source is retired',
    );
    assert.ok(
      !f.publications.some(row => row.phase === 'guest'),
      'a dependent visitor draft must retire',
    );
    assert.ok(
      !f.inputs.some(input => input.phase === 'guest' && input.kind === 'review'),
      'no review of retired evidence',
    );
    for (const input of f.inputs.filter(input => input.phase === 'next')) {
      assert.ok(!input.body.includes(marker), input.kind);
      assert.ok(!input.body.includes(paraphrase), input.kind);
    }
  });

test('BUG632: A-to-B-to-C generated dialogue retires transitively without removing independent statements', async t => {
  const derivedB = 'derived-second-speaker-reply';
  const derivedC = 'derived-third-speaker-reply';
  const independentB = 'Independent B statement about today';
  const f = await fixture(t, {
    draftText: phase =>
      ({ remember: paraphrase, second: derivedB, third: derivedC })[phase] ?? 'Understood.',
  });
  await f.store.scope(identity).remember('second', 'Independent B preference');
  await f.say('remember', `Scout, remember that ${marker}`);
  await f.say('second', `Scout, ${independentB}`, 'second');
  await f.say('third', 'Scout, tell me about that conversation', 'third');
  assert.ok(
    f.inputs.some(
      input => input.phase === 'third' && input.kind === 'draft' && input.body.includes(derivedB),
    ),
  );
  await f.store.scope(identity).forget('owner');
  await f.say('next', 'Scout, tell me something new', 'third');
  assert.deepEqual(f.store.scope(identity).list('second'), ['Independent B preference']);
  const social = f.turns.at(-1).events.find(event => event.type === 'social');
  assert.ok(social.history.some(entry => entry.text.includes(independentB)));
  for (const input of f.inputs.filter(input => input.phase === 'next')) {
    for (const retired of [marker, paraphrase, derivedB, derivedC])
      assert.ok(!input.body.includes(retired), `${input.kind}/${retired}`);
  }
});

test('BUG632: dependencies retained only in provider history still retire an in-flight later turn', async t => {
  const derived = 'history-only-derived-reply';
  const f = await fixture(t, {
    draftText: phase =>
      phase === 'second' ? derived : phase === 'remember' ? paraphrase : 'Understood.',
    duringDraft: async ({ phase, store }) => {
      if (phase === 'history-only') await store.scope(identity).forget('owner');
    },
  });
  await f.say('remember', `Scout, remember that ${marker}`);
  await f.say('second', 'Scout, tell me something', 'second');
  f.advanceDialogue(121000);
  await f.say('history-only', 'Scout, continue our conversation', 'second');
  assert.ok(
    f.inputs.some(
      input =>
        input.phase === 'history-only' && input.kind === 'draft' && input.body.includes(derived),
    ),
  );
  assert.ok(!f.publications.some(row => row.phase === 'history-only'));
  await f.say('next', 'Scout, start a new conversation', 'second');
  assert.ok(
    f.inputs.filter(input => input.phase === 'next').every(input => !input.body.includes(derived)),
  );
});

test('BUG632: deleting an unconsumed scope preserves an independent visitor turn and history', async t => {
  const independent = 'independent-visitor-answer';
  const f = await fixture(t, {
    draftText: phase => (phase === 'guest' ? independent : 'Understood.'),
    duringDraft: async ({ phase, store }) => {
      if (phase === 'guest') await store.scope(identity).forget('owner');
    },
  });
  await f.store.scope(identity).remember('owner', marker);
  await f.say('guest', 'Scout, tell me something', 'guest');
  assert.ok(f.publications.some(row => row.phase === 'guest' && row.text === independent));
  await f.say('next', 'Scout, continue', 'guest');
  assert.ok(
    f.inputs.some(
      input => input.phase === 'next' && input.kind === 'draft' && input.body.includes(independent),
    ),
  );
});

test('BUG632: removing an inherited source leaves already admitted physical task execution intact', async t => {
  const f = await fixture(t, {
    duringPolicy: async ({ phase, context }) => {
      if (phase === 'task')
        await context.tools.call('agent_task', { steps: [{ action: 'wait', milliseconds: 1000 }] });
    },
  });
  await f.say('remember', `Scout, remember that ${marker}`);
  await f.say('task', 'Scout, rest briefly', 'guest');
  const admitted = f.behaviorEvents.filter(event => event.type === 'tasks').at(-1).tasks[0];
  assert.ok(admitted);
  await f.store.scope(identity).forget('owner');
  await f.idle();
  await f.idle();
  const completed = f.behaviorEvents.filter(event => event.type === 'tasks').at(-1).tasks;
  assert.equal(completed.length, 1);
  assert.equal(completed[0].id, admitted.id);
  assert.equal(completed[0].status, 'complete');
});

test('BUG632: bounded source-cache eviction retires a dependent pending classification', async t => {
  let f;
  f = await fixture(t, {
    routingAction: 'approach',
    duringRouting: async ({ phase }) => {
      if (phase === 'pending')
        for (let index = 0; index < 511; index++) f.observeGuest(`new-${index}`);
    },
  });
  await f.say('remember', `Scout, remember that ${marker}`);
  await f.say('pending', 'Scout, join me when you have a moment', 'guest');
  assert.ok(
    !f.behaviorEvents.some(
      event => event.phase === 'pending' && event.type === 'tasks' && event.tasks.length,
    ),
  );
});

test('BUG632: newly consumed history after routing inherits its removal dependency', async t => {
  let f;
  f = await fixture(t, {
    duringRouting: async ({ phase }) => {
      if (phase === 'pending') f.observeGuest('late-speaker', marker);
    },
    duringDraft: async ({ phase, store }) => {
      if (phase === 'pending') await store.scope(identity).forget('late-speaker');
    },
  });
  await f.say('pending', 'Scout, tell me something', 'guest');
  assert.ok(
    f.inputs.some(
      input => input.phase === 'pending' && input.kind === 'draft' && input.body.includes(marker),
    ),
  );
  assert.ok(!f.publications.some(row => row.phase === 'pending'));
  await f.say('next', 'Scout, tell me something new', 'guest');
  assert.ok(
    f.inputs.filter(input => input.phase === 'next').every(input => !input.body.includes(marker)),
  );
});
