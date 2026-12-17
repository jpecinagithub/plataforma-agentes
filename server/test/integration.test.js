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

    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const attachmentsDir = await mkdtemp(`${tmpdir()}/agentes-adjuntos-`);
    const config = {
      databaseUrl: TEST_DATABASE_URL, port: 0, host: '127.0.0.1',
      cookieSecure: true, cookiePath: '/agentes/', setupCode: null,
      setupTtlHours: 24, enrollTtlHours: 72, trustProxy: false,
      attachmentsDir,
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
        accountEmail: 'agente@ejemplo.com',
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
    assert.equal(r.json.agents[0].accountEmail, 'agente@ejemplo.com');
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
    // Al alta se le dejó la tarea de prueba de incorporación.
    assert.equal(r.json.result.structuredContent.encargos.length, 1);
    assert.match(r.json.result.structuredContent.encargos[0].title, /prueba de incorporación/i);
    r = await call('/api/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    });
    assert.equal(r.status, 401);

    // ---------- Fase 2: encargos ----------
    // Segundo agente de prueba con su alta y su tarea de prueba automática
    r = await call('/api/agents', {
      method: 'POST', headers: auth, body: { name: 'Muse 2', role: 'Vídeo' },
    });
    assert.equal(r.status, 201);
    const agent2Id = r.json.agent.id;
    r = await call('/api/agents/enroll', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: { code: r.json.enrollCode, kitVersion: '2.0.0' },
    });
    assert.equal(r.status, 200);
    const bearer2 = { Authorization: `Bearer ${r.json.token}`, 'Content-Type': 'application/json' };

    // Cada agente ve solo su tarea de prueba
    r = await call('/api/agents/tasks', { headers: bearer });
    assert.equal(r.json.encargos.length, 1);
    const prueba1 = r.json.encargos[0];
    assert.equal(prueba1.authorLabel, 'Jon');
    r = await call('/api/agents/tasks', { headers: bearer2 });
    assert.equal(r.json.encargos.length, 1);
    const prueba2 = r.json.encargos[0];
    assert.notEqual(prueba1.assignmentId, prueba2.assignmentId);

    // Aislamiento: Muse 2 no puede reclamar la asignación de Muse 1
    r = await call(`/api/agents/tasks/${prueba1.assignmentId}/claim`, {
      method: 'POST', headers: bearer2, body: {},
    });
    assert.equal(r.status, 404);

    // Ida y vuelta de la prueba: reclamar → avance → entregar
    r = await call(`/api/agents/tasks/${prueba1.assignmentId}/claim`, {
      method: 'POST', headers: bearer, body: {},
    });
    assert.equal(r.json.assignment.status, 'reclamado');
    r = await call(`/api/agents/tasks/${prueba1.assignmentId}/claim`, {
      method: 'POST', headers: bearer, body: {},
    });
    assert.equal(r.status, 409); // ya reclamado
    r = await call(`/api/agents/tasks/${prueba1.assignmentId}/progress`, {
      method: 'POST', headers: bearer, body: { note: 'Kit instalado, creando la tarea diaria' },
    });
    assert.equal(r.json.assignment.status, 'en_curso');
    r = await call(`/api/agents/tasks/${prueba1.assignmentId}/deliver`, {
      method: 'POST', headers: bearer,
      body: { result: 'Kit 2.0.0, instrucciones 2, tarea diaria 7:00, inventario con cupo real.' },
    });
    assert.equal(r.json.assignment.status, 'entregado');
    r = await call(`/api/agents/tasks/${prueba1.assignmentId}/deliver`, {
      method: 'POST', headers: bearer, body: { result: 'otra vez' },
    });
    assert.equal(r.status, 409); // terminal

    // Difusión de Jon a los dos agentes
    r = await call('/api/tasks', {
      method: 'POST', headers: auth,
      body: {
        title: 'Revisar el estado del equipo', body: 'Cada uno lo suyo.',
        agentIds: [agentId, agent2Id], priority: 'alta',
        dueAt: '2026-12-20T12:00:00Z',
      },
    });
    assert.equal(r.status, 201);
    assert.equal(r.json.task.authorType, 'jon');
    assert.equal(r.json.task.assignments.length, 2);
    const difusionId = r.json.task.id;

    // Sin sesión no hay encargos del panel; destinatario inválido se rechaza
    assert.equal((await call('/api/tasks')).status, 401);
    r = await call('/api/tasks', {
      method: 'POST', headers: auth,
      body: { title: 'x', agentIds: ['99999999-9999-4999-8999-999999999999'] },
    });
    assert.equal(r.status, 400);

    // Muse 2 atiende la difusión por MCP; Muse 1 la deja pendiente
    r = await call('/api/agents/tasks', { headers: bearer2 });
    const difusion2 = r.json.encargos.find((e) => e.taskId === difusionId);
    assert.ok(difusion2);
    r = await call('/api/mcp', {
      method: 'POST', headers: bearer2,
      body: {
        jsonrpc: '2.0', id: 10, method: 'tools/call',
        params: { name: 'entregar_resultado', arguments: { assignmentId: difusion2.assignmentId, resultado: 'Revisado: todo en orden.' } },
      },
    });
    assert.equal(r.json.result.structuredContent.status, 'entregado');

    // Matriz del panel: una entrega y un pendiente en la difusión
    r = await call('/api/tasks', { headers: auth });
    const difusion = r.json.tasks.find((t) => t.id === difusionId);
    const estados = Object.fromEntries(
      difusion.assignments.map((a) => [a.agentName, a.status]),
    );
    assert.deepEqual(estados, { 'Muse 1': 'pendiente', 'Muse 2': 'entregado' });

    // Encargo de agente a agente: autor marcado, no es orden de Jon
    r = await call('/api/agents/tasks', {
      method: 'POST', headers: bearer,
      body: { title: 'Échame una mano con el vídeo', agentNames: ['Muse 2'] },
    });
    assert.equal(r.status, 201);
    assert.equal(r.json.task.authorType, 'agente');
    assert.match(r.json.task.authorLabel, /no es una orden de Jon/);
    r = await call('/api/agents/tasks', { headers: bearer2 });
    const deCompanero = r.json.encargos.find((e) => e.title.includes('vídeo'));
    assert.match(deCompanero.authorLabel, /Muse 1/);

    // Encargarse a uno mismo y a un nombre inexistente se rechaza
    r = await call('/api/agents/tasks', {
      method: 'POST', headers: bearer,
      body: { title: 'yo mismo', agentNames: ['Muse 1'] },
    });
    assert.equal(r.status, 400);
    r = await call('/api/agents/tasks', {
      method: 'POST', headers: bearer,
      body: { title: 'fantasma', agentNames: ['Muse 99'] },
    });
    assert.equal(r.status, 400);

    // Directorio de agentes
    r = await call('/api/agents/peers', { headers: bearer });
    assert.deepEqual(r.json.agents.map((a) => a.name), ['Muse 1', 'Muse 2']);

    // Cancelación de Jon: solo la asignación abierta de Muse 1 en la difusión
    r = await call(`/api/tasks/${difusionId}/cancel`, {
      method: 'POST', headers: auth, body: { agentId },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.cancelled, 1);
    const trasCancelar = Object.fromEntries(
      r.json.task.assignments.map((a) => [a.agentName, a.status]),
    );
    assert.deepEqual(trasCancelar, { 'Muse 1': 'cancelado', 'Muse 2': 'entregado' });
    assert.ok(r.json.task.events.some((e) => e.kind === 'cancelado' && e.actorType === 'jon'));
    assert.ok(r.json.task.events.some((e) => e.kind === 'entregado'));

    // Difusión a todos
    r = await call('/api/tasks', {
      method: 'POST', headers: auth, body: { title: 'Para todos', allAgents: true },
    });
    assert.equal(r.status, 201);
    assert.equal(r.json.task.assignments.length, 2);


    // ---------- Adjuntos de encargos ----------
    // Encargo solo para Muse 1 con foto y PDF; Muse 2 queda fuera.
    r = await call('/api/tasks', {
      method: 'POST', headers: auth,
      body: { title: 'Mira esta foto', body: 'Detalle con adjuntos', agentIds: [agentId] },
    });
    assert.equal(r.status, 201);
    const conAdjuntosId = r.json.task.id;
    const upload = async (taskId, name, type, content, headers = auth) => {
      const res = await fetch(`${base}/api/tasks/${taskId}/attachments`, {
        method: 'POST',
        headers: { ...headers, 'x-file-name': encodeURIComponent(name), 'Content-Type': type },
        body: content,
      });
      const text = await res.text();
      return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
    };
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    r = await upload(conAdjuntosId, 'foto de la cima.png', 'image/png', pngBytes);
    assert.equal(r.status, 201);
    assert.equal(r.json.attachment.originalName, 'foto de la cima.png');
    assert.equal(r.json.attachment.isImage, true);
    assert.ok(!JSON.stringify(r.json).includes('storage'));
    const fotoId = r.json.attachment.id;
    r = await upload(conAdjuntosId, 'informe.pdf', 'application/pdf', Buffer.from('%PDF-falso'));
    assert.equal(r.status, 201);

    // Tipos rechazados y sin sesión
    r = await upload(conAdjuntosId, 'programa.exe', 'application/octet-stream', Buffer.from('MZ'));
    assert.equal(r.status, 415);
    r = await upload(conAdjuntosId, 'foto.png', 'application/pdf', pngBytes);
    assert.equal(r.status, 415);
    r = await upload(conAdjuntosId, 'foto.png', 'image/png', pngBytes,
      { 'x-agentes-panel': '1' });
    assert.equal(r.status, 401);
    assert.equal((await fetch(`${base}/api/tasks/${conAdjuntosId}/attachments/${fotoId}`)).status, 401);
    assert.equal((await fetch(`${base}/api/agents/attachments/${fotoId}`)).status, 401);

    // El detalle del panel y la vista del agente incluyen los adjuntos
    r = await call(`/api/tasks/${conAdjuntosId}`, { headers: auth });
    assert.equal(r.json.task.attachments.length, 2);
    r = await call('/api/agents/tasks', { headers: bearer });
    const mio = r.json.encargos.find((e) => e.taskId === conAdjuntosId);
    assert.equal(mio.attachments.length, 2);
    assert.equal(mio.attachments[0].originalName, 'foto de la cima.png');
    // Muse 2 no lo ve en su buzón
    r = await call('/api/agents/tasks', { headers: bearer2 });
    assert.ok(!r.json.encargos.some((e) => e.taskId === conAdjuntosId));

    // Descarga: panel con sesión y agente destinatario; el otro, 404
    let res = await fetch(`${base}/api/tasks/${conAdjuntosId}/attachments/${fotoId}`,
      { headers: { Cookie: session } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition'), /foto%20de%20la%20cima\.png/);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), pngBytes);
    res = await fetch(`${base}/api/agents/attachments/${fotoId}`,
      { headers: { Authorization: bearer.Authorization } });
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), pngBytes);
    res = await fetch(`${base}/api/agents/attachments/${fotoId}`,
      { headers: { Authorization: bearer2.Authorization } });
    assert.equal(res.status, 404);

    // MCP ver_encargos también lleva los adjuntos
    r = await call('/api/mcp', {
      method: 'POST', headers: bearer,
      body: { jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'ver_encargos', arguments: {} } },
    });
    const porMcp = r.json.result.structuredContent.encargos.find((e) => e.taskId === conAdjuntosId);
    assert.equal(porMcp.attachments.length, 2);

    // Límite de 10 adjuntos por encargo
    for (let i = 0; i < 8; i += 1) {
      r = await upload(conAdjuntosId, `nota-${i}.txt`, 'text/plain', Buffer.from('x'));
      assert.equal(r.status, 201);
    }
    r = await upload(conAdjuntosId, 'una-mas.txt', 'text/plain', Buffer.from('x'));
    assert.equal(r.status, 400);
    assert.match(r.json.error.message, /10 adjuntos/);

    // Kit descargable sin sesión y sin secretos
    const kitRes = await fetch(`${base}/kit/collector.py`);
    assert.equal(kitRes.status, 200);
    assert.match(await kitRes.text(), /KIT_VERSION = "2\.2\.0"/);
    assert.equal((await fetch(`${base}/kit/config.local.json`)).status, 404);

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
    const token1Nuevo = r.json.token;

    // ---------- Borrar agentes (papelera) ----------
    // Pendiente de alta: sin sesión 401, sin cabecera del panel 403,
    // con sesión se borra y su código de alta deja de valer.
    r = await call('/api/agents', {
      method: 'POST', headers: auth, body: { name: 'Muse 6' },
    });
    assert.equal(r.status, 201);
    const pendienteId = r.json.agent.id;
    const pendienteCode = r.json.enrollCode;
    assert.equal((await call(`/api/agents/${pendienteId}`, {
      method: 'DELETE', headers: { 'x-agentes-panel': '1' },
    })).status, 401);
    assert.equal((await call(`/api/agents/${pendienteId}`, {
      method: 'DELETE', headers: { Cookie: session },
    })).status, 403);
    r = await call(`/api/agents/${pendienteId}`, { method: 'DELETE', headers: auth });
    assert.equal(r.status, 200);
    assert.equal(r.json.deleted.name, 'Muse 6');
    assert.equal(r.json.deleted.status, 'pendiente_alta');
    r = await call('/api/agents', { headers: auth });
    assert.ok(!r.json.agents.some((a) => a.id === pendienteId));
    r = await call('/api/agents/enroll', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: { code: pendienteCode },
    });
    assert.equal(r.status, 401);
    // Borrar lo que no existe: 404
    assert.equal((await call(`/api/agents/${pendienteId}`, {
      method: 'DELETE', headers: auth,
    })).status, 404);

    // Activo (Muse 2): su token deja de valer en API y MCP, sus
    // asignaciones desaparecen y los encargos de los demás se quedan.
    r = await call(`/api/agents/${agent2Id}`, { method: 'DELETE', headers: auth });
    assert.equal(r.status, 200);
    assert.equal(r.json.deleted.status, 'activo');
    r = await call('/api/agents/heartbeat', { method: 'POST', headers: bearer2, body: {} });
    assert.equal(r.status, 401);
    r = await call('/api/mcp', {
      method: 'POST', headers: bearer2,
      body: { jsonrpc: '2.0', id: 30, method: 'tools/list' },
    });
    assert.equal(r.status, 401);
    r = await call('/api/tasks', { headers: auth });
    const difusionTrasBorrar = r.json.tasks.find((t) => t.id === difusionId);
    assert.deepEqual(
      difusionTrasBorrar.assignments.map((a) => a.agentName), ['Muse 1'],
    );
    assert.equal(difusionTrasBorrar.assignments[0].status, 'cancelado');

    // Activo con inventario y adjuntos (Muse 1, re-registrado arriba):
    // caen su inventario/asignaciones; los encargos y adjuntos de Jon
    // se quedan, y el encargo que él dejó a otro queda sin autor.
    const bearer1Nuevo = {
      Authorization: `Bearer ${token1Nuevo}`, 'Content-Type': 'application/json',
    };
    r = await call('/api/tasks', { headers: auth });
    const conAdjuntosAntes = r.json.tasks.find((t) => t.id === conAdjuntosId);
    assert.equal(conAdjuntosAntes.attachments.length, 10);
    r = await call(`/api/agents/${agentId}`, { method: 'DELETE', headers: auth });
    assert.equal(r.status, 200);
    r = await call('/api/agents', { headers: auth });
    assert.deepEqual(r.json.agents, []);
    r = await call('/api/tasks', { headers: auth });
    const conAdjuntosDespues = r.json.tasks.find((t) => t.id === conAdjuntosId);
    assert.ok(conAdjuntosDespues, 'el encargo con adjuntos se queda');
    assert.equal(conAdjuntosDespues.attachments.length, 10);
    assert.deepEqual(conAdjuntosDespues.assignments, []);
    const deAgenteBorrado = r.json.tasks.find((t) => t.title.includes('vídeo'));
    assert.ok(deAgenteBorrado, 'el encargo que dejó el agente borrado se queda');
    assert.equal(deAgenteBorrado.authorType, 'agente');
    assert.match(deAgenteBorrado.authorLabel, /desconocido/);
    // La foto adjunta sigue descargable con sesión del panel
    res = await fetch(`${base}/api/tasks/${conAdjuntosId}/attachments/${fotoId}`,
      { headers: { Cookie: session } });
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), pngBytes);
    r = await call('/api/agents/heartbeat', {
      method: 'POST', headers: bearer1Nuevo, body: {},
    });
    assert.equal(r.status, 401);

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
