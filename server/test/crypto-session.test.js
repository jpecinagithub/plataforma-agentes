import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, hashSecret, randomSecret, safeEqualHex } from '../src/crypto.js';
import {
  buildSessionCookie, buildClearSessionCookie, parseCookies, sessionTokenFromRequest,
} from '../src/session.js';
import { RateLimiter } from '../src/rateLimit.js';

test('contraseña scrypt: verifica la buena y rechaza la mala', async () => {
  const hash = await hashPassword('una-contraseña-larga');
  assert.match(hash, /^scrypt\$16384\$8\$1\$/);
  assert.equal(await verifyPassword('una-contraseña-larga', hash), true);
  assert.equal(await verifyPassword('otra-contraseña', hash), false);
  // Dos hashes de la misma contraseña difieren (sal aleatoria).
  assert.notEqual(await hashPassword('una-contraseña-larga'), hash);
});

test('verifyPassword rechaza formatos manipulados sin explotar', async () => {
  for (const bad of ['', 'texto', 'scrypt$999999999$8$1$AAAA$AAAA', null, 42]) {
    assert.equal(await verifyPassword('lo-que-sea', bad), false);
  }
});

test('hashSecret es determinista y no contiene el secreto', () => {
  const secret = randomSecret('agt_', 32);
  const hash = hashSecret(secret);
  assert.equal(hash, hashSecret(secret));
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.ok(!hash.includes(secret));
  assert.notEqual(hashSecret(randomSecret('agt_', 32)), hash);
  assert.equal(safeEqualHex(hash, hash), true);
  assert.equal(safeEqualHex(hash, hashSecret('otro')), false);
});

test('cookie de sesión: HttpOnly, SameSite=Lax, Path=/agentes/ y Secure', () => {
  const cookie = buildSessionCookie('token123', { secure: true, path: '/agentes/' });
  assert.match(cookie, /^agentes_session=token123;/);
  assert.match(cookie, /Path=\/agentes\//);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /Max-Age=\d+/);
  // En local sin HTTPS se puede quitar Secure, pero el resto se mantiene.
  const local = buildSessionCookie('token123', { secure: false, path: '/' });
  assert.doesNotMatch(local, /Secure/);
  assert.match(local, /HttpOnly/);
  assert.match(buildClearSessionCookie({ secure: true, path: '/agentes/' }), /Max-Age=0/);
});

test('parseCookies y extracción del token de sesión', () => {
  assert.deepEqual(parseCookies('a=1; agentes_session=abc%20def; b=2'),
    { a: '1', agentes_session: 'abc def', b: '2' });
  assert.deepEqual(parseCookies(undefined), {});
  const req = { headers: { cookie: `otra=x; agentes_session=${'t'.repeat(43)}` } };
  assert.equal(sessionTokenFromRequest(req), 't'.repeat(43));
  assert.equal(sessionTokenFromRequest({ headers: {} }), null);
  assert.equal(sessionTokenFromRequest({ headers: { cookie: 'agentes_session=corto' } }), null);
});

test('rate limit: bloquea al superar el límite y se libera al resetear', () => {
  let now = 1_000_000;
  const limiter = new RateLimiter({ limit: 3, windowMs: 60_000, now: () => now });
  assert.equal(limiter.hit('ip').allowed, true);
  assert.equal(limiter.hit('ip').allowed, true);
  assert.equal(limiter.hit('ip').allowed, true);
  const blocked = limiter.hit('ip');
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds > 0 && blocked.retryAfterSeconds <= 60);
  assert.equal(limiter.hit('otra-ip').allowed, true);
  now += 61_000; // ventana nueva
  assert.equal(limiter.hit('ip').allowed, true);
  limiter.reset('ip');
  assert.equal(limiter.hit('ip').allowed, true);
});
