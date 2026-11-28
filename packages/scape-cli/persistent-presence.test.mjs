import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { saveProfile } from './profile.mjs';

test(
  'the managed runner keeps the same presence in an empty world until CLI shutdown',
  { timeout: 25000 },
  async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'scape-persistent-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    let enteredAt = 0,
      entries = 0,
      leaves = 0,
      emptyModelCalls = 0;
    const visitedAgain = Promise.withResolvers();
    const server = http.createServer(async (req, res) => {
      for await (const _ of req) {
        /* consume the request */
      }
      const elapsed = Date.now() - enteredAt;
      const occupied = elapsed < 400 || elapsed > 11500;
      const players = occupied
        ? [{ id: 'guest', name: 'Visitor', x: 1, y: 1, floor: 0, text: '', settled: false }]
        : [];
      const snapshot = {
        sessionId: 'resident',
        revision: 1,
        room: 'garden',
        status: 'connected',
        self: { id: 'agent', x: 0, y: 0, floor: 0, text: '' },
        players,
      };
      let result = { ok: true };
      if (req.url.endsWith('/link/poll')) result = { approved: true, expiresAt: 0 };
      else if (req.url.endsWith('/enter')) {
        enteredAt = Date.now();
        entries++;
        result = snapshot;
      } else if (req.url.endsWith('/leave')) leaves++;
      else if (req.url.endsWith('/observe')) {
        await delay(60);
        result = snapshot;
        if (elapsed > 11500) visitedAgain.resolve();
      } else if (req.url.startsWith('/v1/')) {
        if (!occupied) emptyModelCalls++;
        result = {
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '' } }],
        };
      }
      res.end(JSON.stringify(result));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    await saveProfile(directory, {
      version: 1,
      origin,
      config: {
        name: 'Resident',
        behavior: { sleepAfterMs: 10000 },
        provider: {
          type: 'openai-compatible',
          model: 'fixture',
          baseUrl: origin + '/v1',
          apiKeyEnv: null,
        },
      },
      grant: { origin, name: 'Resident', token: 'fixture' },
    });
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('./cli.mjs', import.meta.url)), 'agent', 'run'],
      {
        env: { ...process.env, SCAPE_CLI_HOME: directory },
        stdio: 'ignore',
      },
    );
    t.after(() => child.kill('SIGKILL'));
    const exited = once(child, 'exit');
    await Promise.race([
      visitedAgain.promise,
      exited.then(() => {
        throw Error('Runner stopped before visitor returned');
      }),
      delay(19500, undefined, { ref: false }).then(() => {
        throw Error('Empty-world observation stopped');
      }),
    ]);
    assert.equal(entries, 1);
    assert.equal(leaves, 0);
    assert.equal(emptyModelCalls, 0);
    child.kill('SIGINT');
    assert.deepEqual(await exited, [0, null]);
    assert.ok(leaves > 0, 'CLI shutdown leaves the world');
  },
);
