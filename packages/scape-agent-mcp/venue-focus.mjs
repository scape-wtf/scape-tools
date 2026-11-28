import { sceneEmojiName } from './verified-skills.mjs';

const place =
  /\b(?:place|spot|space|area|corner|nook|somewhere|venue|perch|hide|shelter|porch|balcony|deck|platform|lookout|observatory|room|lounge|station|studio|booth|garden|patio|terrace|amphitheat(?:er|re))\b/iu;
const depiction =
  /\b(?:drawing|picture|painting|poster|portrait|mural|illustration|diagram|mosaic|pattern|pixel[ -]art)\b/iu;
const seat = /^(?:🪑|🛋|💺)$/u;
const decorativeBasics = /^(?:🚪|🪑|💺|🛋|🧱|🪧|🏷|🛗|⬛|⬜|[🟥-🟫])$/u;
const opaque = /^(?:🧱|🚪)$/u;
const norm = s => s.replace(/[\uFE0E\uFE0F]/gu, '');
const distance = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);

// Limit this obligation to creation of an actual place for a named activity.
// An owner asking for literal furniture, a depiction or a revision keeps that scope.
export function focalBrief(instruction = '') {
  const action = instruction.match(
    /\b(?:make|create|build|set up|arrange|design|construct|give)\b\s+([^.!?]+)/iu,
  )?.[1];
  if (!action || depiction.test(action)) return;
  const target = action.match(
    /\b(?:(?:to|can|could)\s+(watch|view|observe|listen to)|for\s+(watching|viewing|observing|listening to))\s+(.+)/iu,
  );
  if (!target) return;
  const prefix = action.slice(0, target.index);
  if (
    !place.test(prefix) ||
    /\b(?:chair|sofa|bench|stool|door|window|picture)\b.{0,22}\b(?:in|at|by|for|beside|inside)\b/iu.test(
      prefix,
    )
  )
    return;
  const subject = target[3].split(/[,;]|\s+and\s+(?:keep|leave|add|make)\b/iu)[0].trim();
  if (!subject) return;
  return { sense: /^listen/iu.test(target[1] ?? target[2]) ? 'listening' : 'viewing', subject };
}

function visible(snapshot, from, to) {
  const steps = Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y));
  for (let i = 1; i < steps; i++) {
    const x = Math.round(from.x + ((to.x - from.x) * i) / steps);
    const y = Math.round(from.y + ((to.y - from.y) * i) / steps);
    if (snapshot.atAll(x, y).some(p => opaque.test(norm(p.emoji)))) return false;
  }
  return true;
}

export function reviewFocalActivity(brief, projection, stances) {
  const features = [],
    fromStance = stances.map(() => []);
  const seats = projection.changed.filter(c => c.after && seat.test(norm(c.after.emoji)));
  for (const item of projection.after.items) {
    const glyph = norm(item.emoji);
    const name = item.label || sceneEmojiName(item.emoji) || item.emoji;
    if (decorativeBasics.test(glyph) && !brief.subject.toLowerCase().includes(name.toLowerCase()))
      continue;
    const id = features.length;
    let used = false;
    stances.forEach((s, i) => {
      if (seats.length && !seats.some(p => distance(s, p) === 1)) return;
      if (
        distance(s, item) > 5 ||
        (brief.sense === 'viewing' && !visible(projection.after, s, item))
      )
        return;
      fromStance[i].push(id);
      used = true;
    });
    if (used) features.push({ id, x: item.x, y: item.y, emoji: item.emoji, name });
  }
  return { ...brief, features, fromStance };
}

export const focalGuidance =
  'For a requested viewing or listening venue, identify one actual feature which depicts the named subject, affords a view of it, or provides its sound from a reachable participant position. Use the feature data to judge relevance. Do not infer a subject or audio playback from a sign, title or unrelated decoration. For sound distinguish an installed source from an ordinary visual representation; never promise real sound from an ordinary sprite. Return the feature index and an associated visitor role stance listing it among its focalFeatures. Reject a generic furnished place that lacks this evidence.';

export const focalProofSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    feature: { type: 'integer', description: 'Id from focalActivity.features.' },
    stance: {
      type: 'integer',
      description: 'Visitor role stance whose focalFeatures includes that id.',
    },
  },
  required: ['feature', 'stance'],
};
