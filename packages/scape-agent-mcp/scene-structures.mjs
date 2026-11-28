import { projectLayout } from './layout-access.mjs';
import { sceneLayout } from './world-references.mjs';

// A furnished counter in the native tile grid. The contributing agent chooses
// what is displayed, the cloth pattern, frame and accents for each structure.
// Each digit is an actual display slot, retained for the owner's later revisions.
// Rows read north to south. The middle of the striped awning and trellis is open.
const forms = {
  striped_awning: ['ACA', 'P.L', '012', 'KBK'],
  parasol_cart: ['.U.', 'B0L', '12B', 'WKW'],
  garden_trellis: ['VGV', 'P0L', '1.2', 'BKB'],
};
// A frontage and its building material are independent. Each plan has three
// outward-facing display slots. Turns rotate both the stock and its service edge.
const frontages = {
  open_arcade: ['HJHJH', 'F...L', '0.1B2'],
  long_counter: ['HFJHL', 'B012F'],
  corner_counter: ['HHJ.', 'F.0.', 'BL12'],
  island: ['.HH.', 'FJB0', '.L21'],
};
const fittings = {
  striped_awning: { H: 'A', J: 'C', F: 'P' },
  parasol_cart: { H: 'W', J: 'U', F: 'K' },
  garden_trellis: { H: 'V', J: 'G', F: 'P' },
};
const key = p => p.x + ',' + p.y;
const steps = [
  [0, 1],
  [-1, 0],
  [0, -1],
  [1, 0],
];
const fronts = ['south', 'west', 'north', 'east'];
function planRows(pattern, facing) {
  let rows = pattern;
  for (let turn = 0; turn < fronts.indexOf(facing); turn++)
    rows = Array.from({ length: rows[0].length }, (_, x) =>
      rows
        .map(row => row[x])
        .reverse()
        .join(''),
    );
  return rows;
}

const cloth = ['🟥', '🟧', '🟨', '🟩', '🟦', '🟪', '⬜️', '⬛️', '🟫'];
const frames = { timber: ['🪵', '🟫'], stone: ['🪨', '⬜️'], brick: ['🧱', '🟫'] };
const lights = ['🏮', '🕯️', '🪔'];
const lightTile = '💡';
const canonical = glyph => glyph?.replace(/\uFE0F/gu, '');
const contains = (list, value) =>
  typeof value === 'string' && list.some(g => canonical(g) === canonical(value));
const invalid = message => Object.assign(new Error(message), { code: 'invalid_edit' });
const directions = { west: 'east', east: 'west', north: 'south', south: 'north' };
// An unqualified request for warm lighting can use the stand's lamp fitting.
// Counts, named fixtures, wiring and negative clauses stay with the full brief.
export const simpleLightClause =
  /^(?:please )?(?:add|include|use) (?:some )?warm (?:lights|lighting)$/iu;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export const furnishedStructuresTool = {
  name: 'place_furnished_structures',
  description:
    'Build furnished stands, kiosks or booths. In a surveyed site, side alone uses the recommended frontage and approach. Choose another layout or sketch original rows when the setting or brief calls for a different shape. Form selects the furnishings (cloth awning, wheeled parasol, leafy trellis), goods and frame select contents and materials. For free placement supply top-left x,y. Use the general editor for original outlines or larger builds.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['structures'],
    properties: {
      structures: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['form', 'frame', 'goods'],
          properties: {
            side: { type: 'string', enum: Object.keys(directions) },
            subject: {
              type: 'string',
              description: 'Short name of this display from the owner’s brief.',
            },
            form: { type: 'string', enum: Object.keys(forms) },
            layout: { type: 'string', enum: Object.keys(frontages) },
            rows: {
              type: 'array',
              minItems: 2,
              maxItems: 9,
              items: { type: 'string', pattern: '^[HJFBL012.]{2,9}$' },
              description:
                'Optional original footprint in place of layout. Sketch connected rows. H primary fitting, J accent fitting, F frame, B basket, L lamp or post, 0/1/2 stock slots (once each), period empty. Sketch south-facing; a surveyed site fits and turns it toward customers. At explicit x,y keep your drawing north-up.',
            },
            x: { type: 'integer' },
            y: { type: 'integer' },
            canopy: {
              type: 'string',
              enum: cloth,
              description: 'Main stripe color for striped_awning.',
            },
            trim: {
              type: 'string',
              enum: cloth,
              description: 'Contrasting stripe color for striped_awning.',
            },
            frame: { type: 'string', enum: Object.keys(frames) },
            goods: {
              type: 'array',
              minItems: 1,
              maxItems: 3,
              items: { type: 'string' },
              description:
                'One to three actual product or exhibit glyphs for this structure. Repeat one kind or show a mix. Use recognizable contents, not containers.',
            },
            light: { type: 'string', enum: lights },
          },
        },
      },
    },
  },
};

// Site selection already locates a checked origin for every alternative.
const surveyedStructure = furnishedStructuresTool.inputSchema.properties.structures;
const { x: _x, y: _y, rows: _rows, ...surveyedProperties } = surveyedStructure.items.properties;
const surveyedStructuresTool = {
  ...furnishedStructuresTool,
  description:
    'Build the requested displays on the surveyed sides. Choose each side once and furnish it. Side alone uses the recommended frontage. Select another available layout when it fits the brief. Use the general editor to sketch an original outline.',
  inputSchema: {
    ...furnishedStructuresTool.inputSchema,
    properties: {
      structures: {
        ...surveyedStructure,
        items: {
          ...surveyedStructure.items,
          required: ['side', ...surveyedStructure.items.required],
          properties: surveyedProperties,
        },
      },
    },
  },
};

// The legacy light tile is paused on current hosts. Advertise it only when
// the signed room palette offers it. The three other fittings are ordinary
// visible symbols or their installed gizmos on this floor.
export function structureToolForView(view, surveyed = false) {
  const tool = surveyed ? surveyedStructuresTool : furnishedStructuresTool;
  if (!view.palette?.some(item => item.emoji === lightTile)) return tool;
  const structures = tool.inputSchema.properties.structures;
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        structures: {
          ...structures,
          items: {
            ...structures.items,
            properties: {
              ...structures.items.properties,
              light: { type: 'string', enum: [...lights, lightTile] },
            },
          },
        },
      },
    },
  };
}

function onSide(p, side, bounds) {
  const cx = (bounds.minX + bounds.maxX) / 2,
    cy = (bounds.minY + bounds.maxY) / 2;
  return { west: p.x < cx, east: p.x > cx, north: p.y < cy, south: p.y > cy }[side];
}

export function requestsFurnishedStructure(text) {
  return (
    typeof text === 'string' &&
    !/["“”]|\b(?:hypothetically|pretend|imagine|if|unless)\b/iu.test(text) &&
    /(?:^|[,:;.!?]\s*|\band\s+)(?:(?:can|could|would|will) you |please )*(?:make|build|design|create|put|place|set up|construct|add)\b[^.;!?]{0,110}\b(?:stalls?|booths?|kiosks?|stands?)\b/iu.test(
      text,
    )
  );
}

function surveyFrontage(bounds, view, entrance = [], observation) {
  const blocked = new Set(
    [
      ...(view.items ?? []),
      ...(view.occupiedCells ?? []),
      ...(view.reservedCells ?? []),
      ...entrance,
    ].map(c => [c.x, c.y].join(',')),
  );
  const { before } = projectLayout({ ...view, area: bounds }, [], observation);
  const center = { x: (bounds.minX + bounds.maxX) / 2, y: (bounds.minY + bounds.maxY) / 2 };
  const entry = entrance[0] ?? { x: Math.round(center.x), y: Math.round(center.y) };
  const reachable = before.flood([entry], { avoid: before.movesOnEntry });
  return { bounds, before, blocked, center, entry, reachable };
}

function customPattern(rows) {
  if (
    !Array.isArray(rows) ||
    rows.length < 2 ||
    rows.length > 9 ||
    rows.some(
      row =>
        typeof row !== 'string' ||
        row.length !== rows[0].length ||
        !/^[HJFBL012.]{2,9}$/u.test(row),
    )
  )
    throw invalid('Sketch a rectangular frontage 2 to 9 cells per side using the supplied roles.');
  const roles = rows.join('');
  if (
    !['0', '1', '2'].every(role => roles.split(role).length === 2) ||
    !roles.includes('H') ||
    !roles.includes('J') ||
    !roles.includes('L')
  )
    throw invalid(
      'Include a primary and accent fitting H/J, a light or post L, and exactly one each of stock slots 0, 1 and 2.',
    );
  const cells = new Set(
    rows.flatMap((row, y) =>
      [...row].flatMap((symbol, x) => (symbol === '.' ? [] : [key({ x, y })])),
    ),
  );
  const queue = [[...cells][0]];
  for (let n = 0; n < queue.length; n++) {
    const cell = queue[n];
    if (!cells.delete(cell)) continue;
    const [x, y] = cell.split(',').map(Number);
    for (const [dx, dy] of steps)
      if (cells.has(key({ x: x + dx, y: y + dy }))) queue.push(key({ x: x + dx, y: y + dy }));
  }
  if (cells.size)
    throw invalid('Connect the stock, fittings and supports into one readable structure.');
  return rows;
}

function fitFrontage(pattern, side, ground) {
  const { bounds, before, blocked, center, entry, reachable } = ground;
  let best;
  const spanX = bounds.maxX - bounds.minX + 1,
    spanY = bounds.maxY - bounds.minY + 1;
  const halfX = side === 'east' || side === 'west' ? Math.floor(spanX / 2) : spanX;
  const halfY = side === 'north' || side === 'south' ? Math.floor(spanY / 2) : spanY;
  const targetX = center.x + ((side === 'east' ? 1 : side === 'west' ? -1 : 0) * spanX) / 4;
  const targetY = center.y + ((side === 'south' ? 1 : side === 'north' ? -1 : 0) * spanY) / 4;
  for (const facing of fronts) {
    const rows = planRows(pattern, facing);
    const width = rows[0].length,
      height = rows.length;
    const [fx, fy] = steps[fronts.indexOf(facing)];
    const aspect = Math.abs(Math.log(width / height / (halfX / halfY)));
    const footprint = [];
    for (const [dy, row] of rows.entries())
      for (let dx = 0; dx < row.length; dx++)
        if (row[dx] !== '.') footprint.push({ dx, dy, stock: '012'.includes(row[dx]) });
    for (let y = bounds.minY; y + height - 1 <= bounds.maxY; y++) {
      for (let x = bounds.minX; x + width - 1 <= bounds.maxX; x++) {
        if (
          !onSide({ x, y }, side, bounds) ||
          !onSide({ x: x + width - 1, y: y + height - 1 }, side, bounds)
        )
          continue;
        const cells = footprint.map(p => ({ x: x + p.dx, y: y + p.dy, stock: p.stock }));
        if (cells.some(p => blocked.has(key(p)) || !before.canStand(p.x, p.y))) continue;
        const filled = new Set(cells.map(key));
        const approaches = cells
          .filter(p => p.stock)
          .map(p =>
            steps
              .map(([dx, dy]) => ({ x: p.x + dx, y: p.y + dy }))
              .filter(c => reachable.has(key(c)) && !filled.has(key(c))),
          );
        if (approaches.some(options => !options.length)) continue;
        const cx = x + (width - 1) / 2,
          cy = y + (height - 1) / 2;
        const facingEntry =
          (fx * (entry.x - cx) + fy * (entry.y - cy)) /
          Math.max(1, Math.hypot(entry.x - cx, entry.y - cy));
        const access = approaches.reduce((sum, cells) => sum + cells.length, 0);
        // Fit the side of the plot while preserving customer access. Give a
        // wider frontage more weight where its full span can actually fit.
        const score =
          3 * facingEntry -
          7 * aspect +
          access / 3 +
          (footprint.length - 9) * 0.55 -
          (Math.abs(cx - targetX) + Math.abs(cy - targetY)) / 3;
        if (best && best.score >= score) continue;
        const connected = before.flood([entry], { fixed: cells, avoid: before.movesOnEntry });
        if (approaches.every(options => options.some(c => connected.has(key(c)))))
          best = { facing, x, y, score };
      }
    }
  }
  return best;
}

export function furnishedStructureSites(text, bounds, view, entrance = [], observation) {
  if (
    !bounds ||
    view.step !== 0 ||
    !/\b(?:make|build|design|create|put|place|set up)\b/iu.test(text) ||
    /["“”]|\b(?:if|unless|without|instead|only|except|remove|replace|move|single[- ]tile|in stages|no canopy|no (?:roof|counter)|minimum|maximum)\b|\d+\s*[×x]\s*\d+/iu.test(
      text,
    )
  )
    return;
  const requests = [
    ...text.matchAll(
      /\b(?:put|add|place|build|design|create|set up|and|with)\s+(?:a|an|one)\s+((?:[\p{L}][\p{L}-]*\s+){0,3}(?:stall|booth|kiosk|stand))\s+(?:on|at|to|in)\s+(?:the\s+)?(west|east|north|south)(?:ern)?\b/giu,
    ),
  ];
  if (
    requests.length !== 2 ||
    directions[requests[0][2].toLowerCase()] !== requests[1][2].toLowerCase()
  )
    return;
  // Render only grounded, inspected plots. The general editor handles other briefs.
  const area = view.area;
  if (
    !area ||
    bounds.minX < area.minX ||
    bounds.maxX > area.maxX ||
    bounds.minY < area.minY ||
    bounds.maxY > area.maxY
  )
    return;
  const ground = surveyFrontage(bounds, view, entrance, observation);
  if (!ground.reachable.size) return;
  const sites = [];
  for (const request of requests) {
    const side = request[2].toLowerCase();
    const plans = Object.entries(frontages)
      .map(([layout, pattern]) => {
        const fit = fitFrontage(pattern, side, ground);
        return fit && { layout, ...fit };
      })
      .filter(Boolean);
    plans.sort((a, b) => b.score - a.score);
    if (!plans.length) return;
    const options = plans.map(({ score, ...plan }) => plan);
    sites.push({ side, subject: request[1], ...options[0], options });
  }
  return sites;
}

export function buildFurnishedStructures(args, sites, view, access) {
  const specs = args?.structures;
  if (
    !Array.isArray(specs) ||
    !specs.length ||
    specs.length > 8 ||
    (sites && specs.length !== sites.length)
  )
    throw invalid('Design one complete structure for each requested side.');
  const materials = [...cloth, ...Object.values(frames).flat(), ...lights, lightTile];
  const suggested = new Map(sites?.map(s => [s.side, s]) ?? []);
  if (sites && new Set(specs.map(spec => spec?.side)).size !== sites.length)
    throw invalid('Supply one distinct structure per requested side.');
  const occupied = new Set(),
    displays = [];
  const operations = specs.flatMap(spec => {
    const site = suggested.get(spec?.side);
    if (sites && !site) throw invalid('Choose the requested side for each structure.');
    const pattern = spec?.rows === undefined ? undefined : customPattern(spec.rows);
    if (pattern && spec.layout)
      throw invalid('Choose an available layout or sketch original rows.');
    let plan = spec?.layout && site ? site.options?.find(p => p.layout === spec.layout) : site;
    if (spec?.layout && (!Object.hasOwn(frontages, spec.layout) || (site && !plan)))
      throw invalid('Choose a frontage available on this side, or use the general editor.');
    if (pattern && site && spec.x === undefined && spec.y === undefined) {
      plan =
        access?.bounds &&
        fitFrontage(
          pattern,
          site.side,
          surveyFrontage(access.bounds, view, access.entrance, access.observation),
        );
      if (!plan)
        throw invalid(
          'This sketch does not fit this side with accessible stock. Revise its rows or use an available frontage.',
        );
    }
    const x = spec?.x ?? plan?.x,
      y = spec?.y ?? plan?.y;
    if (![x, y].every(Number.isSafeInteger))
      throw invalid('Supply integer top-left x,y, or a suggested site by side.');
    if (
      !spec ||
      !Object.hasOwn(forms, spec.form) ||
      (spec.form === 'striped_awning' &&
        (!contains(cloth, spec.canopy) ||
          !contains(cloth, spec.trim) ||
          canonical(spec.canopy) === canonical(spec.trim))) ||
      !Object.hasOwn(frames, spec.frame) ||
      (spec.light !== undefined &&
        !contains(lights, spec.light) &&
        !(spec.light === lightTile && view.palette?.some(item => item.emoji === lightTile)))
    )
      throw invalid(
        'Choose a listed form and frame. For warm lighting use 🏮, 🕯️ or 🪔. For striped_awning, choose different canopy and trim colors.',
      );
    const goods = spec.goods;
    if (
      !Array.isArray(goods) ||
      !goods.length ||
      goods.length > 3 ||
      goods.some(
        g =>
          typeof g !== 'string' ||
          g.length > 32 ||
          [...segmenter.segment(g)].length !== 1 ||
          !/\p{Extended_Pictographic}/u.test(g) ||
          contains(materials, g),
      )
    )
      throw invalid(
        'Choose one to three merchandise or exhibit glyphs distinct from that structure’s building materials.',
      );
    const [post, counter] = frames[spec.frame];
    const palette = {
      A: spec.canopy,
      C: spec.trim,
      P: post,
      K: counter,
      L:
        spec.light ??
        (view.instruction?.split(/[.!?;]/u).some(s => simpleLightClause.test(s.trim()))
          ? '🏮'
          : post),
      B: '🧺',
      U: '⛱️',
      W: '🛞',
      G: '🪴',
      V: '🌿',
      '.': '.',
    };
    const slots = [];
    const layout = spec.layout ?? plan?.layout;
    const facing = plan?.facing ?? 'south';
    const design = pattern
      ? planRows(pattern, spec.x === undefined && spec.y === undefined ? facing : 'south')
      : layout
        ? planRows(frontages[layout], facing)
        : forms[spec.form];
    const rows = design.map((row, dy) => {
      const roles = [...row];
      if (!pattern && !layout && spec.side === 'east') roles.reverse();
      return roles
        .map((role, dx) => {
          if (!/[012]/u.test(role)) return palette[fittings[spec.form][role] ?? role];
          const emoji = goods[Number(role) % goods.length];
          slots.push({ x: x + dx, y: y + dy, emoji });
          return emoji;
        })
        .join('');
    });
    const subject =
      site?.subject ??
      (typeof spec.subject === 'string' ? spec.subject.trim().slice(0, 100) : undefined);
    displays.push({ side: spec.side, subject, form: spec.form, x, y, goods: slots });
    const ops = sceneLayout(x, y, rows, view);
    for (const { items } of ops)
      for (const cell of items) {
        const key = [cell.x, cell.y].join(',');
        if (site && access?.bounds && !onSide(cell, site.side, access.bounds))
          throw invalid(
            'Keep the entire display on its requested side. Omit x,y to use a checked site.',
          );
        if (occupied.has(key))
          throw invalid('The two proposed structures overlap. Move their footprints apart.');
        occupied.add(key);
      }
    return ops;
  });
  if (access?.entrance?.length && access.bounds) {
    const { after } = projectLayout(
      { ...view, area: access.bounds },
      operations,
      access.observation,
    );
    const reachable = after.flood([access.entrance[0]], { avoid: after.movesOnEntry });
    if (
      displays.some(d =>
        d.goods.some(
          p => !steps.some(([dx, dy]) => reachable.has(key({ x: p.x + dx, y: p.y + dy }))),
        ),
      )
    )
      throw invalid(
        'Every display needs a customer standing space reachable from the entrance. Try another available frontage or use the general editor.',
      );
  }
  return { operations, displays };
}

// Keep explicitly requested opposing structures legible even if the agent
// chooses a custom footprint in the general editor. Shapes/materials may vary.
export function validateFurnishedStructures(sites, bounds, placed) {
  for (const { side, subject } of sites) {
    const cells = new Map(
      placed.filter(p => onSide(p, side, bounds)).map(p => [[p.x, p.y].join(','), p]),
    );
    let formed = false;
    for (const first of cells.values()) {
      const group = [],
        queue = [first];
      while (queue.length) {
        const p = queue.pop();
        if (!cells.delete([p.x, p.y].join(','))) continue;
        group.push(p);
        for (const [dx, dy] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ]) {
          const q = cells.get([p.x + dx, p.y + dy].join(','));
          if (q) queue.push(q);
        }
      }
      const structure = [
        ...cloth,
        ...Object.values(frames).flat(),
        '🪟',
        '🪑',
        '🚪',
        '🛖',
        '⛺',
        '🗄️',
        '🪧',
        '🛠️',
        '🧺',
        '🪚',
        '🎪',
      ];
      const frame = group.filter(p => contains(structure, p.emoji));
      if (
        frame.length >= 2 &&
        group.some(p => !contains([...structure, ...lights], p.emoji)) &&
        new Set(group.map(p => p.x)).size >= 2 &&
        new Set(group.map(p => p.y)).size >= 2
      ) {
        formed = true;
        break;
      }
    }
    if (!formed)
      throw invalid(
        'The ' +
          side +
          ' ' +
          subject +
          ' needs a contiguous built structure with a visible frame or counter and its own displayed contents, not isolated symbols. Use place_furnished_structures, or design a custom complete footprint.',
      );
  }
}
