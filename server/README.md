# Plataforma de agentes — servidor (Fase 1)

Backend + panel de la plataforma privada de agentes. Node 24 sin framework,
única dependencia `pg`, PostgreSQL. En producción vive en el Oracle tras
nginx en `/agentes/` (la app recibe las rutas **sin** el prefijo) y escucha
en el puerto local **3940**. Imagen Docker multi-arquitectura (ARM64 incluido).

Fase 1: setup inicial de un solo uso, login del administrador, alta dinámica
de agentes con código de un solo uso, token por agente (solo hash en BD),
latido, inventario reportado, mapa con semáforo, inventario comparado,
detalle por agente y MCP mínimo. Sin datos de ejemplo: si no hay agentes o
inventario, el panel lo dice tal cual.

## Variables de entorno

| Variable | Defecto | Uso |
|---|---|---|
| `DATABASE_URL` | — (obligatoria) | `postgres://usuario:clave@host:5432/bd` |
| `PORT` | `3940` | Puerto local |
| `HOST` | `127.0.0.1` (en Docker `0.0.0.0`) | Interfaz de escucha |
| `COOKIE_SECURE` | `true` | Cookie de sesión con `Secure`. En local por HTTP hay que poner `false` |
| `COOKIE_PATH` | `/agentes/` | Ruta de la cookie. En local sin prefijo, `/` |
| `SETUP_CODE` | — | Código temporal de setup inicial (mín. 12 caracteres) |
| `SETUP_TTL_HOURS` | `24` | Caducidad del código de setup |
| `ENROLL_TTL_HOURS` | `72` | Caducidad del código de alta de agente |
| `TRUST_PROXY` | `true` | Usar `X-Forwarded-For` de nginx para el rate limit |

`SETUP_CODE` solo tiene efecto al arrancar si **aún no hay administrador ni
un código de setup válido**: se guarda su hash (nunca se registra en logs) y
caduca. Al crear el administrador, el setup queda desactivado para siempre.
Si el código caduca antes de usarse, basta reiniciar con un `SETUP_CODE`
nuevo. Una vez creado el admin, conviene retirar `SETUP_CODE` del entorno.

## Endpoints

Panel y sesión (cookie `agentes_session`, HttpOnly, Secure, SameSite=Lax,
Path=/agentes/; las mutaciones exigen la cabecera `x-agentes-panel: 1`):

| Método y ruta | Auth | Qué hace |
|---|---|---|
| `GET /health` · `GET /api/health` | — | Salud + comprobación de BD |
| `GET /api/setup/status` | — | `{needsSetup, setupAvailable}` |
| `POST /api/setup` | código | Crea el administrador (una sola vez) y abre sesión |
| `POST /api/login` · `POST /api/logout` | — / cookie | Sesión del administrador |
| `GET /api/me` | cookie | Administrador actual |
| `GET /api/agents` | cookie | Mapa: agentes con semáforo, cupo, disco, kit y resumen de software |
| `POST /api/agents` | cookie | Crea agente; devuelve `enrollCode` **una sola vez** |
| `GET /api/agents/:id` | cookie | Detalle: último inventario completo y señales recientes |
| `POST /api/agents/:id/revoke-token` | cookie | Revoca el token del agente |
| `POST /api/agents/:id/enroll-code` | cookie | Nuevo código de alta (invalida el anterior), una sola vez |

Agentes (Bearer) y alta:

| Método y ruta | Auth | Qué hace |
|---|---|---|
| `POST /api/agents/enroll` | código de alta | Consume el código y emite el token **una sola vez** |
| `POST /api/agents/heartbeat` | Bearer | Latido: kit, tarea, cupo, disco |
| `POST /api/agents/inventory` | Bearer | Inventario completo (máx. 512 KB, validado) |
| `POST /api/mcp` | Bearer | MCP JSON-RPC 2.0 (ver abajo) |

Errores siempre en JSON: `{ "error": { "code": "...", "message": "..." } }`.

### Semáforo

Días naturales de **Europe/Madrid** desde la última señal recibida por el
servidor: verde hoy, ámbar ayer, rojo hace ≥2 días o nunca. Función pura en
`src/semaphore.js`, con tests incluidos los cambios de hora.

### Inventario

Paquete JSON validado (campos desconocidos rechazados, topes por lista,
rutas que apunten a secretos rechazadas). Claves principales, todas
opcionales salvo que se indique:

```json
{
  "reportedAt": "2026-12-17T06:00:00Z",
  "kitVersion": "1.0.0",
  "collectorVersion": "0.1.0",
  "currentTask": "Informe diario",
  "quota": { "usedPercent": 35, "resetsAt": "2026-12-21T06:00:00Z" },
  "disk": { "totalBytes": 53687091200, "usedBytes": 32212254720, "freeBytes": 21474836480 },
  "machine": { "hostname": "muse1", "os": "Linux", "arch": "arm64", "cpuCount": 4, "ramTotalBytes": 6442450944 },
  "software": {
    "deSerie": [{ "name": "Node", "version": "24.22" }],
    "instaladoPorUsuario": [{ "name": "Godot", "version": "4.3", "sizeBytes": 123456 }]
  },
  "projects": [{ "name": "logrono-juego", "path": "workspace/logrono-juego", "sizeBytes": 2147483648,
                 "lastActivityAt": "2026-12-16T18:00:00Z",
                 "repo": { "branch": "main", "dirty": true } }],
  "folders": [{ "path": "workspace/logrono-juego", "sizeBytes": 2147483648 }],
  "connectors": [{ "name": "Gmail", "status": "conectado" }],
  "skills": [{ "name": "documents" }],
  "scheduledTasks": [{ "name": "informe-diario", "schedule": "07:00" }]
}
```

Las dos listas de software son las fijadas por Jon (`deSerie` /
`instaladoPorUsuario`); se aceptan también los alias `system` /
`userInstalled` y se normalizan. Topes: 500 por lista de software, 500
proyectos, 2000 carpetas.

### MCP mínimo

`POST /api/mcp` con `Authorization: Bearer <token del agente>` y JSON-RPC
2.0 (mensaje suelto o lote de hasta 20; las notificaciones responden 202):

- `initialize`, `ping`, `tools/list`
- `tools/call` → `dar_senal` (latido), `ver_encargos` (en Fase 1 siempre
  `{ "encargos": [] }`), `reportar_inventario` (paquete directo o bajo la
  clave `inventario`)

Sin token válido: HTTP 401 con error JSON-RPC. No hay canal SSE en Fase 1
(`GET /api/mcp` → 405).

## Seguridad

- Contraseña del administrador con **scrypt**; tokens de agente, códigos de
  setup/alta y sesiones solo como **hash SHA-256** en BD.
- Códigos de setup y de alta de **un solo uso** con caducidad, consumidos en
  transacción con bloqueo de fila.
- Rate limit en memoria: login y setup 10/15 min por IP (+usuario en login),
  alta de agente 20/15 min por IP.
- Cabeceras: CSP estricta (`default-src 'self'`), `nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, etc.
- Límite de cuerpo: 64 KB en general, 512 KB en inventario/MCP.
- Logs JSON con método, ruta, estado y ms. **Nunca** cuerpos, cabeceras ni
  secretos.
- Migraciones idempotentes al arrancar (con advisory lock).

## Probarlo en local con una Postgres temporal

Con Docker (la Postgres es desechable; el servidor corre en el host):

```bash
docker run --rm -d --name agentes-pg -e POSTGRES_PASSWORD=prueba \
  -e POSTGRES_DB=agentes -p 127.0.0.1:55432:5432 postgres:16-alpine

npm ci
DATABASE_URL=postgres://postgres:prueba@127.0.0.1:55432/agentes \
PORT=3940 COOKIE_SECURE=false COOKIE_PATH=/ \
SETUP_CODE=un-codigo-temporal-largo \
npm start
# Panel en http://127.0.0.1:3940/ → setup con ese código → crear agente →
# el código de alta se muestra una vez → alta del agente:
curl -s -H 'Content-Type: application/json' \
  -d '{"code":"alta_...","kitVersion":"1.0.0"}' \
  http://127.0.0.1:3940/api/agents/enroll
# → {"agent":{...},"token":"agt_...","tokenType":"Bearer"}  (una sola vez)
curl -s -H 'Authorization: Bearer agt_...' -H 'Content-Type: application/json' \
  -d '{"kitVersion":"1.0.0","quota":{"usedPercent":35}}' \
  http://127.0.0.1:3940/api/agents/heartbeat
```

Sin Docker, con los binarios de PostgreSQL: `initdb` en una carpeta temporal,
`pg_ctl -o "-p 55432 -c listen_addresses=127.0.0.1" start`, `createdb agentes`
y la misma `DATABASE_URL` apuntando a ese puerto.

Tests:

```bash
npm test   # unitarios sin BD (semáforo, hash, sesión, validación, MCP)
TEST_DATABASE_URL=postgres://postgres:prueba@127.0.0.1:55432/agentes_test npm test
           # + integración completa contra esa BD desechable (debe estar vacía)
```

## Despliegue (referencia, no ejecutado aquí)

```bash
docker build -t plataforma-agentes .
docker run -d --name plataforma-agentes \
  -p 127.0.0.1:3940:3940 \
  -e DATABASE_URL=postgres://... \
  -e SETUP_CODE=... \
  plataforma-agentes
```

nginx (la barra final en `proxy_pass` retira el prefijo `/agentes/`):

```nginx
location /agentes/ {
    proxy_pass http://127.0.0.1:3940/;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

## Estructura

```
Dockerfile  package.json  package-lock.json
src/     server.js (arranque) · app.js (rutas) · store.js (PostgreSQL)
         mcp.js · validation.js · semaphore.js · crypto.js
         session.js · rateLimit.js · views.js · config.js
public/  index.html · app.js · styles.css · favicon.svg   (panel vanilla)
test/    unitarios node:test + integración opcional con TEST_DATABASE_URL
```
