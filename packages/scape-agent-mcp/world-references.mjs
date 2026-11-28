/** Image references belong to one owner job. Only provider thumbnail hosts receive image requests. */
const colors = {
  R: ['🟥', 220, 52, 55],
  O: ['🟧', 247, 145, 41],
  Y: ['🟨', 252, 212, 63],
  G: ['🟩', 83, 160, 69],
  B: ['🟦', 57, 128, 201],
  P: ['🟪', 147, 92, 171],
  T: ['🟫', 148, 99, 70],
  K: ['⬛️', 38, 38, 38],
  W: ['⬜️', 237, 237, 237],
};
const legend = Object.fromEntries(Object.entries(colors).map(([key, [emoji]]) => [key, emoji]));
const colorNames = {
  R: 'red',
  O: 'orange',
  Y: 'yellow',
  G: 'green',
  B: 'blue',
  P: 'purple',
  T: 'brown',
  K: 'black',
  W: 'white',
};
const wikiHosts = ['thumb.wikimedia.org', 'upload.wikimedia.org'];
const invalid = message => Object.assign(new Error(message), { code: 'reference_error' });

function httpsURL(value, hosts) {
  if (typeof value !== 'string' || value.length > 4096) return;
  try {
    const url = new URL(value);
    if (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      (!hosts || hosts.includes(url.hostname))
    )
      return url.href;
  } catch {}
}

async function readBytes(fetchImpl, url, headers, limit, signal) {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
  const response = await fetchImpl(url, { headers, signal: timeout, redirect: 'error' });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw invalid('Reference service returned an unavailable or oversized result.');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > limit) throw invalid('Reference exceeds the download limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

async function candidates(query, provider, key, fetchImpl, signal) {
  const brave = provider === 'web';
  const url = new URL(
    brave
      ? 'https://api.search.brave.com/res/v1/images/search'
      : 'https://commons.wikimedia.org/w/api.php',
  );
  url.search = new URLSearchParams(
    brave
      ? { q: query, count: '5', safesearch: 'strict' }
      : {
          action: 'query',
          generator: 'search',
          gsrnamespace: '6',
          gsrsearch: query,
          gsrlimit: '5',
          prop: 'imageinfo',
          iiprop: 'url|mime',
          iiurlwidth: '320',
          formatversion: '2',
          format: 'json',
        },
  ).toString();
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'ScapeWorldAgent/1.0 (https://scape.wtf)',
  };
  if (brave) headers['X-Subscription-Token'] = key;
  const result = JSON.parse((await readBytes(fetchImpl, url, headers, 256000, signal)).toString());
  if (result.error) throw invalid('Reference search is unavailable.');
  const hits = brave
    ? (result.results ?? []).map(r => ({
        title: r.title,
        source: httpsURL(r.url),
        image: httpsURL(r.thumbnail?.src, ['imgs.search.brave.com']),
      }))
    : (result.query?.pages ?? [])
        .sort((a, b) => a.index - b.index)
        .map(r => {
          const info = r.imageinfo?.[0];
          return {
            title: r.title?.replace(/^File:/, ''),
            source: httpsURL(info?.descriptionshorturl ?? info?.descriptionurl, [
              'commons.wikimedia.org',
            ]),
            image:
              (!info?.mime || info.mime.startsWith('image/')) &&
              httpsURL(info?.thumburl ?? info?.url, wikiHosts),
          };
        });
  return hits
    .filter(r => typeof r.title === 'string' && r.source && r.image)
    .slice(0, 5)
    .map(r => ({ ...r, title: r.title.slice(0, 160) }));
}

async function colorGrid(bytes, size) {
  // Restrict the decoder to raster signatures before handing it external bytes.
  const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const webp =
    bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!jpeg && !png && !webp) throw invalid('Choose a result with a PNG, JPEG or WebP preview.');
  const { default: sharp } = await import('sharp');
  const { data, info } = await sharp(bytes, { limitInputPixels: 4000000 })
    .autoOrient()
    .resize(size, size, { fit: 'inside' })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const rows = [];
  for (let y = 0; y < info.height; y++) {
    let row = '';
    for (let x = 0; x < info.width; x++) {
      const [r, g, b, a] = data.subarray(4 * (y * info.width + x), 4 * (y * info.width + x) + 4);
      let symbol = '.',
        best = Infinity;
      if (a >= 128) {
        for (const [k, [, red, green, blue]] of Object.entries(colors)) {
          const distance = (r - red) ** 2 + (g - green) ** 2 + (b - blue) ** 2;
          if (distance < best) {
            best = distance;
            symbol = k;
          }
        }
      }
      row += symbol;
    }
    rows.push(row);
  }
  return { width: info.width, height: info.height, rows, transparent: '.' };
}

export function worldReferences({
  fetchImpl = fetch,
  braveKey = process.env.BRAVE_SEARCH_API_KEY,
  signal,
}) {
  let hits = [],
    selected,
    searched = false;
  return {
    get evidence() {
      return searched
        ? { results: hits.map(({ title, source }, i) => ({ id: i + 1, title, source })), selected }
        : undefined;
    },
    async search(query, provider = braveKey ? 'web' : 'commons') {
      searched = true;
      hits = [];
      selected = undefined;
      if (typeof query !== 'string' || !query.trim() || query.length > 120)
        throw invalid('Use a short visual subject for the search.');
      if (provider !== 'commons' && !(provider === 'web' && braveKey))
        throw invalid(
          'Use commons search. Broader web image search requires BRAVE_SEARCH_API_KEY on the runner.',
        );
      try {
        hits = await candidates(query.trim(), provider, braveKey, fetchImpl, signal);
      } catch {
        signal.throwIfAborted();
        throw invalid('Image search failed. Try another subject or commons search.');
      }
      if (!hits.length)
        throw invalid('No usable image results. Refine the subject or ask the owner.');
    },
    async inspect(id, size = 16, purpose = 'design') {
      selected = undefined;
      if (!Number.isInteger(id) || !hits[id - 1])
        throw invalid('Select an ID from the latest image search.');
      if (!Number.isInteger(size) || size < 1 || size > 21)
        throw invalid('Choose a reference size from 1 to 21 cells on its longest side.');
      if (!['design', 'mosaic'].includes(purpose))
        throw invalid('Choose design for inspiration or mosaic for a colored tile reproduction.');
      const { title, source, image } = hits[id - 1];
      try {
        const bytes = await readBytes(
          fetchImpl,
          image,
          { 'User-Agent': 'ScapeWorldAgent/1.0 (https://scape.wtf)' },
          2000000,
          signal,
        );
        selected = {
          id,
          title,
          source,
          purpose,
          ...(await colorGrid(bytes, size)),
          legend: purpose === 'mosaic' ? legend : colorNames,
        };
      } catch (error) {
        signal.throwIfAborted();
        if (error.code === 'reference_error') throw error;
        throw invalid('Could not read this image preview. Select a different result.');
      }
    },
    placements(x, y, view) {
      if (!selected) throw invalid('Inspect a search result before placing its mosaic.');
      const rows = selected.rows.map(row => [...row].map(symbol => legend[symbol] ?? '.'));
      return layoutPlacements(x, y, rows, view);
    },
  };
}

function layoutPlacements(x, y, rows, view) {
  if (![x, y].every(Number.isSafeInteger))
    throw invalid('Choose integer coordinates for the top-left cell.');
  const height = rows.length,
    width = rows[0].length;
  const { area, items } = view;
  if (
    !area ||
    x < area.minX ||
    y < area.minY ||
    x + width - 1 > area.maxX ||
    y + height - 1 > area.maxY
  )
    throw Object.assign(invalid('The design must fit within the inspected world bounds.'), {
      center: { x: x + Math.floor(width / 2), y: y + Math.floor(height / 2) },
    });
  const occupied = new Set(items.map(i => i.x + ',' + i.y));
  const operations = [];
  let batch = [];
  for (const [dy, row] of rows.entries())
    for (const [dx, symbol] of row.entries()) {
      if (symbol === '.') continue;
      if (occupied.has(x + dx + ',' + (y + dy)))
        throw invalid(
          'The design overlaps existing scenery. Choose a clear area within the requested location.',
        );
      batch.push({ x: x + dx, y: y + dy, emoji: symbol });
      if (batch.length === 128) {
        operations.push({ op: 'place', items: batch });
        batch = [];
      }
    }
  if (batch.length) operations.push({ op: 'place', items: batch });
  if (!operations.length) throw invalid('The layout has no visible cells.');
  return operations;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export function sceneLayout(x, y, lines, view) {
  if (
    !Array.isArray(lines) ||
    !lines.length ||
    lines.length > 21 ||
    lines.some(row => typeof row !== 'string' || row.length > 336)
  )
    throw invalid('Use 1 to 21 short emoji rows.');
  const rows = lines.map(row => Array.from(graphemes.segment(row), cell => cell.segment));
  if (!rows[0].length || rows[0].length > 21 || rows.some(row => row.length !== rows[0].length))
    throw invalid('Use rectangular rows up to 21 cells wide. A period leaves a cell empty.');
  return layoutPlacements(x, y, rows, view);
}

// Validate only explicit stripe materials in a newly generated design. A stripe
// may be horizontal, vertical, or diagonal unless its direction is specified.
export function validateDesignStripe(instruction, placed) {
  // Conditional and negative instructions can explicitly exclude a stripe.
  // Keep their branch selection with the planner.
  if (
    /\b(?:if|unless|not|never|without|avoid|omit|except|optional|instead of)\b|n[’']t\b/iu.test(
      instruction,
    )
  )
    return;
  const requests = instruction.matchAll(
    /(?:\bwith\s+|,\s*|\band\s+)(?:a|one)\s+(\S+)\s+(?:(vertical|horizontal|diagonal)\s+)?stripe\b/giu,
  );
  for (const [, material, orientation] of requests) {
    if (
      !/\p{Extended_Pictographic}/u.test(material) ||
      [...graphemes.segment(material)].length !== 1
    )
      continue;
    const cells = placed.filter(item => item.emoji === material);
    const positions = new Set(cells.map(item => [item.x, item.y].join(',')));
    const directions = {
      vertical: [[0, 1]],
      horizontal: [[1, 0]],
      diagonal: [
        [1, 1],
        [1, -1],
      ],
    };
    const offsets = directions[orientation?.toLowerCase()] ?? Object.values(directions).flat();
    if (
      !cells.some(({ x, y }) =>
        offsets.some(([dx, dy]) => positions.has([x + dx, y + dy].join(','))),
      )
    )
      throw invalid(
        'The requested ' +
          material +
          ' ' +
          (orientation ? orientation + ' ' : '') +
          'stripe needs adjacent cells. Revise the layout before saving.',
      );
  }
}

/** An exact size describes the occupied design. A bounding plot can include empty margins. */
export function validateDesignExtent(instruction, placed) {
  const size =
    /(?:^|[.!?]\s*)(?:please\s+)?(?:build|make|create|draw|resize|shrink|enlarge)\b([^.!?]*?)\b(\d+)(?:\s+tiles?)? wide(?:\s+and|,)\s+(\d+)(?:\s+tiles?)? (?:high|tall)\b/iu.exec(
      instruction,
    );
  if (
    !size ||
    /\b(?:inside|within|area|plot|up to|at most|no more than|maximum|about|around|roughly)\b/iu.test(
      size[1],
    )
  )
    return;
  const width = Number(size[2]),
    height = Number(size[3]);
  const xs = placed.map(cell => cell.x),
    ys = placed.map(cell => cell.y);
  if (
    Math.max(...xs) - Math.min(...xs) + 1 !== width ||
    Math.max(...ys) - Math.min(...ys) + 1 !== height
  )
    throw invalid(
      'The design itself must be ' +
        width +
        ' by ' +
        height +
        ' occupied cells from edge to edge. Empty outside rows or columns do not count. Preserve the requested openings inside the design.',
    );
}
