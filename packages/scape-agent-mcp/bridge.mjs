import { connectionDetails } from './recovery.mjs';

/** A local lifecycle adapter. Models see public observations, never the client's bearer. */
export class AgentBridge {
  #client;
  #pair;
  #active = false;
  #hasSession = false;
  #closed = false;
  #latest;
  #runnerSession;
  #unwatch;
  #timer;
  #lastTool = 0;
  #idleMs;
  #tail = Promise.resolve();
  #queued = 0;
  #epoch = 0;
  #waiters = new Set();
  #reason = 'Call scape_pair, approve its code in Scape, then call scape_enter.';
  #failure;
  constructor(client, { idleMs = 120_000 } = {}) {
    this.#client = client;
    this.#idleMs = idleMs;
  }
  #queue(work, { priority = false, signal } = {}) {
    if (this.#closed) return Promise.reject(new Error('The Scape connection is closing.'));
    if (!priority && this.#queued >= 4)
      return Promise.reject(
        new Error('Too many pending game actions. Wait for the current action.'),
      );
    const epoch = this.#epoch;
    this.#queued++;
    const result = this.#tail.then(async () => {
      if (this.#closed || signal?.aborted)
        throw new Error('This action was cancelled before dispatch.');
      // A watcher detaches before queued work drains. Preserve its typed cause
      // so a network loss cannot become a fatal, unclassified cancellation.
      // Explicit stop/leave has no failure; access failures remain nonretryable.
      if (epoch !== this.#epoch)
        throw this.#failure ?? new Error('This action was cancelled before dispatch.');
      return work(epoch);
    });
    this.#tail = result
      .catch(() => {})
      .finally(() => {
        this.#queued--;
      });
    return result;
  }
  #assertActive() {
    if (this.#closed || !this.#active || !this.#latest)
      throw this.#failure ?? new Error(this.#reason);
    this.#lastTool = Date.now();
    return this.#latest;
  }
  #detach(reason) {
    this.#failure = reason instanceof Error ? reason : undefined;
    this.#reason = this.#failure?.message ?? reason;
    this.#active = false;
    this.#latest = undefined;
    this.#unwatch?.();
    this.#unwatch = undefined;
    clearInterval(this.#timer);
    for (const wake of [...this.#waiters]) wake();
  }
  pair(name, signal) {
    return this.#queue(
      async () => {
        if (this.#active) throw new Error('Call scape_leave before requesting another pairing.');
        if (this.#pair?.name === name && this.#pair.expiresAt > Date.now()) return this.#pair;
        const pair = await this.#client.pair(name);
        this.#pair = {
          name,
          ...pair,
          instructions:
            'In Scape, open Settings → Developer → Agents, review this code and choose a world. Only the owner can approve it. Then call scape_enter.',
        };
        return this.#pair;
      },
      { signal },
    );
  }
  enter(signal, requestContext) {
    return this.#queue(
      async epoch => {
        if (this.#active)
          return {
            entered: true,
            observation: this.#assertActive(),
            inactivityTimeoutMs: this.#idleMs,
          };
        const status = await this.#client.pairingStatus();
        if (!status.approved)
          return {
            entered: false,
            status: 'awaiting_owner_approval',
            code: this.#pair?.code,
            expiresAt: status.expiresAt,
          };
        this.#pair = undefined;
        if (this.#closed || epoch !== this.#epoch || signal?.aborted)
          throw new Error('Entry was cancelled.');
        const observation = await this.#client.enter(requestContext);
        this.#hasSession = true;
        if (this.#closed || epoch !== this.#epoch || signal?.aborted) {
          await this.#client.leave();
          this.#hasSession = false;
          throw new Error('Entry was cancelled.');
        }
        this.#latest = observation;
        this.#runnerSession = observation.sessionId;
        this.#failure = undefined;
        this.#active = true;
        this.#lastTool = Date.now();
        const session = observation.sessionId;
        this.#unwatch = this.#client.watch(
          next => {
            if (!this.#active || this.#latest?.sessionId !== session) return;
            if (next.sessionId !== session) {
              void this.leave('The game session changed. Call scape_enter again.').catch(() => {});
              return;
            }
            this.#latest = next;
            for (const wake of [...this.#waiters]) wake();
          },
          error => {
            if (this.#active && this.#latest?.sessionId === session)
              void this.leave(
                Object.assign(
                  new Error(
                    'The game connection ended. Call scape_enter, or pair again if access was revoked.',
                  ),
                  {
                    code: error.code,
                    status: error.status,
                    ...connectionDetails(error),
                  },
                ),
              ).catch(() => {});
          },
          250,
        );
        this.#timer = setInterval(() => {
          if (this.#active && Date.now() - this.#lastTool >= this.#idleMs)
            void this.leave(
              'Left after two minutes without a game tool call. Call scape_enter to return.',
            ).catch(() => {});
        }, 1000);
        this.#timer.unref();
        return { entered: true, observation, inactivityTimeoutMs: this.#idleMs };
      },
      { signal },
    );
  }
  observe({ afterRevision, waitMs = 0 } = {}, signal) {
    const initial = this.#assertActive();
    if (signal?.aborted) return Promise.reject(new Error('Observation wait cancelled.'));
    if (afterRevision === undefined || initial.revision !== afterRevision || waitMs === 0)
      return Promise.resolve(initial);
    return new Promise((resolve, reject) => {
      let timeout;
      const finish = error => {
        clearTimeout(timeout);
        this.#waiters.delete(wake);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(this.#latest);
      };
      const wake = () => {
        if (!this.#active) finish(this.#failure ?? new Error(this.#reason));
        else if (this.#latest.revision !== afterRevision) finish();
      };
      const abort = () => finish(new Error('Observation wait cancelled.'));
      this.#waiters.add(wake);
      signal?.addEventListener('abort', abort, { once: true });
      timeout = setTimeout(() => finish(), Math.min(25_000, Math.max(0, waitMs)));
    });
  }
  speak(text, id, signal, requestContext) {
    return this.#queue(
      async () => {
        this.#assertActive();
        return { ...(await this.#client.speak(text, id, requestContext)), commandId: id };
      },
      { signal },
    );
  }
  moveTo(x, y, floor, id, signal, avoidObjects, requestContext) {
    return this.#queue(
      async () => {
        this.#assertActive();
        return {
          ...(await this.#client.moveTo(x, y, floor, id, avoidObjects, requestContext)),
          commandId: id,
        };
      },
      { signal },
    );
  }
  action(action, args, id, signal, requestContext) {
    return this.#queue(
      async () => {
        this.#assertActive();
        return { ...(await this.#client.action(action, args, id, requestContext)), commandId: id };
      },
      { signal },
    );
  }
  travel(room, id, signal, requestContext) {
    return this.#queue(
      async () => {
        const source = this.#assertActive();
        const result = await this.#client.action(
          'travel',
          {
            operationId: id,
            sourceSession: source.sessionId,
            from: source.room,
            to: room,
          },
          id,
          requestContext,
        );
        if (result.accepted === true) {
          // The authority already retired this presence. Never send leave against
          // the replacement lease, including when an old watcher failed in flight.
          this.#hasSession = false;
          this.#epoch++;
          this.#detach(
            Object.assign(new Error('Entering the requested world.'), { code: 'world_changed' }),
          );
        }
        return result;
      },
      { signal },
    );
  }
  avatar(args, signal) {
    return this.#queue(
      async epoch => {
        const status = await this.#client.pairingStatus();
        if (this.#closed || epoch !== this.#epoch || signal?.aborted)
          throw new Error('Avatar change was cancelled before dispatch.');
        if (!status.approved) throw new Error('Approve pairing before setting an avatar.');
        return this.#client.avatar(args);
      },
      { signal },
    );
  }
  reference(action, args, signal, requestContext) {
    return this.#queue(
      () => {
        if (this.#active) this.#assertActive();
        return this.#client.action(action, args, undefined, requestContext);
      },
      { signal },
    );
  }
  worldStatus(signal, runnerState) {
    const runnerSession = this.#runnerSession;
    return this.#queue(
      () => this.#client.action('world-status', runnerState ? { runnerState, runnerSession } : {}),
      { signal },
    );
  }
  stop(id, signal) {
    // Drop queued intent; one request already in flight finishes before stop is sent.
    this.#epoch++;
    return this.#queue(
      async () => {
        this.#assertActive();
        return { ...(await this.#client.stop(id)), commandId: id };
      },
      { priority: true, signal },
    );
  }
  leave(reason = 'Left the world. Call scape_enter to return.', signal) {
    this.#epoch++;
    this.#detach(reason);
    return this.#queue(
      async () => {
        if (this.#hasSession) {
          await this.#client.leave();
          this.#hasSession = false;
        }
        return { ok: true };
      },
      { priority: true, signal },
    );
  }
  async close() {
    if (this.#closed) return this.#tail;
    this.#closed = true;
    this.#epoch++;
    this.#detach('The MCP connection closed.');
    await this.#tail;
    if (this.#hasSession) {
      await this.#client.leave();
      this.#hasSession = false;
    }
  }
}
