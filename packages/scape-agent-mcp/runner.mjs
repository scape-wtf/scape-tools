import { taskTool } from './tasks.mjs';
import { openAgentConversationNotes, awaitNotesHost } from './remote-notes.mjs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { mcpTools, runAgentSession } from './runtime.mjs';
import { parseAgentConfig, validateEndpoint } from './runner-config.mjs';
import { ownerWorkHandler } from './world-work.mjs';
import { createModelPolicy, withDirectedChat } from './model-policy.mjs';
import { ScapeAgent } from './transport.mjs';
import {
  createWorldBehavior,
  createBehaviorMemory,
  behaviorTool,
  behaviorInstructions,
} from './world-behavior.mjs';
import { loadAgentPolicy } from './policy-loader.mjs';
import { openEncounterMemory } from './encounters.mjs';
import { createDecisionClient } from './decision.mjs';
import { createRuntimeLogger } from './runtime-logging.mjs';
import { openReplyTrace } from './reply-trace.mjs';
import { recoverConnection, connectionRetryMessage } from './recovery.mjs';
export {
  providerPresets,
  decisionPresets,
  parseAgentConfig,
  validateEndpoint,
} from './runner-config.mjs';

/** CLI entry; pairing belongs to the owner and every world action still uses MCP. */
export async function runAgent({
  directory = process.cwd(),
  origin,
  signal,
  embeddedMcp = false,
  log = console.log,
  config: suppliedConfig,
  apiKey: suppliedKey,
  decisionApiKey,
  token: suppliedToken,
  useVerifiedSkills = true,
  assetDirectory,
  memoryDirectory,
  conversationHandoff,
  requireRemoteNotes = false,
  onState = () => {},
  onEvent = () => {},
  onControls = () => {},
}) {
  const base = path.resolve(directory);
  const gameOrigin = validateEndpoint(origin, true);
  if (!suppliedConfig)
    try {
      process.loadEnvFile(path.join(base, '.env'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Cannot load the agent project .env file.');
    }
  let raw = suppliedConfig;
  if (!raw)
    try {
      raw = JSON.parse(await readFile(path.join(base, 'scape.agent.json'), 'utf8'));
    } catch {
      throw new Error(
        'Cannot read scape.agent.json. Run scape agent init first, then run from that project directory.',
      );
    }
  const config = parseAgentConfig(raw);
  if (conversationHandoff && config.memory.conversationNotes)
    throw new Error('Conversation notes cannot be combined with a resumable conversation handoff.');
  if (requireRemoteNotes && !config.memory.conversationNotes)
    throw new Error('Remote owner notes require conversation notes to be enabled in the runner.');
  const emit = event => {
    try {
      onEvent(event);
    } catch {
      // Presentation must never interrupt world participation.
    }
  };
  emit({ type: 'session' });
  const diagnostic = createRuntimeLogger(config.logging, log, emit);
  emit({
    type: 'identity',
    name: config.name,
    conversation: config.provider?.model,
    planning: config.models?.planning ?? config.provider?.model,
    review: config.models?.review ?? config.provider?.model,
    decision: config.decision?.model,
    conversationLimit: config.limits.maxModelCalls,
    decisionLimit: config.decision?.maxRequests,
    origin: gameOrigin,
  });
  diagnostic('runtime', { phase: 'start' });
  let policyFactory, apiKey;
  if (config.policy) {
    policyFactory = await loadAgentPolicy(base, config.policy);
  } else {
    apiKey =
      suppliedKey ??
      (config.provider.apiKeyEnv ? process.env[config.provider.apiKeyEnv] : undefined);
    if (config.provider.apiKeyEnv && !apiKey)
      throw new Error(`Set ${config.provider.apiKeyEnv} in your environment or project .env file.`);
  }
  const token = suppliedConfig ? suppliedToken : (suppliedToken ?? process.env.SCAPE_AGENT_TOKEN);
  const assets = suppliedConfig
    ? assetDirectory
    : (assetDirectory ?? process.env.SCAPE_AGENT_ASSET_DIR);
  const shutdown = new AbortController(),
    stop = () => shutdown.abort();
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  const processSignals = embeddedMcp && signal ? [] : ['SIGINT', 'SIGTERM'];
  for (const name of processSignals) process.once(name, stop);
  const client = new Client({ name: 'scape-persistent-agent', version: '0.1.0' });
  let embeddedServer;
  let decision, encounterStore, replyTrace, noteStore, noteBackend, currentAgent, runnerTools;
  try {
    shutdown.signal.throwIfAborted();
    if (config.logging.traceReplies)
      replyTrace = await openReplyTrace({
        directory: base,
        secrets: [
          apiKey,
          suppliedKey,
          decisionApiKey,
          token,
          config.decision?.apiKeyEnv ? process.env[config.decision.apiKeyEnv] : undefined,
        ],
        log,
      });
    if (config.decision)
      decision = await createDecisionClient({
        config: config.decision,
        directory: base,
        apiKey:
          decisionApiKey ??
          (config.decision.apiKeyEnv ? process.env[config.decision.apiKeyEnv] : undefined),
        onStatus: log,
        onState,
        onDiagnostic: diagnostic,
      });
    onState('connecting');
    if (embeddedMcp) {
      const { createScapeMcpServer } = await import('./server.mjs');
      embeddedServer = createScapeMcpServer({ origin: gameOrigin, token, assetDirectory: assets });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await embeddedServer.server.connect(serverTransport);
      await client.connect(clientTransport);
    } else
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [fileURLToPath(new URL('./cli.mjs', import.meta.url)), gameOrigin],
          env: {
            ...(token ? { SCAPE_AGENT_TOKEN: token } : {}),
            ...(assets ? { SCAPE_AGENT_ASSET_DIR: path.resolve(base, assets) } : {}),
          },
          stderr: 'pipe',
        }),
      );
    const transportTools = mcpTools(client);
    const tools = (runnerTools = {
      async call(name, args, options) {
        const result = await transportTools.call(name, args, options);
        if (
          name === 'scape_travel' &&
          result?.accepted === true &&
          typeof result.requiresReassignment === 'boolean'
        )
          emit({ type: 'travel', requiresReassignment: result.requiresReassignment });
        return result;
      },
    });
    if (!token) {
      const pair = await tools.call(
        'scape_pair',
        { name: config.name },
        { signal: shutdown.signal },
      );
      log(`Approve code ${pair.code} in Scape → Settings → Developer → Agents.`);
    }
    const { tools: availableTools } = await client.listTools();
    // Memory authority is private runner plumbing, never a model-callable tool.
    const toolDefinitions = availableTools.filter(tool => tool.name !== 'scape_memory');
    const budget = { calls: 0, nextTurn: 0 },
      memories = new Map();
    const shared = !policyFactory && config.behavior.enabled;
    if (shared && config.memory.enabled) {
      if (process.platform === 'win32')
        log(
          'Persistent encounter memory is unavailable on native Windows; using temporary session memory. Use WSL for private persistent storage.',
        );
      else
        encounterStore = await openEncounterMemory({
          directory: memoryDirectory ?? path.join(base, '.scape-memory'),
          onError: log,
        });
    }
    const refreshMemory = () => emit({ type: 'memory', notes: noteStore?.list() ?? [] });
    onControls({
      cancelTask: () => currentAgent?.cancelTask?.(),
      async refreshMemory() {
        await noteStore?.manage?.({ signal: shutdown.signal });
        refreshMemory();
      },
      async forgetMemory(id) {
        await noteStore?.forget(id, { signal: shutdown.signal });
        refreshMemory();
      },
    });
    const memoryFor = room => {
      if (!memories.has(room))
        memories.set(
          room,
          createBehaviorMemory({
            encounters: encounterStore?.scope({ origin: gameOrigin, room, agent: config.name }),
            notes: noteStore?.scope({ origin: gameOrigin, room, agent: config.name }),
          }),
        );
      return memories.get(room);
    };
    const createAgent = context => {
      if (policyFactory) return policyFactory(context);
      noteStore?.observe?.(context.observation);
      const policy = createModelPolicy({
        useVerifiedSkills,
        config,
        toolDefinitions: shared ? [...toolDefinitions, behaviorTool, taskTool] : toolDefinitions,
        apiKey,
        decision,
        onStatus: log,
        onState,
        budget,
        conversationHandoff,
        onEvent: emit,
        // A paraphrased draft can reveal saved text even after removing savedNotes.
        // Remote owner notes never enter the durable reply recorder.
        onReplyTrace: record => (noteBackend === 'remote' ? undefined : replyTrace?.write(record)),
        instructions: shared ? behaviorInstructions : '',
      });
      currentAgent = shared
        ? createWorldBehavior({
            config,
            context,
            policy,
            useVerifiedSkills,
            memory: memoryFor(context.observation.room),
            decision,
            onDiagnostic: diagnostic,
            onEvent: event => (event.type === 'memory_changed' ? refreshMemory() : emit(event)),
          })
        : withDirectedChat(policy);
      const social = currentAgent;
      const work = ownerWorkHandler({
        onDiagnostic: diagnostic,
        getObservation: () => context.observation,
        useVerifiedSkills,
        onSkill: name => emit({ type: 'skill', name }),
        onSkillAttempt: name => emit({ type: 'skill_attempt', name }),
        openActivity: context.openActivity,
        mayReportWork: job => social.mayReportWork?.(job) ?? true,
        priorDisplaysForJob: job => social.priorDisplaysForJob?.(job),
        priorMovesForJob: job => social.priorMovesForJob?.(job),
        referenceContextForJob: (job, view) => social.referenceContextForJob?.(job, view),
        authorityForJob: (job, view) => social.authorityForJob?.(job, view),
        priorScoreForJob: job => social.priorScoreForJob?.(job),
        priorDesignForJob: (job, revision) => social.priorDesignForJob?.(job, revision),
        priorRideForJob: (job, revision) => social.priorRideForJob?.(job, revision),
        onFinished: (...result) => social.buildFinished?.(...result),
        tools: context.tools,
        config,
        apiKey,
        budget,
        signal: context.signal,
        log,
      });
      return {
        ...social,
        onObservation(state, events, ctx) {
          noteStore?.observe?.(state);
          social.onObservation?.(state, events, ctx);
          work(
            state.worldWorkPending === true,
            state.players.find(p => p.cancelledWork)?.cancelledWork,
          );
        },
      };
    };
    await recoverConnection({
      signal: shutdown.signal,
      onRetry: (milliseconds, error) => {
        onState('recovering');
        void tools
          .call(
            'scape_world_status',
            { runnerState: 'reconnecting' },
            { signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(1000)]) },
          )
          .catch(() => {});
        log(connectionRetryMessage(error, milliseconds));
      },
      connect: async () => {
        onState('connecting');
        let entry;
        do {
          entry = await tools.call(
            'scape_enter',
            {},
            {
              signal: shutdown.signal,
              ...(shared ? { requestContext: { version: 1 } } : {}),
            },
          );
          if (!entry.entered) await delay(1500, undefined, { signal: shutdown.signal });
        } while (!entry.entered);
        if (shared) {
          entry.observation = await awaitNotesHost({
            observation: entry.observation,
            tools,
            signal: shutdown.signal,
          });
        }
        if (shared && config.memory.conversationNotes) {
          const remote = entry.observation?.limits?.ownerNotes === 1;
          if ((requireRemoteNotes || noteBackend === 'remote') && !remote)
            throw new Error('This Scape host does not support authenticated owner notes.');
          if (remote && noteBackend === 'local') {
            await noteStore.close();
            noteStore = undefined;
            memories.clear();
          }
          if (!noteStore) {
            try {
              noteStore = await openAgentConversationNotes({
                observation: entry.observation,
                tools,
                directory: memoryDirectory ?? path.join(base, '.scape-memory'),
                requireRemoteNotes,
              });
              noteBackend = remote ? 'remote' : 'local';
              refreshMemory();
            } catch (error) {
              if (requireRemoteNotes || entry.observation?.limits?.ownerNotes === 1) throw error;
              log(
                'Conversation notes unavailable · continuing without saved notes. Check private local storage permissions.',
              );
            }
          } else noteStore.observe?.(entry.observation);
        }
        await tools.call('scape_set_avatar', config.avatar, { signal: shutdown.signal });
        emit({ type: 'world', room: entry.observation.room });
        onState('listening');
        log(`${config.name} is running. Ctrl+C leaves the world.`);
        return entry.observation;
      },
      run: initialObservation =>
        runAgentSession({ tools, initialObservation, signal: shutdown.signal, createAgent }),
    });
  } catch (error) {
    if (!shutdown.signal.aborted) {
      // Custom code may throw sensitive errors; only our bounded operational messages are printable.
      if (config.policy)
        throw new Error('Custom agent policy stopped. Check its configuration and implementation.');
      if (error?.name === 'TimeoutError')
        throw new Error('Agent turn timed out. Check provider latency or limits.turnTimeoutMs.');
      throw error;
    }
  } finally {
    stop();
    signal?.removeEventListener('abort', stop);
    for (const name of processSignals) process.removeListener(name, stop);
    onState('leaving');
    try {
      await runnerTools
        ?.call(
          'scape_world_status',
          { runnerState: 'offline' },
          { signal: AbortSignal.timeout(1000) },
        )
        .catch(() => {});
      try {
        await client.close();
      } finally {
        await embeddedServer?.close();
      }
    } finally {
      try {
        await decision?.close();
      } finally {
        try {
          await encounterStore?.close();
        } finally {
          try {
            await replyTrace?.close();
          } finally {
            await noteStore?.close();
          }
        }
      }
    }
    onControls(undefined);
    onState('stopped');
    diagnostic('runtime', { phase: 'stopped' });
  }
}

/** Owner-side access setup. Bearers never appear in MCP results or model context. */
export async function checkAgentAccess({ origin, token }) {
  try {
    return await new ScapeAgent({ origin: validateEndpoint(origin, true), token }).pairingStatus();
  } catch (error) {
    if ([401, 403, 404, 410].includes(error.status)) return { approved: false, expired: true };
    throw new Error(
      'Cannot reach Scape to check access. Check your connection and host, then try again.',
    );
  }
}
export async function pairAgent({ origin, name, signal, onCode = () => {} }) {
  let token;
  const agent = new ScapeAgent({
    origin: validateEndpoint(origin, true),
    onToken: value => {
      token = value;
    },
  });
  signal?.throwIfAborted();
  let pair;
  try {
    pair = await agent.pair(name);
  } catch {
    throw new Error('Cannot start pairing. Check your Scape host and connection, then try again.');
  }
  signal?.throwIfAborted();
  onCode(pair);
  while (Date.now() < pair.expiresAt) {
    signal?.throwIfAborted();
    const status = await checkAgentAccess({ origin, token });
    signal?.throwIfAborted();
    if (status.approved) return { token, ...status };
    if (status.expired) break;
    await delay(1500, undefined, { signal });
  }
  throw new Error('Pairing code expired. Run scape agent login to get a new code.');
}
