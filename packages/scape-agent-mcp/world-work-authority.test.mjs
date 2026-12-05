import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerWorkHandler } from './world-work.mjs';

function fixture({ mode = 'stable', legacy = false } = {}) {
  const observation = {
    sessionId: 'session',
    self: { id: 'agent', floor: 0, x: 0, y: 0 },
    players: [],
    scene: { floor: 0, objects: [] },
    limits: legacy ? {} : { requestContext: 1 },
    ownerNotes: { generation: 1 },
  };
  const source = new AbortController();
  const authority = { requestContext: { version: 1, notesGeneration: 1 }, signal: source.signal };
  const retirements = [],
    submissions = [],
    speeches = [],
    receipts = [],
    wires = [],
    scopes = [];
  let reviewStarted;
  const reviewing = new Promise(resolve => {
    reviewStarted = resolve;
  });
  let inspections = 0,
    currentJob = 'accepted-job',
    step = 0,
    revision = 2,
    active = true,
    work;
  const view = () =>
    active
      ? {
          job: currentJob,
          chat: true,
          floor: 0,
          step,
          revision,
          instruction:
            mode === 'multi-group' || mode === 'between-groups'
              ? 'Move the blue square two tiles east.'
              : 'Move the blue square one tile east.',
          items: [{ id: `${2 + step},2,🟦`, x: 2 + step, y: 2, emoji: '🟦' }],
          palette: [],
        }
      : {};
  work = ownerWorkHandler({
    config: {
      provider: { type: 'openrouter', model: 'fixture', baseUrl: 'https://model.invalid' },
      limits: { maxModelCalls: 8, maxOutputTokens: 512, turnTimeoutMs: 1000 },
    },
    budget: { calls: 0 },
    signal: new AbortController().signal,
    log() {},
    getObservation: () => observation,
    authorityForJob(job, inspected) {
      scopes.push({ job, inspected });
      if (mode === 'throwing-admission')
        throw Object.assign(new Error('Admission retired'), { code: 'request_superseded' });
      return mode.startsWith('missing') || legacy ? undefined : authority;
    },
    onFinished(...args) {
      receipts.push(args);
    },
    tools: {
      async call(name, args, options = {}) {
        if (name === 'scape_speak') {
          speeches.push(args);
          return { ok: true };
        }
        if (args.action === 'inspect') {
          if (++inspections === 2 && mode === 'missing-replaced') currentJob = 'replacement-job';
          if (inspections === 2 && mode === 'missing-cancelled') active = false;
          return view();
        }
        if (args.status === 'blocked') {
          retirements.push({ args: structuredClone(args), context: options.requestContext });
          if (mode === 'missing-cleanup-retry' && retirements.length === 1)
            throw Object.assign(new Error('Temporary connection failure'), {
              code: 'connection_lost',
            });
          if (mode === 'missing-cursor-race' && retirements.length === 1) {
            step++;
            revision++;
            throw Object.assign(new Error('A prior group committed'), {
              code: 'assignment_changed',
            });
          }
          if (mode === 'missing-generation-race' && retirements.length === 1) {
            observation.ownerNotes.generation++;
            throw Object.assign(new Error('Current cleanup generation changed'), {
              code: 'notes_generation',
            });
          }
          assert.equal(args.job, 'accepted-job');
          assert.equal(args.step, step);
          assert.equal(args.operations, undefined, 'retirement cannot edit the scene');
          active = false;
          if (mode === 'missing-lost-ack' && retirements.length === 1)
            throw Object.assign(new Error('Response lost after commit'), {
              code: 'connection_lost',
            });
          return { status: 'blocked', step, revision, detail: args.detail };
        }
        submissions.push({
          args: structuredClone(args),
          options: structuredClone({ requestContext: options.requestContext }),
        });
        active = !!args.more;
        step++;
        revision++;
        if (mode === 'after-commit') observation.ownerNotes.generation++;
        return { status: args.more ? 'working' : 'complete', revision };
      },
    },
    async fetchImpl(_url, options) {
      const wire = JSON.parse(options.body),
        name = wire.tools[0].function.name;
      wires.push(wire);
      if (mode === 'while-pending' && name === 'review_owner_request') {
        reviewStarted();
        await new Promise((_, reject) =>
          options.signal.addEventListener('abort', () => reject(options.signal.reason), {
            once: true,
          }),
        );
      }
      if (
        (mode === 'during-draft' && name !== 'review_owner_request') ||
        (mode === 'during-review' && name === 'review_owner_request')
      )
        observation.ownerNotes.generation = 2;
      if (mode === 'dependency-retired' && name === 'review_owner_request') source.abort();
      const args =
        name === 'review_owner_request'
          ? {
              verdict:
                (mode === 'multi-group' || mode === 'between-groups') && step === 0
                  ? 'valid_progress'
                  : 'complete',
            }
          : {
              operations: [{ op: 'move', ids: ['s0'], dx: 1, dy: 0 }],
              more: (mode === 'multi-group' || mode === 'between-groups') && step === 0,
              afterBuild: null,
            };
      return Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'choice',
                  function: {
                    name: name === 'review_owner_request' ? name : 'finish',
                    arguments: JSON.stringify(args),
                  },
                },
              ],
            },
          },
        ],
      });
    },
  });
  return {
    work,
    retirements,
    isActive: () => active,
    observation,
    authority,
    source,
    submissions,
    speeches,
    receipts,
    wires,
    scopes,
    reviewing,
  };
}

test('accepted build pins private generation across every group without placing authority in model input', async () => {
  const f = fixture({ mode: 'multi-group' });
  await f.work(true);
  f.authority.requestContext.notesGeneration = 99;
  f.observation.players = [{ id: 'owner', text: 'How are you?', speechOccurrence: 'new-speech' }];
  await f.work(true);
  assert.equal(f.submissions.length, 2);
  assert.equal(f.scopes.length, 1, 'accepted job authority is captured once, never resampled');
  assert.deepEqual(
    f.submissions.map(row => row.options.requestContext),
    [
      { version: 1, notesGeneration: 1 },
      { version: 1, notesGeneration: 1 },
    ],
  );
  for (const wire of f.wires)
    assert.doesNotMatch(JSON.stringify(wire), /notesGeneration|requestContext/);
  assert.equal(f.receipts.length, 1);
});

test('a new observation retires an in-flight build review before its provider returns', async () => {
  const f = fixture({ mode: 'while-pending' });
  const running = f.work(true);
  await f.reviewing;
  f.observation.ownerNotes.generation = 2;
  f.work(true);
  await running;
  assert.deepEqual(f.submissions, []);
  assert.deepEqual(f.speeches, []);
});

for (const mode of ['during-draft', 'during-review', 'dependency-retired'])
  test(`retired build authority blocks all future edits: ${mode}`, async () => {
    const f = fixture({ mode });
    await f.work(true);
    await f.work(true);
    assert.deepEqual(f.submissions, []);
    assert.deepEqual(f.speeches, []);
    assert.equal(f.receipts.length, 1, 'only an unfinished-result receipt is allowed');
    assert.equal(f.receipts[0][1], 'blocked');
    assert.equal(f.receipts[0][2], undefined, 'cleanup never schedules a participant action');
    assert.equal(f.isActive(), false);
    assert.equal(f.scopes.length, 1);
  });

test('deletion between build groups preserves the accepted first group and prevents a fresh-generation continuation', async () => {
  const f = fixture({ mode: 'between-groups' });
  await f.work(true);
  assert.equal(f.submissions.length, 1);
  const requests = f.wires.length;
  f.observation.ownerNotes.generation = 2;
  f.authority.requestContext.notesGeneration = 2;
  await f.work(true);
  assert.equal(f.submissions.length, 1);
  assert.equal(f.wires.length, requests);
  assert.equal(f.scopes.length, 1);
  assert.equal(f.submissions[0].args.operations[0].op, 'move');
  assert.equal(f.submissions[0].options.requestContext.notesGeneration, 1);
  assert.equal(f.retirements.length, 1);
  assert.equal(f.retirements[0].args.step, 1, 'cleanup retains the committed cursor');
  assert.equal(f.isActive(), false);
  assert.equal(f.receipts.at(-1)[1], 'blocked');
});

test('deletion racing an accepted commit does not replay, roll back, publish or launch its follow-up', async () => {
  const f = fixture({ mode: 'after-commit' });
  await f.work(true);
  await f.work(true);
  assert.equal(f.submissions.length, 1, 'authority-accepted physical edit remains committed');
  assert.equal(f.submissions[0].args.operations[0].op, 'move');
  assert.deepEqual(f.speeches, []);
  assert.deepEqual(f.receipts, [], 'retired completion cannot schedule participant continuation');
});

for (const mode of ['missing', 'throwing-admission'])
  test(`negotiated chat work fails closed when accepted authority is ${mode}`, async () => {
    const f = fixture({ mode });
    await f.work(true);
    await f.work(true);
    assert.deepEqual(f.submissions, []);
    assert.deepEqual(f.wires, []);
    assert.equal(f.scopes.length, 1);
  });

test('legacy work without negotiated authority retains its existing execution path', async () => {
  const f = fixture({ legacy: true });
  await f.work(true);
  assert.equal(f.submissions.length, 1);
  assert.equal(f.submissions[0].options.requestContext, undefined);
  assert.equal(f.receipts.length, 1);
});

for (const mode of ['missing', 'throwing-admission'])
  test(`BUG-646: orphaned ${mode} authority releases the persistent build without edits`, async () => {
    const f = fixture({ mode });
    await f.work(true);
    assert.equal(f.isActive(), false, 'the server job must not remain permanently working');
    assert.equal(f.retirements.length, 1);
    assert.deepEqual(f.submissions, []);
    assert.deepEqual(f.wires, []);
    assert.equal(f.retirements[0].args.job, 'accepted-job');
    assert.deepEqual(f.retirements[0].context, { version: 1, notesGeneration: 1 });
    await f.work(true);
    assert.equal(f.retirements.length, 1, 'settled cleanup is not replayed');
  });

test('BUG-646: failed cleanup request is retried without resuming a retired planner', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture({ mode: 'missing-cleanup-retry' });
  await f.work(true);
  assert.equal(f.isActive(), true);
  t.mock.timers.tick(5001);
  await f.work(true);
  assert.equal(f.isActive(), false, 'transient cleanup failure must not strand the job');
  assert.equal(f.retirements.length, 2);
  assert.deepEqual(f.wires, []);
  assert.deepEqual(f.submissions, []);
});

for (const mode of ['missing-replaced', 'missing-cancelled'])
  test(`BUG-646: retirement cannot overwrite ${mode} assignment state`, async () => {
    const f = fixture({ mode });
    await f.work(true);
    assert.deepEqual(f.retirements, []);
    assert.deepEqual(f.submissions, []);
    assert.deepEqual(f.receipts, []);
    assert.equal(f.isActive(), mode === 'missing-replaced');
  });

test('BUG-646: committed cleanup with a lost acknowledgement reconciles without pending work', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture({ mode: 'missing-lost-ack' });
  await f.work(true);
  assert.equal(f.isActive(), false, 'the first cleanup committed');
  assert.equal(f.receipts.length, 0, 'a lost acknowledgement is not confirmation');
  t.mock.timers.tick(5001);
  await f.work(false);
  assert.equal(f.retirements.length, 2);
  assert.deepEqual(
    f.retirements[0].args,
    f.retirements[1].args,
    'replay the exact terminal request',
  );
  assert.equal(f.receipts.length, 1);
  assert.equal(f.receipts[0][1], 'blocked');
  assert.deepEqual(f.wires, []);
  assert.deepEqual(f.submissions, []);
  await f.work(false);
  assert.equal(f.receipts.length, 1, 'report the verified outcome once');
});

for (const mode of ['missing-cursor-race', 'missing-generation-race'])
  test(`BUG-646: cleanup rechecks ${mode} without resuming edits`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = fixture({ mode });
    await f.work(true);
    assert.equal(f.isActive(), true);
    t.mock.timers.tick(5001);
    await f.work(true);
    assert.equal(f.isActive(), false);
    assert.equal(f.retirements.length, 2);
    assert.equal(f.retirements[1].args.step, mode === 'missing-cursor-race' ? 1 : 0);
    assert.equal(
      f.retirements[1].context.notesGeneration,
      mode === 'missing-generation-race' ? 2 : 1,
    );
    assert.equal(f.receipts.length, 1);
    assert.deepEqual(f.submissions, []);
    assert.deepEqual(f.wires, []);
  });
