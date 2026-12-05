import { mkdir, lstat, open, rename, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { acquirePrivateProcessLock } from './process-lock.mjs';

const retention = 30 * 86400000;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const textOK = value =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 500 &&
  !/[\p{Cc}\p{Cf}]/u.test(value);

/** Explicit player-authored notes, separate from encounter metadata and debug traces. */
export async function openConversationNotes({ directory, readOnly = false, now = Date.now }) {
  if (process.platform === 'win32')
    throw new Error('Private conversation notes require a POSIX filesystem; use WSL on Windows.');
  const folder = path.join(directory, '.scape-notes');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const info = await lstat(folder);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid() ||
    info.mode & 0o077
  )
    throw new Error('Conversation notes require a private owner-only directory.');
  const file = path.join(folder, 'notes.json'),
    lock = path.join(folder, 'writer.lock');
  let release,
    rows = [],
    pending = Promise.resolve(),
    closed = false,
    needsPrune = false;
  // Live consumers, not persisted tombstones. A new signal is a scoped context
  // generation; deleting even an empty scope retires an in-flight recall.
  const watches = new Map();
  const lifetime = new AbortController();
  const watchKey = row => JSON.stringify([row.scope, row.visitor]);
  const retire = keys => {
    const changed = [];
    const unique = [...new Set(keys)];
    if (watches.size + unique.filter(key => !watches.has(key)).length > 4096)
      throw new Error('Too many active note contexts.');
    for (const key of unique) {
      let state = watches.get(key);
      if (!state) {
        state = { controller: new AbortController(), pending: 0, users: 0 };
        watches.set(key, state);
      }
      const previous = state.controller;
      state.controller = new AbortController();
      state.pending++;
      changed.push([key, state]);
      previous.abort(
        Object.assign(new Error('Saved conversation context changed.'), {
          code: 'request_superseded',
        }),
      );
    }
    return () => {
      for (const [key, state] of changed) {
        state.pending--;
        if (!state.pending && !state.users) watches.delete(key);
      }
    };
  };
  const removedKeys = (before, after) => {
    const retained = new Set(after.map(row => JSON.stringify([row.scope, row.visitor, row.text])));
    return before
      .filter(row => !retained.has(JSON.stringify([row.scope, row.visitor, row.text])))
      .map(watchKey);
  };
  const privateRead = async (name, maximum) => {
    const handle = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid() ||
        stat.mode & 0o077 ||
        stat.size > maximum
      )
        throw new Error('Unsafe conversation memory file.');
      return await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  };
  if (!readOnly) {
    try {
      release = await acquirePrivateProcessLock(lock, { legacy: 'pid' });
    } catch (error) {
      throw new Error(
        error.code === 'process_lock_in_use'
          ? 'Conversation memory is already open.'
          : 'Cannot read the private conversation memory lock. Check its ownership, permissions and format.',
        { cause: error },
      );
    }
  }
  const prune = () => {
    const next = rows.filter(row => row.at <= now() && now() - row.at < retention).slice(-256);
    const ready = retire(removedKeys(rows, next));
    rows = next;
    ready();
  };
  try {
    const saved = JSON.parse(await privateRead(file, 1024 * 1024));
    if (saved.version !== 1 || !Array.isArray(saved.notes) || saved.notes.length > 256)
      throw new Error();
    for (const row of saved.notes) {
      if (
        !row ||
        Object.keys(row).sort().join(',') !== 'at,id,room,scope,text,visitor' ||
        !/^[a-f0-9]{64}$/.test(row.scope) ||
        !/^[a-f0-9]{64}$/.test(row.visitor) ||
        !/^[a-f0-9-]{36}$/.test(row.id) ||
        !textOK(row.text) ||
        !textOK(row.room) ||
        !Number.isSafeInteger(row.at)
      )
        throw new Error();
    }
    rows = saved.notes;
    prune();
    needsPrune = rows.length !== saved.notes.length;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      await release?.();
      throw new Error(
        'Cannot read private conversation notes. Inspect the local notes file before retrying.',
      );
    }
  }
  const mutate = (change, retiring = []) => {
    if (readOnly || closed) throw new Error('Conversation notes are read-only.');
    const ready = retire(retiring);
    const write = pending
      .then(async () => {
        prune();
        const next = change(rows.map(row => ({ ...row }))).slice(-256);
        const readyRemoved = retire(removedKeys(rows, next).filter(key => !retiring.includes(key)));
        const data = JSON.stringify({ version: 1, notes: next });
        const temp = path.join(folder, `${randomUUID()}.tmp`);
        let handle;
        try {
          handle = await open(temp, 'wx', 0o600);
          await handle.writeFile(data);
          await handle.sync();
          await handle.close();
          handle = undefined;
          await rename(temp, file);
          rows = next;
        } finally {
          readyRemoved();
          await handle?.close();
          await unlink(temp).catch(error => {
            if (error.code !== 'ENOENT') throw error;
          });
        }
      })
      .finally(ready);
    // Each caller receives its failure; later writes remain usable after recovery.
    pending = write.catch(() => {});
    return write;
  };
  if (needsPrune && !readOnly) {
    try {
      await mutate(rows => rows);
    } catch (error) {
      await release?.();
      throw error;
    }
  }
  return {
    list() {
      prune();
      return rows.map(row => ({ ...row }));
    },
    async forget(id) {
      await mutate(
        rows => rows.filter(row => row.id !== id),
        rows.filter(row => row.id === id).map(watchKey),
      );
    },
    scope({ origin, room, agent }) {
      const scope = hash([origin, room, agent]);
      return {
        watch(key) {
          if (!key || closed)
            throw new Error('A live visitor identity is required to watch notes.');
          const id = JSON.stringify([scope, hash(key)]);
          let state = watches.get(id);
          if (!state) {
            if (watches.size >= 4096) throw new Error('Too many active note contexts.');
            state = { controller: new AbortController(), pending: 0, users: 0 };
            watches.set(id, state);
          }
          state.users++;
          let stopped = false;
          return {
            get signal() {
              return closed ? lifetime.signal : state.controller.signal;
            },
            get pending() {
              return stopped || closed || state.pending > 0;
            },
            close() {
              if (stopped) return;
              stopped = true;
              if (--state.users === 0 && !state.pending) watches.delete(id);
            },
          };
        },
        list(key) {
          prune();
          return key
            ? rows
                .filter(row => row.scope === scope && row.visitor === hash(key))
                .map(row => row.text)
            : [];
        },
        async remember(key, text) {
          if (!key || !textOK(text) || !textOK(room))
            throw new Error(
              'A stable visitor identity and a note up to 500 characters are required.',
            );
          const visitor = hash(key);
          await mutate(rows => {
            // Refreshing consent keeps identity so an already queued renewal
            // cannot evade an owner's deletion of that exact saved note.
            const prior = rows.find(
              row => row.scope === scope && row.visitor === visitor && row.text === text,
            );
            rows = rows.filter(
              row => !(row.scope === scope && row.visitor === visitor && row.text === text),
            );
            const existing = rows.filter(row => row.scope === scope && row.visitor === visitor);
            if (existing.length >= 20) rows = rows.filter(row => row.id !== existing[0].id);
            rows.push({ id: prior?.id ?? randomUUID(), scope, visitor, room, text, at: now() });
            return rows;
          });
        },
        async forget(key) {
          await mutate(
            rows => rows.filter(row => !(row.scope === scope && row.visitor === hash(key))),
            [JSON.stringify([scope, hash(key)])],
          );
        },
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      lifetime.abort(
        Object.assign(new Error('Conversation notes were closed.'), {
          code: 'request_superseded',
        }),
      );
      for (const state of watches.values())
        state.controller.abort(
          Object.assign(new Error('Conversation notes were closed.'), {
            code: 'request_superseded',
          }),
        );
      await pending;
      watches.clear();
      await release?.();
    },
  };
}
