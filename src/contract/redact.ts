const SECRET_KEY_RE =
  /(api[_-]?key|secret|token|password|passwd|authorization|credential|private[_-]?key)/i;
const SECRET_VALUE_RE =
  /\b(sk-[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._\-]+|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/;

export const REDACTED = '[redacted]';

export function looksLikeSecretKey(key: string): boolean {
  return SECRET_KEY_RE.test(key);
}

export function looksLikeSecretValue(value: string): boolean {
  return SECRET_VALUE_RE.test(value);
}

export function redactValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return looksLikeSecretValue(value) ? REDACTED : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item));
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      out[key] = looksLikeSecretKey(key) ? REDACTED : redactValue(nested);
    }
    return out;
  }
  return value;
}

export function collectSecretLeaks(value: unknown, path = '$'): string[] {
  const leaks: string[] = [];
  if (typeof value === 'string' && looksLikeSecretValue(value)) {
    leaks.push(path);
    return leaks;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      leaks.push(...collectSecretLeaks(item, `${path}[${index}]`));
    });
    return leaks;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const next = `${path}.${key}`;
      if (looksLikeSecretKey(key) && nested !== REDACTED) {
        leaks.push(next);
      }
      leaks.push(...collectSecretLeaks(nested, next));
    }
  }
  return leaks;
}
