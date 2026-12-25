// Raw Slack payloads can carry credentials the model must never see: tokens in
// any field, and file objects whose public links embed a pub_secret.
const secretKey = /token|secret|password|pub_secret|permalink_public/i;

export function redactSecrets(value: unknown): unknown {
  if (typeof value === 'string') {
    return value
      .replace(/\bxox[a-z]-[\w-]+/gi, '[redacted]')
      .replace(/\bxapp-[\w-]+/gi, '[redacted]')
      .replace(/([?&]pub_secret=)[^&\s"]+/gi, '$1[redacted]');
  }
  if (Array.isArray(value)) {
    return value.map(redactSecrets);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        secretKey.test(key) && entry !== null && entry !== undefined
          ? '[redacted]'
          : redactSecrets(entry),
      ])
    );
  }
  return value;
}
