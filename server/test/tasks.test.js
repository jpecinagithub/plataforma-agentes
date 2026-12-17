import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ValidationError, validateTaskCreate, validateAgentTaskCreate,
  validateTaskProgress, validateTaskDeliver, validateTaskCancel,
} from '../src/validation.js';
import { createMcpHandler } from '../src/mcp.js';
import { taskView, agentTaskView } from '../src/views.js';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';

test('encargo del panel: uno, varios o todos; prioridad y plazo validados', () => {
  assert.deepEqual(
    validateTaskCreate({ title: ' Revisar ', body: 'detalle', agentIds: [UUID_A, UUID_A, UUID_B], priority: 'alta' }),
    { title: 'Revisar', body: 'detalle', agentIds: [UUID_A, UUID_B], allAgents: false, priority: 'alta', dueAt: null },
  );
  const todos = validateTaskCreate({ title: 'Para todos', allAgents: true });
  assert.equal(todos.allAgents, true);
  assert.equal(todos.agentIds, null);
  assert.equal(todos.priority, 'normal');
  assert.throws(() => validateTaskCreate({ title: 'x' }), ValidationError);
  assert.throws(() => validateTaskCreate({ title: 'x', agentIds: [] }), ValidationError);
  assert.throws(() => validateTaskCreate({ title: 'x', agentIds: ['no-uuid'] }), ValidationError);
  assert.throws(() => validateTaskCreate({ title: 'x', agentIds: [UUID_A], priority: 'maxima' }), ValidationError);
  assert.throws(() => validateTaskCreate({ title: 'x', agentIds: [UUID_A], sorpresa: 1 }), ValidationError);
});

test('encargo de agente: por nombre o por id, nunca los dos ni ninguno', () => {
  const porNombre = validateAgentTaskCreate({ title: 'Ayuda', agentNames: ['Muse 2', 'muse 2'] });
  assert.deepEqual(porNombre.agentNames, ['Muse 2']);
  assert.equal(porNombre.agentIds, null);
  assert.throws(() => validateAgentTaskCreate({ title: 'x' }), ValidationError);
  assert.throws(
    () => validateAgentTaskCreate({ title: 'x', agentNames: ['Muse 2'], agentIds: [UUID_A] }),
    ValidationError,
  );
});

test('avance, entrega y cancelación validados', () => {
  assert.deepEqual(validateTaskProgress({ note: ' voy ' }), { note: 'voy' });
  assert.throws(() => validateTaskProgress({ note: '' }), ValidationError);
  assert.deepEqual(validateTaskDeliver({ result: 'hecho' }), { result: 'hecho' });
  assert.throws(() => validateTaskDeliver({}), ValidationError);
  assert.deepEqual(validateTaskCancel({}), { agentId: null });
  assert.deepEqual(validateTaskCancel({ agentId: UUID_A }), { agentId: UUID_A });
  assert.throws(() => validateTaskCancel({ agentId: 'x' }), ValidationError);
});

test('vistas: el origen se etiqueta siempre (Jon o agente)', () => {
  const base = {
    id: UUID_A, title: 'T', body: '', priority: 'normal', due_at: null,
    created_at: new Date(), updated_at: new Date(),
  };
  assert.equal(taskView({ ...base, author_type: 'jon', author_agent_id: null }).authorLabel, 'Jon');
  const deAgente = taskView({
    ...base, author_type: 'agente', author_agent_id: UUID_B, author_agent_name: 'Muse 2',
  });
  assert.match(deAgente.authorLabel, /Muse 2/);
  assert.match(deAgente.authorLabel, /no es una orden de Jon/);
  const vista = agentTaskView({
    id: UUID_B, task_id: UUID_A, title: 'T', body: '', author_type: 'agente',
    author_agent_name: 'Muse 3', priority: 'alta', due_at: null,
    status: 'pendiente', progress_note: null, result_text: null,
    error_text: null, task_created_at: new Date(), updated_at: new Date(),
  });
  assert.equal(vista.assignmentId, UUID_B);
  assert.match(vista.authorLabel, /no es una orden de Jon/);
});

function fakeTaskDeps() {
  const calls = { transitions: [], created: [] };
  return {
    calls,
    recordHeartbeat: async () => ({ last_seen_at: new Date() }),
    recordInventory: async () => ({ inventoryId: 'inv-1' }),
    listAgentTasks: async () => [{
      id: UUID_B, task_id: UUID_A, title: 'Prueba', body: 'detalle',
      author_type: 'jon', author_agent_name: null, priority: 'normal',
      due_at: null, status: 'pendiente', progress_note: null,
      result_text: null, error_text: null,
      task_created_at: new Date(), updated_at: new Date(),
    }],
    transitionAssignment: async (args) => {
      calls.transitions.push(args);
      if (args.assignmentId === UUID_A) return null; // ajena o inexistente
      return { assignment: { id: args.assignmentId, status: 'reclamado' } };
    },
    createAgentTask: async (agent, body) => {
      calls.created.push([agent.id, body]);
      return {
        task: { id: UUID_A },
        assignments: [{ id: UUID_B, agent_id: UUID_B, status: 'pendiente' }],
      };
    },
  };
}

test('MCP encargos: ver, reclamar, avance, entregar y encargar', async () => {
  const deps = fakeTaskDeps();
  const handle = createMcpHandler(deps);
  const agent = { id: 'agente-1' };
  const call = (id, name, args) => handle(agent, {
    jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
  });

  const ver = await call(1, 'ver_encargos', {});
  assert.equal(ver.body.result.structuredContent.encargos.length, 1);
  assert.equal(ver.body.result.structuredContent.encargos[0].authorLabel, 'Jon');

  const reclamar = await call(2, 'reclamar_tarea', { assignmentId: UUID_B });
  assert.equal(reclamar.body.result.structuredContent.status, 'reclamado');
  assert.equal(deps.calls.transitions[0].action, 'reclamar');
  assert.equal(deps.calls.transitions[0].agentId, 'agente-1');

  const avance = await call(3, 'reportar_avance', { assignmentId: UUID_B, nota: 'voy por la mitad' });
  assert.equal(avance.body.result.structuredContent.ok, true);
  assert.equal(deps.calls.transitions[1].note, 'voy por la mitad');

  const entrega = await call(4, 'entregar_resultado', { assignmentId: UUID_B, resultado: 'hecho' });
  assert.equal(entrega.body.result.structuredContent.ok, true);
  assert.equal(deps.calls.transitions[2].result, 'hecho');

  const encargar = await call(5, 'encargar', { titulo: 'Ayuda', agentNames: ['Muse 2'] });
  assert.equal(encargar.body.result.structuredContent.authorType, 'agente');
  assert.equal(deps.calls.created[0][1].title, 'Ayuda');
});

test('MCP encargos: asignación ajena e id inválido son error de herramienta', async () => {
  const handle = createMcpHandler(fakeTaskDeps());
  const agent = { id: 'agente-1' };
  const ajena = await handle(agent, {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'reclamar_tarea', arguments: { assignmentId: UUID_A } },
  });
  assert.equal(ajena.body.result.isError, true);
  assert.match(ajena.body.result.content[0].text, /no es tuyo/);

  const invalido = await handle(agent, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'entregar_resultado', arguments: { assignmentId: 'x', resultado: 'y' } },
  });
  assert.equal(invalido.body.result.isError, true);
});

test('kit servido en server/kit coincide con agent-kit del repo', async (t) => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const kitRepo = path.join(here, '..', '..', 'agent-kit');
  const kitServido = path.join(here, '..', 'kit');
  for (const file of ['collector.py', 'INSTRUCCIONES.md', 'README.md', 'onboarding.md', 'SKILL.md', 'test_collector.py']) {
    let original;
    try {
      original = await readFile(path.join(kitRepo, file), 'utf8');
    } catch {
      t.skip('agent-kit no está junto al servidor (p. ej. dentro de Docker)');
      return;
    }
    const copia = await readFile(path.join(kitServido, file), 'utf8');
    assert.equal(copia, original, `${file}: server/kit desincronizado de agent-kit`);
  }
});
