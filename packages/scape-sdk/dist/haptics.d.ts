/** Device-local feedback. All times are milliseconds; intensity/sharpness are 0–1. */
export type GizmoHapticEvent = {
    kind: 'transient';
    delayMs: number;
    intensity: number;
    sharpness: number;
} | {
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
export declare function gizmoHapticError(value: unknown, durationMs?: number): string | null;
