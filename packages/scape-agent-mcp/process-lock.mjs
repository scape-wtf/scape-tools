import { mkdir, open, rename, unlink, lstat, readdir, rmdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const failure = (code, message) => Object.assign(new Error(message), { code });
const invalid = () => failure('invalid_process_lock', 'Cannot read the private process lock.');

export function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function privateOwner(stat) {
  return stat.uid === process.getuid?.() && !(stat.mode & 0o077);
}

async function checkParent(file, legacy) {
  if (process.platform === 'win32' || !['json', 'pid'].includes(legacy)) throw invalid();
  const parent = await lstat(path.dirname(file));
  if (!parent.isDirectory() || parent.isSymbolicLink() || !privateOwner(parent)) throw invalid();
}

async function readOwner(file, legacy) {
  try {
    const stat = await lstat(file);
    if ((!stat.isFile() && !stat.isDirectory()) || !privateOwner(stat)) throw invalid();
    let marker;
    if (stat.isDirectory()) {
      const entries = await readdir(file);
      // An empty directory belongs to a release or interrupted stale recovery.
      if (!entries.length) return { directory: true };
      if (entries.length !== 1 || !/^owner-[a-f0-9-]{36}\.json$/.test(entries[0])) throw invalid();
      marker = entries[0];
    }
    const handle = await open(
      marker ? path.join(file, marker) : file,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    let owner;
    try {
      const info = await handle.stat();
      if (!info.isFile() || !privateOwner(info) || info.nlink !== 1 || info.size > 1024)
        throw invalid();
      const text = await handle.readFile('utf8');
      owner = !marker && legacy === 'pid' ? { pid: Number(text) } : JSON.parse(text);
    } finally {
      await handle.close();
    }
    if (
      !Number.isSafeInteger(owner?.pid) ||
      owner.pid <= 0 ||
      ((marker || legacy === 'json') && (typeof owner.id !== 'string' || !owner.id)) ||
      (marker && marker !== `owner-${owner.id}.json`)
    )
      throw invalid();
    return {
      directory: stat.isDirectory(),
      marker,
      owner: { pid: owner.pid, ...(owner.id ? { id: owner.id } : {}) },
    };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
    throw invalid();
  }
}

/** Inspect a private lock without acquiring it; a returned owner may have exited. */
export async function readPrivateProcessLock(file, { legacy = 'json' } = {}) {
  try {
    await checkParent(file, legacy);
    return (await readOwner(file, legacy))?.owner;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw invalid();
  }
}

async function removeDirectory(file, marker) {
  if (marker) {
    await unlink(path.join(file, marker)).catch(error => {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    });
  }
  await rmdir(file).catch(error => {
    if (!['ENOENT', 'ENOTDIR', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  });
}

/** POSIX, same-host process exclusion. The caller owns the private parent directory. */
export async function acquirePrivateProcessLock(file, { legacy = 'json' } = {}) {
  await checkParent(file, legacy);
  const id = randomUUID();
  const marker = `owner-${id}.json`;
  const prepared = path.join(path.dirname(file), `.process-lock-${id}`);
  await mkdir(prepared, { mode: 0o700 });
  try {
    const handle = await open(path.join(prepared, marker), 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, id }));
    } finally {
      await handle.close();
    }
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        // Publish a populated directory atomically. Renaming cannot replace a
        // populated owner, including between its creation and marker write.
        await rename(prepared, file);
        return () => removeDirectory(file, marker);
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR'].includes(error.code)) throw error;
      }
      const current = await readOwner(file, legacy);
      if (!current) continue;
      if (current.owner && processAlive(current.owner.pid))
        throw failure(
          'process_lock_in_use',
          'Private storage is already open in another operation.',
        );
      if (current.directory) {
        // Remove only this observed owner's marker. A stale reaper or delayed
        // release must never remove the next owner's populated directory.
        await removeDirectory(file, current.marker);
      } else {
        // Legacy file locks can be upgraded safely: unlink cannot remove a
        // directory published by another new writer during stale recovery.
        await unlink(file).catch(async error => {
          if (error.code === 'ENOENT' || error.code === 'EISDIR') return;
          if (error.code === 'EPERM' && (await lstat(file)).isDirectory()) return;
          throw error;
        });
      }
    }
    throw failure('process_lock_contended', 'Private storage is changing. Try again.');
  } finally {
    await removeDirectory(prepared, marker);
  }
}
