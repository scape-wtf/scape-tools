// Seating fronts and circles are reusable spatial arrangements. The model chooses
// the form and activity-specific objects. A seat is solid; a participant stands
// beside it. All editing remains subject to the normal inspected room authority.
import { AGENT_OBJECT_EMOJI } from './contracts.mjs';
import { checkLayoutAccess, checkVenueInterior, projectLayout } from './layout-access.mjs';
import { sceneEmojiForName } from './verified-skills.mjs';

const fail = detail => {
  throw Object.assign(new Error(detail), { code: 'invalid_edit' });
};
const key = p => p.x + ',' + p.y;
const same = (a, b) => a.x === b.x && a.y === b.y;
const distance = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
const within = (p, r) => p.x >= r.minX && p.x <= r.maxX && p.y >= r.minY && p.y <= r.maxY;
const near = (p, q) => Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y));
const neighbors = p =>
  [
    [0, -1],
    [1, 0],
    [0, 1],
    [-1, 0],
  ].map(([dx, dy]) => ({ x: p.x + dx, y: p.y + dy }));
const seats = ['🪑', '💺', '🛋️', '🪵'];
const furnishings = [
  '🎤',
  '🎙️',
  '🎭',
  '🎬',
  '🥁',
  '🎹',
  '🎻',
  '🎸',
  '📚',
  '📖',
  '🖼️',
  '🗺️',
  '🔬',
  '🌎',
  '🏆',
  '🎨',
  '🎪',
  '⛺',
  '🔥',
  '🏕️',
  '🪨',
  '🧱',
  '🪵',
  '🪴',
  '🏺',
  '🪔',
  '🏮',
  '🔦',
  '🕯️',
  '🌲',
  '🌳',
  '🌿',
  '🌷',
  '🌻',
  '🌹',
  '🌼',
  '🍄',
  '🧺',
  '🪣',
  '🫖',
  '🍵',
  '⛱️',
  '🎀',
  '🎈',
  '🚩',
  '🪘',
  '🎷',
  '🎺',
  '🪈',
  '🪗',
];
const isSeat = e => seats.some(s => s.replace('️', '') === e?.replace('️', ''));
const venue =
  /\b(?:theat(?:er|re)|amphitheat(?:er|re)|auditorium|campfire|fireside|classroom|lecture|recital|performance|presentation|ceremony|storytelling|story circle|discussion circle|story time|tell stories|poetry reading|comedy club|book club|debate|workshop space)\b/iu;
export function gatheringRequest(subject, prior) {
  if (
    /\b(?:reference|lookup|look up|mosaic|pixel|portrait|poster|image|photo|song|ride|instead of|without|remove|move the|replace|clear away)\b/iu.test(
      subject,
    )
  )
    return;
  if (
    prior &&
    !/\b(?:and|then)\s+(?:also\s+)?(?:build|add|construct|create|light|wire|install|decorate|move|grow|paint|replace|double)\b|\b(?:north|south|east|west|behind|next to|beside me|between|in front of|using|with a|with an)\b/iu.test(
      subject,
    ) &&
    /\b(?:more people|more (?:guests|chairs|seats|seating)|a few more|larger group|bigger|expand|enlarge|widen)\b/iu.test(
      subject,
    ) &&
    (prior.gathering || venue.test(prior.instruction))
  )
    return 'expand';
  if (
    !prior &&
    venue.test(subject) &&
    /\b(?:turn|make|build|create|set up|design|arrange|construct|transform)\b/iu.test(subject) &&
    !/\d|\p{Extended_Pictographic}|\b(?:north|south|east|west|exactly|only|behind|instead|next to|without|connect|wire|floor|level|use the|using|beside|between|along|around the|around my|beside my|under|shaped like|with|another|separate|leave|keep|preserve|save)\b/iu.test(
      subject,
    )
  )
    return 'new';
}
export const gatheringTool = {
  name: 'arrange_gathering',
  description:
    'Fit a performance, lesson or social gathering to the inspected ground. Face seats toward a stage or gather them around a shared focus. Reuse a compatible focal object nearby, keep walking routes open and choose thematic furnishings. Use the general editor for custom arrangements or a specified site.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['form', 'focus', 'seating', 'frame', 'detail'],
    properties: {
      form: { type: 'string', enum: ['facing', 'circle'] },
      focus: {
        type: 'string',
        description: 'One emoji glyph for the activity’s main object, such as 🎤 or 🔥.',
        enum: furnishings,
      },
      seating: { type: 'string', enum: seats },
      frame: {
        type: 'string',
        description: 'One emoji glyph for framing, such as 🪨, 🎭, 🌿 or 🧱.',
        enum: furnishings,
      },
      detail: {
        type: 'string',
        description: 'One different emoji glyph for an accent, such as 🏮, 🧺 or 🪵.',
        enum: furnishings,
      },
    },
  },
};
export const growGatheringTool = {
  name: 'expand_gathering',
  description:
    'Add accessible seats to the original observed gathering, preserving its focal point, existing seats and scenery. Extends the same audience rows or social circle. Existing furniture never moves. For other edits use the full editor.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['extraSeats'],
    properties: { extraSeats: { type: 'integer', minimum: 1, maximum: 8 } },
  },
};
function exterior(snapshot, fixed = []) {
  const r = snapshot.area,
    starts = [];
  for (let x = r.minX; x <= r.maxX; x++) starts.push({ x, y: r.minY }, { x, y: r.maxY });
  for (let y = r.minY + 1; y < r.maxY; y++) starts.push({ x: r.minX, y }, { x: r.maxX, y });
  return snapshot.flood(starts, { fixed, avoid: snapshot.movesOnEntry });
}
function stationCapacity(snapshot, g) {
  const fromOutside = exterior(snapshot);
  const focalStanding = g.roles?.[0]?.cell ?? neighbors(g.focus).find(p => fromOutside.has(key(p)));
  // A nearby seat on the far side of a continuous wall belongs to a different
  // gathering even when both regions touch the boundary of the inspection.
  const reachable =
    focalStanding && fromOutside.has(key(focalStanding))
      ? snapshot.flood([focalStanding], { avoid: snapshot.movesOnEntry })
      : new Set();
  const places = new Set(),
    stations = [];
  for (const seat of g.seats) {
    if (snapshot.at(seat.x, seat.y)?.emoji !== g.seating) continue;
    const available = neighbors(seat).filter(p => reachable.has(key(p)));
    if (available.length) stations.push(seat);
    for (const p of available) places.add(key(p));
  }
  return { places, stations };
}
export function gatheringRoles(projection, roles) {
  return (
    roles?.map(({ name, cell }) => {
      const occupant = projection.actors.find(p => same(p, cell));
      return { name, cell, ...(occupant ? { actor: occupant } : {}) };
    }) ?? []
  );
}
function grounds(projection, g) {
  const reachable = exterior(projection.after);
  if (
    !neighbors(g.focus).some(
      p => reachable.has(key(p)) && g.seats.every(seat => distance(seat, p) > 1),
    )
  )
    fail(
      'Give the activity its own accessible standing space beside the focal object, distinct from the seats.',
    );
  if (stationCapacity(projection.after, g).stations.length !== g.seats.length)
    fail('Give each seat its own reachable approach beside the gathering.');
}
// Local coordinates are (across, toward the approach), with the activity at (0, 0).
// A broad audience can fan out in back. A narrow one needs parallel rows and
// a longer aisle. Fireside seats can wrap the far side or flank a through aisle.
function seatingFootprints(form) {
  if (form === 'facing')
    return [3, 2].map(width => {
      const front = width - 1,
        rear = width === 3 ? width : front,
        depth = width === 3 ? 4 : 5;
      return {
        seats: [
          [-front, 2],
          [front, 2],
          [-rear, depth],
          [rear, depth],
        ],
        frame: [
          [-width, -1],
          [-width + 1, -1],
          [width - 1, -1],
          [width, -1],
        ],
        detail: [
          [-width, 0],
          [width, 0],
        ],
        speaker: [0, 1],
        listener: [rear - 1, depth],
        entry: [0, depth + 1],
        aisle: Array.from({ length: depth }, (_, i) => [0, i + 1]),
      };
    });
  return [
    {
      seats: [
        [-3, 0],
        [3, 0],
        [-2, -2],
        [2, -2],
      ],
      frame: [
        [-1, -3],
        [1, -3],
      ],
      detail: [
        [-3, -1],
        [3, -1],
      ],
      speaker: [0, -1],
      listener: [2, 0],
      entry: [0, 2],
      aisle: [[0, 1]],
    },
    {
      seats: [
        [-2, -1],
        [2, -1],
        [-2, 1],
        [2, 1],
      ],
      frame: [
        [-1, -2],
        [1, -2],
      ],
      detail: [
        [-2, 0],
        [2, 0],
      ],
      speaker: [0, -1],
      listener: [1, 1],
      entry: [0, 2],
      aisle: [[0, 1]],
    },
  ];
}
const axes = [
  { x: 0, y: 1 },
  { x: 1, y: 0 },
  { x: 0, y: -1 },
  { x: -1, y: 0 },
];
const fromFocus = (focus, axis, [across, along]) => ({
  x: focus.x + axis.y * across + axis.x * along,
  y: focus.y - axis.x * across + axis.y * along,
});
function protectedGround(view) {
  const reserved = [...(view.reservedCells ?? []), ...(view.unavailableCells ?? [])];
  const cells = new Set(reserved.map(key));
  for (const entrance of reserved.filter(p => p.reason === 'entrance'))
    neighbors(entrance).forEach(p => cells.add(key(p)));
  return cells;
}
function gatheringSites(view, projection, a) {
  const { before, actors, owner } = projection;
  if (!before.area || !owner) return [];
  const { minX, maxX, minY, maxY } = before.area;
  const noBuild = protectedGround(view);
  actors.forEach(p => noBuild.add(key(p)));
  const entrance = view.reservedCells?.find(cell => cell.reason === 'entrance');
  const approachable = before.flood([owner], { avoid: before.movesOnEntry });
  const clear = p => !noBuild.has(key(p)) && !before.at(p.x, p.y) && before.canStand(p.x, p.y);
  const footprints = seatingFootprints(a.form);
  const candidates = [];
  for (let y = minY; y <= maxY; y++)
    for (let x = minX; x <= maxX; x++) {
      const focus = { x, y, emoji: a.focus };
      const existing = before.at(x, y);
      // An ordinary fixed object may already furnish the activity. A moving
      // or protected gizmo cannot double as a stage or a place to gather.
      const reuse =
        existing?.emoji === a.focus &&
        !existing.protected &&
        !before.atAll(x, y).some(before.movesOnEntry);
      if (noBuild.has(key(focus)) || (!reuse && !clear(focus))) continue;
      for (const axis of axes)
        for (const [index, shape] of footprints.entries()) {
          const map = offset => fromFocus(focus, axis, offset);
          const entry = map(shape.entry);
          if (
            !approachable.has(key(entry)) ||
            ![...shape.seats, ...shape.frame, ...shape.detail].every(offset => clear(map(offset)))
          )
            continue;
          // Keep a continuous approach and the two participants' places safe,
          // including when an already-walkable prop would transport a visitor.
          if (
            ![shape.speaker, shape.listener, ...shape.aisle].every(offset => {
              const p = map(offset);
              return approachable.has(key(p)) && !noBuild.has(key(p));
            })
          )
            continue;
          const back = map([0, a.form === 'facing' ? -2 : -4]);
          const backdrop = [back, ...neighbors(back)].some(p => {
            const item = before.at(p.x, p.y);
            return item && !item.walkable && !before.movesOnEntry(item);
          });
          const score =
            (reuse ? 20 : 0) +
            (backdrop ? 3 : 0) -
            index * 2 -
            distance(focus, owner) * 0.65 -
            distance(entry, owner) -
            (entrance ? distance(entry, entrance) * 0.65 : 0);
          candidates.push({ focus, axis, shape, score, reuse });
        }
    }
  return candidates.sort((first, second) => second.score - first.score);
}

export function makeGathering(view, observation, a) {
  if (!['facing', 'circle'].includes(a.form) || !isSeat(a.seating))
    fail('Choose a seating form and a real seat.');
  const glyph = value =>
    typeof value === 'string' &&
    (AGENT_OBJECT_EMOJI.test(value) ? value : sceneEmojiForName(value));
  a = { ...a, focus: glyph(a.focus), frame: glyph(a.frame), detail: glyph(a.detail) };
  const materials = [a.focus, a.seating, a.frame, a.detail];
  if (
    !materials.every(e => typeof e === 'string' && e.length <= 16 && AGENT_OBJECT_EMOJI.test(e)) ||
    new Set(materials).size < 4 ||
    materials.some(e => ['🚪', '🌀', '🕳️', '🪜', '💡', '📻'].includes(e))
  )
    fail(
      'Supply a single distinct emoji glyph for each material (for example 🎤, 🪑, 🎭, 🏮). Choose a glyph from that field’s options.',
    );
  const projection = projectLayout(view, [], observation);
  for (const { focus, axis, shape, reuse } of gatheringSites(view, projection, a)) {
    const map = offset => fromFocus(focus, axis, offset);
    const furnish = (offsets, emoji) => offsets.map(offset => ({ ...map(offset), emoji }));
    const seats = furnish(shape.seats, a.seating);
    const roles = [
      { name: a.form === 'facing' ? 'presenter' : 'storyteller', cell: map(shape.speaker) },
      { name: a.form === 'facing' ? 'audience' : 'listener', cell: map(shape.listener) },
    ];
    const gathering = {
      form: a.form,
      focus,
      seating: a.seating,
      seats,
      roles,
      approach: map(shape.entry),
    };
    const items = [
      ...(reuse ? [] : [focus]),
      ...seats,
      ...furnish(shape.frame, a.frame),
      ...furnish(shape.detail, a.detail),
    ];
    const operations = [{ op: 'place', items }];
    const planned = projectLayout(view, operations, observation);
    if (
      checkLayoutAccess(planned, {
        ownerExit: planned.changed.some(p => distance(p, projection.owner) <= 3),
        roles: gatheringRoles(planned, roles),
      }) ||
      checkVenueInterior(planned)
    )
      continue;
    if (stationCapacity(planned.after, gathering).stations.length !== seats.length) continue;
    return { operations, gathering, roles };
  }
  fail('Inspect a nearby clearing with room for the activity, seats and an unobstructed approach.');
}

export function observedGathering(prior, view) {
  if (!prior || prior.revision !== view.revision || !prior.bounds) return;
  const items = (view.items ?? []).filter(i => within(i, prior.bounds));
  const actual = p => items.find(i => same(i, p) && i.emoji === p.emoji);
  if (prior.gathering) {
    const g = prior.gathering;
    if (actual(g.focus) && g.seats.length && g.seats.every(actual)) return g;
    return;
  }
  const seating = items.filter(i => isSeat(i.emoji));
  const speaker = prior.roles?.find(r =>
    /presenter|performer|speaker|storyteller|teacher|lecturer/iu.test(r.name),
  );
  if (!speaker || !seating.length || !seating.every(s => s.emoji === seating[0].emoji)) return;
  const anchors = items.filter(i => !isSeat(i.emoji) && distance(i, speaker.cell) === 1);
  if (anchors.length !== 1) return;
  return {
    form: /perform|present|teach|lectur/iu.test(speaker.name) ? 'facing' : 'circle',
    focus: anchors[0],
    seating: seating[0].emoji,
    seats: seating,
    roles: prior.roles,
  };
}

function additions(view, observation, g, items) {
  const ops = items.length ? [{ op: 'place', items }] : [];
  const projection = projectLayout(view, ops, observation);
  return {
    projection,
    capacity: stationCapacity(projection.after, { ...g, seats: [...g.seats, ...items] }),
  };
}

const along = (p, origin, axis) => (p.x - origin.x) * axis.x + (p.y - origin.y) * axis.y;
function audienceAxis(g) {
  // Older and free-form receipts have no saved approach. Infer their front
  // from the audience centroid, including stages built on a different axis.
  const score = axis =>
    g.approach
      ? along(g.approach, g.focus, axis)
      : g.seats.reduce((sum, seat) => sum + along(seat, g.focus, axis), 0);
  return axes.reduce((best, axis) => (score(axis) > score(best) ? axis : best));
}
function inAudience(g, p, axis) {
  const depth = along(p, g.focus, axis);
  if (g.form === 'facing' && depth <= 1) return false;
  if (!g.approach || depth <= 0 || depth > along(g.approach, g.focus, axis)) return true;
  return axis.x ? p.y !== g.focus.y : p.x !== g.focus.x;
}

export function growGathering(view, observation, g, extraSeats) {
  if (!g || !Number.isInteger(extraSeats) || extraSeats < 1 || extraSeats > 8)
    fail('Choose between one and eight additional places for the verified existing gathering.');
  const base = additions(view, observation, g, []),
    center = g.focus,
    axis = audienceAxis(g),
    noBuild = protectedGround(view),
    items = [];
  const candidates = [];
  for (let y = view.area.minY; y <= view.area.maxY; y++)
    for (let x = view.area.minX; x <= view.area.maxX; x++) {
      const p = { x, y, emoji: g.seating };
      if (
        noBuild.has(key(p)) ||
        base.projection.before.at(x, y) ||
        !base.projection.before.canStand(x, y) ||
        base.projection.actors.some(a => same(a, p)) ||
        g.roles?.some(r => same(r.cell, p)) ||
        near(p, center) > (g.form === 'circle' ? 4 : 8) ||
        !inAudience(g, p, axis) ||
        distance(p, center) < 2 ||
        !g.seats.some(s => near(s, p) <= 2)
      )
        continue;
      candidates.push(p);
    }
  // Spread a circle into its unoccupied sides before making another row.
  // For a front-facing audience preserve the existing sight line and rows.
  const side = p => {
    const dx = p.x - center.x,
      dy = p.y - center.y;
    return Math.abs(dx) > Math.abs(dy) ? (dx < 0 ? 'west' : 'east') : dy < 0 ? 'north' : 'south';
  };
  let count = base.capacity.places.size;
  while (items.length < extraSeats) {
    let best;
    for (const p of candidates) {
      if (items.some(q => same(q, p))) continue;
      const trial = additions(view, observation, g, [...items, p]),
        size = trial.capacity.places.size;
      if (
        size <= count ||
        trial.capacity.stations.length < base.capacity.stations.length + items.length + 1
      )
        continue;
      const plannedSeats = [...g.seats, ...items, p];
      if (
        !neighbors(center).some(
          s =>
            trial.projection.after.canStand(s.x, s.y) &&
            plannedSeats.every(seat => distance(s, seat) > 1),
        )
      )
        continue;
      const aligned = g.seats.some(s => along(s, p, axis) === 0);
      const score =
        (g.form === 'facing' && aligned ? 4 : 0) +
        size -
        count -
        Math.min(...g.seats.map(s => distance(s, p))) * 2 +
        (g.form === 'circle'
          ? -10 * [...g.seats, ...items].filter(s => side(s) === side(p)).length -
            Math.min(Math.abs(p.x - center.x), Math.abs(p.y - center.y)) -
            2 * Math.abs(near(p, center) - 3)
          : -near(p, center) * 0.1);
      if (!best || score > best.score) best = { p, score, size };
    }
    if (!best)
      fail(
        'No compatible expansion gives every added seat a new reachable place beside the original group. Inspect more of its surroundings.',
      );
    items.push(best.p);
    count = best.size;
  }
  const result = { ...g, seats: [...g.seats, ...items] },
    operations = [{ op: 'place', items }];
  const planned = projectLayout(view, operations, observation);
  grounds(planned, result);
  return { operations, gathering: result, roles: g.roles };
}

export function verifyGatheringGrowth(view, observation, g, operations) {
  const projection = projectLayout(view, operations, observation);
  const axis = audienceAxis(g);
  const noBuild = protectedGround(view);
  const extra = projection.changed
    .filter(p => p.after?.emoji === g.seating && !p.before)
    .map(p => p.after);
  if (
    !extra.length ||
    projection.changed.some(
      p => p.before || noBuild.has(key(p)) || !g.seats.some(s => near(s, p) <= 2),
    ) ||
    extra.some(p => !inAudience(g, p, axis) || near(p, g.focus) > (g.form === 'circle' ? 4 : 8))
  )
    fail(
      'Expand the observed gathering beside its existing seats. A detached seating bank or distant decorations cannot add capacity around its original focus.',
    );
  const expanded = { ...g, seats: [...g.seats, ...extra] };
  const before = stationCapacity(projection.before, g),
    after = stationCapacity(projection.after, expanded);
  if (
    after.stations.length < before.stations.length + extra.length ||
    after.places.size <= before.places.size
  )
    fail('Give the same gathering additional reachable standing places beside the new seats.');
  grounds(projection, expanded);
  return expanded;
}
