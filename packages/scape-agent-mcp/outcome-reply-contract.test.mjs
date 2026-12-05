import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelPolicy } from './model-policy.mjs';
import { parseAgentConfig } from './runner-config.mjs';
import { createTaskQueue } from './tasks.mjs';
import { createObjectGoals } from './world-goals.mjs';
import { replyFallback } from './reply-review.mjs';

const response = (name, args) =>
  Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          tool_calls: [{ id: 'fixture', function: { name, arguments: JSON.stringify(args) } }],
        },
      },
    ],
  });
const definitions = ['scape_speak', 'scape_inspect_gizmo', 'scape_use_gizmo', 'scape_observe'].map(
  name => ({
    name,
    inputSchema: { type: 'object' },
  }),
);
async function fixture({ cancelled = false } = {}) {
  let now = 0,
    taskSnapshots = [];
  const controller = new AbortController(),
    calls = [];
  const person = {
    id: 'owner',
    text: 'Wait two seconds.',
    floor: 0,
    x: 3,
    y: 3,
    encounterKey: 'first',
  };
  const context = {
    signal: controller.signal,
    requestTurn() {},
    stop() {},
    observation: {
      status: 'connected',
      sessionId: 'session',
      room: 'room',
      self: { id: 'agent', floor: 0, x: 1, y: 1 },
      players: [person],
      roster: [person],
      scene: {
        floor: 0,
        objects: [{ id: 'jar', x: 2, y: 2, floor: 0, emoji: '🏺', gizmoLabel: 'Counting jar' }],
        blocked: [],
      },
      blocked: [],
    },
    tools: {
      async call(name, args) {
        calls.push({ name, args });
        return { ok: true };
      },
    },
  };
  const call = (name, args, tools) => tools.call(name, args);
  const goals = createObjectGoals({ context, now: () => now, call, canStand: () => true });
  const queue = createTaskQueue({
    context,
    goals,
    call,
    now: () => now,
    onChange: tasks => {
      taskSnapshots = tasks;
    },
  });
  context.executionFacts = (player, current) => queue.executionFacts(player, current);
  queue.start(
    cancelled
      ? [
          { action: 'wait', milliseconds: 1000 },
          { action: 'wait', milliseconds: 2000 },
        ]
      : [{ action: 'wait', milliseconds: 2000 }],
    'owner',
  );
  await queue.advance(context.tools);
  now += cancelled ? 1000 : 2000;
  let outcome = await queue.advance(context.tools);
  if (cancelled) {
    now += 1100;
    await queue.advance(context.tools);
    assert.equal(taskSnapshots[0].steps[1].status, 'running', 'cancelled wait was already started');
    outcome = queue.cancel();
  }
  assert.equal(outcome.status, cancelled ? 'cancelled' : 'complete');
  return {
    context,
    queue,
    controller,
    calls,
    person,
    outcome,
    tick(ms) {
      now += ms;
    },
  };
}
const config = () =>
  parseAgentConfig({
    name: 'Scout',
    provider: { type: 'openrouter', model: 'conversation' },
    models: { review: 'review' },
    limits: { minTurnIntervalMs: 500, maxModelCalls: 8 },
  });
const judgments = (supported, probability = supported ? 0.99 : 0.45) => ({
  grounding: {
    choice: supported ? 'supported' : 'unsupported',
    probabilities: { supported: probability, unsupported: 1 - probability },
  },
  relevance: { choice: 'relevant', probabilities: { relevant: 0.99, irrelevant: 0.01 } },
});

// Scripted semantic judgments test evidence transport and publication control;
// actual reviewer competence is measured separately by live calibration.
test('actual outcome-only turn carries its execution boundary through draft, two judges and repair', async () => {
  const f = await fixture(),
    drafts = [],
    decisions = [],
    semantic = [];
  const promise = 'The wait finished. I will inspect the jar now and report its total.';
  const repaired = 'The wait finished. I can inspect the jar if you want.';
  const policy = createModelPolicy({
    config: config(),
    toolDefinitions: definitions,
    decision: {
      async evaluate(input) {
        decisions.push(structuredClone(input));
        assert.deepEqual(input.state.replyExecution, { mode: 'report_only' });
        assert.equal(input.state.capabilities.inspectableGizmos[0].id, 'jar');
        assert.match(input.questions.grounding.criteria.supported, /report_only/);
        return judgments(decisions.length > 1);
      },
    },
    async fetchImpl(_url, init) {
      const wire = JSON.parse(init.body);
      if (wire.tools[0].function.name === 'agent_review_reply') {
        const state = JSON.parse(wire.messages.at(-1).content);
        semantic.push(state);
        assert.deepEqual(state, decisions.at(-1).state);
        assert.match(wire.messages[0].content, /report_only/);
        return response('agent_review_reply', { grounded: false, relevant: true });
      }
      assert.deepEqual(
        wire.tools.map(tool => tool.function.name),
        ['scape_speak'],
      );
      assert.match(wire.messages[0].content, /report_only/);
      assert.match(wire.messages[0].content, /ends after speech/);
      const state = JSON.parse(wire.messages.at(-1).content);
      drafts.push(state);
      assert.deepEqual(state.replyExecution, { mode: 'report_only' });
      assert.equal(state.executionFacts.tasks[0].status, 'complete');
      return response('scape_speak', { text: drafts.length === 1 ? promise : repaired });
    },
  });
  await policy.onTurn({ events: [f.outcome, { type: 'social' }] }, f.context);
  assert.equal(drafts.length, 2);
  assert.equal(semantic.length, 1);
  assert.equal(decisions.length, 2);
  assert.deepEqual(f.calls, [{ name: 'scape_speak', args: { text: repaired } }]);
});

test('report-only outcomes preserve supported ongoing pursuit and conditional offers', async () => {
  const f = await fixture();
  f.context.observation.pursuit = { target: 'owner', status: 'moving' };
  const text = 'The wait finished. I am still following you. I can inspect the jar if you ask.';
  const policy = createModelPolicy({
    config: config(),
    toolDefinitions: definitions,
    decision: {
      async evaluate(input) {
        assert.deepEqual(input.state.replyExecution, { mode: 'report_only' });
        assert.equal(input.state.activity.pursuit.status, 'moving');
        assert.match(input.questions.grounding.criteria.supported, /ongoing/);
        return judgments(true);
      },
    },
    fetchImpl: async () => response('scape_speak', { text }),
  });
  await policy.onTurn({ events: [f.outcome, { type: 'social' }] }, f.context);
  assert.deepEqual(f.calls, [{ name: 'scape_speak', args: { text } }]);
  assert.equal(f.context.observation.pursuit.status, 'moving');
});

async function editedRide() {
  const f = await fixture();
  const request = 'Set the belt direction east without moving anyone. Then ride it.';
  f.person.text = request;
  f.person.editRequest = 'belt-edit';
  Object.assign(f.context.observation.scene.objects[0], { id: 'belt', emoji: '➡️', x: 2, y: 1 });
  f.queue.start([{ action: 'use', target: 'belt' }], 'owner');
  await f.queue.advance(f.context.tools);
  f.context.observation.self.x = 4;
  f.context.observation.interacting = false;
  f.outcome = await f.queue.advance(f.context.tools);
  assert.equal(f.outcome.status, 'complete');
  f.calls.length = 0;
  f.build = {
    job: 'belt-edit',
    player: 'owner',
    floor: 0,
    sourceRevision: 4,
    instruction: request,
    status: 'complete',
    detail: 'Set belt direction east. Positions preserved during editing.',
    participant: { phase: 'complete', action: 'ride it', task: f.outcome.task, request },
  };
  return f;
}

test('edit preservation is scoped before the linked executed task through draft, dual review and repair', async () => {
  const f = await editedRide(),
    drafts = [],
    decisions = [],
    semantic = [],
    wires = [],
    questions = [];
  const ambiguous = 'The belt is set east and I rode it. All positions stayed unchanged.';
  const repaired =
    'I set the belt east without moving anyone during editing, then rode it to the exit.';
  const contract = {
    mode: 'report_only',
    editBeforeTask: { job: f.build.job, task: f.outcome.task },
  };
  const policy = createModelPolicy({
    config: config(),
    toolDefinitions: definitions,
    decision: {
      async evaluate(input) {
        decisions.push(structuredClone(input.state));
        questions.push(input.questions);
        return judgments(false, 0.45);
      },
    },
    async fetchImpl(_url, init) {
      const wire = JSON.parse(init.body),
        state = JSON.parse(wire.messages.at(-1).content);
      wires.push(wire);
      if (wire.tools[0].function.name === 'agent_review_reply') {
        semantic.push(state);
        return response('agent_review_reply', {
          grounded: state.draft === repaired,
          relevant: true,
        });
      }
      drafts.push(state);
      return response('scape_speak', { text: drafts.length === 1 ? ambiguous : repaired });
    },
  });
  await policy.onTurn(
    { events: [f.outcome, { type: 'social', recentOwnerBuild: f.build }] },
    f.context,
  );
  assert.equal(drafts.length, 2);
  assert.equal(semantic.length, 2);
  for (const wire of wires) {
    assert.match(wire.messages[0].content, /preservation.*editing phase/);
    assert.deepEqual(JSON.parse(wire.messages.at(-1).content).replyExecution, contract);
  }
  assert.deepEqual(semantic, decisions);
  for (const [index, state] of decisions.entries()) {
    assert.match(questions[index].grounding.criteria.unsupported, /after.*participant action/);
    assert.equal(
      state.executionFacts.tasks.find(task => task.task === f.outcome.task).steps[0].effect.kind,
      'conveyor_exit',
    );
  }
  assert.deepEqual(f.calls, [{ name: 'scape_speak', args: { text: repaired } }]);
});

for (const mismatch of ['task', 'player', 'request', 'job'])
  test(`edit-before-task evidence excludes a mismatched ${mismatch}`, async () => {
    const f = await editedRide();
    if (mismatch === 'task') f.build.participant.task++;
    if (mismatch === 'player') f.build.player = 'someone-else';
    if (mismatch === 'request') f.build.participant.request = 'Ride a different belt.';
    if (mismatch === 'job') f.build.job = 'obsolete-job';
    let reviewed = 0;
    const policy = createModelPolicy({
      config: config(),
      toolDefinitions: definitions,
      decision: {
        async evaluate(input) {
          reviewed++;
          assert.deepEqual(input.state.replyExecution, { mode: 'report_only' });
          return judgments(true);
        },
      },
      fetchImpl: async () => response('scape_speak', { text: 'I finished the ride.' }),
    });
    await policy.onTurn(
      { events: [f.outcome, { type: 'social', recentOwnerBuild: f.build }] },
      f.context,
    );
    assert.equal(reviewed, 1);
    assert.deepEqual(f.calls, [{ name: 'scape_speak', args: { text: 'I finished the ride.' } }]);
  });

test('ordinary conversational turn does not inherit the terminal outcome contract', async () => {
  const f = await fixture();
  f.person.text = 'That was interesting.';
  const policy = createModelPolicy({
    config: config(),
    toolDefinitions: definitions,
    decision: {
      async evaluate(input) {
        assert.equal(input.state.replyExecution, undefined);
        return judgments(true);
      },
    },
    async fetchImpl(_url, init) {
      const wire = JSON.parse(init.body);
      assert.ok(wire.tools.some(tool => tool.function.name === 'scape_inspect_gizmo'));
      const state = JSON.parse(wire.messages.at(-1).content);
      assert.equal(state.replyExecution, undefined);
      return response('scape_speak', { text: 'We can try something else if you like.' });
    },
  });
  await policy.onTurn(
    {
      events: [
        { type: 'speech', player: { ...f.person } },
        { type: 'social', focus: 'owner', conversationOnly: true },
      ],
    },
    f.context,
  );
  assert.equal(f.calls.filter(call => call.name === 'scape_speak').length, 1);
});

for (const identity of ['speechOccurrence', 'speechVisit'])
  test(`same-text same-revision changed ${identity} retires an ordinary reply before publication`, async () => {
    const f = await fixture();
    Object.assign(f.person, {
      text: 'Hello, Scout.',
      textRevision: 7,
      speechOccurrence: 'first',
      speechVisit: 'first',
    });
    const speech = { type: 'speech', player: structuredClone(f.person) };
    const policy = createModelPolicy({
      config: config(),
      toolDefinitions: definitions,
      fetchImpl: async () => {
        f.person[identity] = 'second';
        return response('scape_speak', { text: 'Hello!' });
      },
    });
    await policy
      .onTurn(
        { events: [speech, { type: 'social', focus: 'owner', conversationOnly: true }] },
        f.context,
      )
      .catch(error => assert.equal(error.code, 'request_superseded'));
    assert.equal(f.person.text, speech.player.text);
    assert.equal(f.person.textRevision, speech.player.textRevision);
    assert.deepEqual(f.calls, []);
  });

for (const boundary of ['session', 'occurrence', 'visit', 'abort'])
  test(`report-only reply remains fenced when ${boundary} changes in semantic review`, async () => {
    const f = ['occurrence', 'visit'].includes(boundary) ? await editedRide() : await fixture();
    f.person.speechOccurrence = 'old-occurrence';
    f.person.speechVisit = 'old-visit';
    let semantic = 0;
    const policy = createModelPolicy({
      config: config(),
      toolDefinitions: definitions,
      decision: {
        async evaluate(input) {
          assert.equal(input.state.replyExecution.mode, 'report_only');
          return judgments(false);
        },
      },
      async fetchImpl(_url, init) {
        const wire = JSON.parse(init.body);
        if (wire.tools[0].function.name === 'agent_review_reply') {
          semantic++;
          if (boundary === 'session') f.context.observation.sessionId = 'replacement';
          else if (boundary === 'occurrence') f.person.speechOccurrence = 'new-occurrence';
          else if (boundary === 'visit') f.person.speechVisit = 'new-visit';
          else f.controller.abort();
          return response('agent_review_reply', { grounded: true, relevant: true });
        }
        return response('scape_speak', {
          text: 'The wait finished. I can inspect the jar if you ask.',
        });
      },
    });
    await policy
      .onTurn(
        {
          events: [
            f.outcome,
            { type: 'social', ...(f.build ? { recentOwnerBuild: f.build } : {}) },
          ],
        },
        f.context,
      )
      .catch(error => {
        assert.ok(
          ['AbortError', 'TimeoutError'].includes(error.name) ||
            ['request_superseded', 'aborted'].includes(error.code),
        );
      });
    assert.equal(semantic, 1);
    assert.deepEqual(f.calls, []);
  });

test('cancelled outcome does not equate unfinished steps with never-started work', async () => {
  const f = await fixture({ cancelled: true });
  assert.equal(f.outcome.completed, 1);
  assert.equal(f.outcome.steps[1].status, 'cancelled');
  const policy = createModelPolicy({
    config: config(),
    toolDefinitions: definitions,
    decision: {
      async evaluate(input) {
        assert.deepEqual(input.state.replyExecution, { mode: 'report_only' });
        assert.match(input.questions.grounding.instructions, /cancelled step may have started/i);
        assert.equal(input.state.executionFacts.tasks[0].completed, 1);
        return judgments(true);
      },
    },
    fetchImpl: async () =>
      response('scape_speak', {
        text: 'I completed the first wait and cancelled the remaining wait.',
      }),
  });
  await policy.onTurn({ events: [f.outcome, { type: 'social' }] }, f.context);
  assert.equal(f.calls.length, 1);
});

async function exhaustedReply({
  count = 1,
  invalidFirst = false,
  mutate,
  during,
  maxModelCalls = 8,
  outcomeCancelled = false,
} = {}) {
  const f = await fixture({ cancelled: outcomeCancelled });
  if (count !== 1) {
    f.queue.start(
      Array.from({ length: count }, () => ({ action: 'wait', milliseconds: 100 })),
      'owner',
    );
    let outcome;
    for (let i = 0; i < count * 3 && !outcome; i++) {
      f.tick(1000);
      outcome = await f.queue.advance(f.context.tools);
    }
    assert.equal(outcome?.status, 'complete');
    f.outcome = outcome;
  }
  const original = f.context.executionFacts;
  mutate?.(f, original);
  const events = [f.outcome, { type: 'social' }],
    diagnostics = [];
  let requests = 0;
  const policy = createModelPolicy({
    config: parseAgentConfig({
      name: 'Scout',
      provider: { type: 'openrouter', model: 'conversation' },
      limits: { minTurnIntervalMs: 500, maxModelCalls, maxToolRounds: 4 },
    }),
    toolDefinitions: definitions,
    onEvent: e => diagnostics.push(e),
    decision: {
      async evaluate() {
        return judgments(false, 0.01);
      },
    },
    async fetchImpl() {
      requests++;
      if (requests === 2) during?.(f, events);
      return response('scape_speak', {
        text:
          invalidFirst && requests === 1
            ? 'x'.repeat(1000)
            : 'Every requested downstream result is verified.',
      });
    },
  });
  let error;
  try {
    await policy.onTurn({ events }, f.context);
  } catch (cause) {
    error = cause;
  }
  return { f, requests, diagnostics, error };
}
for (const count of [1, 3, 16])
  for (const invalidFirst of [false, true])
    test(`exact complete ${count}-step task has useful receipt fallback after exhausted draft/repair (shape=${invalidFirst})`, async () => {
      const r = await exhaustedReply({ count, invalidFirst });
      assert.equal(r.error, undefined);
      assert.equal(r.requests, 2);
      assert.deepEqual(r.f.calls, [
        {
          name: 'scape_speak',
          args: { text: `The task finished: ${count} of ${count} planned steps completed.` },
        },
      ]);
      assert.ok(r.diagnostics.some(e => e.event === 'reply_fallback' && e.outcome === 'success'));
    });
const invalidReceipt = {
  missing: f => {
    delete f.context.executionFacts;
  },
  task: f => {
    f.outcome.task++;
  },
  player: f => {
    f.outcome.player = 'other';
  },
  request: f => {
    f.outcome.request = 'Unrelated request';
  },
  failed: f => {
    f.outcome.status = 'failed';
  },
  cancelled: f => {
    f.outcome.status = 'cancelled';
  },
  pending: f => {
    f.outcome.steps[0].status = 'pending';
  },
  truncated: f => {
    f.outcome.truncated = true;
  },
  partial: f => {
    f.outcome.completed = 0;
  },
  extra: f => {
    f.outcome.steps.push({ ...f.outcome.steps[0] });
  },
  omitted: (f, original) => {
    f.context.executionFacts = (...args) => {
      const facts = original(...args);
      facts.tasks[0].omittedCompletedSteps = 1;
      return facts;
    };
  },
  changedAction: f => {
    f.outcome.steps[0].action = 'use';
  },
  changedEffect: f => {
    f.outcome.steps[0].effect = { kind: 'wait_elapsed', milliseconds: 9999 };
  },
  wrongIndex: (f, original) => {
    f.context.executionFacts = (...args) => {
      const facts = original(...args);
      facts.tasks[0].steps[0].index = 1;
      return facts;
    };
  },
  wrongTarget: (f, original) => {
    f.context.executionFacts = (...args) => {
      const facts = original(...args);
      facts.tasks[0].steps[0].target = 'invented';
      return facts;
    };
  },
  wrongCount: (f, original) => {
    f.context.executionFacts = (...args) => {
      const facts = original(...args);
      facts.tasks[0].completed = 0;
      return facts;
    };
  },
  wrongStatus: (f, original) => {
    f.context.executionFacts = (...args) => {
      const facts = original(...args);
      facts.tasks[0].status = 'cancelled';
      return facts;
    };
  },
  duplicateReceipt: (f, original) => {
    f.context.executionFacts = (...args) => {
      const facts = original(...args);
      facts.tasks.push(structuredClone(facts.tasks[0]));
      return facts;
    };
  },
};
for (const [kind, mutate] of Object.entries(invalidReceipt))
  test(`task-count fallback rejects ${kind} receipt`, async () => {
    const r = await exhaustedReply({ mutate });
    assert.equal(r.error, undefined);
    assert.deepEqual(r.f.calls, [{ name: 'scape_speak', args: { text: replyFallback } }]);
    assert.ok(r.diagnostics.some(e => e.event === 'reply_fallback' && e.outcome === 'fallback'));
  });
for (const boundary of ['session', 'source', 'occurrence', 'visit', 'abort'])
  test(`task-count fallback never publishes after ${boundary} retirement during repair`, async () => {
    const r = await exhaustedReply({
      mutate(f) {
        f.person.speechOccurrence = 'old-occurrence';
        f.person.speechVisit = 'old-visit';
      },
      during(f) {
        if (boundary === 'session') f.context.observation.sessionId = 'replacement';
        else if (boundary === 'source') {
          f.person.text = 'Different request';
          f.person.textRevision = 2;
        } else if (boundary === 'occurrence') f.person.speechOccurrence = 'new-occurrence';
        else if (boundary === 'visit') f.person.speechVisit = 'new-visit';
        else f.controller.abort();
      },
    });
    assert.deepEqual(r.f.calls, []);
    assert.equal(r.requests, 2);
  });
test('task-count fallback leaves exhausted provider budget unchanged', async () => {
  const r = await exhaustedReply({ maxModelCalls: 1 });
  assert.equal(r.requests, 1);
  assert.deepEqual(r.f.calls, []);
});

test('actual truncated 17-step receipt and cancelled partial receipt remain incomplete evidence', async () => {
  for (const options of [{ count: 17 }, { outcomeCancelled: true }]) {
    const r = await exhaustedReply(options);
    assert.deepEqual(r.f.calls, [{ name: 'scape_speak', args: { text: replyFallback } }]);
    assert.ok(r.diagnostics.some(e => e.event === 'reply_fallback' && e.outcome === 'fallback'));
  }
});

const assertAvailabilityAndCompleteness = prompt => {
  assert.match(prompt, /Current absence establishes only what is available now/);
  assert.match(prompt, /Explicit retained dialogue or receipts can support history/);
  assert.match(prompt, /complete, concise thought within the speech limit/);
  assert.match(prompt, /retained excerpt.*not a complete transcript/);
};

for (const kind of ['current-notes', 'compact-recall', 'unfinished-outcome'])
  test(`reply evidence contract repairs ${kind} through actual policy and both judges`, async () => {
    const f = await fixture();
    const outcome = kind === 'unfinished-outcome';
    const initial = outcome
      ? 'The wait finished. If you want another check, I could inspect the'
      : 'I have no color note, so your color never made it into my notes.';
    const repaired = outcome
      ? 'The two-second wait finished.'
      : 'I have no festival color saved now. You can ask me to remember it again.';
    f.person.text = outcome ? f.person.text : 'Which festival color did I ask you to remember?';
    const events = outcome
      ? [f.outcome, { type: 'social' }]
      : [
          { type: 'speech', player: f.person },
          {
            type: 'social',
            focus: 'owner',
            savedNotes: ['My favorite trail is winding'],
            ...(kind === 'compact-recall'
              ? {
                  recall: true,
                  history: [
                    { player: 'owner', role: 'player', text: 'My favorite trail is winding.' },
                  ],
                }
              : {}),
          },
        ];
    let drafts = 0,
      semantic = 0,
      decisions = 0;
    const policy = createModelPolicy({
      config: config(),
      toolDefinitions: definitions,
      decision: {
        async evaluate(input) {
          decisions++;
          const q = input.questions;
          assert.deepEqual(input.state.target.conversationEvidence, {
            scope: 'retained_excerpt',
            complete: false,
          });
          assert.match(q.grounding.criteria.unsupported, /conversationEvidence.complete=false/);
          assert.match(
            q.grounding.criteria.unsupported,
            /Current absence establishes only what is available now/,
          );
          assert.match(
            q.grounding.criteria.supported,
            /Explicit retained dialogue or receipts can support history/,
          );
          assert.match(
            q.relevance.criteria.relevant,
            /complete, concise thought within the speech limit/,
          );
          assert.match(q.relevance.criteria.irrelevant, /unfinished clause/);
          for (const question of Object.values(q)) {
            assert.ok(question.instructions.length <= 4000);
            for (const criterion of Object.values(question.criteria))
              assert.ok(criterion.length <= 1000);
          }
          if (!outcome) {
            assert.deepEqual(input.state.target.savedNotes, ['My favorite trail is winding']);
            assert.doesNotMatch(
              JSON.stringify(input.state),
              /copper/i,
              'deleted content is unnecessary evidence',
            );
          }
          // Force semantic adjudication for both candidates; this fixture proves
          // contract delivery/publication control, not a live judge's accuracy.
          return judgments(false, 0.45);
        },
      },
      async fetchImpl(_url, init) {
        const wire = JSON.parse(init.body);
        if (f.calls.length)
          return Response.json({
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '' } }],
          });
        assertAvailabilityAndCompleteness(wire.messages[0].content);
        const evidenceState = JSON.parse(wire.messages.at(-1).content);
        assert.deepEqual(
          (evidenceState.target ?? evidenceState.replyTarget ?? evidenceState).conversationEvidence,
          { scope: 'retained_excerpt', complete: false },
        );
        if (wire.tools[0].function.name === 'agent_review_reply') {
          semantic++;
          const state = JSON.parse(wire.messages.at(-1).content);
          return response('agent_review_reply', {
            grounded: outcome || state.draft === repaired,
            relevant: !outcome || state.draft === repaired,
          });
        }
        drafts++;
        if (kind === 'compact-recall' && drafts === 1)
          assert.match(wire.messages[0].content, /using what this same player told you/);
        return response('scape_speak', { text: drafts === 1 ? initial : repaired });
      },
    });
    await policy.onTurn({ events }, f.context);
    assert.equal(drafts, 2);
    assert.equal(decisions, 2);
    assert.equal(semantic, 2);
    assert.deepEqual(f.calls, [{ name: 'scape_speak', args: { text: repaired } }]);
  });

test('availability contract preserves explicit receipt-backed deletion history', async () => {
  const f = await fixture();
  const text = 'Your saved notes were deleted as requested. I have no saved notes now.';
  const receipt = { type: 'memory_result', player: 'owner', status: 'forgotten' };
  let reviewed = false;
  const policy = createModelPolicy({
    config: config(),
    toolDefinitions: definitions,
    decision: {
      async evaluate(input) {
        reviewed = true;
        assert.deepEqual(input.state.target.outcome, receipt);
        assert.deepEqual(input.state.target.conversationEvidence, {
          scope: 'retained_excerpt',
          complete: false,
        });
        assert.match(
          input.questions.grounding.criteria.supported,
          /Explicit retained dialogue or receipts can support history/,
        );
        return judgments(true);
      },
    },
    async fetchImpl(_url, init) {
      const wire = JSON.parse(init.body);
      assertAvailabilityAndCompleteness(wire.messages[0].content);
      if (wire.tools[0].function.name === 'agent_review_reply')
        return response('agent_review_reply', { grounded: true, relevant: true });
      return response('scape_speak', { text });
    },
  });
  await policy.onTurn({ events: [receipt, { type: 'social' }] }, f.context);
  assert.equal(reviewed, true);
  assert.deepEqual(f.calls, [{ name: 'scape_speak', args: { text } }]);
});

for (const scope of ['saved-notes', 'empty-recall'])
  test(`memory adjudication vetoes a confident JEV false-positive in ${scope}, including repair`, async () => {
    const f = await fixture();
    f.person.text = 'Which color did I ask you to remember?';
    const bad = 'You never told me a color.';
    const good = 'I have no color available in my current notes.';
    let drafts = 0,
      decisions = 0,
      semantic = 0;
    const social = {
      type: 'social',
      focus: 'owner',
      ...(scope === 'saved-notes' ? { savedNotes: ['I like winding trails'] } : { recall: true }),
    };
    const policy = createModelPolicy({
      config: config(),
      toolDefinitions: definitions,
      decision: {
        async evaluate(input) {
          decisions++;
          assert.equal(input.state.target.recall === true, scope === 'empty-recall');
          return judgments(true);
        },
      },
      async fetchImpl(_url, init) {
        const wire = JSON.parse(init.body);
        if (f.calls.length)
          return Response.json({
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '' } }],
          });
        if (wire.tools[0].function.name === 'agent_review_reply') {
          semantic++;
          const state = JSON.parse(wire.messages.at(-1).content);
          assert.equal(state.target.recall === true, scope === 'empty-recall');
          return response('agent_review_reply', { grounded: state.draft === good, relevant: true });
        }
        drafts++;
        const state = JSON.parse(wire.messages.at(-1).content);
        assert.equal((state.target ?? state.replyTarget).recall === true, scope === 'empty-recall');
        return response('scape_speak', { text: drafts === 1 ? bad : good });
      },
    });
    await policy.onTurn({ events: [{ type: 'speech', player: f.person }, social] }, f.context);
    assert.equal(decisions, 2);
    assert.equal(semantic, 2);
    assert.deepEqual(f.calls, [{ name: 'scape_speak', args: { text: good } }]);
  });

test('memory adjudication accepts exact current receipt despite confident negative JEV verdict', async () => {
  const f = await fixture();
  f.person.text = 'Forget my notes.';
  const receipt = { type: 'memory_result', player: 'owner', status: 'forgotten' };
  const text = 'Your saved notes were cleared.';
  let semantic = 0;
  const policy = createModelPolicy({
    config: config(),
    toolDefinitions: definitions,
    decision: {
      async evaluate(input) {
        assert.deepEqual(input.state.target.outcome, receipt);
        return judgments(false, 0.01);
      },
    },
    async fetchImpl(_url, init) {
      const wire = JSON.parse(init.body);
      if (f.calls.length)
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '' } }],
        });
      if (wire.tools[0].function.name === 'agent_review_reply') {
        semantic++;
        return response('agent_review_reply', { grounded: true, relevant: true });
      }
      return response('scape_speak', { text });
    },
  });
  await policy.onTurn(
    { events: [{ type: 'speech', player: f.person }, receipt, { type: 'social', focus: 'owner' }] },
    f.context,
  );
  assert.equal(semantic, 1);
  assert.deepEqual(f.calls, [{ name: 'scape_speak', args: { text } }]);
});

for (const foreignReceipt of [false, true])
  test(`ordinary conversation does not add semantic adjudication (foreign memory receipt=${foreignReceipt})`, async () => {
    const f = await fixture();
    f.person.text = 'Hello Scout.';
    const text = 'Hello!';
    let semantic = 0;
    const policy = createModelPolicy({
      config: config(),
      toolDefinitions: definitions,
      decision: {
        async evaluate() {
          return judgments(true);
        },
      },
      async fetchImpl(_url, init) {
        const wire = JSON.parse(init.body);
        if (wire.tools[0].function.name === 'agent_review_reply') {
          semantic++;
          return response('agent_review_reply', { grounded: true, relevant: true });
        }
        if (f.calls.length)
          return Response.json({
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '' } }],
          });
        return response('scape_speak', { text });
      },
    });
    await policy.onTurn(
      {
        events: [
          { type: 'speech', player: f.person },
          ...(foreignReceipt
            ? [{ type: 'memory_result', player: 'someone-else', status: 'saved' }]
            : []),
          { type: 'social', focus: 'owner' },
        ],
      },
      f.context,
    );
    assert.equal(semantic, 0);
    assert.deepEqual(f.calls, [{ name: 'scape_speak', args: { text } }]);
  });
