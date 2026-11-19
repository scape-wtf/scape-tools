import { exactKeys, record } from './api.js';

/** Device-local feedback. All times are milliseconds; intensity/sharpness are 0–1. */
export type GizmoHapticEvent =
  | { kind: 'transient'; delayMs: number; intensity: number; sharpness: number }
  | {
      kind: 'continuous';
      delayMs: number;
      durationMs: number;
      intensity: number;
      sharpness: number;
    };
export interface GizmoHapticPattern {
  /** 1–16 events, ending within 2000 ms. New patterns replace active custom playback. */
  events: GizmoHapticEvent[];
  /** Optional preset for older native builds or devices without pattern support. */
  fallback?: 'light' | 'heavy';
}
export type GizmoHaptic = 'light' | 'heavy' | GizmoHapticPattern;

export function gizmoHapticError(value: unknown, durationMs = 2000): string | null {
  if (value === 'light' || value === 'heavy') return null;
  if (
    !record(value) ||
    !exactKeys(value, ['events', 'fallback']) ||
    (value.fallback !== undefined && value.fallback !== 'light' && value.fallback !== 'heavy') ||
    !Array.isArray(value.events) ||
    value.events.length < 1 ||
    value.events.length > 16 ||
    !Number.isFinite(durationMs) ||
    durationMs < 1 ||
    durationMs > 2000
  )
    return 'Invalid haptic pattern';
  const bounded = (n: unknown, min: number, max: number): n is number =>
    typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
  for (const event of value.events) {
    if (
      !record(event) ||
      (event.kind !== 'transient' && event.kind !== 'continuous') ||
      !exactKeys(
        event,
        event.kind === 'continuous'
          ? ['kind', 'delayMs', 'durationMs', 'intensity', 'sharpness']
          : ['kind', 'delayMs', 'intensity', 'sharpness'],
      ) ||
      !bounded(event.delayMs, 0, durationMs) ||
      event.delayMs >= durationMs ||
      !bounded(event.intensity, 0, 1) ||
      !bounded(event.sharpness, 0, 1) ||
      (event.kind === 'continuous' &&
        (!bounded(event.durationMs, 1, durationMs) ||
          event.delayMs + event.durationMs > durationMs))
    )
      return 'Invalid haptic event';
  }
  return null;
}
