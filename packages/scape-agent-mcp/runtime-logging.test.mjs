import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntimeLogger } from './runtime-logging.mjs';
import { parseAgentConfig } from './runner-config.mjs';

test('owner review verdict diagnostics are fixed labels scoped to whole-request review', () => {
  const events = [];
  const diagnostic = createRuntimeLogger(
    {},
    () => {},
    event => events.push(event),
  );
  for (const verdict of [
    'complete',
    'valid_progress',
    'missing_edits',
    'missing_continuation',
    'constraint_violation',
    'unsupported_addition',
    'insufficient_evidence',
  ]) {
    diagnostic('world_work_review', { verdict, feedback: 'PRIVATE_TEXT' });
    assert.deepEqual(events.at(-1), { type: 'diagnostic', event: 'world_work_review', verdict });
    diagnostic('world_work_plan', { verdict });
    assert.deepEqual(events.at(-1), { type: 'diagnostic', event: 'world_work_plan' });
  }
  for (const verdict of [
    'PRIVATE_TEXT',
    'complete\nPRIVATE_TEXT',
    'x'.repeat(10000),
    {},
    ['complete'],
    null,
  ]) {
    diagnostic('world_work_review', { verdict });
    assert.deepEqual(events.at(-1), { type: 'diagnostic', event: 'world_work_review' });
  }
});

test('BUG630 outcome retirement diagnostics expose only fixed reason categories', () => {
  const events = [],
    lines = [];
  const log = createRuntimeLogger(
    { level: 'debug' },
    line => lines.push(line),
    event => events.push(event),
  );
  for (const reason of [
    'outcome_receipt_changed',
    'outcome_identity_changed',
    'outcome_request_changed',
    'outcome_session_changed',
    'outcome_floor_changed',
    'outcome_review_scene_changed',
  ]) {
    log('reply_review', {
      reason,
      outcome: 'unavailable',
      draft: 'PRIVATE_TEXT',
      observation: { apiKey: 'PRIVATE_KEY' },
    });
    assert.deepEqual(events.at(-1), {
      type: 'diagnostic',
      event: 'reply_review',
      reason,
      outcome: 'unavailable',
    });
  }
  for (const reason of [
    'PRIVATE_TEXT',
    'outcome_request_changed PRIVATE_TEXT',
    {},
    ['outcome_receipt_changed'],
    null,
  ]) {
    log('reply_review', { reason });
    assert.deepEqual(events.at(-1), { type: 'diagnostic', event: 'reply_review' });
  }
  assert.doesNotMatch(lines.join('\n'), /PRIVATE_/);
});

test('BUG626 routing diagnostics retain only the capability-resolution enum', () => {
  const events = [];
  const diagnostic = createRuntimeLogger(
    { level: 'debug' },
    () => {},
    event => events.push(event),
  );
  diagnostic('social_decision', { routing: 'capabilities' });
  assert.deepEqual(events.at(-1), {
    type: 'diagnostic',
    event: 'social_decision',
    routing: 'capabilities',
  });
  for (const routing of ['PRIVATE_TEXT', 'edit', '', true, {}, ['capabilities'], null]) {
    diagnostic('social_decision', { routing });
    assert.deepEqual(events.at(-1), { type: 'diagnostic', event: 'social_decision' });
  }
});

test('BUG624 routing confidence metadata retains only finite normalized probabilities', () => {
  const events = [],
    lines = [];
  const diagnostic = createRuntimeLogger(
    { level: 'debug' },
    line => lines.push(line),
    event => events.push(event),
  );
  diagnostic('social_decision', {
    actionConfidence: 0,
    scopeConfidence: 0.37,
    sceneryConfidence: 1,
    text: 'PRIVATE_TEXT',
    apiKey: 'PRIVATE_KEY',
  });
  assert.deepEqual(events[0], {
    type: 'diagnostic',
    event: 'social_decision',
    actionConfidence: 0,
    scopeConfidence: 0.37,
    sceneryConfidence: 1,
  });
  assert.doesNotMatch(lines.join('\n'), /PRIVATE_/);
  for (const value of [NaN, Infinity, -Infinity, -0.01, 1.01, '0.5', null, undefined, {}, true]) {
    diagnostic('social_decision', {
      actionConfidence: value,
      scopeConfidence: value,
      sceneryConfidence: value,
    });
    assert.deepEqual(events.at(-1), { type: 'diagnostic', event: 'social_decision' });
  }
});

test('FR-160: logging config defaults to standard and rejects unsupported settings', () => {
  const base = { name: 'Test', provider: { type: 'ollama', model: 'fixture' } };
  assert.deepEqual(parseAgentConfig(base).logging, { level: 'standard', traceReplies: false });
  assert.equal(parseAgentConfig({ ...base, logging: { level: 'debug' } }).logging.level, 'debug');
  for (const logging of [{ level: 'trace' }, { level: 'debug', bodies: true }, true])
    assert.throws(() => parseAgentConfig({ ...base, logging }), /logging/);
});

test('FR-160: diagnostic output excludes arbitrary fields and terminal controls; sink failure is isolated', () => {
  const lines = [];
  const log = createRuntimeLogger({ level: 'debug' }, line => lines.push(line));
  log('reply_review', {
    outcome: 'rejected',
    reason: 'low_confidence',
    threshold: 0.7,
    draft: 'SECRET',
    constructor: 'SECRET',
    apiKey: 'SECRET',
    source: '\x1b[2JSECRET',
    status: 'SECRET',
    durationMs: NaN,
  });
  log('SECRET', { reason: 'SECRET' });
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /^\d{4}-\d{2}-\d{2}T.*Z \[debug\] reply_review outcome=rejected reason=low_confidence threshold=0.7$/,
  );
  assert.doesNotMatch(lines[0], /SECRET|\x1b|NaN/);
  assert.doesNotThrow(() =>
    createRuntimeLogger({ level: 'debug' }, () => {
      throw new Error('sink');
    })('runtime'),
  );
});

test('standard mode emits only allowlisted dashboard metadata without printing debug logs', () => {
  const events = [],
    lines = [];
  const diagnostic = createRuntimeLogger(
    { level: 'standard' },
    line => lines.push(line),
    event => events.push(event),
  );
  diagnostic('conversation_request', {
    phase: 'failed',
    status: 429,
    secret: 'PRIVATE_KEY',
    prompt: 'PRIVATE_DIALOGUE',
  });
  assert.deepEqual(events, [
    { type: 'diagnostic', event: 'conversation_request', phase: 'failed', status: 429 },
  ]);
  assert.deepEqual(lines, []);
});

test('planner diagnostics expose timing and known tools and omit provider text and arguments', () => {
  const events = [];
  const diagnostic = createRuntimeLogger({}, undefined, event => events.push(event));
  diagnostic('world_work_plan', {
    attempt: 2,
    phase: 'failed',
    durationMs: 1500,
    inputBytes: 4000,
    toolName: 'place_layout',
    reason: 'invalid_edit',
    arguments: 'private scene',
  });
  diagnostic('world_work_plan', { toolName: 'private scene', reason: 'private message' });
  assert.deepEqual(events, [
    {
      type: 'diagnostic',
      event: 'world_work_plan',
      attempt: 2,
      phase: 'failed',
      durationMs: 1500,
      inputBytes: 4000,
      toolName: 'place_layout',
      reason: 'invalid_edit',
    },
    { type: 'diagnostic', event: 'world_work_plan' },
  ]);
});

test('design diagnostics identify bounded plan actions without carrying their arguments', () => {
  const actions = [
    'arrange_gathering',
    'expand_gathering',
    'repeat_station',
    'furnish_draft',
    'amend_design',
    'design_motion_route',
    'place_furnished_structures',
    'use_general_editor',
  ];
  const events = [];
  const diagnostic = createRuntimeLogger({}, undefined, e => events.push(e));
  for (const action of actions)
    diagnostic('world_work_plan', { toolName: action, arguments: 'private room' });
  assert.deepEqual(
    events,
    actions.map(toolName => ({ type: 'diagnostic', event: 'world_work_plan', toolName })),
  );
});

test('native routing and private task review diagnostics retain verdicts without plan content', () => {
  const events = [];
  const log = createRuntimeLogger({}, undefined, event => events.push(event));
  for (const purpose of ['social_routing', 'task_review'])
    log('conversation_request', { purpose, phase: 'complete', prompt: 'PRIVATE' });
  log('task_review', { outcome: 'rejected', reason: 'wrong_order', plan: 'PRIVATE' });
  assert.deepEqual(events, [
    {
      type: 'diagnostic',
      event: 'conversation_request',
      purpose: 'social_routing',
      phase: 'complete',
    },
    {
      type: 'diagnostic',
      event: 'conversation_request',
      purpose: 'task_review',
      phase: 'complete',
    },
    { type: 'diagnostic', event: 'task_review', outcome: 'rejected', reason: 'wrong_order' },
  ]);
});

test('role diagnostics retain bounded model identity and measured usage without arbitrary response fields', () => {
  const events = [],
    lines = [];
  const diagnostic = createRuntimeLogger(
    { level: 'debug' },
    line => lines.push(line),
    event => events.push(event),
  );
  diagnostic('world_work_design_review', {
    phase: 'complete',
    provider: 'openrouter',
    modelRole: 'review',
    model: 'anthropic/claude-sonnet-4.6',
    usage: { inputTokens: 20, costUsd: 0.01, prompt: 'SECRET' },
  });
  assert.equal(events[0].modelRole, 'review');
  assert.equal(events[0].model, 'anthropic/claude-sonnet-4.6');
  assert.deepEqual(events[0].usage, { inputTokens: 20, costUsd: 0.01 });
  diagnostic('conversation_request', {
    model: 'bad\nSECRET',
    modelRole: 'SECRET',
    provider: 'SECRET',
    usage: { apiKey: 'SECRET' },
  });
  assert.deepEqual(events[1], { type: 'diagnostic', event: 'conversation_request' });
  diagnostic('decision_request', {
    phase: 'failed',
    request: 1,
    modelRole: 'decision',
    provider: 'openrouter',
    model: 'typesafe/jev-1.13',
    usage: { inputTokens: 12, costUsd: 0.0001, secret: 'SECRET' },
  });
  assert.equal(events[2].request, 1);
  assert.equal(events[2].modelRole, 'decision');
  assert.equal(events[2].provider, 'openrouter');
  assert.deepEqual(events[2].usage, { inputTokens: 12, costUsd: 0.0001 });
  assert.doesNotMatch(JSON.stringify([events, lines]), /SECRET/);
});

test('rejected unsupported deferral retains its bounded discovery reason', () => {
  const events = [];
  const diagnostic = createRuntimeLogger({ level: 'standard' }, undefined, event =>
    events.push(event),
  );
  diagnostic('task_defer', { outcome: 'rejected', reason: 'uninspected_target', queued: false });
  assert.equal(events[0].reason, 'uninspected_target');
  diagnostic('task_defer', {
    outcome: 'rejected',
    reason: 'undiscovered_mechanics',
    queued: false,
  });
  assert.equal(events[1].reason, 'undiscovered_mechanics');
  assert.equal(events[0].queued, false);
});
