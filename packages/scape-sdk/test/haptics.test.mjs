import test from 'node:test';
import assert from 'node:assert/strict';
import { gizmoHapticError, gizmoFeedbackError, resolveGizmoTravel } from '../dist/index.js';

const tap = { kind: 'transient', delayMs: 70, intensity: 0.25, sharpness: 0.78 };
const continuous = {
  kind: 'continuous',
  delayMs: 0,
  durationMs: 300,
  intensity: 0.22,
  sharpness: 0.38,
};
const pattern = { events: [continuous, tap], fallback: 'light' };
test('custom patterns and existing presets validate in bounded feedback', () => {
  for (const haptic of ['light', 'heavy', pattern]) {
    assert.equal(gizmoHapticError(haptic), null);
    assert.equal(gizmoFeedbackError({ durationMs: 320, haptic }, {}), null);
  }
  assert.ok(gizmoFeedbackError({ durationMs: 299, haptic: pattern }, {}));
  assert.equal(gizmoHapticError({ events: Array(16).fill(tap) }), null);
  assert.equal(gizmoHapticError({ events: [{ ...continuous, durationMs: 2000 }] }), null);
});
test('malformed, unbounded and nonfinite custom patterns are rejected', () => {
  for (const invalid of [
    null,
    {},
    'other',
    { events: [] },
    { events: Array(17).fill(tap) },
    { ...pattern, fallback: 'other' },
    { ...pattern, loop: true },
    ...[-1, 1.1, NaN, Infinity, true, '1'].map(intensity => ({ events: [{ ...tap, intensity }] })),
    ...[-1, 2000, NaN, Infinity, true, '1'].map(delayMs => ({ events: [{ ...tap, delayMs }] })),
    ...[0, -1, 2001, NaN, Infinity, true].map(durationMs => ({
      events: [{ ...continuous, durationMs }],
    })),
    { events: [{ ...tap, durationMs: 10 }] },
    { events: [{ ...tap, kind: 'other' }] },
    { events: [{ ...tap, sharpness: 2 }] },
    { events: [{ ...continuous, delayMs: 1800 }] },
    { events: [tap, {}] },
  ])
    assert.ok(gizmoHapticError(invalid), JSON.stringify(invalid));
});
test('travel feedback uses the same duration bounds and clones recipes', () => {
  const definition = {
    link: { size: 2 },
    travel: () => ({
      destination: { kind: 'linked' },
      exits: [[1, 0]],
      cooldownMs: 650,
      feedback: { durationMs: 320, haptic: pattern },
    }),
  };
  const travel = resolveGizmoTravel(definition, {});
  travel.feedback.haptic.events[0].intensity = 1;
  assert.equal(pattern.events[0].intensity, 0.22);
  assert.throws(
    () =>
      resolveGizmoTravel(
        {
          ...definition,
          travel: () => ({
            ...definition.travel(),
            feedback: { durationMs: 100, haptic: pattern },
          }),
        },
        {},
      ),
    /haptic/i,
  );
});
