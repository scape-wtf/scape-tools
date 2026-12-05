import { randomUUID } from 'node:crypto';
import { openConversationNotes } from './notes.mjs';

/** Enter can precede the Worker's welcome; negotiate only from a live snapshot. */
export async function awaitNotesHost({ observation, tools, signal, timeoutMs = 30000 }) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const pending = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    while (observation?.status !== 'connected' || !observation.self) {
      pending.throwIfAborted();
      if (['offline', 'stopped', 'disconnected'].includes(observation?.status))
        throw Object.assign(new Error('The world is not connected.'), {
          code: 'connection_lost',
          operation: 'observe',
          reason: 'world_offline',
        });
      observation = await tools.call(
        'scape_observe',
        {
          ...(Number.isSafeInteger(observation?.revision)
            ? { afterRevision: observation.revision }
            : {}),
          waitMs: 1000,
        },
        { signal: pending },
      );
    }
    pending.throwIfAborted();
    return observation;
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (deadline.aborted)
      throw Object.assign(new Error('World readiness timed out.'), {
        code: 'connection_lost',
        operation: 'observe',
        reason: 'request_timeout',
      });
    throw error;
  }
}

/** Hosted notes require negotiated authority; ordinary CLI projects retain local storage. */
export async function openAgentConversationNotes({
  observation,
  tools,
  directory,
  requireRemoteNotes = false,
}) {
  if (observation?.limits?.ownerNotes === 1) {
    const store = createRemoteConversationNotes({ tools });
    store.observe(observation);
    return store;
  }
  if (requireRemoteNotes)
    throw new Error('This Scape host does not support authenticated owner notes.');
  return openConversationNotes({ directory });
}

const retired = () =>
  Object.assign(new Error('Saved conversation context changed.'), { code: 'request_superseded' });
const unavailable = () => new Error('Remote owner notes are unavailable.');
const idOK = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const generationOK = value => Number.isSafeInteger(value) && value >= 0;
function metadata(value) {
  if (
    !value ||
    typeof value.enabled !== 'boolean' ||
    typeof value.allowed !== 'boolean' ||
    !generationOK(value.generation)
  )
    throw unavailable();
  if (value.owner && (!idOK(value.owner.player) || !idOK(value.owner.key))) throw unavailable();
  if (value.allowed && !value.owner) throw unavailable();
  return {
    enabled: value.enabled,
    generation: value.generation,
    allowed: value.allowed,
    ...(value.owner ? { owner: { player: value.owner.player, key: value.owner.key } } : {}),
  };
}
function response(value, managing = false) {
  const meta = metadata(value);
  if (
    !Array.isArray(value.notes) ||
    value.notes.length > 256 ||
    (!managing && (!meta.allowed || !meta.enabled) && value.notes.length)
  )
    throw unavailable();
  const ids = new Set();
  const notes = value.notes.map(note => {
    if (
      !note ||
      !idOK(note.id) ||
      ids.has(note.id) ||
      typeof note.text !== 'string' ||
      !note.text ||
      note.text.length > 500 ||
      /[\p{Cc}\p{Cf}]/u.test(note.text) ||
      !idOK(note.room) ||
      !generationOK(note.createdAt) ||
      !generationOK(note.updatedAt)
    )
      throw unavailable();
    ids.add(note.id);
    return {
      id: note.id,
      text: note.text,
      room: note.room,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    };
  });
  return { ...meta, notes };
}
function confirmedMutation(receipt, action, operationId, before, after) {
  if (
    !receipt ||
    receipt.operationId !== operationId ||
    receipt.action !== action ||
    !generationOK(receipt.generation) ||
    receipt.generation <= before ||
    receipt.generation > after ||
    after <= before
  )
    throw unavailable();
}

/** Hidden transport adapter. Only scope.list(key)'s strings enter model context. */
export function createRemoteConversationNotes({ tools }) {
  let state = { phase: 'unavailable' },
    epoch = 0,
    controller = new AbortController(),
    closed = false,
    mutations = 0,
    selectedKey,
    managementEpoch = 0,
    management;
  const retireManagement = () => {
    management = undefined;
    return ++managementEpoch;
  };
  const retire = () => {
    const old = controller;
    controller = new AbortController();
    epoch++;
    old.abort(retired());
  };
  const clear = () => {
    state = { phase: 'unavailable' };
    retire();
  };
  const assertOpen = () => {
    if (closed) throw unavailable();
  };
  const authority = () =>
    state.phase === 'ready' ? { version: 1, notesGeneration: state.generation } : undefined;
  const visible = () =>
    state.phase === 'ready' && state.allowed && selectedKey === state.owner?.key;
  const select = key => {
    if (closed || selectedKey === key) return;
    selectedKey = key;
    if (state.phase === 'ready') state = { ...state, notes: [] };
    retire();
  };
  const list = key =>
    visible() && state.enabled && key === state.owner?.key
      ? state.notes.map(note => note.text)
      : [];
  const call = (action, args, options, generation, managing = false) =>
    tools.call(
      'scape_memory',
      { action, ...args },
      {
        ...(options?.signal ? { signal: options.signal } : {}),
        requestContext: {
          version: 1,
          notesGeneration: generation,
          ...(managing
            ? { ownerControl: true }
            : options?.requestContext?.source
              ? { source: structuredClone(options.requestContext.source) }
              : {}),
        },
      },
    );
  const apply = result => {
    if (state.phase !== 'ready') throw retired();
    if (
      result.generation < state.generation ||
      result.owner?.key !== state.owner?.key ||
      result.owner?.player !== state.owner?.player
    )
      throw retired();
    const changed =
      result.generation !== state.generation ||
      result.enabled !== state.enabled ||
      result.allowed !== state.allowed ||
      JSON.stringify(result.notes) !== JSON.stringify(state.notes);
    if (result.generation !== state.generation) retireManagement();
    state = { ...state, ...result };
    if (changed) retire();
  };
  const observe = observation => {
    if (closed) return;
    let next;
    try {
      if (observation?.limits?.ownerNotes !== 1 || observation.status !== 'connected')
        throw unavailable();
      next = metadata(observation.ownerNotes);
      const player = observation.players?.find(player => player.id === next.owner?.player);
      const identity = (observation.roster ?? observation.players)?.find(
        player => player.id === next.owner?.player,
      );
      if (!player || identity?.encounterKey !== next.owner?.key) next.allowed = false;
    } catch {
      clear();
      return;
    }
    const session = JSON.stringify([observation.sessionId, observation.room]);
    const sameOwner =
      state.phase === 'ready' &&
      state.owner?.key === next.owner?.key &&
      state.owner?.player === next.owner?.player &&
      state.session === session;
    // A mutation response can lead the observation stream. Never resurrect an
    // earlier generation, but always honor owner departure immediately.
    if (sameOwner && next.generation < state.generation) {
      if (!next.allowed && state.allowed) {
        state = { ...state, allowed: false, notes: [] };
        retire();
      }
      return;
    }
    const same =
      sameOwner &&
      state.generation === next.generation &&
      state.enabled === next.enabled &&
      state.allowed === next.allowed;
    if (!same) {
      if (state.phase !== 'ready' || state.generation !== next.generation) retireManagement();
      state = { phase: 'ready', ...next, session, notes: [] };
      retire();
    }
  };
  const refresh = async (options = {}) => {
    assertOpen();
    options.signal?.throwIfAborted();
    if (!visible()) return [];
    const before = epoch,
      generation = state.generation;
    try {
      const result = response(await call('read', {}, options, generation));
      options.signal?.throwIfAborted();
      if (closed || before !== epoch) throw retired();
      apply(result);
      return list(state.owner?.key);
    } catch (error) {
      if (before === epoch) clear();
      throw error;
    }
  };
  const mutate = async (key, action, args, options = {}) => {
    assertOpen();
    options.signal?.throwIfAborted();
    if (!visible() || key !== state.owner?.key || !options.requestContext?.source)
      throw unavailable();
    if (options.requestContext.notesGeneration !== state.generation) throw retired();
    const generation = state.generation;
    const operationId = randomUUID();
    mutations++;
    retireManagement();
    state = { ...state, notes: [] };
    retire();
    const before = epoch;
    try {
      const raw = await call(
        action,
        { operationId, expectedGeneration: generation, ...args },
        options,
        generation,
      );
      const result = response(raw);
      confirmedMutation(raw.receipt, action, operationId, generation, result.generation);
      if (
        action === 'remember' &&
        (!result.enabled || !result.notes.some(note => note.text === args.text))
      )
        throw unavailable();
      if (action === 'forget' && result.notes.length) throw unavailable();
      options.signal?.throwIfAborted();
      if (closed || before !== epoch) throw retired();
      apply(result);
    } catch (error) {
      if (before === epoch) clear();
      throw error;
    } finally {
      mutations--;
    }
  };
  return {
    observe,
    refresh,
    authority,
    list() {
      return (management?.notes ?? (visible() ? state.notes : [])).map(note => ({ ...note }));
    },
    async manage(options = {}) {
      assertOpen();
      options.signal?.throwIfAborted();
      const before = retireManagement();
      const result = response(
        await call('manage', {}, options, authority()?.notesGeneration ?? 0, true),
        true,
      );
      options.signal?.throwIfAborted();
      assertOpen();
      if (before !== managementEpoch) throw retired();
      management = result;
      return this.list();
    },
    async forget(noteId, options = {}) {
      assertOpen();
      if (!idOK(noteId)) throw unavailable();
      if (!management) await this.manage(options);
      const generation = management.generation;
      const operationId = randomUUID();
      const before = retireManagement();
      clear();
      const raw = await call(
        'forget',
        { noteId, expectedGeneration: generation, operationId },
        options,
        generation,
        true,
      );
      const result = response(raw, true);
      confirmedMutation(raw.receipt, 'forget', operationId, generation, result.generation);
      if (result.notes.some(note => note.id === noteId)) throw unavailable();
      options.signal?.throwIfAborted();
      assertOpen();
      if (before !== managementEpoch) throw retired();
      management = result;
    },
    scope() {
      return {
        ownerOnly: true,
        select,
        observe,
        refresh,
        authority,
        list,
        watch(key) {
          assertOpen();
          if (!idOK(key)) throw unavailable();
          let stopped = false;
          return {
            get signal() {
              return controller.signal;
            },
            get pending() {
              return closed || stopped || (key === state.owner?.key && mutations > 0);
            },
            close() {
              stopped = true;
            },
          };
        },
        remember(key, text, options) {
          if (
            typeof text !== 'string' ||
            !text ||
            text.length > 500 ||
            /[\p{Cc}\p{Cf}]/u.test(text)
          )
            throw unavailable();
          return mutate(key, 'remember', { text }, options);
        },
        forget(key, options) {
          return mutate(key, 'forget', {}, options);
        },
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      retireManagement();
      state = { phase: 'unavailable' };
      epoch++;
      controller.abort(retired());
    },
  };
}
