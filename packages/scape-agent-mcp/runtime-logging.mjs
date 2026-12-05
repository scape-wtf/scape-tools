import { sanitizeModelUsage } from './model-usage.mjs';
// Diagnostics are metadata, never serialized request/response objects or arbitrary errors.
const events = new Set([
  'runtime',
  'world_work',
  'world_work_plan',
  'world_work_review',
  'world_work_design_review',
  'conversation_request',
  'decision_request',
  'decision_skip',
  'reply_latency',
  'reply_review',
  'task_review',
  'reply_adjudication',
  'reply_correction',
  'reply_fallback',
  'tool_call',
  'turn',
  'social_decision',
  'request_scope',
  'task_defer',
]);
const labels = {
  phase: ['start', 'complete', 'failed', 'cancelled', 'stopped'],
  purpose: [
    'build',
    'design_review',
    'participant_follow_up',
    'conversation',
    'social_routing',
    'task_planning',
    'task_review',
    'suggestions',
    'current_activity',
    'reply_review',
    'reply_correction',
    'social',
    'decision',
    'scenery_intent',
    'scenery_condition',
    'handbook',
  ],
  source: ['decision', 'conversation'],
  actionScope: ['single', 'sequence', 'conversation'],
  routing: ['capabilities'],
  sceneryIntent: ['edit', 'other'],
  modelRole: ['conversation', 'planning', 'review', 'decision'],
  provider: [
    'openai',
    'openrouter',
    'anthropic',
    'xai',
    'gemini',
    'ollama',
    'lmstudio',
    'openai-compatible',
    'typesafe',
    'cloudflare',
    'system-one',
    'custom',
  ],
  outcome: [
    'accepted',
    'rejected',
    'unavailable',
    'invalid',
    'fallback',
    'success',
    'failed',
    'skipped',
    'deferred',
  ],
  verdict: [
    'complete',
    'valid_progress',
    'missing_edits',
    'missing_continuation',
    'constraint_violation',
    'unsupported_addition',
    'insufficient_evidence',
  ],
  reason: [
    'outcome_receipt_changed',
    'outcome_identity_changed',
    'outcome_request_changed',
    'outcome_session_changed',
    'outcome_floor_changed',
    'outcome_review_scene_changed',
    'reply_already_published',
    'context_limit',
    'unsupported_claims',
    'irrelevant',
    'low_confidence',
    'invalid_review',
    'invalid_correction',
    'invalid_bubble',
    'missing_speech',
    'clarification_required',
    'player_paused',
    'movement_paused',
    'task_pending',
    'task_plan_mismatch',
    'complete',
    'native_complete',
    'missing_steps',
    'wrong_order',
    'wrong_target',
    'unsupported_steps',
    'routing_timeout',
    'invalid_routing',
    'task_planning_required',
    'invalid_target',
    'invalid_edit',
    'protected_object',
    'stale_scene',
    'reference_error',
    'speech_reading',
    'action_failed',
    'review_unavailable',
    'cooldown',
    'pending_request',
    'rejected_input',
    'suspended',
    'budget_exhausted',
    'cancelled',
    'unsupported',
    'clarification',
    'failed_prerequisite',
    'uninspected_target',
    'undiscovered_mechanics',
    'provider_http_error',
    'request_timeout',
    'turn_timeout',
    'connection_reset',
    'connection_refused',
    'dns_failure',
    'network_unreachable',
    'socket_closed',
    'tls_failure',
    'network_error',
    'unreadable_response',
    'response_too_large',
    'invalid_json',
    'invalid_answers',
    'response_incomplete',
    'invalid_response',
    'output_limit',
    'provider_error',
  ],
  recovery: ['retry', 'skip', 'suspend'],
  grounding: ['supported', 'unsupported'],
  relevance: ['relevant', 'irrelevant'],
  action: [
    'ignore',
    'reply',
    'approach',
    'follow',
    'wait',
    'quiet',
    'give_space',
    'resume',
    'clarify',
    'conditional',
    'recall',
    'edit',
    'visit',
    'interact',
    'gizmo',
    'express',
    'perform',
  ],
  activity: ['greet', 'explore', 'stay'],
  tool: ['speech', 'behavior', 'movement', 'leave', 'other'],
  toolName: [
    'scape_speak',
    'scape_observe',
    'scape_move_to',
    'scape_step',
    'scape_stop',
    'scape_leave',
    'scape_interact',
    'scape_inspect_gizmo',
    'scape_use_gizmo',
    'scape_expression',
    'scape_avatar_files',
    'scape_world_status',
    'scape_set_avatar',
    'scape_follow',
    'scape_approach',
    'scape_guide',
    'scape_avatar_catalog',
    'agent_behavior',
    'agent_task',
    'search_images',
    'inspect_image',
    'inspect_area',
    'find_objects',
    'arrange_gathering',
    'expand_gathering',
    'repeat_station',
    'furnish_draft',
    'amend_design',
    'design_motion_route',
    'place_furnished_structures',
    'use_general_editor',
    'place_layout',
    'place_image',
    'place_gizmos',
    'finish',
    'blocked',
  ],
};
labels.classifiedAction = labels.action;
labels.classifiedScope = labels.actionScope;
labels.classifiedSceneryIntent = labels.sceneryIntent;
const probabilities = new Set(['actionConfidence', 'scopeConfidence', 'sceneryConfidence']);
const numbers = new Set([
  'turn',
  'request',
  'attempt',
  'durationMs',
  'replyId',
  'queueMs',
  'readyMs',
  'holdMs',
  'publishMs',
  'retryMs',
  'calls',
  'limit',
  'status',
  'events',
  'players',
  'toolCalls',
  'groundingProbability',
  'relevanceProbability',
  'threshold',
  'inputBytes',
]);
const booleans = new Set([
  'grounded',
  'relevant',
  'settled',
  'editRequestPresent',
  'worldEditor',
  'worldWorkPending',
  'canPlace',
  'afterBuild',
  'uncertain',
  'queued',
]);

export function createRuntimeLogger(logging, log = () => {}, onEvent = () => {}) {
  return (event, fields = {}) => {
    if (!events.has(event)) return;
    const safe = [];
    const metadata = {};
    for (const [key, value] of Object.entries(fields)) {
      if (key === 'verdict' && event !== 'world_work_review') continue;
      if (key === 'usage') {
        const usage = sanitizeModelUsage(value);
        if (usage) {
          metadata.usage = usage;
          safe.push(`usage=${JSON.stringify(usage)}`);
        }
        continue;
      }
      if (
        key === 'model' &&
        typeof value === 'string' &&
        value.length > 0 &&
        value.length <= 200 &&
        /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]*$/.test(value)
      ) {
        metadata.model = value;
        safe.push(`model=${value}`);
        continue;
      }
      if (
        (Object.hasOwn(labels, key) && labels[key].includes(value)) ||
        (probabilities.has(key) &&
          typeof value === 'number' &&
          Number.isFinite(value) &&
          value >= 0 &&
          value <= 1) ||
        (numbers.has(key) && typeof value === 'number' && Number.isFinite(value) && value >= 0) ||
        (booleans.has(key) && typeof value === 'boolean')
      ) {
        safe.push(`${key}=${value}`);
        metadata[key] = value;
      }
    }
    // A diagnostic sink must never change an action, retry, or cancellation outcome.
    try {
      onEvent({ type: 'diagnostic', event, ...metadata });
      if (logging?.level === 'debug')
        log(`${new Date().toISOString()} [debug] ${event} ${safe.join(' ')}`.trimEnd());
    } catch {}
  };
}
