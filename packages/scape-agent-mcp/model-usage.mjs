// Provider-reported values only. Missing usage is not zero and is not evidence of free work.
// OpenRouter: https://openrouter.ai/docs/cookbook/administration/usage-accounting
// USD basis: https://openrouter.ai/docs/faq#credit-and-billing-systems
// Responses: https://developers.openai.com/api/reference/resources/responses/methods/create
// xAI Responses: https://docs.x.ai/developers/advanced-api-usage/prompt-caching/usage-and-pricing
// Anthropic: https://platform.claude.com/docs/en/build-with-claude/prompt-caching
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const tokenFields = [
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'cachedInputTokens',
  'cacheCreationInputTokens',
  'reasoningTokens',
];
export function sanitizeModelUsage(value) {
  if (!record(value)) return;
  const result = {};
  for (const field of tokenFields)
    if (Number.isSafeInteger(value[field]) && value[field] >= 0) result[field] = value[field];
  if (typeof value.costUsd === 'number' && Number.isFinite(value.costUsd) && value.costUsd >= 0)
    result.costUsd = value.costUsd;
  if (!Object.keys(result).length) return;
  if (['total', 'uncached'].includes(value.inputTokenScope))
    result.inputTokenScope = value.inputTokenScope;
  return result;
}
export function readModelUsage(providerType, payload) {
  const usage = payload?.usage;
  if (!record(usage)) return;
  return sanitizeModelUsage(
    providerType === 'anthropic'
      ? {
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
          cachedInputTokens: usage.cache_read_input_tokens,
          cacheCreationInputTokens: usage.cache_creation_input_tokens,
          inputTokenScope: 'uncached',
        }
      : ['openai', 'xai'].includes(providerType)
        ? {
            inputTokens: usage.input_tokens,
            outputTokens: usage.output_tokens,
            totalTokens: usage.total_tokens,
            cachedInputTokens: usage.input_tokens_details?.cached_tokens,
            cacheCreationInputTokens: usage.input_tokens_details?.cache_write_tokens,
            reasoningTokens: usage.output_tokens_details?.reasoning_tokens,
            inputTokenScope: 'total',
          }
        : {
            inputTokens: usage.prompt_tokens,
            outputTokens: usage.completion_tokens,
            totalTokens: usage.total_tokens,
            cachedInputTokens: usage.prompt_tokens_details?.cached_tokens,
            cacheCreationInputTokens: usage.prompt_tokens_details?.cache_write_tokens,
            reasoningTokens: usage.completion_tokens_details?.reasoning_tokens,
            ...(providerType === 'openrouter' ? { costUsd: usage.cost } : {}),
            inputTokenScope: 'total',
          },
  );
}

// Decisions use their own wire format and their own request counter.
// https://openrouter.ai/blog/insights/what-is-jev/
export function readDecisionUsage(providerType, payload) {
  if (providerType === 'openai-compatible') return readModelUsage(providerType, payload);
  if (providerType !== 'openrouter' || !record(payload?.usage)) return;
  return sanitizeModelUsage({
    inputTokens: payload.usage.input_tokens,
    outputTokens: payload.usage.output_tokens,
    totalTokens: payload.usage.total_tokens,
    costUsd: payload.usage.cost,
    inputTokenScope: 'total',
  });
}

const requestEvents = new Set([
  'conversation_request',
  'world_work_plan',
  'world_work_review',
  'world_work_design_review',
]);
// A request can emit completion and a later validation failure under one ID.
// Failed requests can still report charged usage. Decision adapters are measured separately.
export function summarizeModelRequests(events) {
  return summarizeRequests(events, requestEvents, 'conversation_planning_review');
}
export function summarizeDecisionRequests(events) {
  return summarizeRequests(events, new Set(['decision_request']), 'decision');
}
export function combinedProviderCost(modelRequests, decisionRequests) {
  const streams = [modelRequests, decisionRequests];
  const observed = streams.filter(stream => stream.byModel.length > 0);
  const known = observed.filter(stream => stream.costUsdKnownSubtotal !== null);
  const subtotal = known.length
    ? known.reduce((sum, stream) => sum + stream.costUsdKnownSubtotal, 0)
    : null;
  const costUsdKnownSubtotal = Number.isFinite(subtotal) ? subtotal : null;
  const costCoverageComplete =
    observed.length > 0 &&
    observed.every(stream => stream.costCoverageComplete) &&
    costUsdKnownSubtotal !== null;
  return {
    scope: 'conversation_planning_review_and_decision',
    costUsdKnownSubtotal,
    costCoverageComplete,
    costUsd: costCoverageComplete ? costUsdKnownSubtotal : null,
  };
}
function summarizeRequests(events, includedEvents, scope) {
  const requests = new Map();
  for (const [index, event] of events.entries()) {
    if (
      !includedEvents.has(event.event) ||
      !['start', 'complete', 'failed', 'cancelled'].includes(event.phase)
    )
      continue;
    const identified = Number.isSafeInteger(event.request) && event.request > 0;
    const key = identified ? `request:${event.request}` : `unidentified:${index}`;
    const identity = {
      provider: event.provider ?? null,
      modelRole: event.modelRole ?? null,
      model: event.model ?? null,
    };
    let request = requests.get(key);
    if (!request) {
      request = { identity, identified, started: false, finished: false };
      requests.set(key, request);
    }
    if (JSON.stringify(request.identity) !== JSON.stringify(identity))
      request.identityConflict = true;
    if (event.phase === 'start') {
      request.started = true;
      continue;
    }
    request.finished = true;
    // A post-response validation failure can follow the provider completion event.
    // Preserve one provider duration and one usage record for the shared request ID.
    if (
      request.durationMs === undefined &&
      typeof event.durationMs === 'number' &&
      Number.isFinite(event.durationMs) &&
      event.durationMs >= 0
    )
      request.durationMs = event.durationMs;
    const usage = sanitizeModelUsage(event.usage);
    if (usage) {
      request.usage ??= {};
      for (const [field, value] of Object.entries(usage)) {
        if (request.usage[field] !== undefined && request.usage[field] !== value)
          request.identityConflict = true;
        else request.usage[field] = value;
      }
    }
  }
  const groups = new Map();
  for (const request of requests.values()) {
    const key = JSON.stringify(request.identity);
    if (!groups.has(key))
      groups.set(key, {
        ...request.identity,
        requestsStarted: 0,
        requestsFinished: 0,
        unidentifiedRequests: 0,
        conflictingRequests: 0,
        overflow: [],
        usageReportedCalls: 0,
        costReportedCalls: 0,
        costUsdKnownSubtotal: null,
        durationReportedCalls: 0,
        durationMsKnownSubtotal: null,
        tokens: {},
        inputTokenScopes: new Set(),
      });
    const group = groups.get(key);
    group.requestsStarted += Number(request.started);
    group.requestsFinished += Number(request.finished);
    group.unidentifiedRequests += Number(!request.identified);
    group.conflictingRequests += Number(!!request.identityConflict);
    const add = (field, value) => {
      if (group.overflow.includes(field)) return;
      const sum = (group[field] ?? 0) + value;
      if (Number.isFinite(sum)) group[field] = sum;
      else {
        group[field] = null;
        group.overflow.push(field);
      }
    };
    if (request.durationMs !== undefined) {
      group.durationReportedCalls++;
      add('durationMsKnownSubtotal', request.durationMs);
    }
    const usage = request.usage;
    if (!usage) continue;
    group.usageReportedCalls++;
    if (usage.inputTokenScope) group.inputTokenScopes.add(usage.inputTokenScope);
    if (usage.costUsd !== undefined) {
      group.costReportedCalls++;
      add('costUsdKnownSubtotal', usage.costUsd);
    }
    for (const field of tokenFields)
      if (usage[field] !== undefined) {
        group.tokens[field] ??= { knownSubtotal: 0, reportedCalls: 0 };
        const counter = group.tokens[field];
        if (counter.knownSubtotal !== null) {
          const sum = counter.knownSubtotal + usage[field];
          if (Number.isSafeInteger(sum)) counter.knownSubtotal = sum;
          else {
            counter.knownSubtotal = null;
            group.overflow.push(field);
          }
        }
        counter.reportedCalls++;
      }
  }
  const rows = [...groups.values()].map(group => ({
    ...group,
    inputTokenScopes: [...group.inputTokenScopes],
    costCoverageComplete:
      !group.overflow.length &&
      !group.unidentifiedRequests &&
      !group.conflictingRequests &&
      group.requestsStarted > 0 &&
      group.requestsStarted === group.requestsFinished &&
      group.requestsFinished === group.costReportedCalls,
  }));
  const costKnown = rows.filter(group => group.costUsdKnownSubtotal !== null);
  let costCoverageComplete = rows.length > 0 && rows.every(group => group.costCoverageComplete);
  let costUsdKnownSubtotal = costKnown.length
    ? costKnown.reduce((sum, group) => sum + group.costUsdKnownSubtotal, 0)
    : null;
  if (costUsdKnownSubtotal !== null && !Number.isFinite(costUsdKnownSubtotal)) {
    costUsdKnownSubtotal = null;
    costCoverageComplete = false;
  }
  return {
    scope,
    excludesDecisionUsage: scope !== 'decision',
    byModel: rows,
    requestsStarted: rows.reduce((sum, group) => sum + group.requestsStarted, 0),
    requestsFinished: rows.reduce((sum, group) => sum + group.requestsFinished, 0),
    costReportedCalls: rows.reduce((sum, group) => sum + group.costReportedCalls, 0),
    costCoverageComplete,
    costUsdKnownSubtotal,
    costUsd: costCoverageComplete ? costUsdKnownSubtotal : null,
  };
}
