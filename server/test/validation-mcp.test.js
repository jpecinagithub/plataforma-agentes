import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ValidationError, validateSetup, validateAgentCreate, validateHeartbeat, validateInventory,
} from '../src/validation.js';
import { createMcpHandler, MCP_TOOLS } from '../src/mcp.js';

test('setup: exige código, usuario válido y contraseña de 8+', () => {
  assert.deepEqual(
    validateSetup({ code: 'codigo-temporal', username: 'jon', password: 'contraseña-larga' }),
    { code: 'codigo-temporal', username: 'jon', password: 'contraseña-larga' },
  );
  // 8 caracteres exactos: aceptada. 7: rechazada.
  assert.equal(
    validateSetup({ code: 'codigo-temporal', username: 'jon', password: '12345678' }).password,
    '12345678',
  );
  assert.throws(() => validateSetup({ code: 'x', username: 'jon', password: 'contraseña-larga' }), ValidationError);
  assert.throws(() => validateSetup({ code: 'codigo-temporal', username: 'jon', password: '1234567' }), ValidationError);
  assert.throws(() => validateSetup({ code: 'codigo-temporal', username: 'jon', password: 'corta' }), ValidationError);
  assert.throws(() => validateSetup({ code: 'codigo-temporal', username: 'jon con espacios', password: 'contraseña-larga' }), ValidationError);
});

test('crear agente: nombre obligatorio, etiquetas deduplicadas, sin campos extra', () => {
  assert.deepEqual(
    validateAgentCreate({ name: ' Muse 1 ', role: 'Coordinador', tags: ['código', 'código', 'vídeo'] }),
    { name: 'Muse 1', role: 'Coordinador', tags: ['código', 'vídeo'] },
  );
  assert.throws(() => validateAgentCreate({ role: 'x' }), ValidationError);
  assert.throws(() => validateAgentCreate({ name: 'Muse 1', token: 'inventado' }), ValidationError);
});

test('latido: cupo fuera de 0-100 se rechaza', () => {
  assert.equal(validateHeartbeat({ quota: { usedPercent: 42 } }).quota.usedPercent, 42);
  assert.throws(() => validateHeartbeat({ quota: { usedPercent: 101 } }), ValidationError);
  assert.throws(() => validateHeartbeat({ sorpresa: true }), ValidationError);
});

test('correo de cuenta: opcional, validado y normalizado a minúsculas', () => {
  assert.equal(validateHeartbeat({}).accountEmail, null);
  assert.equal(
    validateHeartbeat({ accountEmail: ' Agente@Ejemplo.com ' }).accountEmail,
    'agente@ejemplo.com',
  );
  assert.equal(
    validateInventory({ accountEmail: 'agente@ejemplo.com' }).accountEmail,
    'agente@ejemplo.com',
  );
  assert.throws(() => validateHeartbeat({ accountEmail: 'no-es-correo' }), ValidationError);
  assert.throws(() => validateInventory({ accountEmail: 'a@b' }), ValidationError);
});

test('inventario: normaliza las dos listas de software y los alias', () => {
  const inv = validateInventory({
    kitVersion: '1.0.0',
    quota: { usedPercent: 35, resetsAt: '2026-12-21T07:00:00Z' },
    disk: { totalBytes: 1000, usedBytes: 400, freeBytes: 600 },
    software: {
      system: [{ name: 'Node', version: '24' }],
      userInstalled: ['Godot'],
    },
    projects: [{ name: 'logrono-juego', sizeBytes: 123, repo: { branch: 'main', dirty: true } }],
    folders: [{ path: 'workspace/logrono-juego', sizeBytes: 123 }],
    connectors: ['Gmail'],
    scheduledTasks: [{ name: 'informe-diario', schedule: '07:00' }],
  });
  assert.equal(inv.software.deSerie[0].name, 'Node');
  assert.deepEqual(inv.software.instaladoPorUsuario[0],
    { name: 'Godot', version: null, sizeBytes: null, path: null });
  assert.equal(inv.projects[0].repo.dirty, true);
  assert.equal(inv.connectors[0].name, 'Gmail');
});

test('inventario: rechaza secretos, campos desconocidos y excesos', () => {
  assert.throws(() => validateInventory({ folders: [{ path: 'workspace/.env' }] }), ValidationError);
  assert.throws(() => validateInventory({ projects: [{ name: 'x', path: '~/.ssh/id_rsa' }] }), ValidationError);
  assert.throws(() => validateInventory({ campoInventado: 1 }), ValidationError);
  assert.throws(() => validateInventory({ disk: { totalBytes: 10, usedBytes: 11 } }), ValidationError);
  assert.throws(
    () => validateInventory({ folders: Array.from({ length: 2001 }, (_, i) => ({ path: `c/${i}` })) }),
    ValidationError,
  );
  assert.throws(() => validateInventory({ reportedAt: '2999-01-01T00:00:00Z' }), ValidationError);
  assert.throws(() => validateInventory('no-soy-un-objeto'), ValidationError);
});

function fakeDeps() {
  const calls = { heartbeat: [], inventory: [] };
  return {
    calls,
    recordHeartbeat: async (agentId, data) => {
      calls.heartbeat.push([agentId, data]);
      return { last_seen_at: new Date('2026-12-17T10:00:00Z') };
    },
    recordInventory: async (agentId, inventory) => {
      calls.inventory.push([agentId, inventory]);
      return { inventoryId: 'inv-1' };
    },
    listAgentTasks: async () => [],
    transitionAssignment: async () => null,
    createAgentTask: async () => ({ error: 'x', message: 'x' }),
  };
}

test('MCP: initialize, tools/list y ping', async () => {
  const handle = createMcpHandler(fakeDeps());
  const agent = { id: 'agente-1' };
  const init = await handle(agent, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.serverInfo.name, 'plataforma-agentes');
  assert.equal(init.body.result.protocolVersion, '2025-03-26');

  const list = await handle(agent, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.body.result.tools.map((t) => t.name),
    ['dar_senal', 'ver_encargos', 'reclamar_tarea', 'reportar_avance',
     'entregar_resultado', 'encargar', 'reportar_inventario']);
  assert.equal(MCP_TOOLS.length, 7);

  const notif = await handle(agent, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.deepEqual(notif, { status: 202, body: null });
});

test('MCP: ver_encargos sin encargos devuelve [] y dar_senal registra latido', async () => {
  const deps = fakeDeps();
  const handle = createMcpHandler(deps);
  const agent = { id: 'agente-1' };

  const encargos = await handle(agent, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'ver_encargos', arguments: {} },
  });
  assert.deepEqual(encargos.body.result.structuredContent, { encargos: [] });

  const senal = await handle(agent, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'dar_senal', arguments: { kitVersion: '1.0.0', quota: { usedPercent: 10 } } },
  });
  assert.equal(senal.body.result.structuredContent.ok, true);
  assert.equal(deps.calls.heartbeat[0][1].kitVersion, '1.0.0');
});

test('MCP: reportar_inventario acepta paquete directo o bajo «inventario»', async () => {
  const deps = fakeDeps();
  const handle = createMcpHandler(deps);
  const agent = { id: 'agente-1' };
  const paquete = { software: { deSerie: ['Node'] } };

  const directo = await handle(agent, {
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'reportar_inventario', arguments: paquete },
  });
  assert.equal(directo.body.result.structuredContent.inventoryId, 'inv-1');

  const envuelto = await handle(agent, {
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'reportar_inventario', arguments: { inventario: paquete } },
  });
  assert.equal(envuelto.body.result.structuredContent.ok, true);
  assert.equal(deps.calls.inventory.length, 2);
});

test('MCP: errores JSON-RPC y de validación bien formados', async () => {
  const handle = createMcpHandler(fakeDeps());
  const agent = { id: 'agente-1' };

  const desconocido = await handle(agent, { jsonrpc: '2.0', id: 7, method: 'no/existe' });
  assert.equal(desconocido.body.error.code, -32601);

  const herramienta = await handle(agent, {
    jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'volar', arguments: {} },
  });
  assert.equal(herramienta.body.error.code, -32602);

  const invalido = await handle(agent, {
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'dar_senal', arguments: { quota: { usedPercent: 500 } } },
  });
  assert.equal(invalido.body.result.isError, true);

  const basura = await handle(agent, { hola: 'mundo' });
  assert.equal(basura.body.error.code, -32600);
});
