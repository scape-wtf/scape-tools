import test from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { setTimeout as delay } from 'node:timers/promises';
import { createScapeMcpServer } from './server.mjs';
import { mcpTools, runAgentSession } from './runtime.mjs';

async function run({ hosted, earlyWatcher, rejected = false }) {
  const observation = {
    protocol: 1,
    sessionId: 'old-session',
    room: 'garden',
    revision: 1,
    status: 'connected',
    self: { id: 'agent', x: 1, y: 1, floor: 0, text: '' },
    players: [],
    scene: { objects: [], blocked: [] },
    limits: { requestContext: 1 },
    ownerNotes: { generation: 0 },
  };
  let watcherError,
    leaves = 0,
    ran = false,
    deniedWhileLive = false;
  const events = [],
    speech = [];
  const raw = {
    pairingStatus: async () => ({ approved: true }),
    enter: async () => observation,
    watch(_next, error) {
      watcherError = error;
      return () => {};
    },
    leave: async () => {
      leaves++;
      return { ok: true };
    },
    speak: async text => {
      speech.push(text);
      return { ok: true };
    },
    async action(action) {
      if (action === 'travel') {
        // Let the real MCP observation long poll become pending first.
        await delay(10);
        if (earlyWatcher) {
          watcherError(Object.assign(new Error('Old visit ended'), { code: 'session_ended' }));
          await delay(10);
        }
        if (rejected)
          throw Object.assign(new Error('Destination denied'), {
            code: 'travel_forbidden',
            status: 403,
          });
        return { accepted: true, requiresReassignment: hosted };
      }
      return { ok: true };
    },
  };
  const server = createScapeMcpServer({ client: raw });
  const client = new Client({ name: 'travel-order-fixture', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.server.connect(serverTransport);
  await client.connect(clientTransport);
  const transport = mcpTools(client);
  const tools = {
    async call(name, args, options) {
      const result = await transport.call(name, args, options);
      if (name === 'scape_travel' && result.accepted === true)
        events.push({ requiresReassignment: result.requiresReassignment });
      return result;
    },
  };
  let error;
  try {
    const entry = await tools.call('scape_enter', {}, { requestContext: { version: 1 } });
    await runAgentSession({
      tools,
      initialObservation: entry.observation,
      createAgent: context => ({
        async onTurn() {
          if (ran) return;
          ran = true;
          try {
            await context.tools.call('scape_travel', { room: 'beach' });
          } catch (error) {
            if (!rejected || earlyWatcher) throw error;
            assert.equal(error.code, 'travel_forbidden');
            deniedWhileLive = !context.signal.aborted;
            await context.tools.call('scape_speak', { text: 'That destination is unavailable.' });
            context.stop();
          }
        },
      }),
    });
  } catch (cause) {
    error = cause;
  } finally {
    await client.close();
    await server.close();
  }
  return { error, events, leaves, speech, deniedWhileLive };
}

for (const hosted of [false, true])
  for (const earlyWatcher of [false, true])
    test(`actual MCP travel acknowledgement wins over old observation failure (hosted=${hosted}, earlyWatcher=${earlyWatcher})`, async () => {
      const result = await run({ hosted, earlyWatcher });
      assert.equal(result.error?.code, hosted ? undefined : 'world_changed');
      assert.deepEqual(result.events, [{ requiresReassignment: hosted }]);
      assert.equal(
        result.leaves,
        0,
        'the old presence is already retired; never leave the replacement',
      );
    });

test('rejected travel retains a queued genuine observation failure', async () => {
  const result = await run({ hosted: true, earlyWatcher: true, rejected: true });
  assert.equal(result.error?.code, 'session_ended');
  assert.deepEqual(result.events, []);
});

test('rejected travel without observation failure leaves the source session usable', async () => {
  const result = await run({ hosted: true, earlyWatcher: false, rejected: true });
  assert.equal(result.error, undefined);
  assert.equal(result.deniedWhileLive, true);
  assert.deepEqual(result.speech, ['That destination is unavailable.']);
  assert.deepEqual(result.events, []);
});
