export function sanitizeRelativePath(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const normalized = raw.replaceAll('\\', '/').replace(/^\.\//, '').trim();
  const SAFE_REL_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
  if (
    normalized.length === 0 ||
    normalized.startsWith('/') ||
    normalized.includes('..') ||
    /^[A-Za-z]:/.test(normalized) ||
    !SAFE_REL_PATH_RE.test(normalized)
  ) {
    return undefined;
  }
  return normalized;
}

export function sanitizeFieldName(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  const SAFE_FIELD_RE = /^[A-Za-z0-9_[\].-]+$/;
  if (trimmed.length === 0 || trimmed.length > 80 || !SAFE_FIELD_RE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}
