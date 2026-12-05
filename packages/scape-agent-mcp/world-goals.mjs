import { sceneGrid } from './scene-grid.mjs';
export const distance = (a, b) =>
  a?.floor === b?.floor ? Math.abs(a.x - b.x) + Math.abs(a.y - b.y) : Infinity;
const arrows = new Set(['➡️', '⬇️', '⬅️', '⬆️']);
export const isConveyor = o => !o.isEntry && arrows.has(o.conveyorEmoji ?? o.emoji);
const fail = code =>
  Object.assign(new Error('The requested object is not currently reachable or usable.'), { code });
export function usable(object, scene) {
  if (!object || (object.floor ?? 0) !== (scene?.floor ?? 0)) return false;
  if (isConveyor(object) || (object.emoji === '🎹' && !object.isEntry)) return true;
  if (object.emoji === '🌀')
    return (
      !!object.portalPairId &&
      scene.objects.filter(
        o =>
          o.emoji === '🌀' &&
          o.portalPairId === object.portalPairId &&
          (o.floor ?? 0) === (object.floor ?? 0),
      ).length === 2
    );
  if (object.stepTarget && !object.isEntry) return true;
  return (
    !!scene?.hasBasement &&
    ((object.emoji === '🕳️' && (object.floor ?? 0) === 0) ||
      (object.emoji === '🪜' && object.isEntry && (object.floor ?? 0) === 1))
  );
}
// A complete finite observed route can need more time than a short interaction.
// This is a client wait budget, never permission or proof of completing the route.
function rideCompletionBudget(scene, start) {
  const directions = new Map([
    ['➡️', [1, 0]],
    ['⬇️', [0, 1]],
    ['⬅️', [-1, 0]],
    ['⬆️', [0, -1]],
  ]);
  const seen = new Set();
  let point = start;
  for (let count = 0; count <= 256; count++) {
    const matches = (scene?.objects ?? []).filter(
      o => (o.floor ?? 0) === (scene.floor ?? 0) && o.x === point.x && o.y === point.y,
    );
    if (matches.length > 1) return 45000;
    const object = matches[0],
      direction = object && !object.isEntry && directions.get(object.conveyorEmoji ?? object.emoji);
    if (!direction) return Math.max(45000, count * 250 + 5000);
    const key = `${point.x},${point.y}`;
    if (!object.conveyorComponentComplete || seen.has(key)) return 45000;
    seen.add(key);
    point = { x: point.x + direction[0], y: point.y + direction[1] };
  }
  return 45000;
}
/** Find a reachable standing cell, not just a geometrically adjacent destination. */
export function objectDestination(state, object, canStand = () => true) {
  const self = state.self,
    floor = object.floor ?? self?.floor;
  if (!self || floor !== self.floor) return undefined;
  const objects = (state.scene?.objects ?? state.objects).filter(o => (o.floor ?? floor) === floor);
  const grid = sceneGrid(state.scene);
  if (!grid.contains(self.x, self.y)) return undefined;
  const blocked = new Set(state.scene?.blocked ?? []);
  for (const p of [
    ...state.blocked,
    ...objects,
    ...(state.roster ?? state.players).filter(p => p.floor === floor),
  ])
    if (grid.contains(p.x, p.y)) blocked.add(grid.index(p.x, p.y));
  const origin = grid.index(self.x, self.y);
  blocked.delete(origin);
  // A conveyor can be boarded at a reachable segment in its connected chain.
  const targets = [object];
  if (arrows.has(object.emoji) && !object.isEntry)
    for (let i = 0; i < targets.length; i++)
      for (const next of objects)
        if (
          isConveyor(next) &&
          !targets.includes(next) &&
          Math.abs(next.x - targets[i].x) + Math.abs(next.y - targets[i].y) === 1
        )
          targets.push(next);
  const adjacent = new Map();
  for (const target of targets)
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const x = target.x + dx,
        y = target.y + dy;
      if (grid.contains(x, y)) adjacent.set(grid.index(x, y), target);
    }
  const queue = [origin],
    seen = new Set(queue);
  for (let i = 0; i < queue.length; i++) {
    const cell = queue[i],
      x = grid.minX + (cell % grid.width),
      y = grid.minY + Math.floor(cell / grid.width);
    if (adjacent.has(cell) && canStand(x, y)) return { x, y, floor, object: adjacent.get(cell) };
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const nx = x + dx,
        ny = y + dy,
        key = grid.index(nx, ny);
      if (!grid.contains(nx, ny) || blocked.has(key) || seen.has(key)) continue;
      seen.add(key);
      queue.push(key);
    }
  }
}
/** One bounded, cancellable goal. Arrival always comes from a fresh observation. */
export function createObjectGoals({ context, now, call, canStand }) {
  let goal,
    completion,
    inspectUntil = 0;
  const visited = new Map();
  const mark = id => {
    visited.set(id, now());
    while (visited.size > 128) visited.delete(visited.keys().next().value);
  };
  return {
    get current() {
      return goal;
    },
    get completion() {
      return completion && structuredClone(completion);
    },
    get busy() {
      return !!goal || now() < inspectUntil;
    },
    seen(id) {
      return now() - (visited.get(id) ?? -Infinity) < 300000;
    },
    clear() {
      completion = undefined;
      goal = undefined;
      inspectUntil = 0;
    },
    due() {
      return !!goal && now() >= goal.expiresAt;
    },
    async start(target, use, player, tools) {
      completion = undefined;
      goal = undefined;
      inspectUntil = 0;
      const state = context.observation,
        object = state.scene?.objects.find(o => o.id === target);
      if (!object) throw fail('stale_target');
      if (use && !usable(object, state.scene)) throw fail('interaction_unavailable');
      const destination = objectDestination(state, object, canStand);
      if (!destination) throw fail('target_unreachable');
      const next = {
        target: destination.object.id,
        requested: target,
        use,
        player,
        floor: state.self.floor,
        previousMovement: state.movement?.id,
        expiresAt: now() + 45000,
      };
      goal = next;
      if (distance(state.self, destination) > 0) {
        try {
          const result = await call(
            'scape_move_to',
            { x: destination.x, y: destination.y, floor: destination.floor, avoidObjects: true },
            tools,
          );
          if (goal === next) next.operation = result.operationId;
        } catch (error) {
          if (goal === next) goal = undefined;
          throw error;
        }
      } else await this.advance(tools);
      return {
        ok: true,
        goal: { target, use, status: goal ? 'moving' : use ? 'used' : 'inspecting' },
      };
    },
    async advance(tools) {
      if (!goal) return now() < inspectUntil;
      const current = goal,
        state = context.observation;
      const object = state.scene?.objects.find(o => o.id === current.target);
      const ownMovement = !!current.operation && state.movement?.id === current.operation;
      const cancel = async () => {
        this.clear();
        if (
          ownMovement &&
          state.movement.status === 'moving' &&
          state.self?.floor === current.floor
        )
          await call('scape_stop', {}, tools);
      };
      if (current.player && !(state.roster ?? state.players).some(p => p.id === current.player)) {
        await cancel();
        return false;
      }
      const onBelt = state.scene?.objects.some(
        o =>
          (o.floor ?? current.floor) === current.floor &&
          o.x === state.self?.x &&
          o.y === state.self?.y &&
          isConveyor(o),
      );
      // Once the accepted interaction has physically boarded, the entrance is
      // historical identity, not a requirement to keep seeing it while riding.
      // Acceptance alone (still standing beside it) does not retire this guard.
      if (
        current.riding &&
        object &&
        state.interacting &&
        onBelt &&
        (state.self?.x !== current.entry.x || state.self?.y !== current.entry.y)
      ) {
        current.boarded = true;
        current.observedOnBelt ??= { x: state.self.x, y: state.self.y, floor: current.floor };
      }
      if ((!object && !current.boarded) || state.self?.floor !== current.floor) {
        await cancel();
        throw fail('stale_target');
      }
      if (ownMovement) current.previousMovement = undefined;
      if (current.operation && state.movement && state.movement.id !== current.operation) {
        // The command can be acknowledged before the observer publishes its first snapshot.
        if (state.movement.id === current.previousMovement && now() < current.expiresAt)
          return true;
        this.clear();
        return false;
      }
      if (
        now() >= current.expiresAt ||
        (ownMovement &&
          ['blocked', 'timed_out', 'stopped', 'disconnected'].includes(state.movement.status))
      ) {
        await cancel();
        throw fail('target_unreachable');
      }
      if (current.operation && (!ownMovement || state.movement.status !== 'arrived')) return true;
      if (current.riding) {
        if (state.self?.x !== current.entry.x || state.self?.y !== current.entry.y)
          current.started = true;
        // Driver timeout or a proposed departure does not prove a landing.
        // The normal goal deadline still bounds an unconfirmed/stalled ride.
        if (current.started && !state.interacting && !onBelt) {
          // Sparse observations may miss boarding. Never substitute the requested
          // target for a position actually observed, or infer the whole route/audio.
          completion = {
            kind: 'conveyor_exit',
            requestedTarget: current.requested,
            target: current.target,
            ...(current.observedOnBelt ? { observedOnBelt: current.observedOnBelt } : {}),
            exit: { x: state.self.x, y: state.self.y, floor: current.floor },
          };
          goal = undefined;
          mark(current.requested);
        }
        return true;
      }
      if (current.entering) {
        // A piano interaction is movement onto the key. Acceptance is not a
        // played note; wait for its confirmed position before the next score step.
        if (state.self?.x === object.x && state.self?.y === object.y && !state.interacting) {
          completion = {
            kind: 'surface_entry',
            requestedTarget: current.requested,
            target: current.target,
            position: { x: state.self.x, y: state.self.y, floor: current.floor },
          };
          goal = undefined;
          mark(current.requested);
          return true;
        }
        return true;
      }
      if (
        distance(state.self, { ...object, floor: object.floor ?? current.floor }) === 1 &&
        state.movement?.status !== 'moving'
      ) {
        if (current.use) {
          if (!usable(object, state.scene)) throw fail('interaction_unavailable');
          const entry = { x: state.self.x, y: state.self.y };
          await call('scape_interact', { target: object.id }, tools);
          current.operation = undefined;
          if (goal !== current) return false;
          if (object.emoji === '🎹' || object.stepTarget || isConveyor(object)) {
            if (isConveyor(object)) {
              current.riding = true;
              current.entry = entry;
              current.expiresAt = now() + rideCompletionBudget(state.scene, object);
            } else current.entering = true;
            return true;
          }
        }
        goal = undefined;
        mark(current.requested);
        inspectUntil = now() + 3000;
        return true;
      }
      return true;
    },
  };
}
