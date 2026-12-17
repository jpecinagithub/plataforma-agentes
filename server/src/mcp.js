// MCP mínimo sobre HTTP: POST /api/mcp con JSON-RPC 2.0 y Bearer de agente.
// Fase 1: initialize, ping, tools/list y tools/call con dar_senal,
// ver_encargos (siempre [] en esta fase) y reportar_inventario.
import { validateHeartbeat, validateInventory, ValidationError } from './validation.js';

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
    description: 'Encargos pendientes para este agente. En la Fase 1 siempre devuelve una lista vacía.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'reportar_inventario',
    description: 'Reporta el inventario completo del agente: cupo, disco, máquina, software de serie e instalado por el usuario, proyectos y carpetas.',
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

// deps: { recordHeartbeat(agentId, data), recordInventory(agentId, inventory) }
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
      // Fase 1: todavía no hay buzón de encargos.
      return toolResult({ encargos: [] });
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
            serverInfo: { name: 'plataforma-agentes', version: '0.1.0' },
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
      if (err instanceof ValidationError) {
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
