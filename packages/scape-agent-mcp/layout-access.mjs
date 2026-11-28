import { isDeepStrictEqual } from 'node:util';

// Each inspection is a bounded, signed scene window. These simulations explain
// unusable proposals before submission; the room still validates the actual edit.
const key = p => p.x + ',' + p.y;
const id = p => [p.x, p.y, p.emoji].join(',');
const point = p => Number.isSafeInteger(p?.x) && Number.isSafeInteger(p?.y);
const neighbors = p => [
  { x: p.x - 1, y: p.y },
  { x: p.x + 1, y: p.y },
  { x: p.x, y: p.y - 1 },
  { x: p.x, y: p.y + 1 },
];
const inside = (p, r) =>
  !!r && point(p) && p.x >= r.minX && p.x <= r.maxX && p.y >= r.minY && p.y <= r.maxY;
const extent = points => ({
  minX: Math.min(...points.map(p => p.x)),
  maxX: Math.max(...points.map(p => p.x)),
  minY: Math.min(...points.map(p => p.y)),
  maxY: Math.max(...points.map(p => p.y)),
});
const matchesPoint = (a, b) => a?.x === b?.x && a?.y === b?.y;

function snapshot(items, area, barriers, movesOnEntry) {
  const byCell = new Map();
  for (const item of items) {
    const k = key(item);
    if (!byCell.has(k)) byCell.set(k, []);
    byCell.get(k).push(item);
  }
  const atAll = (x, y) => byCell.get(key({ x, y })) ?? [];
  const at = (x, y) => {
    const found = atAll(x, y);
    return found.find(i => i.emoji !== '💡') ?? found[0];
  };
  const canStand = (x, y) =>
    inside({ x, y }, area) &&
    !barriers.has(key({ x, y })) &&
    atAll(x, y).every(item => item.walkable);
  function flood(starts, { fixed = [], avoid, within = area } = {}) {
    const unavailable = new Set(fixed.filter(point).map(key));
    const allowed = p =>
      inside(p, within) &&
      canStand(p.x, p.y) &&
      !unavailable.has(key(p)) &&
      !(avoid && atAll(p.x, p.y).some(avoid));
    const seen = new Set(),
      queue = [];
    for (const p of starts)
      if (allowed(p) && !seen.has(key(p))) {
        seen.add(key(p));
        queue.push(p);
      }
    for (let n = 0; n < queue.length; n++)
      for (const next of neighbors(queue[n])) {
        const k = key(next);
        if (seen.has(k) || !allowed(next)) continue;
        seen.add(k);
        queue.push(next);
      }
    return seen;
  }
  return {
    items,
    area,
    at,
    atAll,
    canStand,
    movesOnEntry,
    flood,
    reachable: (from, to, options) =>
      point(from) && point(to) && flood([from], options).has(key(to)),
  };
}

function terrain(view, observation, observedItems) {
  const blocked = new Set();
  if (observation?.self && (observation.self.floor ?? 0) === (view.floor ?? 0)) {
    for (const p of observation.blocked ?? []) if (point(p)) blocked.add(key(p));
    // Observation geometry flattens expanded worlds into a rectangular local
    // grid. Never decode an indexed sparse grid as a rectangle.
    const grid = observation.scene?.grid;
    if (grid && !grid.land && Number.isSafeInteger(grid.width) && grid.width > 0)
      for (const n of observation.scene.blocked ?? [])
        if (Number.isSafeInteger(n) && n >= 0 && n < grid.width * grid.height)
          blocked.add(
            key({
              x: (grid.minX ?? 0) + (n % grid.width),
              y: (grid.minY ?? 0) + Math.floor(n / grid.width),
            }),
          );
  }
  // A removed ordinary solid frees its old cell. Permanent geometry (including
  // holes in an expanded world and the implicit entrance) survives scene moves.
  for (const item of observedItems) if (!item.walkable) blocked.delete(key(item));
  for (const p of view.reservedCells ?? [])
    if (p.reason === 'entrance' || p.walkable === false) blocked.add(key(p));
  return blocked;
}

/** Project an ordered group of authority operations, retaining instance evidence
 * on a move. Each changed cell carries its primary before/after item. */
export function projectLayout(view, operations = [], observation) {
  const area = view.area;
  const catalog = new Map((view.palette ?? []).map(d => [d.emoji, d]));
  const normalize = (item, existing = false) => {
    const definition = catalog.get(item.emoji);
    const values = existing
      ? (item.configuration ?? item.values)
      : { ...definition?.configuration, ...item.values };
    const custom = Object.entries(item.values ?? {}).some(
      ([k, v]) => definition?.configuration?.[k] !== v,
    );
    return {
      ...item,
      id: id(item),
      walkable:
        !item.protected &&
        (item.walkable ?? definition?.walkable ?? (item.emoji === '💡' && !item.objectId)),
      ...(values && Object.keys(values).length ? { values } : {}),
      rideMotion: existing ? item.rideMotion : custom ? undefined : definition?.rideMotion,
    };
  };
  const raw = new Map();
  for (const i of [...(view.matches ?? []), ...(view.items ?? [])]) if (point(i)) raw.set(id(i), i);
  const original = [...raw.values()].map(i => normalize(i, true));
  const barriers = terrain(view, observation, original);
  const movesOnEntry = item => {
    if (item.conveyorEmoji) return true;
    if (item.rideMotion) return !!(item.rideMotion.push || item.rideMotion.travel);
    const type = catalog.get(item.emoji);
    return (
      type?.conveyorRole === 'belt' || !!type?.triggers?.some(t => t === 'push' || t === 'travel')
    );
  };
  const before = snapshot(original, area, barriers, movesOnEntry);
  const byId = new Map(original.map(i => [i.id, i]));
  const unresolved = [];
  const put = i => byId.set(id(i), { ...i, id: id(i) });
  for (const op of operations) {
    if (op?.op === 'place') {
      for (const item of op.items ?? []) if (point(item)) put(normalize(item));
    } else if (op?.op === 'move' || op?.op === 'remove') {
      const group = (op.ids ?? []).map(ref => byId.get(ref));
      if (group.some(i => !i)) {
        unresolved.push(op.op);
        continue;
      }
      for (const i of group) byId.delete(i.id);
      if (op.op === 'move') for (const i of group) put({ ...i, x: i.x + op.dx, y: i.y + op.dy });
    } else if (['combine', 'separate', 'configure', 'control'].includes(op?.op)) {
      const base = byId.get(op.id);
      if (!base) {
        unresolved.push(op.op);
        continue;
      }
      if (op.op === 'combine') {
        const parent = catalog.get(base.emoji)?.conveyorRole,
          incoming = catalog.get(op.emoji)?.conveyorRole;
        if (
          base.conveyorEmoji ||
          !(
            (parent === 'belt' && incoming === 'surface') ||
            (parent === 'surface' && incoming === 'belt')
          )
        ) {
          unresolved.push(op.op);
          continue;
        }
      }
      if (op.op === 'separate' && !base.conveyorEmoji) {
        unresolved.push(op.op);
        continue;
      }
      if (op.op === 'configure' || op.op === 'control') {
        const values = op.op === 'configure' ? { ...base.values, ...op.values } : undefined;
        put({ ...base, values, configuration: values, rideMotion: undefined });
      } else if (op.op === 'combine') {
        byId.delete(base.id);
        if (catalog.get(base.emoji)?.conveyorRole === 'belt') {
          put(
            normalize({
              x: base.x,
              y: base.y,
              emoji: op.emoji,
              values: op.values,
              conveyorEmoji: base.emoji,
            }),
          );
        } else put({ ...base, conveyorEmoji: op.emoji });
      } else {
        byId.delete(base.id);
        if (op.part === 'conveyor')
          put({
            ...base,
            conveyorEmoji: undefined,
            rideMotion: base.rideMotion ? { ...base.rideMotion, push: null } : undefined,
          });
        else if (base.conveyorEmoji)
          put(normalize({ x: base.x, y: base.y, emoji: base.conveyorEmoji }));
        else unresolved.push('separate');
      }
    } else if (!['connect', 'disconnect'].includes(op?.op)) {
      // A restore or undocumented mutation requires a fresh authority inspection.
      unresolved.push(op?.op ?? 'unknown');
    }
  }
  const after = snapshot([...byId.values()], area, barriers, movesOnEntry),
    changed = [];
  const positions = new Map(
    [...before.items, ...after.items].map(i => [key(i), { x: i.x, y: i.y }]),
  );
  for (const p of positions.values()) {
    const old = before.atAll(p.x, p.y),
      next = after.atAll(p.x, p.y);
    if (!isDeepStrictEqual(old, next))
      changed.push({ ...p, before: before.at(p.x, p.y), after: after.at(p.x, p.y) });
  }
  const owner =
    view.ownerPosition ??
    (view.job &&
      observation?.players?.find(
        p => p.editRequest === view.job && (p.floor ?? 0) === (view.floor ?? 0),
      )) ??
    view.chatPositions?.speaker;
  const current =
    observation?.status === 'connected'
      ? [observation.self, ...(observation.roster ?? observation.players ?? [])]
      : [];
  const reported =
    view.occupiedCells ?? (current.length ? current : [owner, view.chatPositions?.agent]);
  const actors = [
    ...new Map(
      reported
        .filter(p => point(p) && (p.floor ?? view.floor ?? 0) === (view.floor ?? 0))
        .map(p => [key(p), p]),
    ).values(),
  ];
  return { before, after, owner, actors, changed, unresolved };
}

// A perimeter square outside the design provides an approach from ordinary
// room space. A newly empty pocket accessible only through the stationary owner
// never becomes a usable second position.
function exterior(scene, footprint, owner) {
  const r = scene.area,
    candidates = [];
  if (!r) return candidates;
  for (let y = r.minY; y <= r.maxY; y++)
    for (let x = r.minX; x <= r.maxX; x++)
      if (
        (x === r.minX || x === r.maxX || y === r.minY || y === r.maxY) &&
        !inside({ x, y }, footprint) &&
        (!owner || Math.abs(x - owner.x) + Math.abs(y - owner.y) >= 2) &&
        scene.canStand(x, y)
      )
        candidates.push({ x, y });
  return candidates;
}

/** Return a concrete replanning message, or undefined when requested tests pass.
 * Role cells are standing positions. Blocking props must have a distinct usable
 * stance next to them. Include a footprint if it is larger than the edit itself. */
export function checkLayoutAccess(
  projection,
  { ownerExit = false, besideOwner, roles = [], footprint, friend } = {},
) {
  if (!ownerExit && !besideOwner && !roles.length) return;
  const { before, after, owner, actors, changed, unresolved } = projection;
  if (!after.area || unresolved.length)
    return 'Inspect the complete design area and current items before verifying its walking routes.';
  if ((ownerExit || besideOwner) && !inside(owner, after.area))
    return 'Inspect the owner’s position and the surrounding approach together before checking access.';
  if (roles.some(r => !inside(r?.cell, after.area)))
    return 'Inspect every named role position and its approach in the same area.';
  const region =
    footprint ??
    extent([
      ...changed,
      ...roles.map(r => r.cell),
      ...(owner && (ownerExit || besideOwner) ? [owner] : []),
    ]);
  const others = actors.filter(p => !matchesPoint(p, owner));
  if (
    ownerExit &&
    !after
      .flood(exterior(after, region, owner), { fixed: others, avoid: after.movesOnEntry })
      .has(key(owner))
  )
    return (
      'Leave an orthogonal walking route from the owner at ' +
      key(owner) +
      ' to open room space and back. Ordinary decorated cells and occupied exits block passage.'
    );
  if (besideOwner) {
    const fixed = others.filter(p => !matchesPoint(p, friend)).concat(owner);
    const access = scene => {
      // Starting at an occupied seat would credit a trapped visitor. Always
      // require travel from outside with the owner and other bodies held fixed.
      const outside = scene.flood(exterior(scene, region, owner), {
        fixed,
        avoid: scene.movesOnEntry,
      });
      if (friend && !outside.has(key(friend))) return [];
      return neighbors(owner)
        .filter(p => outside.has(key(p)))
        .map(key);
    };
    const available = access(after),
      prior = besideOwner === 'gain' ? new Set(access(before)) : new Set();
    if (!available.some(k => !prior.has(k)))
      return (
        'Open ' +
        (besideOwner === 'gain' ? 'a newly reachable' : 'a reachable') +
        ' neighboring cell beside the stationary owner at ' +
        key(owner) +
        ', with a separate approach for the friend. A sealed pocket or a path through the owner does not work.'
      );
  }
  const unique = new Set(roles.map(r => key(r.cell)));
  if (unique.size !== roles.length) return 'Give each participant a distinct standing position.';
  for (const role of roles) {
    const fixed = [
      ...actors.filter(p => !matchesPoint(p, role.actor)),
      ...roles.filter(r => r !== role).map(r => r.cell),
    ];
    const accessible = after.flood(exterior(after, region), { fixed, avoid: after.movesOnEntry });
    if (!accessible.has(key(role.cell)) || (role.actor && !accessible.has(key(role.actor))))
      return (
        'Give the ' +
        role.name +
        ' at ' +
        key(role.cell) +
        ' a walkable standing cell and an unobstructed approach while the other positions are occupied.'
      );
  }
}

// Inspect each bank of chairs separately. A usable terrace or another room's
// seating cannot stand in for a sealed group elsewhere in a mixed-use venue.
function checkVisitorSeats(seats, projection, approach, options) {
  const { before, after, changed } = projection;
  const remaining = new Map(seats.map(p => [key(p), p]));
  while (remaining.size) {
    const cluster = [remaining.values().next().value];
    remaining.delete(key(cluster[0]));
    for (let i = 0; i < cluster.length; i++)
      for (const n of neighbors(cluster[i])) if (remaining.delete(key(n))) cluster.push(n);
    const stances = cluster.flatMap(p => neighbors(p));
    if (stances.some(approach)) continue;
    // Suggest one new barrier that can actually join the trapped area to the
    // outside. This works for diagonal walls on a four-direction walking grid.
    const trapped = after.flood(stances, options);
    const nearSeat = new Set(stances.map(key));
    const door = changed.find(
      p =>
        before.canStand(p.x, p.y) &&
        !after.canStand(p.x, p.y) &&
        neighbors(p).some(approach) &&
        (nearSeat.has(key(p)) || neighbors(p).some(n => trapped.has(key(n)))),
    );
    return (
      'Open a walkable doorway' +
      (door ? ' at ' + key(door) : ' from ordinary room ground') +
      ' and an aisle to a standing cell beside the seats near ' +
      key(cluster[0]) +
      '. A visitor must reach the seating itself and walk back outside.'
    );
  }
}

/** Verify a newly built place intended for people to enter. The caller supplies
 * the design intent; identical tiles used for a picture have no walking brief. */
export function checkVenueInterior(projection) {
  const { before, after, owner, actors, changed, unresolved } = projection;
  if (!changed.length || changed.some(cell => cell.before)) return;
  const bounds = extent(changed);
  const width = bounds.maxX - bounds.minX + 1,
    height = bounds.maxY - bounds.minY + 1;
  // A line of props or a single prop framed by neighbors has no internal aisle.
  const seats = changed.filter(
    p =>
      ['🪑', '💺', '🛋'].includes(p.after?.emoji?.replace(/[\uFE0E\uFE0F]/gu, '')) ||
      /\b(?:chair|sofa|couch|stool|armchair|loveseat|bench|bleacher|seat)(?:es|s)?\b/iu.test(
        p.after?.gizmoLabel ?? '',
      ),
  );
  const onEdge = p =>
    inside(p, bounds) &&
    (p.x === bounds.minX || p.x === bounds.maxX || p.y === bounds.minY || p.y === bounds.maxY);
  const walls = changed.filter(p => onEdge(p) && !after.canStand(p.x, p.y));
  const bounded = width >= 4 && height >= 4 && walls.length >= (2 * width + 2 * height - 4) / 2;
  if (!bounded && !seats.length) return;
  if (unresolved.length || !after.area || !changed.every(p => inside(p, after.area)))
    return 'Inspect the full venue footprint and the outside approach together before checking access.';
  const options = { fixed: actors.filter(p => !matchesPoint(p, owner)), avoid: after.movesOnEntry };
  const outside = exterior(after, bounds);
  if (!outside.length)
    return 'Inspect one extra row of ordinary ground around this venue to check the approach to its doorway.';
  const fromOutside = after.flood(outside, options);
  const fromOwner = inside(owner, after.area) ? after.flood([owner], options) : undefined;
  const approach = p => fromOutside.has(key(p)) && (!fromOwner || fromOwner.has(key(p)));
  const seatingProblem = checkVisitorSeats(seats, projection, approach, options);
  if (seatingProblem || !bounded) return seatingProblem;
  const inner = p => inside(p, bounds) && !onEdge(p);
  for (let y = bounds.minY + 1; y < bounds.maxY; y++)
    for (let x = bounds.minX + 1; x < bounds.maxX; x++) {
      const p = { x, y };
      if (approach(p) && neighbors(p).some(n => inner(n) && approach(n))) return;
    }
  const viable = walls.filter(
    p =>
      before.canStand(p.x, p.y) &&
      neighbors(p).some(n => !inside(n, bounds) && fromOutside.has(key(n))),
  );
  const connects = p =>
    neighbors(p).some(
      n => inner(n) && after.canStand(n.x, n.y) && !after.atAll(n.x, n.y).some(after.movesOnEntry),
    );
  const distance = p => (point(owner) ? Math.abs(owner.x - p.x) + Math.abs(owner.y - p.y) : 0);
  viable.sort((a, b) => Number(connects(b)) - Number(connects(a)) || distance(a) - distance(b));
  const candidate = viable[0];
  return (
    'Open a walkable doorway' +
    (candidate
      ? ' at a reachable edge such as ' + key(candidate)
      : ' on the approach from open room space') +
    ' and connect it to a clear internal aisle with two adjacent standing cells. The owner must be able to walk into the activity area and back outside.'
  );
}

// Use a job-scoped room inspection for ground outside the participant's small
// observation window. Submit each tile of the actual reversible walking route.
export function inspectedFriendSpace(view) {
  const actors = view.verificationActors;
  if (
    view.satisfiedChecks !== 1 ||
    !actors ||
    !point(actors.owner) ||
    !point(actors.agent) ||
    !Array.isArray(actors.visitors) ||
    !actors.visitors.every(point) ||
    !Array.isArray(view.items) ||
    !Array.isArray(view.reservedCells) ||
    !Array.isArray(view.unavailableCells) ||
    !inside(actors.owner, view.area) ||
    !Number.isSafeInteger(view.revision)
  )
    return;
  const owner = actors.owner,
    visitors = new Set(actors.visitors.map(key));
  const unavailable = new Set(
    [...view.items, ...view.reservedCells, ...view.unavailableCells, actors.agent].map(key),
  );
  if (unavailable.has(key(owner))) return;
  unavailable.add(key(owner));
  const sides = [
    ['north', 0, -1],
    ['east', 1, 0],
    ['south', 0, 1],
    ['west', -1, 0],
  ].map(([side, dx, dy]) => ({ side, x: owner.x + dx, y: owner.y + dy }));
  sides.sort((a, b) => Number(visitors.has(key(b))) - Number(visitors.has(key(a))));
  for (const position of sides) {
    const first = key(position);
    if (!inside(position, view.area) || unavailable.has(first)) continue;
    const queue = [position],
      previous = new Map([[first, undefined]]);
    // Reach the edge of the signed room window, beyond the immediate standing
    // area. Three empty steps inside a walled room do not establish a way out.
    for (let i = 0; i < queue.length; i++) {
      const p = queue[i];
      if (
        (p.x === view.area.minX ||
          p.x === view.area.maxX ||
          p.y === view.area.minY ||
          p.y === view.area.maxY) &&
        Math.abs(p.x - owner.x) + Math.abs(p.y - owner.y) >= 3
      ) {
        const layoutChecks = [{ ...owner, emoji: null, occupant: 'owner' }];
        for (let cell = p; cell; cell = previous.get(key(cell)))
          layoutChecks.push({
            x: cell.x,
            y: cell.y,
            emoji: null,
            occupant: visitors.has(key(cell)) ? 'visitor' : 'free',
          });
        const location = position.side + ' of you at (' + position.x + ', ' + position.y + ')';
        const detail = visitors.has(first)
          ? 'Someone is already standing ' +
            location +
            '. They can walk out and back in while you stay there.'
          : 'Your friend can walk into the spot ' +
            location +
            ' and back out while you stay there.';
        return { detail, layoutChecks };
      }
      for (const next of neighbors(p)) {
        const k = key(next);
        if (!inside(next, view.area) || previous.has(k) || unavailable.has(k) || visitors.has(k))
          continue;
        previous.set(k, p);
        queue.push(next);
      }
    }
  }
}
