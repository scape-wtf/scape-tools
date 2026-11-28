import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, chmod, writeFile, symlink, link, readdir } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import {
  acquirePrivateProcessLock,
  readPrivateProcessLock,
  processAlive,
} from './process-lock.mjs';

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'scape-private-lock-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, file: path.join(directory, 'test.lock') };
}

test('private process lock inspection and release preserve owner identity', async t => {
  const { file } = await fixture(t);
  assert.equal(await readPrivateProcessLock(file), undefined);
  assert.equal(processAlive(-1), false);
  assert.equal(processAlive(process.pid), true);
  const release = await acquirePrivateProcessLock(file);
  const owner = await readPrivateProcessLock(file);
  assert.equal(owner.pid, process.pid);
  assert.match(owner.id, /^[a-f0-9-]{36}$/);
  await assert.rejects(acquirePrivateProcessLock(file), { code: 'process_lock_in_use' });
  await release();
  const next = await acquirePrivateProcessLock(file);
  try {
    assert.notEqual((await readPrivateProcessLock(file)).id, owner.id);
    await release();
    await assert.rejects(acquirePrivateProcessLock(file), { code: 'process_lock_in_use' });
  } finally {
    await next();
  }
});

test('private process locks reject unsafe parent, owner permissions and links', async t => {
  const { directory, file } = await fixture(t);
  await chmod(directory, 0o755);
  await assert.rejects(acquirePrivateProcessLock(file), { code: 'invalid_process_lock' });
  await chmod(directory, 0o700);
  const target = path.join(directory, 'target');
  await writeFile(target, JSON.stringify({ pid: 2147483647, id: 'stale' }), { mode: 0o600 });
  for (const makeLink of [symlink, link]) {
    await makeLink(target, file);
    await assert.rejects(acquirePrivateProcessLock(file), { code: 'invalid_process_lock' });
    await rm(file);
  }
  await mkdir(file, { mode: 0o755 });
  const id = '00000000-0000-0000-0000-000000000000';
  const marker = path.join(file, `owner-${id}.json`);
  await writeFile(marker, JSON.stringify({ pid: 2147483647, id }), { mode: 0o600 });
  await assert.rejects(acquirePrivateProcessLock(file), { code: 'invalid_process_lock' });
  await chmod(file, 0o700);
  await chmod(marker, 0o644);
  await assert.rejects(acquirePrivateProcessLock(file), { code: 'invalid_process_lock' });
  await chmod(marker, 0o600);
  await writeFile(marker, JSON.stringify({ pid: 2147483647, id: 'another-owner' }));
  await assert.rejects(acquirePrivateProcessLock(file), { code: 'invalid_process_lock' });
  assert.deepEqual((await readdir(directory)).sort(), ['target', 'test.lock']);
});
