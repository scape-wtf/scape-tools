import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRemoteConversationNotes,
  openAgentConversationNotes,
  awaitNotesHost,
} from './remote-notes.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const owner = { player: 'owner-player', key: 'stable-owner' };
const note = (text = 'I prefer quiet gardens.') => ({
  id: 'note-one',
  text,
  room: 'garden',
  createdAt: 1,
  updatedAt: 1,
});
function fixture({ enabled = true, notes = [note()] } = {}) {
  let response = { enabled, generation: 1, allowed: true, owner, notes },
    handler;
  const calls = [];
  const store = createRemoteConversationNotes({
    tools: {
      async call(name, args, options) {
        calls.push({ name, args: structuredClone(args), options });
        const result = handler ? await handler(args, options) : structuredClone(response);
        return ['remember', 'forget'].includes(args.action) && !Object.hasOwn(result, 'receipt')
          ? {
              ...result,
              receipt: {
                operationId: args.operationId,
                action: args.action,
                generation: result.generation,
                changed: true,
              },
            }
          : result;
      },
    },
  });
  const observation = {
    status: 'connected',
    sessionId: 'session',
    room: 'garden',
    limits: { ownerNotes: 1 },
    ownerNotes: { enabled, generation: 1, allowed: true, owner },
    players: [{ id: owner.player, encounterKey: owner.key }],
  };
  store.observe(observation);
  const scope = store.scope({ origin: 'https://scape.wtf', room: 'garden', agent: 'Fern' });
  scope.select(owner.key);
  const options = () => ({
    requestContext: {
      version: 1,
      notesGeneration: store.authority()?.notesGeneration,
      source: { player: owner.player, speechOccurrence: 'speech-one', speechVisit: 'visit-one' },
    },
  });
  return {
    store,
    scope,
    observation,
    calls,
    options,
    respond(value) {
      response = value;
    },
    intercept(value) {
      handler = value;
    },
  };
}

test('remote notes expose text only to the exact owner key and retain stable backend scope across rooms/names', async () => {
  const f = fixture();
  assert.deepEqual(f.scope.list(owner.key), []);
  await f.scope.refresh(f.options());
  assert.deepEqual(f.scope.list(owner.key), [note().text]);
  assert.deepEqual(f.scope.list('visitor'), []);
  assert.deepEqual(f.scope.list(), []);
  assert.deepEqual(f.store.scope({ room: 'another', agent: 'Renamed' }).list(owner.key), [
    note().text,
  ]);
  assert.equal(f.calls[0].name, 'scape_memory');
  assert.deepEqual(f.calls[0].args, { action: 'read' });
  assert.equal(f.calls[0].options.requestContext.notesGeneration, 1);
  assert.deepEqual(f.store.list(), [note()]);
  assert.equal(JSON.stringify(f.scope.list(owner.key)).includes('note-one'), false);
});

test('shared runner selects advertised remote notes and required remote support fails closed', async () => {
  const f = fixture();
  const store = await openAgentConversationNotes({
    observation: f.observation,
    tools: {
      call: async () => {
        throw new Error('Selection must not read private notes');
      },
    },
    directory: '/not-a-local-memory-directory',
    requireRemoteNotes: true,
  });
  assert.deepEqual(store.authority(), { version: 1, notesGeneration: 1 });
  await store.close();
  await assert.rejects(
    openAgentConversationNotes({ observation: { limits: {} }, requireRemoteNotes: true }),
    /does not support authenticated owner notes/,
  );
});

test('ordinary CLI notes retain their private local store when remote capability is absent', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'scape-legacy-notes-'));
  const store = await openAgentConversationNotes({ observation: { limits: {} }, directory });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const notes = store.scope({ origin: 'https://scape.wtf', room: 'garden', agent: 'Fern' });
  await notes.remember('local-player', 'A local preference');
  assert.deepEqual(notes.list('local-player'), ['A local preference']);
  assert.equal(store.authority, undefined);
});

test('notes bootstrap waits for Worker welcome before selecting negotiated remote support', async () => {
  const f = fixture();
  f.observation.self = { id: 'agent' };
  const calls = [];
  const tools = {
    async call(name, args, options) {
      calls.push({ name, args, options });
      return f.observation;
    },
  };
  const observation = await awaitNotesHost({
    observation: { status: 'connecting', self: null, revision: 4 },
    tools,
  });
  const store = await openAgentConversationNotes({ observation, tools, requireRemoteNotes: true });
  assert.deepEqual(store.authority(), { version: 1, notesGeneration: 1 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'scape_observe');
  assert.deepEqual(calls[0].args, { afterRevision: 4, waitMs: 1000 });
  assert.equal(calls[0].options.signal.aborted, false);
  await store.close();
  const unsupported = await awaitNotesHost({
    observation: { status: 'connected', self: { id: 'agent' }, limits: {} },
    tools,
  });
  await assert.rejects(
    openAgentConversationNotes({ observation: unsupported, tools, requireRemoteNotes: true }),
    /does not support authenticated owner notes/,
  );
  assert.equal(calls.length, 1, 'a fully connected legacy host is rejected without a polling loop');
});

test('notes bootstrap propagates owner shutdown before observation or local fallback', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    awaitNotesHost({
      observation: { status: 'connecting' },
      signal: controller.signal,
      tools: {
        call() {
          assert.fail('aborted bootstrap must not observe');
        },
      },
    }),
    { name: 'AbortError' },
  );
});

test('generation changes synchronously clear text and retire every existing note dependency', async () => {
  const f = fixture();
  await f.scope.refresh();
  const watch = f.scope.watch(owner.key),
    first = watch.signal;
  f.observation.ownerNotes.generation = 2;
  f.store.observe(f.observation);
  assert.equal(first.aborted, true);
  assert.notEqual(watch.signal, first);
  assert.deepEqual(f.scope.list(owner.key), []);
  assert.deepEqual(f.scope.authority(), { version: 1, notesGeneration: 2 });
  watch.close();
});

test('switching speakers retires owner-derived context without changing durable generation', async () => {
  const f = fixture();
  assert.equal(f.scope.ownerOnly, true);
  await f.scope.refresh();
  const watch = f.scope.watch(owner.key),
    before = watch.signal;
  f.scope.select('visible-visitor');
  assert.equal(before.aborted, true);
  assert.deepEqual(f.scope.authority(), { version: 1, notesGeneration: 1 });
  assert.deepEqual(f.scope.list(owner.key), []);
  assert.deepEqual(f.scope.list('visible-visitor'), []);
  await f.scope.refresh();
  assert.equal(f.calls.length, 1, 'visitor turn never reloads owner notes');
  f.scope.select(owner.key);
  assert.deepEqual(f.scope.list(owner.key), [], 'owner return requires a fresh scoped read');
  await f.scope.refresh();
  assert.deepEqual(f.scope.list(owner.key), [note().text]);
  f.scope.select(undefined);
  assert.deepEqual(f.scope.list(owner.key), []);
});

for (const reason of ['departure', 'identity', 'session', 'disabled', 'unsupported'])
  test(`remote note cache retires on ${reason}`, async () => {
    const f = fixture();
    await f.scope.refresh();
    const signal = f.scope.watch(owner.key).signal;
    if (reason === 'departure') f.observation.players = [];
    if (reason === 'identity') f.observation.players[0].encounterKey = 'different-owner';
    if (reason === 'session') f.observation.sessionId = 'next-session';
    if (reason === 'disabled') f.observation.ownerNotes.enabled = false;
    if (reason === 'unsupported') delete f.observation.limits.ownerNotes;
    f.store.observe(f.observation);
    assert.equal(signal.aborted, true);
    assert.deepEqual(f.scope.list(owner.key), []);
  });

test('a delayed read cannot restore notes after owner departure', async () => {
  const f = fixture();
  let finish;
  f.intercept(
    () =>
      new Promise(resolve => {
        finish = resolve;
      }),
  );
  const read = f.scope.refresh();
  f.observation.players = [];
  f.store.observe(f.observation);
  finish({ enabled: true, generation: 1, allowed: true, owner, notes: [note()] });
  await assert.rejects(read, { code: 'request_superseded' });
  assert.deepEqual(f.scope.list(owner.key), []);
  await f.scope.refresh();
  assert.equal(f.calls.length, 1, 'absence never requests private note text');
});

test('explicit remember enables a disabled store with private source, CAS and one operation identity', async () => {
  const f = fixture({ enabled: false, notes: [] });
  await f.scope.refresh();
  const watch = f.scope.watch(owner.key),
    prior = watch.signal;
  let finish;
  f.intercept(
    () =>
      new Promise(resolve => {
        finish = resolve;
      }),
  );
  const saving = f.scope.remember(owner.key, note().text, f.options());
  assert.equal(prior.aborted, true);
  assert.equal(watch.pending, true);
  const write = f.calls.at(-1);
  assert.equal(write.args.action, 'remember');
  assert.equal(write.args.expectedGeneration, 1);
  assert.match(write.args.operationId, /^[a-f0-9-]{36}$/);
  assert.equal(write.args.source, undefined);
  assert.equal(write.args.requestContext, undefined);
  assert.equal(write.options.requestContext.source.speechOccurrence, 'speech-one');
  assert.equal(write.options.requestContext.ownerControl, undefined);
  finish({ enabled: true, generation: 2, allowed: true, owner, notes: [note()] });
  await saving;
  assert.equal(watch.pending, false);
  assert.deepEqual(f.scope.list(owner.key), [note().text]);
  f.store.observe(f.observation);
  assert.deepEqual(
    f.scope.authority(),
    { version: 1, notesGeneration: 2 },
    'older observations cannot restore prior generation',
  );
  assert.deepEqual(f.scope.list(owner.key), [note().text]);
});

test('chat operations cannot smuggle the private owner-dashboard capability', async () => {
  const f = fixture();
  const options = f.options();
  options.requestContext.ownerControl = true;
  f.respond({ enabled: true, generation: 2, allowed: true, owner, notes: [] });
  await f.scope.forget(owner.key, options);
  assert.equal(f.calls[0].options.requestContext.ownerControl, undefined);
  assert.deepEqual(f.calls[0].options.requestContext.source, options.requestContext.source);
});

test('remote mutations reject another visitor, missing source and stale generation before transport', async () => {
  const f = fixture();
  await assert.rejects(f.scope.remember('visitor', 'A preference', f.options()));
  await assert.rejects(f.scope.remember(owner.key, 'A preference'));
  await assert.rejects(
    f.scope.forget(owner.key, {
      requestContext: { ...f.options().requestContext, notesGeneration: 0 },
    }),
    { code: 'request_superseded' },
  );
  assert.deepEqual(f.calls, []);
});

test('failed deletion invalidates cached context and is never automatically retried', async () => {
  const f = fixture();
  await f.scope.refresh();
  const prior = f.scope.watch(owner.key).signal;
  f.intercept(() => {
    throw Object.assign(new Error('conflict'), { code: 'request_superseded' });
  });
  await assert.rejects(f.scope.forget(owner.key, f.options()), { code: 'request_superseded' });
  assert.equal(prior.aborted, true);
  assert.deepEqual(f.scope.list(owner.key), []);
  assert.equal(f.calls.filter(call => call.args.action === 'forget').length, 1);
});

for (const defect of [
  'unchanged-generation',
  'missing-note',
  'wrong-receipt',
  'missing-receipt',
  'not-forgotten',
])
  test(`remote mutations cannot claim success with ${defect}`, async () => {
    const f = fixture();
    f.intercept(args => ({
      enabled: true,
      generation: defect === 'unchanged-generation' ? 1 : 2,
      allowed: true,
      owner,
      notes: defect === 'missing-note' ? [] : [note()],
      ...(defect === 'missing-receipt'
        ? { receipt: null }
        : defect === 'wrong-receipt'
          ? { receipt: { operationId: 'another-operation', action: args.action, generation: 2 } }
          : {}),
    }));
    await assert.rejects(
      defect === 'not-forgotten'
        ? f.scope.forget(owner.key, f.options())
        : f.scope.remember(owner.key, note().text, f.options()),
    );
    assert.deepEqual(f.scope.list(owner.key), []);
    assert.equal(f.calls.length, 1);
  });

test('owner dashboard management is a distinct hidden capability and never grants conversational recall', async () => {
  const f = fixture({ enabled: false, notes: [] });
  f.observation.players = [];
  f.observation.ownerNotes.allowed = false;
  f.store.observe(f.observation);
  f.respond({ enabled: false, generation: 3, allowed: false, notes: [note()] });
  await f.store.manage();
  assert.deepEqual(f.store.list(), [note()]);
  assert.deepEqual(f.scope.list(owner.key), []);
  assert.equal(f.calls[0].args.action, 'manage');
  assert.equal(f.calls[0].options.requestContext.ownerControl, true);
  f.respond({ enabled: false, generation: 4, allowed: false, notes: [] });
  await f.store.forget('note-one');
  assert.deepEqual(f.store.list(), []);
  const deletion = f.calls.at(-1);
  assert.equal(deletion.args.noteId, 'note-one');
  assert.equal(deletion.args.expectedGeneration, 3);
  assert.equal(deletion.options.requestContext.ownerControl, true);
  assert.equal(deletion.options.requestContext.source, undefined);
});

test('a delayed dashboard refresh cannot restore text after owner deletion', async () => {
  const f = fixture();
  await f.store.manage();
  let finish,
    reads = 0;
  const before = { enabled: true, generation: 1, allowed: true, owner, notes: [note()] };
  f.intercept(args => {
    if (args.action === 'manage' && ++reads === 1)
      return new Promise(resolve => {
        finish = resolve;
      });
    return args.action === 'forget' ? { ...before, generation: 2, notes: [] } : before;
  });
  const delayed = f.store.manage();
  await f.store.forget('note-one');
  assert.deepEqual(f.store.list(), []);
  finish(before);
  await assert.rejects(delayed, { code: 'request_superseded' });
  assert.deepEqual(f.store.list(), []);
});

test('malformed or unauthorized private responses fail closed without exposing text', async () => {
  for (const bad of [
    { enabled: true, generation: -1, allowed: true, owner, notes: [note()] },
    { enabled: true, generation: 1, allowed: false, owner, notes: [note()] },
    { enabled: true, generation: 1, allowed: true, owner, notes: [note(), note()] },
    {
      enabled: true,
      generation: 1,
      allowed: true,
      owner: { player: 'another', key: 'another' },
      notes: [note()],
    },
  ]) {
    const f = fixture();
    f.respond(bad);
    await assert.rejects(f.scope.refresh());
    assert.deepEqual(f.scope.list(owner.key), []);
  }
});

test('closing the adapter retires active contexts and rejects a late response', async () => {
  const f = fixture();
  const watch = f.scope.watch(owner.key),
    signal = watch.signal;
  let finish;
  f.intercept(
    () =>
      new Promise(resolve => {
        finish = resolve;
      }),
  );
  const read = f.scope.refresh();
  await f.store.close();
  assert.equal(signal.aborted, true);
  assert.equal(watch.pending, true);
  finish({ enabled: true, generation: 1, allowed: true, owner, notes: [note()] });
  await assert.rejects(read);
  assert.deepEqual(f.scope.list(owner.key), []);
});
