// Cookie de sesión del panel. Funciones puras (sin BD) para poder testearlas.
// Detrás de nginx la app vive en /agentes/: la cookie se limita a esa ruta.

export const SESSION_COOKIE = 'agentes_session';
export const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 días

export function buildSessionCookie(token, { secure = true, path = '/agentes/', maxAgeMs = SESSION_TTL_MS } = {}) {
  const attrs = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    `Path=${path}`,
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function buildClearSessionCookie({ secure = true, path = '/agentes/' } = {}) {
  const attrs = [
    `${SESSION_COOKIE}=`,
    `Path=${path}`,
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string' || header.length > 8192) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name || name in out) continue;
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

export function sessionTokenFromRequest(req) {
  const cookies = parseCookies(req.headers?.cookie);
  const token = cookies[SESSION_COOKIE];
  return typeof token === 'string' && token.length >= 20 && token.length <= 200 ? token : null;
}
