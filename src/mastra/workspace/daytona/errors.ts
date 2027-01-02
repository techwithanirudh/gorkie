import { DaytonaError } from '@daytona/sdk/v2';

// Stopped at its time limit, deleted, or failed: a new call on the same handle
// cannot work, and a restarted or replaced sandbox can.
const goneCodes = new Set([
  'NOT_FOUND',
  'GONE',
  'SANDBOX_NOT_FOUND',
  'SANDBOX_NOT_RUNNING',
]);

export function hasCode(error: unknown, ...codes: string[]): boolean {
  return (
    error instanceof DaytonaError &&
    error.code !== undefined &&
    codes.includes(error.code)
  );
}

export function isSandboxGone(error: unknown): boolean {
  return hasCode(error, ...goneCodes);
}
