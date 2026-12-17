// Integración de extremo a extremo contra una PostgreSQL temporal.
// Solo corre si se define TEST_DATABASE_URL (una BD desechable: el test
// crea el admin y agentes de prueba). Sin ella, se salta y `npm test`
// sigue siendo unitario y sin BD.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

test('flujo completo: setup → login → alta → inventario → MCP → revocación',
  { skip: TEST_DATABASE_URL ? false : 'define TEST_DATABASE_URL con una Postgres temporal para correrlo' },
  async (t) => {
    const { createPool, createStore } = await import('../src/store.js');
    const { createApp } = await import('../src/app.js');
    const { hashSecret } = await import('../src/crypto.js');

    const pool = await createPool(TEST_DATABASE_URL);
    const store = createStore(pool);
    await store.migrate();
    await store.migrate(); // migraciones idempotentes

    const setupCode = 'codigo-setup-de-prueba-1234';
    const registered = await store.ensureSetupCode(
      hashSecret(setupCode), new Date(Date.now() + 60 * 60 * 1000),
    );
    assert.equal(registered, true, 'la BD temporal debe estar vacía de admins');

    const config = {
      databaseUrl: TEST_DATABASE_URL, port: 0, host: '127.0.0.1',
      cookieSecure: true, cookiePath: '/agentes/', setupCode: null,
      setupTtlHours: 24, enrollTtlHours: 72, trustProxy: false,
    };
    const server = http.createServer(createApp({ store, config, logger: { log() {}, error() {} } }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    t.after(async () => {
      server.close();
      await pool.end();
    });

    const panel = { 'x-agentes-panel': '1', 'Content-Type': 'application/json' };
    const call = async (path, { method = 'GET', headers = {}, body } = {}) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
    };

    // Salud y estado inicial
    assert.equal((await call('/health')).json.ok, true);
    let r = await call('/api/setup/status');
    assert.deepEqual(r.json, { needsSetup: true, setupAvailable: true });

    // Setup con código malo, luego bueno
    r = await call('/api/setup', {
      method: 'POST', headers: panel,
      body: { code: 'codigo-equivocado', username: 'jon', password: 'contraseña-larga-de-prueba' },
    });
    assert.equal(r.status, 401);
    r = await call('/api/setup', {
      method: 'POST', headers: panel,
      body: { code: setupCode, username: 'jon', password: 'contraseña-larga-de-prueba' },
    });
    assert.equal(r.status, 201);
    const cookie = r.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /Path=\/agentes\//);
    const session = cookie.split(';')[0];
    const auth = { ...panel, Cookie: session };

    // Setup desactivado tras crear el admin
    r = await call('/api/setup/status');
    assert.deepEqual(r.json, { needsSetup: false, setupAvailable: false });
    r = await call('/api/setup', {
      method: 'POST', headers: panel,
      body: { code: setupCode, username: 'otro', password: 'contraseña-larga-de-prueba' },
    });
    assert.equal(r.status, 409);

    // Sin sesión no hay listado; con sesión, vacío honesto
    assert.equal((await call('/api/agents')).status, 401);
    r = await call('/api/agents', { headers: auth });
    assert.deepEqual(r.json.agents, []);

    // Crear agente: código de alta una sola vez
    r = await call('/api/agents', {
      method: 'POST', headers: auth,
      body: { name: 'Muse 1', role: 'Coordinador', tags: ['código'] },
    });
    assert.equal(r.status, 201);
    const agentId = r.json.agent.id;
    const enrollCode = r.json.enrollCode;
    assert.ok(enrollCode.startsWith('alta_'));
    assert.equal(r.json.agent.semaphore.color, 'rojo'); // nunca ha dado señal
    assert.ok(!JSON.stringify(r.json.agent).includes('hash'));

    // Duplicado de nombre
    r = await call('/api/agents', { method: 'POST', headers: auth, body: { name: 'muse 1' } });
    assert.equal(r.status, 409);

    // Alta del agente: token una sola vez; el código no se puede reusar
    r = await call('/api/agents/enroll', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: { code: enrollCode, kitVersion: '1.0.0' },
    });
    assert.equal(r.status, 200);
    const token = r.json.token;
    assert.ok(token.startsWith('agt_'));
    r = await call('/api/agents/enroll', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: { code: enrollCode },
    });
    assert.equal(r.status, 401);

    const bearer = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // Latido e inventario
    r = await call('/api/agents/heartbeat', {
      method: 'POST', headers: bearer, body: { currentTask: 'prueba', quota: { usedPercent: 20 } },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.semaphore.color, 'verde');

    r = await call('/api/agents/inventory', {
      method: 'POST', headers: bearer,
      body: {
        kitVersion: '1.0.0',
        quota: { usedPercent: 25 },
        disk: { totalBytes: 1000, usedBytes: 250, freeBytes: 750 },
        software: { deSerie: ['Node'], instaladoPorUsuario: [{ name: 'Godot', version: '4.3' }] },
        projects: [{ name: 'plataforma-agentes', sizeBytes: 100 }],
        folders: [{ path: 'workspace/plataforma-agentes', sizeBytes: 100 }],
      },
    });
    assert.equal(r.status, 201);
    assert.equal(r.json.agent.software.instaladoPorUsuario[0].name, 'Godot');

    // Inventario inválido y sin token
    r = await call('/api/agents/inventory', {
      method: 'POST', headers: bearer, body: { quota: { usedPercent: 200 } },
    });
    assert.equal(r.status, 400);
    r = await call('/api/agents/heartbeat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: {},
    });
    assert.equal(r.status, 401);

    // Cuerpo por encima del límite de inventario (512 KB): 413
    const big = await fetch(`${base}/api/agents/inventory`, {
      method: 'POST', headers: bearer,
      body: JSON.stringify({ currentTask: 'x'.repeat(600 * 1024) }),
    });
    assert.equal(big.status, 413);

    // Listado y detalle con sesión
    r = await call('/api/agents', { headers: auth });
    assert.equal(r.json.agents.length, 1);
    assert.equal(r.json.agents[0].semaphore.color, 'verde');
    assert.equal(r.json.agents[0].quota.usedPercent, 25);
    r = await call(`/api/agents/${agentId}`, { headers: auth });
    assert.equal(r.json.agent.inventory.projects[0].name, 'plataforma-agentes');
    assert.ok(r.json.agent.signals.length >= 3);

    // MCP con Bearer
    r = await call('/api/mcp', {
      method: 'POST', headers: bearer,
      body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    });
    assert.equal(r.json.result.serverInfo.name, 'plataforma-agentes');
    r = await call('/api/mcp', {
      method: 'POST', headers: bearer,
      body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ver_encargos', arguments: {} } },
    });
    assert.deepEqual(r.json.result.structuredContent, { encargos: [] });
    r = await call('/api/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    });
    assert.equal(r.status, 401);

    // Revocar: el token deja de valer; nuevo código permite re-registrarse
    r = await call(`/api/agents/${agentId}/revoke-token`, { method: 'POST', headers: auth, body: {} });
    assert.equal(r.status, 200);
    assert.equal(r.json.agent.hasToken, false);
    r = await call('/api/agents/heartbeat', { method: 'POST', headers: bearer, body: {} });
    assert.equal(r.status, 401);

    r = await call(`/api/agents/${agentId}/enroll-code`, { method: 'POST', headers: auth, body: {} });
    assert.equal(r.status, 200);
    const newCode = r.json.enrollCode;
    r = await call('/api/agents/enroll', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: { code: newCode },
    });
    assert.equal(r.status, 200);
    assert.notEqual(r.json.token, token);

    // Login correcto e incorrecto, y logout
    r = await call('/api/login', {
      method: 'POST', headers: panel,
      body: { username: 'jon', password: 'contraseña-equivocada' },
    });
    assert.equal(r.status, 401);
    r = await call('/api/login', {
      method: 'POST', headers: panel,
      body: { username: 'jon', password: 'contraseña-larga-de-prueba' },
    });
    assert.equal(r.status, 200);
    const session2 = r.headers.get('set-cookie').split(';')[0];
    r = await call('/api/logout', {
      method: 'POST', headers: { ...panel, Cookie: session2 }, body: {},
    });
    assert.equal(r.status, 200);
    r = await call('/api/me', { headers: { Cookie: session2 } });
    assert.equal(r.status, 401);
  });
