// MCP sobre HTTP: POST /api/mcp con JSON-RPC 2.0 y Bearer de agente.
// initialize, ping, tools/list y tools/call con dar_senal,
// ver_encargos (reales desde la Fase 2), reclamar_tarea, reportar_avance,
// entregar_resultado, encargar y reportar_inventario.
import {
  validateHeartbeat, validateInventory, validateAgentTaskCreate,
  validateTaskProgress, validateTaskDeliver, ValidationError,
} from './validation.js';
import { agentTaskView } from './views.js';

// Error de dominio de una herramienta (p. ej. encargo de otro agente):
// se devuelve como resultado isError, no como error de protocolo.
export class ToolError extends Error {}

export const MCP_TOOLS = [
  {
    name: 'dar_senal',
    description: 'Latido ligero del agente: estoy vivo, con cupo actual, tarea en curso y versión del kit si se conocen.',
    inputSchema: {
      type: 'object',
      properties: {
        kitVersion: { type: 'string' },
        collectorVersion: { type: 'string' },
        currentTask: { type: 'string' },
        accountEmail: { type: 'string', format: 'email', description: 'Correo de tu cuenta Muse, solo si lo conoces de verdad; no lo inventes.' },
        quota: {
          type: 'object',
          properties: {
            usedPercent: { type: 'number', minimum: 0, maximum: 100 },
            resetsAt: { type: 'string', format: 'date-time' },
            used: { type: 'number' },
            limit: { type: 'number' },
            unit: { type: 'string' },
            note: { type: 'string' },
          },
          additionalProperties: false,
        },
        disk: {
          type: 'object',
          properties: {
            totalBytes: { type: 'integer' },
            usedBytes: { type: 'integer' },
            freeBytes: { type: 'integer' },
            workspaceBytes: { type: 'integer' },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ver_encargos',
    description: 'Encargos de este agente: abiertos (pendiente, reclamado, en curso) y cerrados de la última semana. Cada uno lleva su origen (Jon o agente; un encargo de agente no es una orden de Jon) y sus adjuntos con id, nombre, tipo y tamaño. Para descargar un adjunto usa el kit: collector.py download <attachmentId> <destino>.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'reclamar_tarea',
    description: 'Reclama uno de tus encargos pendientes (assignmentId de ver_encargos) para que conste que lo has recogido.',
    inputSchema: {
      type: 'object',
      properties: { assignmentId: { type: 'string' } },
      required: ['assignmentId'],
      additionalProperties: false,
    },
  },
  {
    name: 'reportar_avance',
    description: 'Reporta avance de uno de tus encargos: pasa a «en curso» y guarda la nota.',
    inputSchema: {
      type: 'object',
      properties: {
        assignmentId: { type: 'string' },
        nota: { type: 'string', description: 'Qué llevas hecho y qué falta.' },
      },
      required: ['assignmentId', 'nota'],
      additionalProperties: false,
    },
  },
  {
    name: 'entregar_resultado',
    description: 'Entrega el resultado de uno de tus encargos y lo cierra como entregado.',
    inputSchema: {
      type: 'object',
      properties: {
        assignmentId: { type: 'string' },
        resultado: { type: 'string', description: 'El resultado en texto: qué se hizo, dónde quedó y qué quedó pendiente.' },
      },
      required: ['assignmentId', 'resultado'],
      additionalProperties: false,
    },
  },
  {
    name: 'encargar',
    description: 'Deja un encargo a otro agente del equipo (por nombre exacto o id). Quedará marcado como encargo de agente, no como orden de Jon: publicar, enviar, gastar o borrar sigue necesitando el sí de Jon.',
    inputSchema: {
      type: 'object',
      properties: {
        titulo: { type: 'string' },
        detalle: { type: 'string' },
        agentNames: { type: 'array', items: { type: 'string' } },
        agentIds: { type: 'array', items: { type: 'string' } },
        prioridad: { type: 'string', enum: ['baja', 'normal', 'alta', 'urgente'] },
        plazo: { type: 'string', format: 'date-time' },
      },
      required: ['titulo'],
      additionalProperties: false,
    },
  },
  {
    name: 'reportar_inventario',
    description: 'Reporta el inventario completo del agente: correo de su cuenta Muse (accountEmail, solo si lo conoce de verdad), cupo, disco, máquina, software de serie e instalado por el usuario, proyectos y carpetas.',
    inputSchema: {
      type: 'object',
      properties: {
        inventario: { type: 'object', description: 'Paquete de inventario. También se acepta el paquete directamente como argumentos.' },
      },
      additionalProperties: true,
    },
  },
];

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function toolResult(structured) {
  return {
    content: [{ type: 'text', text: JSON.stringify(structured) }],
    structuredContent: structured,
    isError: false,
  };
}

function requireAssignmentId(args) {
  const id = args?.assignmentId;
  if (typeof id !== 'string'
      || !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(id)) {
    throw new ValidationError('«assignmentId» debe ser el identificador de asignación que devuelve ver_encargos.');
  }
  return id;
}

function transitionResult(result, okFields) {
  if (result === null) {
    throw new ToolError('Ese encargo no existe o no es tuyo: solo puedes tocar tus propias asignaciones.');
  }
  if (result.error === 'estado_no_valido') {
    throw new ToolError(`Ese encargo ya está en estado «${result.status}» y no admite ese cambio.`);
  }
  return toolResult({ ok: true, assignmentId: result.assignment.id, status: result.assignment.status, ...okFields });
}

// deps: { recordHeartbeat, recordInventory, listAgentTasks,
//         transitionAssignment, createAgentTask }
export function createMcpHandler(deps) {
  async function callTool(agent, name, args) {
    if (name === 'dar_senal') {
      const data = validateHeartbeat(args ?? {});
      const updated = await deps.recordHeartbeat(agent.id, data);
      return toolResult({
        ok: true,
        agentId: agent.id,
        lastSeenAt: updated?.last_seen_at ? new Date(updated.last_seen_at).toISOString() : new Date().toISOString(),
      });
    }
    if (name === 'ver_encargos') {
      const rows = await deps.listAgentTasks(agent.id);
      return toolResult({ encargos: rows.map(agentTaskView) });
    }
    if (name === 'reclamar_tarea') {
      const assignmentId = requireAssignmentId(args);
      const result = await deps.transitionAssignment({
        assignmentId, agentId: agent.id, action: 'reclamar',
      });
      return transitionResult(result, {});
    }
    if (name === 'reportar_avance') {
      const assignmentId = requireAssignmentId(args);
      const { note } = validateTaskProgress({ note: args?.nota ?? args?.note });
      const result = await deps.transitionAssignment({
        assignmentId, agentId: agent.id, action: 'avance', note,
      });
      return transitionResult(result, { progressNote: note });
    }
    if (name === 'entregar_resultado') {
      const assignmentId = requireAssignmentId(args);
      const { result: resultText } = validateTaskDeliver({ result: args?.resultado ?? args?.result });
      const result = await deps.transitionAssignment({
        assignmentId, agentId: agent.id, action: 'entregar', result: resultText,
      });
      return transitionResult(result, {});
    }
    if (name === 'encargar') {
      const body = validateAgentTaskCreate({
        title: args?.titulo ?? args?.title,
        body: args?.detalle ?? args?.body,
        agentIds: args?.agentIds,
        agentNames: args?.agentNames,
        priority: args?.prioridad ?? args?.priority,
        dueAt: args?.plazo ?? args?.dueAt,
      });
      const created = await deps.createAgentTask(agent, body);
      if (created.error) throw new ToolError(created.message);
      return toolResult({
        ok: true,
        taskId: created.task.id,
        authorType: 'agente',
        assignments: created.assignments.map((a) => ({ assignmentId: a.id, agentId: a.agent_id, status: a.status })),
      });
    }
    if (name === 'reportar_inventario') {
      const payload = (args && typeof args === 'object' && 'inventario' in args)
        ? args.inventario
        : args;
      const inventory = validateInventory(payload ?? {});
      const { inventoryId } = await deps.recordInventory(agent.id, inventory);
      return toolResult({ ok: true, agentId: agent.id, inventoryId });
    }
    return null; // herramienta desconocida
  }

  // Procesa un mensaje JSON-RPC. Devuelve la respuesta o null si es una
  // notificación (sin id), que no lleva respuesta.
  async function handleMessage(agent, message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)
        || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return rpcError(message?.id ?? null, -32600, 'Petición JSON-RPC no válida.');
    }
    const isNotification = !('id' in message) || message.id === undefined;
    const id = isNotification ? null : message.id;

    try {
      switch (message.method) {
        case 'initialize': {
          const requested = message.params?.protocolVersion;
          return rpcResult(id, {
            protocolVersion: typeof requested === 'string' && requested ? requested : '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'plataforma-agentes', version: '0.2.0' },
          });
        }
        case 'notifications/initialized':
        case 'notifications/cancelled':
          return null;
        case 'ping':
          return isNotification ? null : rpcResult(id, {});
        case 'tools/list':
          return rpcResult(id, { tools: MCP_TOOLS });
        case 'tools/call': {
          const name = message.params?.name;
          if (typeof name !== 'string' || !name) {
            return rpcError(id, -32602, 'Falta el nombre de la herramienta.');
          }
          const result = await callTool(agent, name, message.params?.arguments ?? {});
          if (result === null) return rpcError(id, -32602, `Herramienta desconocida: ${name}`);
          return rpcResult(id, result);
        }
        default:
          return isNotification ? null : rpcError(id, -32601, `Método no encontrado: ${message.method}`);
      }
    } catch (err) {
      if (err instanceof ValidationError || err instanceof ToolError) {
        // Error de la herramienta, no del protocolo: va como resultado isError.
        return rpcResult(id, {
          content: [{ type: 'text', text: err.message }],
          isError: true,
        });
      }
      throw err;
    }
  }

  // Acepta un mensaje suelto o un lote (array). Devuelve {status, body}
  // donde body puede ser null (202 sin cuerpo para notificaciones).
  return async function handleMcp(agent, body) {
    if (Array.isArray(body)) {
      if (body.length === 0 || body.length > 20) {
        return { status: 400, body: rpcError(null, -32600, 'Lote JSON-RPC no válido.') };
      }
      const responses = [];
      for (const message of body) {
        const response = await handleMessage(agent, message);
        if (response !== null) responses.push(response);
      }
      if (responses.length === 0) return { status: 202, body: null };
      return { status: 200, body: responses };
    }
    const response = await handleMessage(agent, body);
    if (response === null) return { status: 202, body: null };
    return { status: 200, body: response };
  };
}
