import prettyMilliseconds from 'pretty-ms';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sh(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Whole seconds only, and a sub-second span reads as 0s rather than in ms.
export function formatDuration(ms: number): string {
  return ms < 1000
    ? '0s'
    : prettyMilliseconds(Math.floor(ms / 1000) * 1000, {
        secondsDecimalDigits: 0,
      });
}
