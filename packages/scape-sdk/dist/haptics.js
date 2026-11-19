import { exactKeys, record } from './api.js';
export function gizmoHapticError(value, durationMs = 2000) {
    if (value === 'light' || value === 'heavy')
        return null;
    if (!record(value) ||
        !exactKeys(value, ['events', 'fallback']) ||
        (value.fallback !== undefined && value.fallback !== 'light' && value.fallback !== 'heavy') ||
        !Array.isArray(value.events) ||
        value.events.length < 1 ||
        value.events.length > 16 ||
        !Number.isFinite(durationMs) ||
        durationMs < 1 ||
        durationMs > 2000)
        return 'Invalid haptic pattern';
    const bounded = (n, min, max) => typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
    for (const event of value.events) {
        if (!record(event) ||
            (event.kind !== 'transient' && event.kind !== 'continuous') ||
            !exactKeys(event, event.kind === 'continuous'
                ? ['kind', 'delayMs', 'durationMs', 'intensity', 'sharpness']
                : ['kind', 'delayMs', 'intensity', 'sharpness']) ||
            !bounded(event.delayMs, 0, durationMs) ||
            event.delayMs >= durationMs ||
            !bounded(event.intensity, 0, 1) ||
            !bounded(event.sharpness, 0, 1) ||
            (event.kind === 'continuous' &&
                (!bounded(event.durationMs, 1, durationMs) ||
                    event.delayMs + event.durationMs > durationMs)))
            return 'Invalid haptic event';
    }
    return null;
}
