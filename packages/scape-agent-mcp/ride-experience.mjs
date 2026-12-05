// Project one boarding input using the installed motion recipes. A gap in a
// path is a landing: the rider cannot supply a second input during this test.
import { projectLayout } from './layout-access.mjs';

const neighbors = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];
const arrows = new Map([
  ['➡', [1, 0]],
  ['⬇', [0, 1]],
  ['⬅', [-1, 0]],
  ['⬆', [0, -1]],
]);
const at = p => p.x + ',' + p.y;
const point = p => ({ x: p.x, y: p.y });
const distance = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
const equal = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y;
const reject = message => {
  throw Object.assign(new Error(message), { code: 'invalid_edit' });
};

function rideWorld(snapshot, palette, actors, owner) {
  const occupied = new Set(actors.filter(actor => !equal(actor, owner)).map(at));
  const definitions = new Map(palette.map(d => [d.emoji, d]));
  function belt(emoji) {
    if (definitions.get(emoji)?.conveyorRole !== 'belt') return;
    const delta = arrows.get(emoji.replace(/[\uFE0E\uFE0F]/gu, ''));
    return delta && { x: delta[0], y: delta[1], blockOpposingInput: true };
  }
  const motions = new Map();
  for (const item of snapshot.items) {
    const definition = definitions.get(item.emoji);
    const triggers = definition?.triggers ?? [];
    const travels = triggers.includes('travel'),
      pushes = triggers.includes('push');
    const base = item.rideMotion;
    const directional = belt(item.emoji);
    const overlay =
      item.conveyorEmoji && definition?.conveyorRole === 'surface' && belt(item.conveyorEmoji);
    const travel = base?.travel;
    // An opaque travel callback can take precedence over an underlying belt.
    const unknown = (travels || (pushes && !directional)) && !base;
    // A composition's saved push already includes its old conveyor overlay.
    // For a surface, the candidate overlay is authoritative after separation or replacement.
    const nativePush = base ? base.push : directional;
    const push =
      definition?.conveyorRole === 'surface'
        ? overlay
        : nativePush && {
            ...nativePush,
            blockOpposingInput: !!directional || nativePush.blockOpposingInput === true,
          };
    if (unknown || travel || push) motions.set(at(item), { item, travel, push, unknown });
  }
  const motion = p => motions.get(at(p));
  const free = p => snapshot.canStand(p.x, p.y) && !occupied.has(at(p));
  const dry = p => free(p) && !motion(p);
  const entries = [...motions.values()].map(m => m.item);
  // Walk without activating another ride on the way to the boarding platform.
  const starts = [];
  if (owner && snapshot.canStand(owner.x, owner.y)) {
    const surface = motion(owner);
    if (!surface) starts.push(owner);
    else if (surface.push) {
      for (const [dx, dy] of neighbors) {
        if (!surface.push.blockOpposingInput || dx * surface.push.x + dy * surface.push.y >= 0)
          starts.push({ x: owner.x + dx, y: owner.y + dy });
      }
    }
  }
  const reachable = snapshot.flood(starts, {
    fixed: actors.filter(p => !equal(p, owner)),
    avoid: item => !!motion(item),
  });
  return { motion, entries, free, dry, occupied, reachable, snapshot };
}

function traceRide(world, boarding, approach) {
  const path = [point(boarding)];
  let pos = point(boarding),
    prev = point(approach),
    arrivedByTravel = false,
    cooldownMs = 0,
    length = 0;
  const activeSurfaces = new Set();
  const seen = new Map(),
    pushed = [];
  const result = (exit, extra = {}) => ({
    boarding: point(boarding),
    approach: point(approach),
    path,
    surfaces: [...activeSurfaces],
    distance: length,
    exit,
    ...extra,
  });
  const fail = reason => result(null, { reason });
  const finish = () =>
    neighbors.some(([x, y]) => world.dry({ x: pos.x + x, y: pos.y + y }))
      ? result(point(pos))
      : fail('Leave space to walk off the landing at ' + at(pos) + ' for a safe exit.');
  while (true) {
    const current = world.motion(pos);
    if (!current) return finish();
    if (current.unknown)
      return fail(
        'Inspect the installed motion at ' +
          at(pos) +
          ' or use a surface with a known displacement.',
      );
    // Enter-triggered travel never immediately fires again after teleporting.
    // Arrival-triggered recipes may chain when their cooldown expires.
    const travel = (!arrivedByTravel || current.travel?.activateOnArrival) && current.travel;
    if (!world.free(pos) && (!travel || travel.activateOnArrival || world.occupied.has(at(pos))))
      return fail('Clear the blocked boarding or landing cell at ' + at(pos) + '.');
    if (!travel && !current.push) return finish();
    activeSurfaces.add(at(pos));
    if (
      travel &&
      cooldownMs > 0 &&
      ((!travel.activateOnArrival && !arrivedByTravel) || (arrivedByTravel && current.push))
    )
      return fail(
        'The path depends on travel cooldown timing at ' +
          at(pos) +
          '. Use an unambiguous landing with a single automatic continuation.',
      );
    const state = travel?.relative
      ? at(pos) + '/' + (pos.x - prev.x) + ',' + (pos.y - prev.y)
      : at(pos);
    if (seen.has(state)) {
      for (const start of pushed.slice(seen.get(state))) {
        const exit = neighbors
          .map(([x, y]) => ({ x: start.x + x, y: start.y + y }))
          .find(
            p =>
              world.dry(p) &&
              world.reachable.has(at(p)) &&
              !(
                start.blockOpposing &&
                (p.x - start.x) * start.push.x + (p.y - start.y) * start.push.y < 0
              ),
          );
        if (exit) return result(exit, { loop: true });
      }
      return fail('The automatic loop needs a safe steering exit onto reachable ground.');
    }
    seen.set(state, pushed.length);
    let next;
    if (travel) {
      const destination = travel.destination;
      if (
        destination?.kind !== 'offset' ||
        !Number.isSafeInteger(destination.x) ||
        !Number.isSafeInteger(destination.y)
      )
        return fail(
          'The travel destination at ' +
            at(pos) +
            ' is unresolved. Use an inspected landing or an offset or belt with known movement.',
        );
      const center = { x: pos.x + destination.x, y: pos.y + destination.y };
      const area = world.snapshot.area;
      if (
        center.x < area.minX ||
        center.x > area.maxX ||
        center.y < area.minY ||
        center.y > area.maxY
      )
        return fail(
          'The landing destination at ' + at(center) + ' lies outside the inspected area.',
        );
      const dx = pos.x - prev.x,
        dy = pos.y - prev.y;
      for (const [x, y] of travel.exits ?? []) {
        const candidate = {
          x: center.x + (travel.relative ? x * dx - y * dy : x),
          y: center.y + (travel.relative ? x * dy + y * dx : y),
        };
        if (
          !equal(candidate, travel.activateOnArrival ? pos : prev) &&
          world.snapshot.canStand(candidate.x, candidate.y)
        ) {
          // The host selects a static landing first, then checks occupants.
          if (!world.occupied.has(at(candidate))) next = candidate;
          break;
        }
      }
      if (!next)
        return fail(
          'Clear a walkable, unoccupied landing at the travel destination ' + at(center) + '.',
        );
    } else {
      const push = current.push;
      if (
        !Number.isInteger(push.x) ||
        !Number.isInteger(push.y) ||
        Math.abs(push.x) + Math.abs(push.y) !== 1
      )
        return fail('Inspect the installed push direction at ' + at(pos) + '.');
      next = { x: pos.x + push.x, y: pos.y + push.y };
      if (
        !world.free(next) &&
        !(
          world.motion(next)?.travel &&
          !world.motion(next).travel.activateOnArrival &&
          !world.occupied.has(at(next))
        )
      )
        return fail(
          'The ride pushes into a blocked or uninspected landing at ' +
            at(next) +
            '. Turn it before the obstruction or leave a clear exit.',
        );
      pushed.push({ ...pos, push, blockOpposing: push.blockOpposingInput === true });
    }
    // An entering travel gizmo intercepts the pushed step before it occupies
    // the entrance. The authoritative move is directly from the preceding tile.
    if (travel && !travel.activateOnArrival && path.length > 1) {
      path.pop();
      length -= distance(prev, pos);
      length += distance(prev, next);
    } else length += distance(next, pos);
    if (travel) cooldownMs = travel.cooldownMs ?? 0;
    prev = pos;
    pos = next;
    arrivedByTravel = !!travel;
    path.push(point(pos));
  }
}

function routes(world, owner, boarding, approach) {
  const choices = [];
  for (const item of world.entries) {
    if (boarding && !equal(item, boarding)) continue;
    for (const [dx, dy] of neighbors) {
      const from = { x: item.x - dx, y: item.y - dy };
      if (
        (approach && !equal(from, approach)) ||
        !world.dry(from) ||
        !world.reachable.has(at(from))
      )
        continue;
      choices.push(traceRide(world, item, from));
    }
  }
  return choices.sort(
    (a, b) => b.distance - a.distance || distance(a.approach, owner) - distance(b.approach, owner),
  );
}

function originalRoute(world, owner, boarding, approach) {
  const originals = routes(world, owner, boarding, approach);
  return originals.find(r => r.exit && r.distance > 0) ?? originals[0];
}

/** Original approach and landing for a revision, grounded before planning new geometry. */
export function observeRideExperience(view, { boarding, approach, anchor, observation } = {}) {
  const projection = projectLayout(view, [], observation);
  const owner = anchor ?? projection.owner;
  if (owner)
    return originalRoute(
      rideWorld(projection.before, view.palette ?? [], projection.actors ?? [], owner),
      owner,
      boarding,
      approach,
    );
}

/** Optional review evidence, not a requirement that every edited mechanism be a ride. */
export function proposedMotionEvidence(
  view,
  operations,
  { observation, projection = projectLayout(view, operations, observation) } = {},
) {
  const touched = new Set(projection.changed.map(at));
  const world = rideWorld(
    projection.after,
    view.palette ?? [],
    projection.actors ?? [],
    projection.owner,
  );
  if (!world.entries.some(item => touched.has(at(item)))) return;
  try {
    return {
      status: 'verified',
      ride: validateRideExperience(view, operations, { observation, projection }),
    };
  } catch (error) {
    if (error.code !== 'invalid_edit') throw error;
    return { status: 'unverified', detail: error.message };
  }
}

/** Settings come from the projected scene, including preserved fields and catalog defaults. */
export function projectedConfiguration(projection) {
  return projection.changed.flatMap(({ before, after }) =>
    after?.values || before?.values
      ? [
          {
            x: (after ?? before).x,
            y: (after ?? before).y,
            before: before && {
              emoji: before.emoji,
              values: before.values,
              conveyorEmoji: before.conveyorEmoji,
            },
            proposed: after && {
              emoji: after.emoji,
              values: after.values,
              conveyorEmoji: after.conveyorEmoji,
            },
          },
        ]
      : [],
  );
}

/** Review evidence is a prediction, never a saved effect or proof of artistic attribution. */
export function projectedMechanics(
  view,
  operations,
  { observation, projection = projectLayout(view, operations, observation), motionEvidence } = {},
) {
  const motion =
    motionEvidence ?? proposedMotionEvidence(view, operations, { observation, projection });
  const route = motion?.ride?.after;
  return {
    sourceRevision: view.revision,
    unprojectedOperations: [
      ...new Set([
        ...projection.unresolved,
        ...operations.filter(op => ['connect', 'disconnect'].includes(op.op)).map(op => op.op),
      ]),
    ],
    configuredItems: projectedConfiguration(projection),
    motion: motion
      ? {
          status: motion.status,
          detail: motion.detail,
          route: route && {
            distance: route.distance,
            boarding: route.boarding,
            approach: route.approach,
            exit: route.exit,
            loop: route.loop === true,
            path: route.path,
            orderedItems: route.path.flatMap(({ x, y }) =>
              projection.after.atAll(x, y).map(item => ({
                x,
                y,
                emoji: item.emoji,
                values: item.values,
                conveyorEmoji: item.conveyorEmoji,
              })),
            ),
          },
        }
      : null,
  };
}

/** A successful projection is evidence for the planner. Scene authority still validates the edit. */
export function validateRideExperience(
  view,
  operations,
  {
    longer = false,
    boarding,
    approach,
    anchor,
    observation,
    projection = projectLayout(view, operations, observation),
  } = {},
) {
  if (!view.area || projection.unresolved.length)
    reject(
      'Inspect the complete ride and its current edit targets before verifying the proposed route.',
    );
  const owner = anchor ?? projection.owner;
  if (!owner)
    reject(
      'Inspect the owner position and the ride in the same area before checking the approach.',
    );
  const make = snapshot => rideWorld(snapshot, view.palette ?? [], projection.actors ?? [], owner);
  let before;
  if (longer) {
    before = originalRoute(make(projection.before), owner, boarding, approach);
    if (!before || !before.distance)
      reject(
        before?.reason ??
          'Inspect the original ride and its reachable boarding point before extending it.',
      );
  }
  const options = routes(
    make(projection.after),
    owner,
    before?.boarding ?? boarding,
    before?.approach,
  );
  // An existing attraction elsewhere cannot certify a newly proposed build.
  const touched = new Set(projection.changed.map(at));
  const candidates = longer
    ? options
    : options.filter(r => r.surfaces.some(cell => touched.has(cell)));
  const after = candidates.find(r => r.distance > 0 && r.exit);
  if (!after)
    reject(
      candidates[0]?.reason ??
        'Provide a reachable boarding approach, an installed push or travel surface, and a walkable landing in the inspected area.',
    );
  if (before && after.distance <= before.distance)
    reject(
      'From boarding ' +
        at(before.boarding) +
        ' via ' +
        at(before.approach) +
        ', the original ride carried the player ' +
        before.distance +
        ' cells. The proposal stops at ' +
        at(after.exit) +
        ' after ' +
        after.distance +
        '. Continue automatically from the landing itself, then leave a clear exit.',
    );
  return { before, after };
}
