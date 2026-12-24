import crypto from 'node:crypto';

export const MIN_TOKEN_BYTES = 16;
export const MAX_PUBLIC_ORIGINS = 8;
export const LOGIN_BODY_LIMIT = 4096;

export interface ParsedPublicOrigin {
  host: string;
  origin: string;
}

export function parsePublicOrigin(raw: string): ParsedPublicOrigin {
  if (raw.includes('*')) {
    throw new Error(`INVALID_PUBLIC_ORIGIN: Wildcard is not allowed: ${raw}`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`INVALID_PUBLIC_ORIGIN: Invalid URL: ${raw}`);
  }
  if (url.protocol !== 'https:') {
    throw new Error(`INVALID_PUBLIC_ORIGIN: Must use https://: ${raw}`);
  }
  if (url.username || url.password) {
    throw new Error(`INVALID_PUBLIC_ORIGIN: Credentials are not allowed: ${raw}`);
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`INVALID_PUBLIC_ORIGIN: Must not include path, query, or hash: ${raw}`);
  }
  return { host: url.host.toLowerCase(), origin: url.origin };
}

export function loadAccessToken(
  env: NodeJS.ProcessEnv,
  hasPublicOrigin: boolean,
): string | undefined {
  const hasKey = Object.prototype.hasOwnProperty.call(env, 'VF_ACCESS_TOKEN') && env.VF_ACCESS_TOKEN !== undefined;
  const raw = env.VF_ACCESS_TOKEN;
  if (!hasKey) {
    if (hasPublicOrigin) {
      throw new Error('AUTH_REQUIRED: VF_ACCESS_TOKEN is required when --public-origin is set.');
    }
    return undefined;
  }
  if (raw === '' || Buffer.byteLength(raw ?? '', 'utf8') < MIN_TOKEN_BYTES) {
    throw new Error(`INVALID_TOKEN: VF_ACCESS_TOKEN must be at least ${MIN_TOKEN_BYTES} bytes.`);
  }
  return raw;
}

export function cookieName(port: number): string {
  return `vf_auth_${port}`;
}

export function cookieValue(token: string, port: number): string {
  return crypto.createHmac('sha256', token).update(`vf-cookie-v1:${port}`).digest('hex');
}

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

export function tokenMatches(candidate: string, expected: string): boolean {
  return crypto.timingSafeEqual(sha256(candidate), sha256(expected));
}

export function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return undefined;
}

export function isAuthorized(
  headers: { authorization?: string | undefined; cookie?: string | undefined },
  token: string,
  port: number,
): boolean {
  const auth = headers.authorization;
  if (auth && auth.startsWith('Bearer ')) {
    const bearer = auth.slice('Bearer '.length);
    if (tokenMatches(bearer, token)) return true;
  }
  const gotCookie = parseCookie(headers.cookie, cookieName(port));
  if (gotCookie) {
    const expected = cookieValue(token, port);
    const a = Buffer.from(gotCookie, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }
  return false;
}

export const LOGIN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>VideoFlow Sign In</title>
<style>
  body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#111;color:#eee}
  form{background:#1c1c1e;padding:24px;border-radius:8px;border:1px solid #333;width:300px;display:flex;flex-direction:column;gap:12px}
  h1{font-size:16px;margin:0}
  input{padding:8px 10px;border-radius:6px;border:1px solid #444;background:#0e0e10;color:#fff}
  button{padding:8px 12px;border-radius:6px;border:0;background:#2563eb;color:#fff;cursor:pointer}
  .err{color:#f87171;font-size:13px;min-height:18px}
</style>
</head>
<body>
<form id="f">
  <h1>VideoFlow</h1>
  <input id="t" type="password" placeholder="Access token" autocomplete="current-password" required>
  <button type="submit">Sign in</button>
  <div id="e" class="err"></div>
</form>
<script>
document.getElementById('f').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const err = document.getElementById('e');
  err.textContent = '';
  const token = document.getElementById('t').value;
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    if (res.ok) {
      location.reload();
      return;
    }
    const data = await res.json().catch(() => ({}));
    err.textContent = data.error || 'Authentication failed.';
  } catch {
    err.textContent = 'Network error.';
  }
});
</script>
</body>
</html>
`;
