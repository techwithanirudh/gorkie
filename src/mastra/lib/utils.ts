import prettyMilliseconds from 'pretty-ms';

export function sh(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Verbose returns '' under a second so a caller can word that case itself.
export function formatDuration({
  ms,
  verbose = false,
}: {
  ms: number;
  verbose?: boolean;
}): string {
  if (ms < 1000) {
    return verbose ? '' : '0s';
  }
  return prettyMilliseconds(Math.floor(ms / 1000) * 1000, {
    secondsDecimalDigits: 0,
    verbose,
  });
}
