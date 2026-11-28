/** Same-host POSIX process lock. The parent must exist with owner-only permissions. */
export interface ProcessLockOptions {
  /** Previous file format; new locks always use populated directories. Default: json. */
  legacy?: 'json' | 'pid';
}
export interface ProcessLockOwner {
  pid: number;
  /** Absent only for legacy raw-PID locks. */
  id?: string;
}
/** Includes processes which exist but cannot be signalled by the current user. */
export function processAlive(pid: number): boolean;
/** Returns undefined for absent/empty locks; a returned owner may have exited. */
export function readPrivateProcessLock(
  file: string,
  options?: ProcessLockOptions,
): Promise<ProcessLockOwner | undefined>;
/**
 * Returns an owner-fenced release function. Close resources and await pending writes
 * before releasing. Failures include invalid_process_lock, process_lock_in_use and
 * process_lock_contended codes; filesystem failures can also propagate.
 */
export function acquirePrivateProcessLock(
  file: string,
  options?: ProcessLockOptions,
): Promise<() => Promise<void>>;
