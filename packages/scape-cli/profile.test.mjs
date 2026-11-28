import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { lockProfile, runningProfile } from './profile.mjs';

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'scape-profile-lock-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

for (const format of ['legacy', 'directory'])
  test(`BUG-569: concurrent ${format} stale-lock recovery admits only one profile owner`, async t => {
    const directory = await fixture(t);
    const file = path.join(directory, 'agent.lock');
    const id = '00000000-0000-0000-0000-000000000000';
    if (format === 'directory') await fs.mkdir(file, { mode: 0o700 });
    const staleOwner = format === 'directory' ? path.join(file, `owner-${id}.json`) : file;
    await fs.writeFile(staleOwner, JSON.stringify({ pid: 2147483647, id }), {
      mode: 0o600,
    });
    const originalUnlink = fs.unlink;
    let acquired;
    const firstOwner = new Promise(resolve => {
      acquired = resolve;
    });
    let staleRemovals = 0;
    // Both contenders can observe a dead owner before either removes its lock.
    // Let the second removal resume only after the first owns the replacement.
    fs.unlink = async function (name) {
      if (name === staleOwner && ++staleRemovals === 2) await firstOwner;
      return originalUnlink.call(this, name);
    };
    syncBuiltinESMExports();
    let outcomes = [];
    try {
      outcomes = await Promise.allSettled(
        [0, 1].map(() =>
          lockProfile(directory).then(release => {
            acquired();
            return release;
          }),
        ),
      );
      assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal((await runningProfile(directory)).pid, process.pid);
    } finally {
      fs.unlink = originalUnlink;
      syncBuiltinESMExports();
      for (const outcome of outcomes) {
        if (outcome.status === 'fulfilled') await outcome.value();
      }
    }
  });

test('BUG-569: a delayed release cannot delete a successor profile lock', async t => {
  const directory = await fixture(t);
  const file = path.join(directory, 'agent.lock');
  const release = await lockProfile(directory);
  const originalRmdir = fs.rmdir;
  let resume;
  let removed;
  const resumeRelease = new Promise(resolve => {
    resume = resolve;
  });
  const markerRemoved = new Promise(resolve => {
    removed = resolve;
  });
  let intercepted = false;
  fs.rmdir = async function (name) {
    if (name === file && !intercepted) {
      intercepted = true;
      removed();
      await resumeRelease;
    }
    return originalRmdir.call(this, name);
  };
  syncBuiltinESMExports();
  let successor;
  const releasing = release();
  try {
    await markerRemoved;
    successor = await lockProfile(directory);
    resume();
    await releasing;
    await assert.rejects(lockProfile(directory), /already running/);
    assert.equal((await runningProfile(directory)).pid, process.pid);
    await release();
    assert.equal((await runningProfile(directory)).pid, process.pid);
  } finally {
    resume();
    await releasing;
    fs.rmdir = originalRmdir;
    syncBuiltinESMExports();
    await successor?.();
  }
});

test('BUG-569: an interrupted empty-directory release is recoverable', async t => {
  const directory = await fixture(t);
  await fs.mkdir(path.join(directory, 'agent.lock'), { mode: 0o700 });
  assert.equal(await runningProfile(directory), undefined);
  const release = await lockProfile(directory);
  await release();
  assert.deepEqual(await fs.readdir(directory), []);
});

test('BUG-569: a killed owner is recovered without admitting concurrent replacement processes', async t => {
  const directory = await fixture(t);
  const module = new URL('./profile.mjs', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { lockProfile } from ${JSON.stringify(module)};
    await lockProfile(${JSON.stringify(directory)});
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
  assert.equal((await runningProfile(directory)).pid, child.pid);
  await assert.rejects(lockProfile(directory), /already running/);
  child.kill('SIGKILL');
  await exited;
  const outcomes = await Promise.allSettled([lockProfile(directory), lockProfile(directory)]);
  try {
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  } finally {
    for (const outcome of outcomes) if (outcome.status === 'fulfilled') await outcome.value();
  }
  assert.deepEqual(await fs.readdir(directory), []);
});

test('BUG-569: live legacy locks and unreadable owner records fail closed', async t => {
  const directory = await fixture(t);
  const file = path.join(directory, 'agent.lock');
  const original = JSON.stringify({ pid: process.pid, id: 'legacy-owner' });
  await fs.writeFile(file, original, { mode: 0o600 });
  await assert.rejects(lockProfile(directory), /already running/);
  assert.equal(await fs.readFile(file, 'utf8'), original);
  await fs.writeFile(file, 'not JSON', { mode: 0o600 });
  await assert.rejects(lockProfile(directory), /Cannot read the Scape process lock/);
  assert.equal(await fs.readFile(file, 'utf8'), 'not JSON');
  assert.deepEqual(await fs.readdir(directory), ['agent.lock']);
});
