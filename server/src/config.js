// Configuración por variables de entorno.
// Obligatorias en producción: DATABASE_URL. El resto tiene valores por
// defecto pensados para Oracle tras nginx en /agentes/, puerto local 3940.

function boolEnv(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return !['false', '0', 'no', 'off'].includes(String(value).trim().toLowerCase());
}

function intEnv(value, fallback, { min, max }) {
  const n = Number(value);
  if (value === undefined || value === '' || !Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

export function loadConfig(env = process.env) {
  return {
    databaseUrl: env.DATABASE_URL || null,
    port: intEnv(env.PORT, 3940, { min: 1, max: 65535 }),
    host: env.HOST || '127.0.0.1',
    // En producción la cookie va con Secure (HTTPS en nginx). Para probar en
    // local por http://127.0.0.1 hay que poner COOKIE_SECURE=false.
    cookieSecure: boolEnv(env.COOKIE_SECURE, true),
    // La cookie se limita a la ruta pública del panel. En local sin prefijo
    // puede ponerse COOKIE_PATH=/ para que el navegador la envíe.
    cookiePath: env.COOKIE_PATH || '/agentes/',
    // Código temporal de setup inicial. Solo se usa al arrancar si aún no hay
    // administrador ni un código de setup válido; se guarda su hash y no se
    // registra en logs. Una vez creado el admin, deja de tener efecto.
    setupCode: env.SETUP_CODE || null,
    setupTtlHours: intEnv(env.SETUP_TTL_HOURS, 24, { min: 1, max: 24 * 30 }),
    enrollTtlHours: intEnv(env.ENROLL_TTL_HOURS, 72, { min: 1, max: 24 * 30 }),
    trustProxy: boolEnv(env.TRUST_PROXY, true),
    // Volumen persistente con los adjuntos de encargos. En Docker es
    // /app/data/attachments (volumen agentes-adjuntos); en local, ./data.
    attachmentsDir: env.ATTACHMENTS_DIR || null,
  };
}
