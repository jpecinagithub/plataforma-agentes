// Criptografía con la biblioteca estándar: scrypt para contraseñas y
// SHA-256 para secretos de alta entropía (tokens, códigos de un solo uso,
// sesiones), de los que en BD solo se guarda el hash.
import { randomBytes, scrypt, createHash, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64, saltBytes: 16 };

export async function hashPassword(password) {
  const salt = randomBytes(SCRYPT.saltBytes);
  const derived = await scryptAsync(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
  });
  return [
    'scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p,
    salt.toString('base64url'), derived.toString('base64url'),
  ].join('$');
}

export async function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]), r = Number(parts[2]), p = Number(parts[3]);
  // Cotas para que un hash manipulado no dispare el coste de cálculo.
  if (!Number.isInteger(N) || N < 1024 || N > 1_048_576 || (N & (N - 1)) !== 0) return false;
  if (!Number.isInteger(r) || r < 1 || r > 32) return false;
  if (!Number.isInteger(p) || p < 1 || p > 16) return false;
  let salt, expected;
  try {
    salt = Buffer.from(parts[4], 'base64url');
    expected = Buffer.from(parts[5], 'base64url');
  } catch {
    return false;
  }
  if (salt.length < 8 || salt.length > 64) return false;
  if (expected.length < 16 || expected.length > 128) return false;
  const derived = await scryptAsync(password, salt, expected.length, { N, r, p });
  return timingSafeEqual(derived, expected);
}

// Hash para secretos aleatorios de alta entropía. No sirve para contraseñas.
export function hashSecret(secret) {
  return createHash('sha256').update(String(secret), 'utf8').digest('hex');
}

export function randomSecret(prefix = '', bytes = 32) {
  return prefix + randomBytes(bytes).toString('base64url');
}

// Comparación en tiempo constante de dos hashes hexadecimales.
export function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}
