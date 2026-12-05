import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { openConversationNotes } from './notes.mjs';

const identity = { origin: 'https://scape.wtf', room: 'garden', agent: 'Scout' };
async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'scape-note-generation-'));
  let now = 100000;
  const store = await openConversationNotes({ directory, now: () => now });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    store,
    directory,
    notes: store.scope(identity),
    advance(ms) {
      now += ms;
    },
  };
}

test('BUG632: removal generations isolate visitors and world/agent/origin scopes', async t => {
  const { store, notes } = await fixture(t);
  const owner = notes.watch('owner'),
    guest = notes.watch('guest');
  const others = [{ room: 'other' }, { agent: 'Other' }, { origin: 'https://other.test' }].map(
    change => store.scope({ ...identity, ...change }).watch('owner'),
  );
  const signals = [guest, ...others].map(watch => watch.signal);
  await notes.remember('owner', 'First preference');
  const first = owner.signal;
  const removing = notes.forget('owner');
  assert.equal(first.aborted, true, 'invalidate old context before asynchronous removal');
  assert.equal(owner.pending, true);
  assert.notEqual(owner.signal, first);
  await removing;
  assert.equal(owner.pending, false);
  assert.ok(!owner.signal.aborted);
  [guest, ...others].forEach((watch, index) => assert.equal(watch.signal, signals[index]));
  assert.ok(signals.every(signal => !signal.aborted));
  [owner, guest, ...others].forEach(watch => watch.close());
});

for (const existing of [false, true])
  test(`BUG632: a ${existing ? 'reopened' : 'new'} watch cannot bypass pending deletion`, async t => {
    const { notes } = await fixture(t);
    await notes.remember('owner', 'Old preference');
    const previous = existing && notes.watch('owner');
    let next;
    if (previous)
      previous.signal.addEventListener(
        'abort',
        () => {
          previous.close();
          next = notes.watch('owner');
        },
        { once: true },
      );
    const removing = notes.forget('owner');
    next ??= notes.watch('owner');
    assert.equal(next.pending, true, 'pending state outlives zero subscribers');
    await removing;
    assert.equal(next.pending, false);
    assert.deepEqual(notes.list('owner'), []);
    next.close();
  });

test('BUG632: close retires active contexts before queued persistence finishes', async t => {
  const { store, notes } = await fixture(t);
  const watch = notes.watch('owner');
  const signal = watch.signal;
  const writing = notes.remember('owner', 'Accepted write');
  const closing = store.close();
  assert.equal(signal.aborted, true);
  assert.throws(() => notes.watch('owner'), /live visitor/);
  await Promise.all([writing, closing]);
  watch.close();
});

test('BUG632: queued save before forget is deleted and an explicit later save survives', async t => {
  const { store, notes, directory } = await fixture(t);
  const watch = notes.watch('owner');
  const old = watch.signal;
  const saved = notes.remember('owner', 'Old preference');
  const forgotten = notes.forget('owner');
  const newSave = notes.remember('owner', 'New explicit preference');
  assert.equal(old.aborted, true);
  await Promise.all([saved, forgotten, newSave]);
  assert.deepEqual(notes.list('owner'), ['New explicit preference']);
  watch.close();
  await store.close();
  const reopened = await openConversationNotes({ directory, now: () => 100000 });
  assert.deepEqual(reopened.scope(identity).list('owner'), ['New explicit preference']);
  await reopened.close();
});

for (const reason of ['expiry', 'visitor capacity', 'total capacity'])
  test(`BUG632: ${reason} invalidates only removed-note scopes`, async t => {
    const { notes, advance } = await fixture(t);
    await notes.remember('owner', 'Old preference');
    const owner = notes.watch('owner');
    const old = owner.signal;
    if (reason === 'expiry') {
      advance(30 * 86400000);
      notes.list('owner');
    } else if (reason === 'visitor capacity') {
      for (let index = 0; index < 20; index++) await notes.remember('owner', `Preference ${index}`);
    } else {
      for (let index = 0; index < 256; index++)
        await notes.remember(`visitor-${index}`, 'A preference');
    }
    assert.equal(old.aborted, true);
    assert.equal(owner.pending, false);
    assert.ok(!notes.list('owner').includes('Old preference'));
    owner.close();
  });

test('BUG632: adding or renewing unchanged text does not retire useful context', async t => {
  const { notes } = await fixture(t);
  const watch = notes.watch('owner');
  const signal = watch.signal;
  await notes.remember('owner', 'A preference');
  await notes.remember('owner', 'A preference');
  await notes.remember('owner', 'Another preference');
  assert.equal(watch.signal, signal);
  assert.equal(signal.aborted, false);
  watch.close();
});

test('BUG632: an already queued renewal cannot evade dashboard deletion by changing note ID', async t => {
  const { store, notes } = await fixture(t);
  await notes.remember('owner', 'A preference');
  const id = store.list()[0].id;
  const renewing = notes.remember('owner', 'A preference');
  const forgetting = store.forget(id);
  await Promise.all([renewing, forgetting]);
  assert.deepEqual(notes.list('owner'), []);
});
