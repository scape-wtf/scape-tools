import { directedRequest, nativeRequestClauses } from './social-decisions.mjs';
import { TaskPlanError } from './task-plans.mjs';

const verdicts = ['complete', 'missing_steps', 'wrong_order', 'wrong_target', 'unsupported_steps'];
const kinds = ['action', 'constraint', 'context', 'unsupported'];
const exactKeys = (value, keys) =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));

// Review segmentation is deliberately separate from literal native authority.
// Lists, conditions and reported language must not acquire executable meaning.
function reviewClauses(request, agentName) {
  const text = directedRequest(request, agentName).text;
  const opaque =
    /["“”`]|(?:^|\s)'[^'\n]+'(?:$|[\s.,;!?])|\b(?:if|unless|until|when|whenever|otherwise|provided|assuming|suppose|imagine|pretend|said|says|told|asked|wrote|not|never|don['’]t|cannot|can['’]t)\b|\b(?:as long as|in case|before that|either order|any order)|(?:^|[.;]\s*)once\b|\bonce\s+(?!(?:and|then|afterwards?|more|again)\b)\p{L}+/iu;
  const communication =
    /(?:^|[.!?;]\s*)(?:why|how|what|where|who|whose|which|say|tell|ask|repeat|read|translate|describe|discuss|explain|quote|no|i|we|he|she|they|it|you)\b/iu;
  if (opaque.test(text) || communication.test(text))
    return [{ text: request, orderedAfter: false, groupStart: true }];

  const result = [];
  let start = 0;
  let orderedAfter = false;
  const append = raw => {
    const clean = raw.replace(/^[,\s]+|[,\s]+$/gu, '');
    if (!clean) return;
    // Preserve legacy simple conjunction accounting when it is unambiguous to
    // the conservative parser; comma/noun lists remain one semantic clause.
    const parts = nativeRequestClauses(clean, agentName);
    for (const [index, part] of (parts.length ? parts : [clean]).entries())
      result.push({
        text: part,
        orderedAfter: index === 0 && orderedAfter,
        groupStart: index === 0,
      });
  };
  const boundary = /[.!?](?=\s|$)|;|\b(?:and\s+)?(?:then|afterwards?|after that)\b/giu;
  for (const match of text.matchAll(boundary)) {
    // Coordinates and parenthesized context retain their own punctuation.
    const prefix = text.slice(0, match.index);
    if ((prefix.match(/\(/g)?.length ?? 0) !== (prefix.match(/\)/g)?.length ?? 0)) continue;
    append(text.slice(start, match.index));
    orderedAfter = /[a-z]/iu.test(match[0]);
    start = match.index + match[0].length;
  }
  append(text.slice(start));
  return result.length ? result : [{ text: request, orderedAfter: false, groupStart: true }];
}

// Compound controls/melodies may legitimately cover several ordered effects.
// Only executor contracts with a single atomic effect have a local capacity.
function atomicCapacity(step) {
  return ['express', 'wait', 'visit'].includes(step.action) ? (step.repeat ?? 1) : Infinity;
}

/** Private review accounting, not a substitute for executable authority checks. */
export function nativeTaskReview(request, agentName, steps) {
  const parts = reviewClauses(request, agentName);
  const clauses = parts.map(({ text }, index) => ({ id: `r${index}`, text }));
  if (clauses.length > 64)
    throw new TaskPlanError(
      'The request has too many clauses to review safely. No task has been queued.',
    );
  const ids = clauses.map(clause => clause.id);
  const tool = {
    name: 'agent_review_task',
    description:
      'Check the entire current request and account for every source clause and proposed action.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['verdict', 'coverage'],
      properties: {
        verdict: { type: 'string', enum: verdicts },
        coverage: {
          type: 'array',
          maxItems: clauses.length,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['clause', 'kind', 'steps'],
            properties: {
              clause: { type: 'string', enum: ids },
              kind: { type: 'string', enum: kinds },
              steps: {
                type: 'array',
                maxItems: steps.length,
                uniqueItems: true,
                items: { type: 'integer', minimum: 1, maximum: steps.length },
              },
            },
          },
        },
      },
    },
  };
  return {
    clauses,
    tool,
    verdict(value) {
      if (
        !exactKeys(value, ['verdict', 'coverage']) ||
        !verdicts.includes(value.verdict) ||
        !Array.isArray(value.coverage) ||
        value.coverage.length > clauses.length
      )
        return undefined;
      const seen = new Set();
      const actions = new Set();
      for (const row of value.coverage) {
        if (
          !exactKeys(row, ['clause', 'kind', 'steps']) ||
          !ids.includes(row.clause) ||
          seen.has(row.clause) ||
          !kinds.includes(row.kind) ||
          !Array.isArray(row.steps) ||
          row.steps.length > steps.length ||
          new Set(row.steps).size !== row.steps.length ||
          row.steps.some(step => !Number.isInteger(step) || step < 1 || step > steps.length)
        )
          return undefined;
        seen.add(row.clause);
        if (row.kind === 'action') {
          if (!row.steps.length) return undefined;
          for (const step of row.steps) actions.add(step);
        }
        if (row.kind === 'unsupported' && row.steps.length) return undefined;
      }
      if (value.verdict !== 'complete') return value.verdict;
      if (seen.size !== clauses.length) return 'missing_steps';
      if (value.coverage.some(row => row.kind === 'unsupported')) return 'unsupported_steps';
      if (actions.size !== steps.length) return 'unsupported_steps';
      const byClause = new Map(value.coverage.map(row => [row.clause, row]));
      const groups = [];
      for (const [index, part] of parts.entries()) {
        if (part.groupStart) groups.push({ orderedAfter: part.orderedAfter, steps: new Set() });
        const row = byClause.get(ids[index]);
        if (row.kind === 'action') for (const step of row.steps) groups.at(-1).steps.add(step);
      }
      let previousMax = 0;
      let shared = new Map();
      for (const group of groups) {
        if (!group.orderedAfter) {
          previousMax = 0;
          shared = new Map();
        }
        if (!group.steps.size) continue;
        if (previousMax > Math.min(...group.steps)) return 'wrong_order';
        for (const number of group.steps) {
          const uses = (shared.get(number) ?? 0) + 1;
          shared.set(number, uses);
          if (uses > atomicCapacity(steps[number - 1])) return 'missing_steps';
        }
        previousMax = Math.max(previousMax, ...group.steps);
      }
      return 'complete';
    },
  };
}

export const nativeTaskReviewInstructions =
  'For every sourceClauses ID return exactly one coverage entry. An action clause must reference the actual proposed step numbers that perform all of it, including its count and order; do not mark an omitted action as context or a constraint. Constraints/context may apply globally with no step references. Mark unachievable clauses unsupported and reject the plan. Every proposed step must be justified by an action clause, including any necessary approach. A compound or melody step may cover multiple clauses. A complete verdict requires all clauses and all proposed actions accounted for. Coverage describes proposed effects, never proof of completion.';
