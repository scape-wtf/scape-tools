import library from './verified-skills.json' with { type: 'json' };
import { sceneLayout } from './world-references.mjs';
import { AGENT_OBJECT_EMOJI } from './contracts.mjs';
import { sceneGrid } from './scene-grid.mjs';

const sceneNames = new Map();
const exactSceneEmoji = new Map();
const sceneEmojiSuffixes = new Map();
for (const [emoji, name] of Object.entries(library.emojiNames)) {
  sceneNames.set(emoji.replace(/[\uFE0E\uFE0F]/gu, ''), name);
  const words = name.split(' ');
  for (let start = 0; start < words.length; start++) {
    const index = start === 0 ? exactSceneEmoji : sceneEmojiSuffixes;
    const label = words.slice(start).join(' ');
    // Keep ambiguity in the index, including duplicate complete labels.
    index.set(label, index.has(label) ? undefined : emoji);
  }
}

export function sceneEmojiName(emoji) {
  if (typeof emoji === 'string') return sceneNames.get(emoji.replace(/[\uFE0E\uFE0F]/gu, ''));
}

// Limit suggestions to canonical sprites whose names actually mention the
// requested activity. This supplies vocabulary, never permission or behavior.
export function activityMaterials(activity) {
  const words = new Set(
    (activity ?? '')
      .toLowerCase()
      .match(/[\p{L}]+/gu)
      ?.filter(
        w =>
          w.length >= 3 &&
          ![
            'our',
            'the',
            'outdoor',
            'indoor',
            'club',
            'room',
            'studio',
            'activity',
            'center',
            'meeting',
            'common',
            'social',
            'community',
          ].includes(w),
      ),
  );
  if (!words.size) return [];
  return Object.entries(library.emojiNames)
    .filter(
      ([emoji, name]) => AGENT_OBJECT_EMOJI.test(emoji) && name.split(' ').some(w => words.has(w)),
    )
    .slice(0, 16)
    .map(([emoji, name]) => ({ emoji, name }));
}
// Only for an ordinary material name already isolated from the instruction.
// Callers resolve explicit glyphs and installed gizmo labels first.
export function sceneEmojiForName(name) {
  if (typeof name !== 'string' || name.length > 96) return;
  const label = name.trim().toLowerCase().replace(/\s+/g, ' ');
  if (
    /^(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|several|both)\b/.test(label) ||
    /\b(?:above|below|behind|beside|near|next to|in front of|(?:north|south|east|west|left|right) of)\b/.test(
      label,
    )
  )
    return;
  return exactSceneEmoji.has(label) ? exactSceneEmoji.get(label) : sceneEmojiSuffixes.get(label);
}

const same = (a, b) => a && b && a.type === b.type && a.version === b.version;
const directions = new Map([
  ['➡️', [1, 0]],
  ['⬇️', [0, 1]],
  ['⬅️', [-1, 0]],
  ['⬆️', [0, -1]],
]);
const reject = message => {
  throw Object.assign(new Error(message), { code: 'invalid_edit' });
};
const tool = (name, description, properties, required) => ({
  name,
  description,
  inputSchema: { type: 'object', additionalProperties: false, properties, required },
});
const followUp = {
  afterBuild: {
    type: 'string',
    description: 'Copy an explicitly requested follow-up participant action.',
  },
};
// Identify a material explicitly named in a creation clause. A decorative glyph
// establishes no gizmo behavior. Leave qualified and ambiguous phrases to the planner.
export function newPlacementMaterials(clauses = [], palette = []) {
  return clauses.flatMap(phrase => {
    const name =
      /^(?:place|put|add|build|create|plant)\s+(?:a|an|one|another|new|\d+)\s+(?:new\s+)?(.+)$/iu.exec(
        phrase,
      )?.[1];
    if (!name) return [];
    if (
      /\b(?:next to|beside|near|on|in|at|under|above|below|behind|between|around|toward|with|except|instead|from)\b/iu.test(
        name,
      )
    )
      return [];
    const literal = AGENT_OBJECT_EMOJI.test(name) ? name : /\(([^()]+)\)$/u.exec(name)?.[1];
    if (literal && !AGENT_OBJECT_EMOJI.test(literal)) return [];
    const installed = palette.filter(p =>
      literal ? p.emoji === literal : p.label?.toLowerCase() === name.toLowerCase(),
    );
    if (installed.length > 1) return [];
    const emoji = installed[0]?.emoji ?? literal ?? sceneEmojiForName(name);
    if (!emoji) return [];
    const definition = installed[0] ?? palette.find(p => p.emoji === emoji);
    return [
      {
        phrase,
        emoji,
        label: definition?.label ?? sceneEmojiName(emoji) ?? emoji,
        kind: definition ? 'installed' : 'ordinary',
      },
    ];
  });
}

// Ground an unconditional single placement when both names and the landmark
// offset resolve exactly. Let the planner handle mixed instructions and pronouns.
export function relativePlacement(view) {
  const request = view.instruction?.trim().toLowerCase();
  const match =
    /^(?:(?:ok(?:ay)?|yes)[, ]+)?(?:please )?(?:put|place|add|plant) (a|an|one|that|the) (?:new )?(.+?) (?:one|1) (?:tile|cell|space) (north|south|east|west|left|right) of (?:the |that )?(?:same )?(.+?)(?: instead)?[.!]?(?: keep everything else(?: unchanged| as it is)?[.!]?)?$/.exec(
      request,
    );
  if (!match || !view.floorCounts) return;
  const [, article, material, dir, landmark] = match;
  const lookup = name => newPlacementMaterials(['place one ' + name], view.palette)[0]?.emoji;
  const emoji = lookup(material),
    anchorEmoji = lookup(landmark);
  if (!emoji || !anchorEmoji || view.floorCounts[anchorEmoji] !== 1) return;
  // A definite article can also identify a placed item that should be moved.
  if (['the', 'that'].includes(article) && view.floorCounts[emoji]) return;
  const anchor = [...(view.items ?? []), ...(view.matches ?? [])].find(
    i => i.emoji === anchorEmoji,
  );
  if (!anchor) return;
  return offsetPlacement(emoji, anchor, dir, 1);
}

function offsetPlacement(emoji, anchor, direction, count) {
  const offsets = {
    north: [0, -1],
    south: [0, 1],
    east: [1, 0],
    west: [-1, 0],
    left: [-1, 0],
    right: [1, 0],
  };
  const [dx, dy] = offsets[direction];
  return { emoji, x: anchor.x + dx * count, y: anchor.y + dy * count };
}

const distances = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

// Resolve complete one-piece decoration briefs. A quantity inside a larger
// venue brief only constrains that material; it does not describe the whole job.
export function singleDecorationPlacement(view) {
  if (!Array.isArray(view.palette) || !view.instruction) return;
  let request = view.instruction.toLowerCase().trim().replace(/[.!]$/u, '');
  const name = view.agentName?.replace(/ · AI$/u, '').toLowerCase();
  if (name && request.startsWith(name) && /^[,:! ]/u.test(request.slice(name.length)))
    request = request.slice(name.length).replace(/^[,:! ]+/u, '');
  if (
    /[.!?;,]|\b(?:and|or|but|if|unless|then|except|without|interactive|playable|working|functional|ride(?:able)?|seats?|gathering|audience|market|club|picnic|playground|theat(?:er|re)|concert|venue|stage|maze)\b/iu.test(
      request,
    )
  )
    return;
  const anchored =
    /^(.*?) (?:(one|two|three|four|five|six|seven|eight|nine|ten|[1-9]\d?) (?:tiles?|cells?|spaces?)|immediately|directly) (north|south|east|west|left|right) of (me|the [\p{L} -]{1,64})$/iu.exec(
      request,
    );
  if (!anchored) return;
  const [, brief, distance, direction, landmark] = anchored;
  const direct =
    /^(?:please )?(?:place|put|add|plant|set down) (?:exactly |just |only )?(?:one|1|a|an) (.+)$/iu.exec(
      brief,
    );
  const miniature =
    /^(?:please )?(?:build|make|create|design) (?:a|an|my|our|the) (?:tiny|miniature|single[- ]tile|one[- ]cell) (?:[\p{L}-]+ ){0,3}(?:display|decoration|arrangement|garden|flower ?bed|patch|marker) (?:with|using|made of) (?:exactly|only|just) (?:one|1) (.+)$/iu.exec(
      brief,
    );
  const material = (direct ?? miniature)?.[1];
  if (!material) return;
  const split = material.lastIndexOf(' ');
  const last = material.slice(split + 1);
  const emoji = AGENT_OBJECT_EMOJI.test(last) ? last : sceneEmojiForName(material);
  if (
    !emoji ||
    view.palette.some(p => p.emoji === emoji) ||
    (split >= 0 &&
      AGENT_OBJECT_EMOJI.test(last) &&
      sceneEmojiForName(material.slice(0, split)) !== last)
  )
    return;
  const anchorEmoji = landmark === 'me' ? undefined : sceneEmojiForName(landmark.slice(4));
  const anchor =
    landmark === 'me'
      ? view.chatPositions?.speaker
      : anchorEmoji &&
        view.floorCounts?.[anchorEmoji] === 1 &&
        [...(view.items ?? []), ...(view.matches ?? [])].find(i => i.emoji === anchorEmoji);
  if (
    !Number.isSafeInteger(anchor?.x) ||
    !Number.isSafeInteger(anchor?.y) ||
    (anchor.floor !== undefined && anchor.floor !== view.floor)
  )
    return;
  const count = distance ? Number(distance) || distances.indexOf(distance) + 1 : 1;
  return offsetPlacement(emoji, anchor, direction, count);
}

// Only the public palette is packaged with the runner. No room or account lookup.
const words = text => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
export function premadeStudy(query) {
  const terms = new Set(words(query ?? ''));
  const matches = library.drops.filter(d => words(d.label).every(w => terms.has(w)));
  const art = /\b(?:pixel[ -]?art|mosaics?|sprites?|tile art)\b/i.test(query);
  if (!art && !/\bpre[ -]?made\b/i.test(query) && !(matches.length && /\bdrops?\b/i.test(query)))
    return;
  const examples =
    matches.length || !art ? matches : library.drops.filter(d => ['alien', 'bolt'].includes(d.id));
  return {
    catalog: library.drops.map(d => d.label),
    usage:
      'Rows run top to bottom. A dot leaves a cell empty. Letters are palette materials. Use outlines, repeated colors and gaps as references for original art. Only reproduce a template when the owner wants that design.',
    examples: examples.map(d => ({
      label: d.label,
      id: d.id,
      width: d.width,
      height: d.height,
      tiles: d.rows.join('').replaceAll('.', '').length,
      legend: Object.fromEntries(
        d.materials.map((glyph, i) => [String.fromCharCode(65 + i), glyph]),
      ),
      rows: d.rows,
    })),
  };
}

function combinations(view) {
  const palette = view.palette ?? [];
  return library.belts.flatMap(pair => {
    const belt = palette.find(
      d => same(d, pair.belt) && d.conveyorRole === 'belt' && directions.has(d.emoji),
    );
    const surface = palette.find(d => same(d, pair.surface) && d.conveyorRole === 'surface');
    return belt && surface ? [{ belt, surface }] : [];
  });
}
function connections(view, installedOnly = false) {
  const palette = view.palette ?? [],
    present = new Set(view.items?.map(i => i.emoji));
  return library.occupancy.flatMap(pair => {
    const source = palette.find(
      d => same(d, pair.source) && (installedOnly || present.has(d.emoji)),
    );
    const target = palette.find(
      d => same(d, pair.target) && (installedOnly || present.has(d.emoji)),
    );
    return source?.outputs?.[pair.output]?.source === 'occupancy' &&
      source.outputs[pair.output].kind === 'boolean' &&
      target?.inputs?.[pair.input]?.kind === 'boolean'
      ? [{ source, target, input: pair.input, output: pair.output }]
      : [];
  });
}
function ordinaryTiles(view) {
  const installed = new Set(view.palette?.map(p => p.emoji));
  return (view.items ?? []).filter(
    item => !item.protected && !item.objectId && !item.conveyorEmoji && !installed.has(item.emoji),
  );
}

// Report visible rectangles with two alternating materials. The owner and planner
// still choose which design to extend, including when several candidates fit.
export function observedCheckerboards(view) {
  const ordinary = ordinaryTiles(view);
  const cells = new Map(ordinary.map(i => [[i.x, i.y].join(','), i.emoji]));
  const found = [];
  for (const { x, y, emoji } of ordinary) {
    const at = (dx, dy) => cells.get([x + dx, y + dy].join(','));
    const other = at(1, 0);
    if (!other || other === emoji || at(0, 1) !== other || at(1, 1) !== emoji) continue;
    if (
      (at(-1, 0) === other && at(-1, 1) === emoji) ||
      (at(0, -1) === other && at(1, -1) === emoji)
    )
      continue;
    const matches = (dx, dy) => at(dx, dy) === ((dx + dy) % 2 ? other : emoji);
    let width = 2,
      height = 2;
    while (matches(width, 0) && matches(width, 1)) width++;
    const columns = Array.from({ length: width }, (_, dx) => dx);
    while (columns.every(dx => matches(dx, height))) height++;
    found.push({ x, y, width, height, materials: [emoji, other] });
  }
  return found;
}
export function skillTools(view) {
  const tools = [],
    pairs = combinations(view);
  if (premadeStudy(view.instruction))
    tools.push(
      tool(
        'place_premade_drop',
        'Place a published premade design, optionally changing one material. Keep transparent cells clear. Omit x,y for nearby placement, or supply the top-left world cell. For large designs supply the top-left for the whole design. The runner inspects and batches the complete footprint. For an original inspired design use the examples as references and design your own layout.',
        {
          drop: { type: 'string', enum: library.drops.map(d => d.id) },
          x: { type: 'integer' },
          y: { type: 'integer' },
          replace: { type: 'string', description: 'Original material emoji to replace.' },
          with: { type: 'string', description: 'Requested replacement emoji.' },
          ...followUp,
        },
        ['drop'],
      ),
    );
  const materials = ordinaryTiles(view).map(item => item.emoji);
  if (new Set(materials).size < materials.length)
    tools.push(
      tool(
        'extend_tile_pattern',
        'Extend an existing filled rectangle of ordinary tiles with a solid or checkerboard pattern. Supply the top-left x,y, original width and height, the side to extend, and how many new rows or columns. Preserves every existing tile.',
        {
          x: { type: 'integer' },
          y: { type: 'integer' },
          width: { type: 'integer', minimum: 1, maximum: 21 },
          height: { type: 'integer', minimum: 1, maximum: 21 },
          side: { type: 'string', enum: ['north', 'south', 'east', 'west'] },
          depth: { type: 'integer', minimum: 1, maximum: 21 },
          ...followUp,
        },
        ['x', 'y', 'width', 'height', 'side', 'depth'],
      ),
    );
  if (pairs.length)
    tools.push(
      tool(
        'build_conveyor_route',
        'Build a new route of surface gizmos on belts in exact travel order. Default shape straight supports 1–21 cells. For longer routes choose shape folded (1–127 cells) and span 2–19 cells per row: alternating rows advance perpendicular to the initial belt, turning right (clockwise) by default or left when specified. Supply one exact note per musical key. Omit both x,y for a nearby clear footprint; otherwise x,y is the first note. Boarding, the whole route and landing must fit the inspected bounds. Preserve requested length and site. Use the general editor for other geometry, existing-item edits or additional configuration.',
        {
          x: { type: 'integer' },
          y: { type: 'integer' },
          belt: { type: 'string', enum: [...new Set(pairs.map(p => p.belt.emoji))] },
          surface: { type: 'string', enum: [...new Set(pairs.map(p => p.surface.emoji))] },
          shape: { type: 'string', enum: ['straight', 'folded'] },
          span: { type: 'integer', minimum: 2, maximum: 19 },
          turn: { type: 'string', enum: ['left', 'right'] },
          length: { type: 'integer', minimum: 1, maximum: 127 },
          notes: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 127 },
          ...followUp,
        },
        ['belt', 'surface', 'length'],
      ),
    );
  if (connections(view).length)
    tools.push(
      tool(
        'connect_occupancy',
        'Connect an existing occupancy source to the selected existing compatible targets. They follow the current occupancy, including release. Pass only the observed item IDs requested.',
        {
          source: { type: 'string' },
          targets: {
            type: 'array',
            minItems: 1,
            maxItems: 128,
            uniqueItems: true,
            items: { type: 'string' },
          },
          ...followUp,
        },
        ['source', 'targets'],
      ),
    );
  const circuits = connections(view, true);
  if (circuits.length) {
    const cell = { x: { type: 'integer' }, y: { type: 'integer' } };
    const endpoint = definitions => ({
      type: 'object',
      additionalProperties: false,
      required: ['emoji'],
      properties: {
        ...cell,
        emoji: { type: 'string', enum: [...new Set(definitions.map(d => d.emoji))] },
      },
    });
    const source = endpoint(circuits.map(c => c.source));
    const belts = [
      ...new Set(
        pairs.filter(p => circuits.some(c => same(c.source, p.surface))).map(p => p.belt.emoji),
      ),
    ];
    if (belts.length)
      source.properties.conveyorEmoji = {
        type: 'string',
        enum: belts,
        description: 'Optional requested belt on this occupancy source.',
      };
    tools.push(
      tool(
        'build_occupancy_circuit',
        'Place and wire one new occupancy source and new compatible receivers together. Omit all coordinates for an adjacent group near the speaker (up to four receivers). Specify every coordinate for a particular layout. Include any requested belt on the source. Use only for an explicit request to create AND connect new objects.',
        {
          source,
          targets: {
            type: 'array',
            minItems: 1,
            maxItems: 127,
            items: endpoint(circuits.map(c => c.target)),
          },
          ...followUp,
        },
        ['source', 'targets'],
      ),
    );
  }
  return tools;
}
export function manualPianoPath(request) {
  return (
    /\bpiano keys?\b/iu.test(request) &&
    /\b(?:paths?|walkways?|trails?)\b/iu.test(request) &&
    /\b(?:fill|place|lay|build|put|arrange)\b/iu.test(request) &&
    !/\b(?:belts?|conveyors?|carry|carries|moving|automatic(?:ally)?|ride(?:able)?|push(?:es)?|transport)\b|[⬅➡⬆⬇]/iu.test(
      request,
    )
  );
}

const cardinalBelt = { east: '➡️', west: '⬅️', north: '⬆️', south: '⬇️' };
function orderedSurfacePath(items, ride = false) {
  if (
    items.length < 2 ||
    items.length > 32 ||
    items.some(
      i =>
        !i.id ||
        (!ride && i.conveyorEmoji) ||
        !Number.isSafeInteger(i.x) ||
        !Number.isSafeInteger(i.y),
    )
  )
    return;
  const vertical = items.every(i => i.x === items[0].x);
  if (!vertical && !items.every(i => i.y === items[0].y)) return;
  const axis = vertical ? 'y' : 'x';
  const sorted = [...items].sort((a, b) => a[axis] - b[axis]);
  if (sorted.every((i, n) => i[axis] === sorted[0][axis] + n)) return sorted;
}

// Ground an explicit retrofit of a complete path of installed surfaces. Every
// instance must be accounted for before the planner can rely on these bindings.
export function requestedPathOverlays(view, subjects) {
  const request = view.instruction ?? '';
  if (/["“”]|\b(?:if|unless|except|excluding|instead|never|don't|do not|not all)\b/iu.test(request))
    return;
  const clause =
    /(?:^|[.!;]\s*|\bthen\s+)(?:please )?(?:put|add|attach|fit|install) (?:an? )?(east|west|north|south)(?:bound|ward|[- ]facing)? (?:conveyor|belt)s? (?:under|underneath|beneath|on) (?:every|each|all(?: the)?) ([\p{L} -]+?) (?:on|in) (?:that|the|this) (?:path|row|trail)(?=[.!;,]| and |$)/iu.exec(
      request,
    );
  if (!clause) return;
  const belt = cardinalBelt[clause[1].toLowerCase()];
  const name = clause[2].toLowerCase().replace(/s$/u, '');
  const types = (view.palette ?? []).filter(
    d =>
      d.conveyorRole === 'surface' &&
      (d.label?.toLowerCase() === name || d.label?.toLowerCase().endsWith(' ' + name)),
  );
  if (types.length !== 1 || !view.palette.some(d => d.emoji === belt && d.conveyorRole === 'belt'))
    return;
  const items = orderedSurfacePath((view.items ?? []).filter(i => i.emoji === types[0].emoji));
  if (!items || items.length !== view.floorCounts?.[types[0].emoji]) return;
  const combine = items.map(i => ({ op: 'combine', id: i.id, emoji: belt }));
  const result = { combine };
  const moves = subjects?.existing?.filter(s => /^(?:move|shift)\s/iu.test(s));
  if (moves?.length === 1) {
    const match =
      /^(?:move|shift) the ([\p{L} -]+?) (?:one|1) (?:cell|tile|space) (east|west|north|south)(?: for (?:an? |the )?[\p{L} -]+)?$/iu.exec(
        moves[0],
      );
    if (match) {
      const emoji = newPlacementMaterials(['place one ' + match[1]], view.palette)[0]?.emoji;
      const anchor =
        emoji && view.floorCounts?.[emoji] === 1 && view.items.find(i => i.emoji === emoji);
      if (anchor) {
        const [dx, dy] = directions.get(cardinalBelt[match[2].toLowerCase()]);
        result.move = { op: 'move', ids: [anchor.id], dx, dy };
      }
    }
  }
  return result;
}

// A literal single-track score can be checked against physical belt traversal.
// This validates a proposed build; it never invents a score or authorizes editing.
function validateConveyorScore(operations, request) {
  if (
    operations.some(op => !['place', 'combine', 'connect'].includes(op.op)) ||
    !/\b(?:build|place|put|create|make|lay|arrange)\b/iu.test(request) ||
    !/\b(?:belts?|conveyors?|rideable)\b/iu.test(request) ||
    !/\b(?:then|in (?:that|this) order|followed by|sequence)\b/iu.test(request) ||
    /['‘’]|\b(?:rests?|silence|wait|pause|tracks|voices|loops?|repeat|twice|instead|otherwise|except|when|provided|assuming)\b/iu.test(
      request,
    )
  )
    return;
  const sequences = [
    ...request.matchAll(
      /\b[A-G]#?[3-5](?:(?:\s*,\s*(?:(?:and|then)\s+)?|\s+(?:then|and|followed by)\s+)[A-G]#?[3-5]){1,31}\b/giu,
    ),
  ];
  if (sequences.length !== 1) return;
  const notes = sequences[0][0].toUpperCase().match(/[A-G]#?[3-5]/gu);
  if ([...request.matchAll(/\b[A-G]#?[3-5]\b/giu)].length !== notes.length) return;
  const placed = operations.filter(op => op.op === 'place').flatMap(op => op.items ?? []);
  const cells = new Map();
  for (const item of placed) {
    const combined = operations.find(
      op => op.op === 'combine' && op.id === [item.x, item.y, item.emoji].join(','),
    );
    const belt = item.conveyorEmoji ?? (directions.has(item.emoji) ? item.emoji : combined?.emoji);
    if (!directions.has(belt)) continue;
    const piano = item.emoji === '🎹' ? item : combined?.emoji === '🎹' ? combined : undefined;
    if (!piano && !directions.has(item.emoji)) return;
    cells.set(item.x + ',' + item.y, {
      ...item,
      belt,
      note: piano ? (piano.values?.pitch ?? 'C') + (piano.values?.range ?? '4') : undefined,
    });
  }
  // An existing route's retuning or a staged build needs the general editor's
  // full scene interpretation, rather than a partial new-placement projection.
  if (
    !placed.some(item => item.emoji === '🎹') &&
    !operations.some(op => op.op === 'combine' && op.emoji === '🎹')
  )
    return;
  const nextKey = cell => {
    const [dx, dy] = directions.get(cell.belt);
    return [cell.x + dx, cell.y + dy].join(',');
  };
  const destinations = new Set([...cells.values()].map(nextKey));
  const starts = [...cells].filter(([key]) => !destinations.has(key));
  const played = [],
    seen = new Set();
  let cell = starts.length === 1 ? starts[0][1] : undefined;
  while (cell && !seen.has(cell)) {
    seen.add(cell);
    if (cell.note) played.push(cell.note);
    cell = cells.get(nextKey(cell));
  }
  if (
    seen.size !== cells.size ||
    played.length !== notes.length ||
    played.some((note, i) => note !== notes[i])
  )
    reject(
      'The requested conveyor must play ' +
        notes.join(' → ') +
        ' in actual travel order. Follow each belt arrow from the entry, tune every key in that order, and connect the entire path before completing the build.',
    );
}
// Check a literal directional overlay requested on a named surface before committing
// any placement. A compound submission may attach the belt as a separate operation.
export function validateRequestedBelts(operations, view, completeGroup = false) {
  const request = view.instruction?.toLowerCase();
  if (
    manualPianoPath(request) &&
    operations.some(
      op =>
        (op.op === 'place' &&
          op.items?.some(i => (i.emoji === '🎹' && i.conveyorEmoji) || directions.has(i.emoji))) ||
        (op.op === 'combine' && (op.emoji === '🎹' || directions.has(op.emoji))),
    )
  )
    reject(
      'Use ordinary tuned keys so people can walk this path at their own pace. An automatic conveyor changes the instrument.',
    );
  if (!request || /["“”]|\b(?:if|unless|instead|without|never|don['’]t|do not)\b/i.test(request))
    return;
  if (completeGroup) validateConveyorScore(operations, request);
  const arrows = {
    down: '⬇️',
    south: '⬇️',
    up: '⬆️',
    north: '⬆️',
    right: '➡️',
    east: '➡️',
    left: '⬅️',
    west: '⬅️',
  };
  const placement =
    /\b(?:build|place|put|add|create|make|install|lay|set)\s+(?:(?:a|an|the|one|new)\s+)*$/;
  const nextPlacement = /^\s*,?\s*(?:and|then)\s+(?:(?:a|an|the|one|new)\s+)*$/;
  const overlay =
    /^\s+(?:on|over|with)\s+(?:(?:a|an|the)\s+)?(up|down|north|south|east|west|right|left)(?:ward|wards|[- ]facing)?\s+(?:conveyor|belt)\b/;
  const items = operations.filter(op => op.op === 'place').flatMap(op => op.items ?? []);
  for (const surface of view.palette ?? []) {
    if (surface.conveyorRole !== 'surface') continue;
    const emoji = surface.emoji,
      label = surface.label?.toLowerCase();
    if (!label || view.palette.some(d => d.emoji !== emoji && d.label?.toLowerCase() === label))
      continue; // A shared shop display name cannot identify which installed surface was requested.
    const phrases = request.split(label),
      requested = [];
    let subjects = 0,
      explicitlyNew = 0,
      precedingEnd;
    for (let i = 1; i < phrases.length; i++) {
      const before = phrases[i - 1];
      if (
        placement.test(before) ||
        (precedingEnd !== undefined && nextPlacement.test(before.slice(precedingEnd)))
      ) {
        subjects++;
        const match = overlay.exec(phrases[i]);
        if (match) {
          requested.push(arrows[match[1]]);
          if (/\b(?:a|an|one)\s+(?:new\s+)?$/.test(before)) explicitlyNew++;
        }
        precedingEnd = match?.[0].length ?? 0;
      } else precedingEnd = undefined;
    }
    if (!requested.length) continue;
    const sameSurface = items.filter(item => item.emoji === emoji);
    // The planner can place cells in any order. Each requested direction needs
    // its own surface, including overlays attached by a later combine operation.
    const attached = sameSurface.map(
      item =>
        item.conveyorEmoji ??
        operations.find(op => op.op === 'combine' && op.id === [item.x, item.y, emoji].join(','))
          ?.emoji,
    );
    // Placing a belt and adding a surface to it is the other supported assembly order.
    for (const op of operations.filter(op => op.op === 'combine' && op.emoji === emoji)) {
      const base =
        items.find(i => [i.x, i.y, i.emoji].join(',') === op.id) ??
        view.items?.find(i => i.id === op.id);
      if (directions.has(base?.emoji)) attached.push(base.emoji);
    }
    // Do not save just the loose belts for a small, fully specified assembly.
    // A later planning step cannot distinguish such leftovers from prior scenery.
    const looseBelts =
      (view.step ?? 0) === 0 &&
      items.length === requested.length &&
      items.length <= 8 &&
      operations.every(op => op.op === 'place') &&
      items.every(item => directions.has(item.emoji)) &&
      request.match(/\b(?:belts?|conveyors?)\b/g)?.length === requested.length &&
      !/\b(?:first|later|stages?|separately|separate step)\b/.test(request);
    if ((completeGroup || looseBelts) && explicitlyNew === subjects && attached.length < subjects)
      reject(
        'The completed group needs ' +
          subjects +
          ' ' +
          label +
          ' surface(s) (' +
          emoji +
          ') with the requested belts. A standalone belt has no ' +
          label +
          ' surface.',
      );
    if (attached.length !== subjects) continue;
    for (const belt of requested) {
      const index = attached.indexOf(belt);
      if (index < 0) reject('The requested ' + label + ' must carry ' + belt + ' on its own tile.');
      attached.splice(index, 1);
    }
  }
}
// Some tool-calling providers JSON-encode a nested form or array a second time.
// Decode according to the offered schema before the normal capability and cell checks.
export function skillArguments(schema, value) {
  if (typeof value === 'string') {
    if (schema.type === 'array' || schema.type === 'object' || schema.type === 'integer') {
      try {
        value = JSON.parse(value);
      } catch {
        return value;
      }
    } else if (schema.enum && !schema.enum.includes(value)) {
      const glyph = value.replaceAll('\uFE0F', '');
      const matches = schema.enum.filter(
        item => typeof item === 'string' && item.replaceAll('\uFE0F', '') === glyph,
      );
      if (matches.length === 1) return matches[0];
    }
  }
  if (schema.type === 'array' && Array.isArray(value))
    return value.map(item => skillArguments(schema.items, item));
  if (schema.type === 'object' && value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        Object.hasOwn(schema.properties, k) ? skillArguments(schema.properties[k], v) : v,
      ]),
    );
  }
  return value;
}
function peopleInView(view) {
  if (Array.isArray(view.occupiedCells)) return view.occupiedCells;
  return [...Object.values(view.chatPositions ?? {}), view.position].filter(
    p => p && (p.floor ?? view.floor) === view.floor,
  );
}
// The first offset is required. Use all remaining offsets for a route, or the
// first available neighbors for a circuit whose receivers can go on any side.
function nearbyFootprint(offsets, view, count = offsets.length) {
  const anchor = view.chatPositions?.speaker ?? view.position;
  if (!anchor || !view.area) reject('Inspect the area or choose exact free coordinates.');
  const occupied = new Set(
    [...view.items, ...(view.reservedCells ?? []), ...peopleInView(view)].map(p =>
      [p.x, p.y].join(','),
    ),
  );
  const { minX, minY, maxX, maxY } = view.area;
  const [first, ...remaining] = offsets;
  let start,
    nearest = Infinity;
  for (let y = minY; y <= maxY; y++)
    for (let x = minX; x <= maxX; x++) {
      const distance = Math.abs(x - anchor.x) + Math.abs(y - anchor.y);
      if (distance >= nearest) continue;
      const clear = ([dx, dy]) =>
        x + dx >= minX &&
        y + dy >= minY &&
        x + dx <= maxX &&
        y + dy <= maxY &&
        !occupied.has([x + dx, y + dy].join(','));
      if (!clear(first)) continue;
      const available = remaining.filter(clear);
      if (available.length >= count - 1) {
        start = { x, y, offsets: [first, ...available.slice(0, count - 1)] };
        nearest = distance;
      }
    }
  if (!start) reject('The requested footprint needs more clear cells in the inspected area.');
  return start;
}

// Partition only when a whole drop exceeds one inspected window. Each part
// fits the editor's cell budget and all parts share one immutable origin.
export function premadeSections(args, view) {
  const drop = library.drops.find(d => d.id === args.drop);
  if (!drop || (drop.width <= 21 && drop.height <= 21)) return;
  const bounds = view.bounds;
  let { x, y } = args;
  if (x === undefined && y === undefined) {
    const anchor = view.chatPositions?.speaker ?? view.position;
    x = Math.max(
      bounds.minX,
      Math.min(bounds.maxX - drop.width + 1, anchor.x - Math.floor(drop.width / 2)),
    );
    y = anchor.y - drop.height >= bounds.minY ? anchor.y - drop.height : anchor.y + 1;
  }
  if (
    ![x, y].every(Number.isSafeInteger) ||
    x < bounds.minX ||
    y < bounds.minY ||
    x + drop.width - 1 > bounds.maxX ||
    y + drop.height - 1 > bounds.maxY
  )
    reject('Choose a top-left cell where the complete premade fits the world.');
  const parts = [];
  for (let top = 0; top < drop.height; top += 21)
    for (let left = 0; left < drop.width; left += 21) {
      const width = Math.min(21, drop.width - left),
        height = Math.min(21, drop.height - top);
      if (
        drop.rows.slice(top, top + height).every(row => /^\.*$/.test(row.slice(left, left + width)))
      )
        continue;
      parts.push({ ...args, x: x + left, y: y + top, section: { left, top, width, height } });
    }
  return parts;
}
export function compilePremadeDrop(drop, args, view) {
  if (!drop) reject('Choose a published premade drop.');
  const { left, top, width, height } = args.section ?? {
    left: 0,
    top: 0,
    width: drop.width,
    height: drop.height,
  };
  if (
    ![left, top, width, height].every(Number.isSafeInteger) ||
    left < 0 ||
    top < 0 ||
    width < 1 ||
    height < 1 ||
    left + width > drop.width ||
    top + height > drop.height ||
    width > 21 ||
    height > 21
  )
    reject(
      'Inspect and place bounded sections up to 21 by 21 cells, keeping the original size and alignment.',
    );
  const colors = [...drop.materials];
  if (args.replace !== undefined || args.with !== undefined) {
    const idx = colors.findIndex(
      g =>
        g.replace(/[\uFE0E\uFE0F]/gu, '') === String(args.replace).replace(/[\uFE0E\uFE0F]/gu, ''),
    );
    if (idx < 0 || typeof args.with !== 'string' || !AGENT_OBJECT_EMOJI.test(args.with))
      reject('Choose an original material from the drop and one replacement emoji.');
    colors[idx] = args.with;
  }
  const offsets = [];
  const rows = drop.rows.slice(top, top + height).map((row, dy) =>
    Array.from(row.slice(left, left + width), (symbol, dx) => {
      if (symbol === '.') return '.';
      offsets.push([dx, dy]);
      return colors[symbol.charCodeAt(0) - 65];
    }).join(''),
  );
  if (!offsets.length) reject('The selected section is empty.');
  let { x, y } = args;
  if (x === undefined && y === undefined && !args.section)
    ({ x, y } = nearbyFootprint(offsets, view));
  const blocked = [...(view.reservedCells ?? []), ...peopleInView(view)];
  if (offsets.some(([dx, dy]) => blocked.some(p => p.x === x + dx && p.y === y + dy)))
    reject('The drop would overlap an entrance or participant. Choose a clear location.');
  return sceneLayout(x, y, rows, view);
}

export function compileSkill(name, args, view) {
  if (name === 'place_premade_drop') {
    return compilePremadeDrop(
      library.drops.find(d => d.id === args.drop),
      args,
      view,
    );
  }
  if (name === 'extend_tile_pattern') {
    const { x, y, width, height, side, depth } = args;
    if (
      ![x, y].every(Number.isSafeInteger) ||
      ![width, height, depth].every(n => Number.isInteger(n) && n >= 1 && n <= 21) ||
      !['north', 'south', 'east', 'west'].includes(side)
    )
      reject('Choose the observed rectangle, its side and the number of new rows or columns.');
    const cells = new Map(view.items.map(item => [[item.x, item.y].join(','), item]));
    const source = (dx, dy) => cells.get([x + dx, y + dy].join(','));
    const first = source(0, 0)?.emoji;
    const second = (width > 1 ? source(1, 0) : source(0, 1))?.emoji ?? first;
    if (width * height < 2) reject('Inspect at least two tiles to establish the pattern.');
    const material = (dx, dy) => ((dx + dy) % 2 === 0 ? first : second);
    for (let dy = 0; dy < height; dy++) {
      for (let dx = 0; dx < width; dx++) {
        const item = source(dx, dy);
        if (
          !item ||
          item.protected ||
          item.objectId ||
          item.conveyorEmoji ||
          view.palette?.some(p => p.emoji === item.emoji) ||
          item.emoji !== material(dx, dy)
        )
          reject(
            'Select the filled rectangle of ordinary matching or alternating tiles. Use the general editor for other patterns.',
          );
      }
    }
    const horizontal = side === 'east' || side === 'west';
    const left = side === 'east' ? width : side === 'west' ? -depth : 0;
    const top = side === 'south' ? height : side === 'north' ? -depth : 0;
    const rows = Array.from({ length: horizontal ? height : depth }, (_, dy) =>
      Array.from({ length: horizontal ? depth : width }, (_, dx) =>
        material(left + dx, top + dy),
      ).join(''),
    );
    return sceneLayout(x + left, y + top, rows, view);
  }
  if (name === 'build_conveyor_route') {
    const pairs = combinations(view);
    const pair = pairs.find(p => p.belt.emoji === args.belt && p.surface.emoji === args.surface);
    const shape = args.shape ?? 'straight';
    if (!['straight', 'folded'].includes(shape)) reject('Choose straight or folded route shape.');
    if (shape === 'folded' && (!Number.isInteger(args.span) || args.span < 2 || args.span > 19))
      reject('A folded route requires an explicit span from 2 to 19 cells per row.');
    if (shape === 'straight' && (args.span !== undefined || args.turn !== undefined))
      reject(
        'Span and turn apply only to a folded route; straight routes retain their initial direction.',
      );
    if (args.turn !== undefined && !['left', 'right'].includes(args.turn))
      reject('Choose left or right for the folded route turn.');
    if (!pair) reject('Choose an installed surface and belt combination.');
    // One placement batch plus one overlay record per cell must fit the
    // authority's 128-record atomic operation quota.
    const maximum = shape === 'folded' ? 127 : 21;
    if (!Number.isInteger(args.length) || args.length < 1 || args.length > maximum)
      reject(
        `Choose a length from 1 to ${maximum} for ${shape}. Preserve requested length; choose folded up to 127 cells or the general editor with supported edit groups for larger requests.`,
      );
    if (
      args.notes !== undefined &&
      (pair.surface.type !== 'scape.piano' ||
        !Array.isArray(args.notes) ||
        args.notes.length !== args.length ||
        !args.notes.every(n => typeof n === 'string' && /^(?:[A-G]|[ACDFG]#)[3-5]$/.test(n)))
    )
      reject('Provide one supported piano pitch per key, in travel order.');
    const [dx, dy] = directions.get(args.belt);
    const side = args.turn === 'left' ? [dy, -dx] : [-dy, dx];
    const point = index => {
      if (shape === 'straight') return [index * dx, index * dy];
      const row = Math.floor(index / args.span),
        column = index % args.span;
      const along = row % 2 ? args.span - 1 - column : column;
      return [along * dx + row * side[0], along * dy + row * side[1]];
    };
    // Include the next unoccupied point: the final note must still push onto a
    // legal landing, including when the score ends precisely at a row corner.
    const path = Array.from({ length: args.length + 1 }, (_, index) => point(index));
    const routeBelts = path.slice(0, -1).map(([x, y], index) => {
      const [nx, ny] = path[index + 1];
      const belt = [...directions].find(
        ([, delta]) => delta[0] === nx - x && delta[1] === ny - y,
      )?.[0];
      if (!pairs.some(p => p.belt.emoji === belt && p.surface.emoji === args.surface))
        reject(
          'Every folded segment needs its installed surface/belt combination; inspect the palette or use another supported geometry.',
        );
      return belt;
    });
    const offsets = [[-dx, -dy], ...path];
    const people = peopleInView(view);
    let startX = args.x,
      startY = args.y;
    if (startX === undefined && startY === undefined) {
      // Include the boarding and dismount cells in an automatically positioned route.
      const start = nearbyFootprint(offsets, view);
      startX = start.x;
      startY = start.y;
    }
    if (![startX, startY].every(Number.isSafeInteger))
      reject('Choose both coordinates for a clear start within the requested location.');
    // Validate the complete motion footprint, including cells which this operation
    // does not place. An explicit start is not permission to push beyond the world
    // or into existing scenery. Never shorten or relocate the requested route here.
    const footprint = offsets.map(([x, y], i) => ({
      x: startX + x,
      y: startY + y,
      role: i === 0 ? 'boarding' : i === args.length + 1 ? 'landing' : 'route',
    }));
    for (const [label, bounds] of [
      ['inspected', view.area],
      ['world', view.bounds],
    ]) {
      if (!bounds && label === 'world') continue;
      const outside = footprint.find(
        p =>
          !bounds ||
          p.x < bounds.minX ||
          p.x > bounds.maxX ||
          p.y < bounds.minY ||
          p.y > bounds.maxY,
      );
      if (outside)
        reject(
          `${args.length}-cell route: ${outside.role} ${outside.x},${outside.y} is outside ${label} bounds ` +
            (bounds
              ? `${bounds.minX},${bounds.minY}–${bounds.maxX},${bounds.maxY}. `
              : '(uninspected). ') +
            'Keep length/site requirements; inspect that area or use a compact turning layout.',
        );
    }
    for (const point of footprint) {
      const occupied = (view.items ?? []).some(p => p.x === point.x && p.y === point.y);
      const reserved = (view.reservedCells ?? []).some(p => p.x === point.x && p.y === point.y);
      const person = people.some(p => p.x === point.x && p.y === point.y);
      if (occupied || reserved || person)
        reject(
          `The ${point.role} cell ${point.x},${point.y} ` +
            (occupied
              ? 'overlaps existing scenery. '
              : reserved
                ? 'is reserved. '
                : 'is occupied by a participant. ') +
            'Keep it clear; preserve the requested length and site. Use the general editor for a different route.',
        );
    }
    const items = Array.from({ length: args.length }, (_, i) => {
      const x = startX + path[i][0],
        y = startY + path[i][1];
      sceneLayout(x, y, [args.surface], view);
      if (people.some(p => p.x === x && p.y === y))
        reject('Leave the occupied participant cells clear.');
      const note = args.notes?.[i];
      return {
        x,
        y,
        emoji: args.surface,
        conveyorEmoji: routeBelts[i],
        ...(note ? { values: { pitch: note.slice(0, -1), range: note.at(-1) } } : {}),
      };
    });
    return [{ op: 'place', items }];
  }
  if (name === 'build_occupancy_circuit') {
    if (
      !args.source ||
      !Array.isArray(args.targets) ||
      !args.targets.length ||
      args.targets.length > 127
    )
      reject('Choose a source and one to 127 new receivers.');
    const pairs = connections(view, true);
    if (
      !pairs.some(p => p.source.emoji === args.source.emoji) ||
      !args.targets.every(
        t =>
          t && pairs.some(p => p.source.emoji === args.source.emoji && p.target.emoji === t.emoji),
      )
    )
      reject('Choose an installed compatible occupancy pair.');
    if (
      args.source.conveyorEmoji &&
      !combinations(view).some(
        p => p.surface.emoji === args.source.emoji && p.belt.emoji === args.source.conveyorEmoji,
      )
    )
      reject('This source cannot carry that belt.');
    const added = [],
      items = [],
      endpoints = [args.source, ...args.targets],
      people = peopleInView(view);
    const automatic = endpoints.every(p => p.x === undefined && p.y === undefined);
    const offsets = [
      [0, 0],
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ];
    if (automatic && endpoints.length > offsets.length)
      reject('Specify the complete layout for more than four receivers.');
    const start = automatic && nearbyFootprint(offsets, view, endpoints.length);
    for (const [index, raw] of endpoints.entries()) {
      const emoji = raw.emoji,
        x = start ? start.x + start.offsets[index][0] : raw.x,
        y = start ? start.y + start.offsets[index][1] : raw.y;
      if (people.some(p => p.x === x && p.y === y))
        reject(
          'The cell at ' +
            x +
            ',' +
            y +
            ' contains a participant. Choose clear cells or omit all coordinates for automatic nearby placement.',
        );
      const location = { ...view, items: [...view.items, ...added] };
      sceneLayout(x, y, [emoji], location);
      added.push({ emoji, x, y, id: [x, y, emoji].join(',') });
      items.push({
        emoji,
        x,
        y,
        ...(raw === args.source && raw.conveyorEmoji ? { conveyorEmoji: raw.conveyorEmoji } : {}),
      });
    }
    const links = compileSkill(
      'connect_occupancy',
      { source: added[0].id, targets: added.slice(1).map(t => t.id) },
      { ...view, items: [...view.items, ...added] },
    );
    return [{ op: 'place', items }, ...links];
  }
  if (name === 'connect_occupancy') {
    const lookup = id => view.items?.find(i => i.id === id && !i.protected);
    const source = lookup(args.source);
    if (
      !source ||
      !Array.isArray(args.targets) ||
      !args.targets.length ||
      args.targets.length > 128 ||
      new Set(args.targets).size !== args.targets.length
    )
      reject('Choose distinct observed compatible targets.');
    const pairs = connections(view);
    const groups = new Map();
    for (const id of args.targets) {
      const target = lookup(id);
      const matches = pairs.filter(
        p => p.source.emoji === source.emoji && p.target.emoji === target?.emoji,
      );
      if (matches.length !== 1 || id === source.id)
        reject('Select an inspected target with an unambiguous compatible occupancy input.');
      const { output, input } = matches[0];
      const key = JSON.stringify([output, input]);
      if (!groups.has(key))
        groups.set(key, { op: 'connect', source: source.id, output, input, targets: [] });
      groups.get(key).targets.push(id);
    }
    return [...groups.values()];
  }
  reject('Choose an available skill.');
}
export function verifiedChoice(view, label) {
  if (!library.controls.some(c => same(c.object, view?.mechanics) && c.label === label)) return;
  const matches = view.choices?.filter(c => c.label === label);
  if (matches?.length === 1 && !matches[0].confirm && matches[0].fields?.length === 0)
    return matches[0];
}

// Only official handbook entries participate. Installed gizmo text remains observation data.
export function handbookSentences(reference) {
  if (!reference?.reviewed || !Array.isArray(reference.entries)) return [];
  return reference.entries
    .filter(entry => library.topics.includes(entry.id) && typeof entry.text === 'string')
    .flatMap(entry =>
      Array.from(new Intl.Segmenter('en', { granularity: 'sentence' }).segment(entry.text), part =>
        part.segment.trim(),
      ),
    )
    .filter(
      line =>
        line.length &&
        line.length <= 300 &&
        !/^(?:Do not|Use (?:the )?(?:current|supplied)|Only call|Treat |Never (?:infer|claim))/i.test(
          line,
        ),
    );
}
export function selectHandbookAnswer(sentences, selection) {
  if (
    !Array.isArray(selection) ||
    selection.length < 1 ||
    selection.length > 3 ||
    new Set(selection).size !== selection.length ||
    !selection.every(line => sentences.includes(line))
  )
    return;
  const text = selection.join(' ');
  if (text.length <= 300) return text;
}

// Directed topology, rather than row order, determines an automatic performance.
function observedConveyorPath(scene) {
  const objects = (scene?.objects ?? []).filter(o => (o.floor ?? 0) === (scene?.floor ?? 0));
  const keys = objects.filter(
    o => o.emoji === '🎹' && directions.has(o.conveyorEmoji) && !o.isEntry,
  );
  if (
    !keys.length ||
    keys.length > 256 ||
    keys.some(o => !o.id || !Number.isSafeInteger(o.x) || !Number.isSafeInteger(o.y))
  )
    return;
  const cell = o => `${o.x},${o.y}`;
  const byCell = new Map(keys.map(o => [cell(o), o]));
  if (byCell.size !== keys.length || new Set(keys.map(o => o.id)).size !== keys.length) return;
  const incoming = new Map();
  for (const object of objects) {
    if (object.isEntry) continue;
    const d = directions.get(object.conveyorEmoji ?? object.emoji);
    if (d) {
      const key = `${object.x + d[0]},${object.y + d[1]}`;
      incoming.set(key, (incoming.get(key) ?? 0) + 1);
    }
  }
  if (keys.some(o => (incoming.get(cell(o)) ?? 0) > 1)) return;
  const starts = keys.filter(o => !incoming.has(cell(o)));
  if (starts.length !== 1) return;
  const path = [],
    seen = new Set();
  let current = starts[0],
    exit;
  while (current) {
    if (seen.has(current)) return;
    seen.add(current);
    path.push(current);
    const d = directions.get(current.conveyorEmoji);
    exit = { x: current.x + d[0], y: current.y + d[1] };
    current = byCell.get(cell(exit));
  }
  if (path.length !== keys.length) return;
  const grid = sceneGrid(scene);
  if (
    [...path, exit].some(
      o => !grid.contains(o.x, o.y) || (scene.blocked ?? []).includes(grid.index(o.x, o.y)),
    )
  )
    return;
  if (objects.some(o => o.x === exit.x && o.y === exit.y)) return;
  return { keys: path, exit, complete: path.every(o => o.conveyorComponentComplete === true) };
}

// Manual keyboards retain their straight-path semantics. A ride may fold, but
// must have a complete current directed component and a clear landing.
export function observedPianoPath({ scene, self, limits, roster, players }, ride = false) {
  const route = ride ? observedConveyorPath(scene) : undefined;
  const keys = ride
    ? route?.keys
    : orderedSurfacePath(
        (scene?.objects ?? []).filter(
          o => o.emoji === '🎹' && (o.floor ?? 0) === (scene?.floor ?? 0),
        ),
      );
  if (!keys || (ride && !route.complete)) return;
  const exit = route?.exit;
  if (ride) {
    const people = (roster ?? players ?? []).filter(i => (i.floor ?? 0) === (scene.floor ?? 0));
    if (people.some(p => [...keys, exit].some(k => k.x === p.x && k.y === p.y))) return;
  }
  const endpoints = [keys[0], keys.at(-1)];
  // An unseen continuation must not be treated as the end of the route.
  if (
    !ride &&
    self &&
    Number.isInteger(limits?.radius) &&
    endpoints.some(k => Math.abs(k.x - self.x) + Math.abs(k.y - self.y) >= limits.radius)
  )
    return;
  const landmarks = (scene.objects ?? [])
    .filter(
      o =>
        o.emoji !== '🎹' &&
        (o.floor ?? 0) === (scene.floor ?? 0) &&
        endpoints.some(k => Math.abs(k.x - o.x) + Math.abs(k.y - o.y) <= 3),
    )
    .map(({ x, y, emoji, gizmoLabel }) => ({
      x,
      y,
      emoji,
      label: gizmoLabel ?? sceneEmojiName(emoji),
    }));
  return {
    path: keys.map(({ id, x, y, pianoNote }) => ({ id, x, y, note: pianoNote ?? 'C4' })),
    landmarks,
    ...(exit ? { exit, entry: keys[0].id } : {}),
  };
}

export function requestsPianoRide(text) {
  return (
    /^(?:now |please )*(?:ride|board) (?:the |this |that )?(?:musical|piano|tuned) (?:conveyor|belt)\b/iu.test(
      text,
    ) &&
    !/[?"“”]|\b(?:unless|if|instead|wait|pretend|explain|imagine|except|until|before|after)\b/iu.test(
      text,
    )
  );
}

export function pianoPathSteps(path, args, beltEntry) {
  if (
    !args ||
    Object.keys(args).some(k => !['start', 'restMs'].includes(k)) ||
    ![path[0].id, path.at(-1).id].includes(args.start) ||
    !Number.isSafeInteger(args.restMs) ||
    args.restMs > 60000 ||
    (args.restMs !== 0 && args.restMs < 100)
  )
    return;
  if (beltEntry) {
    if (args.start !== beltEntry || args.restMs !== 0) return;
    return [{ action: 'use', target: beltEntry }];
  }
  const ordered = args.start === path[0].id ? path : [...path].reverse();
  return ordered.flatMap((key, index) => [
    ...(index && args.restMs ? [{ action: 'wait', milliseconds: args.restMs }] : []),
    { action: 'use', target: key.id },
  ]);
}

export function conveyorEntrance(scene, message) {
  const musical = musicalEntrance(scene, message);
  if (musical) return musical;
  // A named overlaid surface is already a boardable cell, even if its gizmo
  // was installed after training. Only shortcut a single, unconditional ride.
  const request = message
    ?.trim()
    .toLowerCase()
    .replace(/[.!]+$/, '');
  const parts = request?.split(/[.!]+\s+/);
  if (
    !parts?.length ||
    parts.length > 2 ||
    /[?"“”]|\b(?:if|unless|after|when|never|instead|before|without|except|don['’]t)\b/.test(request)
  )
    return;
  const ride = /^(?:please )?(?:ride|board) (?:the |this )?(.+)$/.exec(parts[0]);
  if (!ride) return;
  const belt = /^(?:conveyor|belt)(?: (?:on|under|underneath) (?:the |this )?(.+))?$/.exec(ride[1]);
  const named = belt ? belt[1] : ride[1];
  const belts = (scene?.objects ?? []).filter(
    o =>
      o.id &&
      !o.isEntry &&
      (o.floor ?? 0) === (scene?.floor ?? 0) &&
      directions.has(o.conveyorEmoji ?? o.emoji) &&
      (!named || named === o.emoji || named === o.gizmoLabel?.toLowerCase()),
  );
  if (belts.length !== 1) return;
  if (parts[1]) {
    const confirm =
      /^(?:please )?step (?:onto|on) (?:it|the (.+?)) and let it carry you (?:off|along)$/.exec(
        parts[1],
      );
    if (!confirm) return;
    const label = belts[0].gizmoLabel?.toLowerCase() ?? '';
    if (confirm[1] && !['conveyor', 'belt', label, label.split(' ').at(-1)].includes(confirm[1]))
      return;
  }
  return belts[0].id;
}

// A musical route starts on a key with no incoming belt.
export function musicalEntrance(scene, message) {
  const match =
    /^(?:please )?(?:ride|board) (?:the |this )?(?:musical|piano|tuned) (?:conveyor|belt)(?: route)?[.!]?(?: (?:start(?:ing)? (?:at|from) (?:the )?([A-G]#?[3-5])(?: end| key)?)(?: and let it carry you (?:through|across) (?:the )?keys)?)?[.!]?$/i.exec(
      message?.trim(),
    );
  if (!match) return;
  const route = observedConveyorPath(scene);
  if (!route?.complete) return;
  const first = route.keys[0];
  if (!match[1] || (first.pianoNote ?? 'C4') === match[1].toUpperCase()) return first.id;
}
