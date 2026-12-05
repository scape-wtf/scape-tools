import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { connectionDetails, connectionFailure, recoveryDelay } from './recovery.mjs';

const actions = new Set([
  'scape_activity',
  'scape_speak',
  'scape_move_to',
  'scape_travel',
  'scape_step',
  'scape_stop',
  'scape_interact',
  'scape_use_gizmo',
  'scape_expression',
  'scape_follow',
  'scape_approach',
  'scape_place_object',
  'scape_remove_object',
]);
const lifecycle = new Set(['scape_pair', 'scape_enter', 'scape_leave']);

/** Adapt an already connected MCP client. No model or credentials are owned here. */
export function mcpTools(client) {
  return {
    async call(name, args = {}, options = {}) {
      const { requestContext, ...requestOptions } = options;
      const result = await client.callTool(
        {
          name,
          arguments: args,
          ...(requestContext ? { _meta: { 'scape/request-context': requestContext } } : {}),
        },
        undefined,
        requestOptions,
      );
      const value =
        result.structuredContent ??
        JSON.parse(result.content.find(item => item.type === 'text')?.text ?? '{}');
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('Invalid Scape tool response');
      if (result.isError) {
        const error = new Error(value.error || `Scape tool ${name} failed`);
        if (typeof value.code === 'string') error.code = value.code;
        if (Number.isInteger(value.status)) error.status = value.status;
        Object.assign(error, connectionDetails(value));
        throw error;
      }
      return value;
    },
  };
}

/** Local snapshot differ, not a durable message inbox. Baseline existing bubbles. */
export class AgentActivity {
  #previous;
  #gizmoSequence = 0;
  #speech = new Map();
  #rosterSpeech = new Map();
  #directed = new Set();
  update(state) {
    const previous = this.#previous;
    if (previous && previous.sessionId !== state.sessionId)
      throw new Error('Agent session changed');
    const events = [];
    const ready = state.status === 'connected' && !!state.self;
    const wasReady = previous?.status === 'connected' && !!previous.self;
    if (ready && !wasReady) events.push({ type: 'ready' });
    const visible = new Set(state.players.map(player => player.id));
    for (const id of this.#speech.keys()) if (!visible.has(id)) this.#speech.delete(id);
    for (const player of state.players) {
      const old = this.#speech.get(player.id);
      // A newly visible settled bubble is context, not evidence of a new message.
      const authority = state.limits?.speechOccurrences === 1;
      const sameVisit = old && old.visit === player.speechVisit;
      // The roster exposes only occurrence identities outside hearing range.
      // A new call can make a distant speaker visible in the same snapshot;
      // compare their previous identity instead of dropping that call as history.
      const baseline = this.#rosterSpeech.get(player.id);
      const freshArrival =
        !old &&
        authority &&
        ready &&
        wasReady &&
        baseline &&
        baseline.floor === player.floor &&
        player.floor === state.self?.floor &&
        previous.self.floor === state.self?.floor &&
        baseline.visit === player.speechVisit &&
        typeof player.speechVisit === 'string' &&
        typeof baseline.occurrence === 'string' &&
        typeof player.speechOccurrence === 'string' &&
        baseline.occurrence !== player.speechOccurrence;
      const changed =
        old &&
        (old.revision !== player.textRevision ||
          old.text !== player.text ||
          old.occurrence !== player.speechOccurrence);
      // A new authority visit is a baseline, not a new instruction. Within that
      // visit, even identical text can represent a fresh coalesced occurrence.
      const arrivalRetired =
        old?.freshArrival &&
        (!ready || !wasReady || old.floor !== player.floor || old.selfFloor !== state.self?.floor);
      const pending = arrivalRetired
        ? false
        : authority && !sameVisit
          ? !!freshArrival
          : changed || (old?.pending ?? !player.settled);
      if (
        ready &&
        (player.directedMessage
          ? !this.#directed.has(player.directedMessage)
          : (old || freshArrival) && pending) &&
        player.settled &&
        player.text.trim() &&
        (player.directedMessage || !['…', '...'].includes(player.text.trim()))
      ) {
        if (player.directedMessage) {
          this.#directed.add(player.directedMessage);
          if (this.#directed.size > 512)
            this.#directed.delete(this.#directed.values().next().value);
        }
        events.push({ type: 'speech', player: { ...player } });
      }
      this.#speech.set(player.id, {
        revision: player.textRevision,
        occurrence: player.speechOccurrence,
        visit: player.speechVisit,
        text: player.text,
        pending: !ready || !player.settled ? pending : false,
        freshArrival: !!pending && (!!freshArrival || !!old?.freshArrival),
        floor: player.floor,
        selfFloor: state.self?.floor,
      });
    }
    this.#rosterSpeech = new Map(
      (state.roster ?? []).slice(0, 100).map(player => [
        player.id,
        {
          floor: player.floor,
          visit: player.speechVisit,
          occurrence: player.speechOccurrence,
        },
      ]),
    );
    for (const interaction of state.gizmoActivity ?? []) {
      if (ready && wasReady && interaction.sequence > this.#gizmoSequence)
        events.push({ type: 'gizmo', interaction });
      this.#gizmoSequence = Math.max(this.#gizmoSequence, interaction.sequence);
    }
    if (ready && wasReady) {
      const before = new Set((previous.roster ?? previous.players).map(player => player.id));
      const after = new Set((state.roster ?? state.players).map(player => player.id));
      const joined = [...after].filter(id => !before.has(id));
      const left = [...before].filter(id => !after.has(id));
      if (joined.length || left.length) events.push({ type: 'participants', joined, left });
      for (const key of ['movement', 'pursuit']) {
        const value = state[key];
        if (value && (value.id !== previous[key]?.id || value.status !== previous[key]?.status)) {
          events.push({ type: key, operation: { ...value } });
        }
      }
    }
    this.#previous = state;
    return events;
  }
}

// Reasoning may span many observations. Keep current snapshot changes rather
// than accumulating obsolete movement/presence transitions as queued messages.
// Speech and witnessed gizmo events retain their own identities and ordering.
function appendSnapshotEvents(pending, changes) {
  const result = [...pending];
  for (const event of changes) {
    if (['participants', 'movement', 'pursuit'].includes(event.type)) {
      const index = result.findIndex(previous => previous.type === event.type);
      const previous = index < 0 ? undefined : result.splice(index, 1)[0];
      if (event.type === 'participants') {
        const joined = new Set(previous?.joined),
          left = new Set(previous?.left);
        for (const id of event.joined) {
          if (!left.delete(id)) joined.add(id);
        }
        for (const id of event.left) {
          if (!joined.delete(id)) left.add(id);
        }
        if (joined.size || left.size)
          result.push({ type: 'participants', joined: [...joined], left: [...left] });
        continue;
      }
    }
    result.push(event);
  }
  return result;
}

const eventQueueFull = () =>
  Object.assign(new Error('Agent event queue is full; runner stopped'), {
    code: 'event_queue_full',
  });

/** Run one entered session. Observation continues independently of reasoning. */
export async function runAgentSession({
  tools,
  initialObservation,
  createAgent,
  signal,
  observeWaitMs = 1000,
  tickMs = 40,
  maxPendingEvents = 128,
}) {
  if (!Number.isInteger(observeWaitMs) || observeWaitMs < 1 || observeWaitMs > 25_000)
    throw new Error('observeWaitMs must be 1–25000');
  if (!Number.isInteger(tickMs) || tickMs < 10) throw new Error('tickMs must be at least 10');
  if (!Number.isInteger(maxPendingEvents) || maxPendingEvents < 1)
    throw new Error('maxPendingEvents must be positive');
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  const activity = new AgentActivity();
  let observation = initialObservation,
    agent,
    timer,
    failure,
    running = false,
    events = [],
    turnController,
    providerFailures = 0,
    travelPending = false,
    travelObservationFailure;
  let thinking = false,
    displayedText = observation.self?.text ?? '',
    pendingText,
    textVersion = 0;
  let stopped;
  const whenStopped = new Promise(resolve => {
    stopped = resolve;
  });
  controller.signal.addEventListener('abort', () => stopped(), { once: true });
  if (controller.signal.aborted) stopped();
  const fail = error => {
    if (!controller.signal.aborted) {
      failure = error;
      stop();
    }
  };
  const settleTravel = accepted => {
    travelPending = false;
    const previousVisitFailure = travelObservationFailure;
    travelObservationFailure = undefined;
    if (!accepted && previousVisitFailure) fail(previousVisitFailure);
  };
  const latestEvents = pending => {
    const latest = new Map();
    for (const event of pending) {
      const key = event.type === 'speech' ? `speech:${event.player.id}` : event.type;
      latest.delete(key);
      latest.set(key, event);
    }
    return [...latest.values()].slice(-maxPendingEvents);
  };
  const scopedTools = {
    async call(name, args = {}, options = {}) {
      controller.signal.throwIfAborted();
      if (lifecycle.has(name))
        throw new Error('Session lifecycle belongs to the owner. Use context.stop() to leave.');
      if (observation.status !== 'connected' || !observation.self)
        throw new Error('Wait for a connected agent observation');
      if (name === 'scape_travel' && travelPending)
        throw Object.assign(new Error('A world transfer is already pending.'), {
          code: 'task_pending',
        });
      const combined = options.signal
        ? AbortSignal.any([controller.signal, options.signal])
        : controller.signal;
      // Model and policy world-status queries are read-only. Runner lifecycle owns health reports.
      if (name === 'scape_world_status') args = {};
      const text = name === 'scape_speak' ? args.text : name === 'scape_stop' ? '' : undefined;
      const version = text === undefined ? undefined : ++textVersion;
      const previousText = displayedText,
        previousPending = pendingText;
      if (version !== undefined) {
        displayedText = pendingText = text;
        if (name === 'scape_stop') thinking = false;
      }
      const argumentsWithId = actions.has(name)
        ? { ...args, commandId: args.commandId ?? `t${Date.now()}_${randomUUID()}` }
        : args;
      // The old observer can close before the accepted travel acknowledgement
      // crosses MCP. Preserve that reply so hosted relocation ends normally.
      if (name === 'scape_travel') travelPending = true;
      try {
        const requestContext =
          options.requestContext ??
          (observation.limits?.requestContext === 1
            ? { version: 1, notesGeneration: observation.ownerNotes?.generation ?? 0 }
            : undefined);
        const result = await tools.call(name, argumentsWithId, {
          ...options,
          ...(requestContext ? { requestContext } : {}),
          signal: combined,
        });
        if (name === 'scape_travel' && result.accepted === true) {
          settleTravel(true);
          if (result.requiresReassignment === true) stop();
          else
            fail(
              Object.assign(new Error('Entering the requested world.'), { code: 'world_changed' }),
            );
          return result;
        }
        if (name === 'scape_travel') settleTravel(false);
        controller.signal.throwIfAborted();
        return result;
      } catch (error) {
        if (name === 'scape_travel' && travelPending) settleTravel(false);
        if (version !== undefined && version === textVersion) {
          displayedText = previousText;
          pendingText = previousPending;
        }
        // Stop all decisions immediately on transport/access loss. The owner
        // runner may re-enter only after checking the current grant again.
        const rejectedEdit =
          ['scape_place_object', 'scape_remove_object', 'scape_world_work'].includes(name) &&
          ['editing_not_granted', 'edit_forbidden', 'invalid_edit', 'protected_object'].includes(
            error.code,
          );
        const scopedDenial = [
          'notes_unavailable',
          'notes_authority',
          'notes_consent',
          'travel_forbidden',
          'travel_owner_only',
          'request_superseded',
          'request_context_required',
        ].includes(error.code);
        if (
          connectionFailure(error) ||
          ([401, 403].includes(error.status) && !rejectedEdit && !scopedDenial)
        )
          fail(error);
        throw error;
      }
    },
  };
  // The world job outlives the turn that submitted it. Each producer owns its
  // own lease so finishing an older phase cannot clear another producer's work.
  const activityOwners = new Map();
  let publishedActivity = '',
    publishedActivityContext,
    activityQueue = Promise.resolve();
  const publishActivity = () => {
    if (!observation.limits?.agentActivity || controller.signal.aborted) return Promise.resolve();
    activityQueue = activityQueue
      .then(async () => {
        if (controller.signal.aborted) return;
        const active = ['work', 'task', 'handoff', 'turn']
          .map(key => activityOwners.get(key))
          .find(owner => owner?.value);
        const next = active?.value ?? '';
        const requestContext = activityOwners.get('turn')?.requestContext;
        if (publishedActivity === next && publishedActivityContext === requestContext) return;
        await scopedTools.call('scape_activity', { activity: next }, { requestContext });
        publishedActivity = next;
        publishedActivityContext = requestContext;
      })
      .catch(() => {}); // A presentation failure must not interrupt an accepted action.
    return activityQueue;
  };
  const openActivity = (channel, requestContext) => {
    const owner = { requestContext, value: '' };
    activityOwners.set(channel, owner);
    return {
      update(value) {
        if (activityOwners.get(channel) !== owner) return Promise.resolve();
        owner.value = value;
        return publishActivity();
      },
      close() {
        if (activityOwners.get(channel) !== owner) return Promise.resolve();
        activityOwners.delete(channel);
        return publishActivity();
      },
    };
  };
  let turnActivity;
  const context = {
    openActivity,
    clearActivities() {
      activityOwners.clear();
      turnActivity = undefined;
      thinking = false;
      return publishActivity();
    },
    tools: scopedTools,
    signal: controller.signal,
    stop,
    get thinking() {
      return thinking;
    },
    async setThinking(value, requestContext) {
      const starting = value && !thinking;
      thinking = value;
      if (controller.signal.aborted || observation.status !== 'connected' || !observation.self)
        return;
      if (observation.limits?.agentActivity) {
        if (value) {
          if (starting && displayedText) await scopedTools.call('scape_speak', { text: '' });
          turnActivity ??= openActivity('turn', requestContext);
          await turnActivity.update('thinking');
        } else {
          const prior = turnActivity;
          turnActivity = undefined;
          await prior?.close();
        }
        return;
      }
      if (value && (starting || !displayedText))
        await scopedTools.call('scape_speak', { text: '…' });
      else if (!value && displayedText === '…') await scopedTools.call('scape_speak', { text: '' });
    },
    interrupt() {
      turnController?.abort();
    },
    requestTurn() {
      if (controller.signal.aborted || observation.status !== 'connected') return;
      if (!events.some(event => event.type === 'idle')) {
        if (events.length >= maxPendingEvents) {
          fail(eventQueueFull());
          return;
        }
        events.push({ type: 'idle' });
      }
      dispatch();
    },
    get observation() {
      return observation;
    },
  };
  const eventIsCurrent = event => {
    if (event.type === 'gizmo')
      return observation.gizmoActivity?.some(
        interaction => interaction.sequence === event.interaction.sequence,
      );
    if (event.type !== 'speech') return true;
    return observation.players.some(
      player =>
        player.id === event.player.id &&
        player.settled &&
        player.text === event.player.text &&
        player.textRevision === event.player.textRevision &&
        player.speechOccurrence === event.player.speechOccurrence &&
        player.speechVisit === event.player.speechVisit &&
        player.floor === event.player.floor &&
        player.directedMessage === event.player.directedMessage,
    );
  };
  const dispatch = () => {
    if (running || !events.length || !agent?.onTurn || controller.signal.aborted) return;
    // A live bubble can be replaced while another turn is reasoning or while
    // provider recovery is waiting. It is not a durable queue of old commands.
    events = events.filter(eventIsCurrent);
    if (!events.length) return;
    const batch = events;
    events = [];
    running = true;
    const pending = new AbortController();
    turnController = pending;
    const turnSignal = AbortSignal.any([controller.signal, pending.signal]);
    const turnContext = {
      ...context,
      signal: turnSignal,
      get thinking() {
        return thinking;
      },
      async setThinking(value, requestContext) {
        if (value) turnSignal.throwIfAborted();
        // Cleanup still works when just this decision was interrupted.
        await context.setThinking(value, requestContext);
      },
      get observation() {
        return observation;
      },
      tools: {
        async call(name, args = {}, options = {}) {
          turnSignal.throwIfAborted();
          const signal = options.signal
            ? AbortSignal.any([turnSignal, options.signal])
            : turnSignal;
          const result = await scopedTools.call(name, args, { ...options, signal });
          turnSignal.throwIfAborted();
          return result;
        },
      },
    };
    const reportAvailability = runnerState =>
      tools
        .call(
          'scape_world_status',
          { runnerState },
          {
            signal: AbortSignal.any([turnSignal, AbortSignal.timeout(1000)]),
          },
        )
        .catch(() => {});
    // Catch provider failures even after shutdown; never allow a late turn to act.
    void Promise.resolve()
      .then(() => {
        turnSignal.throwIfAborted();
        return agent.onTurn({ observation, events: batch }, turnContext);
      })
      .then(async () => {
        if (providerFailures) await reportAvailability('online');
        providerFailures = 0;
      })
      .catch(async error => {
        if (pending.signal.aborted || controller.signal.aborted) return;
        if (error.code !== 'provider_unavailable') {
          fail(error);
          return;
        }
        await reportAvailability('provider_trouble');
        // Keep observing during cooldown; replay activity, never dispatched tools.
        events = latestEvents([...batch, ...events]);
        try {
          const retry = batch.some(e => e.type === 'speech') ? openActivity('turn') : undefined;
          try {
            await retry?.update('retrying');
            await delay(recoveryDelay(providerFailures++), undefined, { signal: turnSignal });
          } finally {
            await retry?.close();
          }
        } catch {
          // A stop, disconnect or social interruption cancels the cooldown.
        }
      })
      .finally(() => {
        running = false;
        turnController = undefined;
        dispatch();
      });
  };
  const accept = state => {
    if (state.sessionId !== initialObservation.sessionId)
      throw new Error('Agent session changed; start a new session');
    if (state.status !== 'connected' && state.status !== 'connecting')
      throw Object.assign(new Error('Agent disconnected'), {
        code: 'connection_lost',
        ...connectionDetails({ operation: 'observe', reason: `world_${state.status}` }),
      });
    observation = state;
    const observedText = state.self?.text ?? '';
    // A poll already in flight may still contain the preceding bubble. Do not
    // let it erase knowledge of an acknowledged reply or clear that reply later.
    if (pendingText === undefined || observedText === pendingText) {
      displayedText = observedText;
      pendingText = undefined;
    }
    const changes = activity.update(state);
    // Retire replaced/cleared drafts as well as departed or hidden speakers.
    events = events.filter(eventIsCurrent);
    if (agent.onTurn) {
      events = appendSnapshotEvents(events, changes);
      if (providerFailures) events = latestEvents(events);
      if (events.length > maxPendingEvents) throw eventQueueFull();
    }
    agent.onObservation?.(state, changes, context);
    dispatch();
  };
  try {
    if (controller.signal.aborted) return;
    agent = createAgent(context);
    accept(initialObservation);
    if (agent.tick)
      timer = setInterval(() => {
        if (!controller.signal.aborted)
          try {
            agent.tick(Date.now(), context);
          } catch (error) {
            fail(error);
          }
      }, tickMs);
    const observe = async () => {
      while (!controller.signal.aborted) {
        const state = await tools.call(
          'scape_observe',
          { afterRevision: observation.revision, waitMs: observeWaitMs },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) break;
        accept(state);
        // A changing world can return immediately. Yield without flooding the MCP host.
        await delay(25, undefined, { signal: controller.signal });
      }
    };
    void observe().catch(error => {
      if (travelPending) travelObservationFailure ??= error;
      else fail(error);
    });
    await whenStopped;
    if (failure) throw failure;
  } finally {
    stop();
    clearInterval(timer);
    signal?.removeEventListener('abort', stop);
    // Do not wait for an uncooperative model before withdrawing presence.
    try {
      await tools.call('scape_leave');
    } catch {
      // Presence expires server-side if leave cannot be delivered. Cleanup must
      // neither replace a revocation nor turn a voluntary stop into a reconnect.
    } finally {
      await agent?.close?.();
    }
  }
}
