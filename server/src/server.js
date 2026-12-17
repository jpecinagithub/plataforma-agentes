// Arranque: migraciones idempotentes, registro del código de setup inicial
// si procede, y escucha en el puerto local (3940 tras nginx en /agentes/).
import http from 'node:http';
import { loadConfig } from './config.js';
import { createPool, createStore } from './store.js';
import { createApp } from './app.js';
import { hashSecret } from './crypto.js';

const config = loadConfig();

if (!config.databaseUrl) {
  console.error('Falta DATABASE_URL. Ejemplo: DATABASE_URL=postgres://usuario:clave@127.0.0.1:5432/agentes');
  process.exit(1);
}

const pool = await createPool(config.databaseUrl);
const store = createStore(pool);

await store.migrate();

if (config.setupCode) {
  if (config.setupCode.length < 12) {
    console.error('SETUP_CODE es demasiado corto (mínimo 12 caracteres); no se registra.');
  } else {
    const expiresAt = new Date(Date.now() + config.setupTtlHours * 60 * 60 * 1000);
    const registered = await store.ensureSetupCode(hashSecret(config.setupCode), expiresAt);
    if (registered) {
      // Nunca se registra el código en sí, solo que quedó guardado su hash.
      console.log(`Código de setup inicial registrado (caduca ${expiresAt.toISOString()}).`);
    } else {
      console.log('SETUP_CODE ignorado: ya hay administrador o un código de setup válido.');
    }
  }
}

const server = http.createServer(createApp({ store, config }));
server.headersTimeout = 30_000;
server.requestTimeout = 180_000; // adjuntos de hasta 20 MB

server.listen(config.port, config.host, () => {
  console.log(`plataforma-agentes escuchando en http://${config.host}:${config.port} (tras nginx: /agentes/)`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    console.log(`Recibido ${signal}, cerrando…`);
    server.close(async () => {
      await pool.end().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
