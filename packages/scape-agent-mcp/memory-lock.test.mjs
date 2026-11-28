import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openConversationNotes } from './notes.mjs';
import { openEncounterMemory } from './encounters.mjs';

const stores = [
  { name: 'notes', open: openConversationNotes, folder: '.scape-notes', lock: 'writer.lock' },
  { name: 'encounters', open: openEncounterMemory, folder: '', lock: 'encounters.lock' },
];
const identity = { origin: 'https://scape.wtf', room: 'lock-fixture', agent: 'Scout' };

async function fixture(t, store) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'scape-memory-lock-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const folder = path.join(directory, store.folder);
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  return { directory, file: path.join(folder, store.lock) };
}

for (const store of stores)
  test(`BUG-571: concurrent stale ${store.name} recovery preserves one writer and its data`, async t => {
    const { directory, file } = await fixture(t, store);
    await fs.writeFile(
      file,
      store.name === 'notes' ? '2147483647' : JSON.stringify({ pid: 2147483647, id: 'stale' }),
      { mode: 0o600 },
    );
    const originalUnlink = fs.unlink;
    let bothObserved;
    const observed = new Promise(resolve => {
      bothObserved = resolve;
    });
    let acquired;
    const firstOwner = new Promise(resolve => {
      acquired = resolve;
    });
    let removals = 0;
    fs.unlink = async function (name) {
      if (name === file) {
        const order = ++removals;
        if (order === 1) await observed;
        if (order === 2) {
          bothObserved();
          await firstOwner;
        }
      }
      return originalUnlink.call(this, name);
    };
    syncBuiltinESMExports();
    let outcomes = [];
    try {
      outcomes = await Promise.allSettled(
        [0, 1].map(() =>
          store.open({ directory }).then(writer => {
            acquired();
            return writer;
          }),
        ),
      );
      const writers = outcomes
        .filter(result => result.status === 'fulfilled')
        .map(result => result.value);
      assert.equal(writers.length, 1, 'a stale reaper must not remove the replacement owner');
      if (store.name === 'notes') {
        await writers[0].scope(identity).remember('visitor', 'Preserved after recovery');
      } else {
        writers[0].scope(identity).boundary('a'.repeat(64), { quietUntil: Date.now() + 60000 });
        await writers[0].flush();
      }
      const reader = await store.open({ directory, readOnly: true });
      try {
        assert.equal(reader.list().length, 1);
      } finally {
        await reader.close();
      }
    } finally {
      fs.unlink = originalUnlink;
      syncBuiltinESMExports();
      await Promise.allSettled(
        outcomes
          .filter(result => result.status === 'fulfilled')
          .map(result => result.value.close()),
      );
    }
  });

for (const store of stores) {
  test(`BUG-571: killed ${store.name} owner is recoverable with only one replacement`, async t => {
    const { directory, file } = await fixture(t, store);
    const module = new URL(
      store.name === 'notes' ? './notes.mjs' : './encounters.mjs',
      import.meta.url,
    ).href;
    const name = store.name === 'notes' ? 'openConversationNotes' : 'openEncounterMemory';
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { ${name} } from ${JSON.stringify(module)};
      await ${name}({ directory: ${JSON.stringify(directory)} });
      process.stdout.write('locked');
      setInterval(() => {}, 1000);
    `,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const exited = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    });
    assert.equal(String((await once(child.stdout, 'data'))[0]), 'locked');
    await assert.rejects(store.open({ directory }), /already open|in use/);
    child.kill('SIGKILL');
    await exited;
    const outcomes = await Promise.allSettled([
      store.open({ directory }),
      store.open({ directory }),
    ]);
    try {
      assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal((await fs.stat(file)).mode & 0o777, 0o700);
      const markers = await fs.readdir(file);
      assert.equal(markers.length, 1);
      assert.equal((await fs.stat(path.join(file, markers[0]))).mode & 0o777, 0o600);
    } finally {
      for (const outcome of outcomes)
        if (outcome.status === 'fulfilled') await outcome.value.close();
    }
    await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  });

  test(`BUG-571: delayed ${store.name} close preserves its successor's lock`, async t => {
    const { directory, file } = await fixture(t, store);
    const writer = await store.open({ directory });
    const originalRmdir = fs.rmdir;
    let resume;
    const resumed = new Promise(resolve => {
      resume = resolve;
    });
    let reached;
    const markerRemoved = new Promise(resolve => {
      reached = resolve;
    });
    let intercepted = false;
    fs.rmdir = async function (name) {
      if (name === file && !intercepted) {
        intercepted = true;
        reached();
        await resumed;
      }
      return originalRmdir.call(this, name);
    };
    syncBuiltinESMExports();
    const closing = writer.close();
    let successor;
    try {
      await markerRemoved;
      successor = await store.open({ directory });
      resume();
      await closing;
      await writer.close();
      await assert.rejects(store.open({ directory }), /already open|in use/);
    } finally {
      resume();
      await closing;
      fs.rmdir = originalRmdir;
      syncBuiltinESMExports();
      await successor?.close();
    }
  });

  test(`BUG-571: ${store.name} protects live legacy and malformed locks`, async t => {
    const { directory, file } = await fixture(t, store);
    const live =
      store.name === 'notes'
        ? String(process.pid)
        : JSON.stringify({ pid: process.pid, id: 'legacy' });
    await fs.writeFile(file, live, { mode: 0o600 });
    await assert.rejects(store.open({ directory }), /already open|in use/);
    assert.equal(await fs.readFile(file, 'utf8'), live);
    for (const invalid of ['', 'invalid', JSON.stringify({ pid: -1, id: 'bad' })]) {
      await fs.writeFile(file, invalid);
      await assert.rejects(store.open({ directory }), /private.*(?:lock|encounter)/);
      assert.equal(await fs.readFile(file, 'utf8'), invalid);
    }
    await fs.rm(file);
    await fs.mkdir(file, { mode: 0o700 });
    const writer = await store.open({ directory });
    await writer.close();
    await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  });
}
