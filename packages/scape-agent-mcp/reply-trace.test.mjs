import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat, mkdir, writeFile, symlink, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openReplyTrace } from './reply-trace.mjs';

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'scape-reply-trace-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return {
    directory,
    folder: path.join(directory, '.scape-traces'),
    file: path.join(directory, '.scape-traces/replies.jsonl'),
  };
}
test(
  'BUG-175: private reply traces redact known credentials, preserve context and serialize writes',
  { skip: process.platform === 'win32' },
  async t => {
    const { directory, folder, file } = await fixture(t);
    const messages = [];
    const trace = await openReplyTrace({
      directory,
      secrets: ['PRIVATE_API_KEY', 'PRIVATE_GRANT'],
      log: message => messages.push(message),
    });
    await Promise.all([
      trace.write({
        state: {
          draft: 'Hey! PRIVATE_API_KEY',
          target: { message: 'whatsup' },
          token: 'another secret',
          body: 'PRIVATE_GRANT',
        },
        verdict: { accepted: true },
      }),
      trace.write({
        state: { draft: 'control\u001b[2J\nnext line' },
        verdict: { accepted: false },
      }),
    ]);
    await trace.close();
    const text = await readFile(file, 'utf8');
    const records = text
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.equal(records.length, 2);
    assert.equal(records[0].state.target.message, 'whatsup');
    assert.equal(records[0].state.draft, 'Hey! [redacted]');
    assert.doesNotMatch(
      text + messages.join(''),
      /PRIVATE_API_KEY|PRIVATE_GRANT|another secret|\u001b/,
    );
    assert.equal((await stat(folder)).mode & 0o777, 0o700);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  },
);

test(
  'BUG-175: trace size is bounded across writes and restarts without affecting the agent',
  { skip: process.platform === 'win32' },
  async t => {
    const { directory, file } = await fixture(t);
    const messages = [];
    let trace = await openReplyTrace({ directory, log: message => messages.push(message) });
    await trace.write({ draft: 'x'.repeat(700000) });
    await trace.write({ draft: 'y'.repeat(700000) });
    await trace.write({ draft: 'never appended after full' });
    await trace.close();
    const first = await readFile(file, 'utf8');
    assert.ok(Buffer.byteLength(first) < 1024 * 1024);
    assert.equal(first.trim().split('\n').length, 1);
    assert.equal(messages.filter(message => message.includes('unavailable or full')).length, 1);
    trace = await openReplyTrace({ directory });
    await trace.write({ draft: 'z'.repeat(700000) });
    await trace.close();
    assert.equal(await readFile(file, 'utf8'), first);
  },
);

test(
  'BUG-575: competing reply trace writers cannot exceed the shared file limit',
  { skip: process.platform === 'win32' },
  async t => {
    const { directory, file } = await fixture(t);
    const messages = [];
    const first = await openReplyTrace({ directory });
    const second = await openReplyTrace({ directory, log: message => messages.push(message) });
    t.after(() => Promise.all([first.close(), second.close()]));
    await first.write({ draft: 'a'.repeat(700000) });
    await second.write({ draft: 'b'.repeat(700000) });
    assert.ok((await stat(file)).size <= 1024 * 1024);
    assert.equal(messages.filter(message => message.includes('unavailable or full')).length, 1);
    assert.equal((await readFile(file, 'utf8')).trim().split('\n').length, 1);
  },
);

test(
  'BUG-575: simultaneous opens admit one writer and closing the loser preserves ownership',
  { skip: process.platform === 'win32' },
  async t => {
    const { directory, file } = await fixture(t);
    const logs = [[], []];
    const traces = await Promise.all(
      logs.map(messages => openReplyTrace({ directory, log: message => messages.push(message) })),
    );
    t.after(() => Promise.all(traces.map(trace => trace.close())));
    const winner = logs.findIndex(messages =>
      messages.some(message => message.includes('enabled')),
    );
    assert.notEqual(winner, -1);
    assert.equal(
      logs.filter(messages => messages.some(message => message.includes('enabled'))).length,
      1,
    );
    await traces[1 - winner].close();
    const competitor = await openReplyTrace({ directory });
    await competitor.write({ draft: 'must not write' });
    await competitor.close();
    await traces[winner].write({ draft: 'winner' });
    assert.deepEqual(
      (await readFile(file, 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line).draft),
      ['winner'],
    );
  },
);

test(
  'BUG-575: close drains accepted writes, rejects late writes and permits reopening',
  { skip: process.platform === 'win32' },
  async t => {
    const { directory, file } = await fixture(t);
    const trace = await openReplyTrace({ directory });
    const writes = [trace.write({ draft: 'first' }), trace.write({ draft: 'second' })];
    const closing = trace.close();
    await trace.write({ draft: 'too late' });
    await Promise.all([...writes, closing, trace.close()]);
    const next = await openReplyTrace({ directory });
    await next.write({ draft: 'reopened' });
    await trace.close();
    const blocked = await openReplyTrace({ directory });
    await blocked.write({ draft: 'must not write' });
    await blocked.close();
    await next.close();
    assert.deepEqual(
      (await readFile(file, 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line).draft),
      ['first', 'second', 'reopened'],
    );
  },
);

test(
  'BUG-575: failed opens release ownership and preserve existing trace content',
  { skip: process.platform === 'win32' },
  async t => {
    const { directory, folder, file } = await fixture(t);
    await mkdir(folder, { mode: 0o700 });
    const original = path.join(directory, 'original');
    await writeFile(original, 'unchanged', { mode: 0o600 });
    await symlink(original, file);
    const failed = await openReplyTrace({ directory });
    await failed.write({ draft: 'must not write' });
    assert.equal(await readFile(original, 'utf8'), 'unchanged');
    await rm(file);
    const next = await openReplyTrace({ directory });
    await failed.close();
    await next.write({ draft: 'recovered' });
    await next.close();
    assert.equal(JSON.parse(await readFile(file, 'utf8')).draft, 'recovered');
  },
);

test(
  'BUG-575: disabled traces release ownership after size and serialization failures',
  { skip: process.platform === 'win32' },
  async t => {
    for (const failure of ['size', 'serialization']) {
      const { directory, file } = await fixture(t);
      const trace = await openReplyTrace({ directory });
      await trace.write({ draft: 'preserved' });
      const bad = failure === 'size' ? { draft: 'x'.repeat(1024 * 1024) } : {};
      if (failure === 'serialization') bad.circular = bad;
      await trace.write(bad);
      const next = await openReplyTrace({ directory });
      await trace.close();
      await next.write({ draft: 'recovered' });
      await next.close();
      assert.ok((await stat(file)).size <= 1024 * 1024);
      assert.deepEqual(
        (await readFile(file, 'utf8'))
          .trim()
          .split('\n')
          .map(line => JSON.parse(line).draft),
        ['preserved', 'recovered'],
      );
    }
  },
);

test(
  'BUG-175: tracing refuses symlinks, hardlinks and shared files without modifying them',
  { skip: process.platform === 'win32' },
  async t => {
    for (const kind of ['symlink', 'hardlink', 'shared']) {
      const { directory, folder, file } = await fixture(t);
      await mkdir(folder, { mode: 0o700 });
      const target = path.join(directory, 'original');
      await writeFile(target, 'unchanged', { mode: 0o600 });
      if (kind === 'symlink') await symlink(target, file);
      else if (kind === 'hardlink') await link(target, file);
      else await writeFile(file, 'unchanged', { mode: 0o644 });
      const trace = await openReplyTrace({ directory });
      await trace.write({ draft: 'must not write' });
      await trace.close();
      assert.equal(await readFile(target, 'utf8'), 'unchanged');
      assert.equal(await readFile(file, 'utf8'), 'unchanged');
    }
  },
);
