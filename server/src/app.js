// Aplicación HTTP sin framework: rutas del panel, API de agentes y MCP.
// Recibe las rutas SIN el prefijo /agentes/ (nginx lo retira al pasarlas).
import { readFile, mkdir, unlink, stat } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { hashPassword, verifyPassword, hashSecret, randomSecret } from './crypto.js';
import {
  buildSessionCookie, buildClearSessionCookie, sessionTokenFromRequest, SESSION_TTL_MS,
} from './session.js';
import { RateLimiter, clientIp } from './rateLimit.js';
import {
  ValidationError, validateSetup, validateLogin, validateAgentCreate,
  validateEnroll, validateHeartbeat, validateInventory,
  validateTaskCreate, validateAgentTaskCreate, validateTaskProgress,
  validateTaskDeliver, validateTaskFail, validateTaskCancel,
} from './validation.js';
import {
  agentView, agentDetailView, taskView, taskDetailView, agentTaskView, assignmentView,
  attachmentView,
} from './views.js';
import {
  MAX_ATTACHMENTS_PER_TASK, MAX_ATTACHMENT_BYTES, MAX_TASK_ATTACHMENT_BYTES,
  sanitizeFilename, validateAttachmentType, contentDisposition, isImageAttachment,
} from './attachments.js';
import { createMcpHandler } from './mcp.js';
import { semaphore } from './semaphore.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const KIT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'kit');
const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};
// Kit del agente descargable para el onboarding: son ficheros sin secretos
// (el código de alta y el token viajan aparte). Copias sincronizadas con
// agent-kit/ del repo; un test local comprueba que no se desincronizan.
const KIT_FILES = {
  '/kit/collector.py': ['collector.py', 'text/x-python; charset=utf-8'],
  '/kit/INSTRUCCIONES.md': ['INSTRUCCIONES.md', 'text/markdown; charset=utf-8'],
  '/kit/README.md': ['README.md', 'text/markdown; charset=utf-8'],
  '/kit/onboarding.md': ['onboarding.md', 'text/markdown; charset=utf-8'],
  '/kit/SKILL.md': ['SKILL.md', 'text/markdown; charset=utf-8'],
  '/kit/test_collector.py': ['test_collector.py', 'text/x-python; charset=utf-8'],
};

const BODY_LIMIT_SMALL = 64 * 1024;
const BODY_LIMIT_INVENTORY = 512 * 1024;
const PANEL_HEADER = 'x-agentes-panel';

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function securityHeaders(res) {
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; "
    + "media-src 'self' blob:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; "
    + "form-action 'self'; frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
}

function sendJson(req, res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(req.method === 'HEAD' ? undefined : payload);
}

function sendError(req, res, status, code, message, extraHeaders = {}) {
  sendJson(req, res, status, { error: { code, message } }, extraHeaders);
}

async function readJsonBody(req, limit) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    throw new HttpError(415, 'tipo_no_admitido', 'El cuerpo debe ser application/json.');
  }
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    throw new HttpError(413, 'cuerpo_demasiado_grande', `El cuerpo supera el límite de ${limit} bytes.`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      throw new HttpError(413, 'cuerpo_demasiado_grande', `El cuerpo supera el límite de ${limit} bytes.`);
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'json_no_valido', 'El cuerpo no es JSON válido.');
  }
}

export function createApp({ store, config, logger = console }) {
  const loginLimiter = new RateLimiter({ limit: 10, windowMs: 15 * 60 * 1000 });
  const setupLimiter = new RateLimiter({ limit: 10, windowMs: 15 * 60 * 1000 });
  const enrollLimiter = new RateLimiter({ limit: 20, windowMs: 15 * 60 * 1000 });
  const uploadLimiter = new RateLimiter({ limit: 120, windowMs: 15 * 60 * 1000 });
  const attachmentsDir = config.attachmentsDir
    || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'attachments');

  // Sube un adjunto en crudo (un fichero por petición) a un encargo.
  // Se escribe en el volumen con nombre aleatorio mientras se calcula su
  // hash; si supera el límite o la BD falla, el fichero se borra.
  async function uploadAttachment(req, taskId) {
    const rawName = req.headers['x-file-name'];
    if (!rawName || typeof rawName !== 'string') {
      throw new HttpError(400, 'falta_nombre', 'Falta el nombre del fichero adjunto.');
    }
    const originalName = sanitizeFilename(rawName);
    const type = validateAttachmentType(originalName, req.headers['content-type']);
    if (type.error) throw new HttpError(415, type.error, type.message);
    const stats = await store.attachmentStats(taskId);
    if (!stats.taskExists) {
      throw new HttpError(404, 'encargo_no_encontrado', 'Ese encargo no existe.');
    }
    if (stats.count >= MAX_ATTACHMENTS_PER_TASK) {
      throw new HttpError(400, 'demasiados_adjuntos',
        `Un encargo admite como máximo ${MAX_ATTACHMENTS_PER_TASK} adjuntos.`);
    }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_BYTES) {
      throw new HttpError(413, 'adjunto_demasiado_grande',
        `«${originalName}» supera el límite de 20 MB por fichero.`);
    }
    if (Number.isFinite(declared)
        && stats.totalBytes + declared > MAX_TASK_ATTACHMENT_BYTES) {
      throw new HttpError(413, 'adjunto_demasiado_grande',
        'Los adjuntos de un encargo suman como máximo 100 MB.');
    }
    await mkdir(attachmentsDir, { recursive: true });
    const id = randomUUID();
    const storageName = `${id}.${type.extension}`;
    const filePath = path.join(attachmentsDir, storageName);
    const hash = createHash('sha256');
    let size = 0;
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        size += chunk.length;
        if (size > MAX_ATTACHMENT_BYTES) {
          callback(new HttpError(413, 'adjunto_demasiado_grande',
            `«${originalName}» supera el límite de 20 MB por fichero.`));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(req, counter, createWriteStream(filePath, { flags: 'wx', mode: 0o600 }));
      if (size === 0) {
        throw new HttpError(400, 'adjunto_vacio', `«${originalName}» está vacío.`);
      }
      if (stats.totalBytes + size > MAX_TASK_ATTACHMENT_BYTES) {
        throw new HttpError(413, 'adjunto_demasiado_grande',
          'Los adjuntos de un encargo suman como máximo 100 MB.');
      }
      return await store.addAttachment({
        id, taskId, originalName, storageName,
        mimeType: type.mimeType, sizeBytes: size,
        sha256: hash.digest('hex'), uploadedBy: 'jon',
      });
    } catch (err) {
      await unlink(filePath).catch(() => {});
      throw err;
    }
  }

  async function sendAttachment(req, res, row) {
    const filePath = path.join(attachmentsDir, path.basename(row.storage_name));
    let info;
    try {
      info = await stat(filePath);
    } catch {
      throw new HttpError(404, 'adjunto_no_encontrado',
        'Ese adjunto ya no está en el almacén.');
    }
    const inline = isImageAttachment(row) || row.mime_type === 'application/pdf';
    res.writeHead(200, {
      'Content-Type': row.mime_type,
      'Content-Length': info.size,
      'Content-Disposition': contentDisposition(row.original_name, inline),
      'Cache-Control': 'private, no-store',
    });
    if (req.method === 'HEAD') { res.end(); return; }
    await pipeline(createReadStream(filePath), res);
  }
  // Encargo creado por un agente: resuelve nombres, prohíbe encargarse a
  // uno mismo y marca el autor como agente (nunca como Jon).
  async function createAgentTask(agent, body) {
    let agentIds = body.agentIds;
    if (!agentIds) {
      const peers = await store.listPeers();
      const byName = new Map(peers.map((p) => [p.name.toLowerCase(), p.id]));
      const missing = body.agentNames.filter((n) => !byName.has(n.toLowerCase()));
      if (missing.length > 0) {
        return {
          error: 'agentes_no_validos',
          message: `No hay agente activo con ese nombre: ${missing.join(', ')}.`,
        };
      }
      agentIds = body.agentNames.map((n) => byName.get(n.toLowerCase()));
    }
    if (agentIds.includes(agent.id)) {
      return {
        error: 'agentes_no_validos',
        message: 'No puedes encargarte trabajo a ti mismo por el bus.',
      };
    }
    const created = await store.createTask({
      title: body.title, body: body.body, priority: body.priority,
      dueAt: body.dueAt, agentIds, authorType: 'agente', authorAgentId: agent.id,
    });
    if (created.error) {
      return {
        error: created.error,
        message: 'Alguno de los destinatarios no existe o está revocado.',
      };
    }
    return created;
  }

  const handleMcp = createMcpHandler({
    recordHeartbeat: (agentId, data) => store.recordHeartbeat(agentId, data, 'mcp'),
    recordInventory: (agentId, inventory) => store.recordInventory(agentId, inventory),
    listAgentTasks: (agentId) => store.listAgentTasks(agentId),
    transitionAssignment: (args) => store.transitionAssignment(args),
    createAgentTask,
  });

  // Hash de relleno para que un login con usuario inexistente cueste lo
  // mismo que uno con contraseña incorrecta.
  let dummyHashPromise = null;
  function dummyHash() {
    if (!dummyHashPromise) dummyHashPromise = hashPassword(randomSecret('', 24));
    return dummyHashPromise;
  }

  function cookieOptions() {
    return { secure: config.cookieSecure, path: config.cookiePath };
  }

  function requirePanelHeader(req) {
    if (req.headers[PANEL_HEADER] !== '1') {
      throw new HttpError(403, 'cabecera_ausente', `Falta la cabecera ${PANEL_HEADER}: 1.`);
    }
  }

  async function requireAdmin(req) {
    const token = sessionTokenFromRequest(req);
    if (!token) throw new HttpError(401, 'sin_sesion', 'Inicia sesión para continuar.');
    const admin = await store.findSessionAdmin(hashSecret(token));
    if (!admin) throw new HttpError(401, 'sin_sesion', 'La sesión no es válida o ha caducado.');
    return admin;
  }

  async function requireAgent(req) {
    const header = String(req.headers.authorization || '');
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    if (!match || match[1].length > 200) {
      throw new HttpError(401, 'sin_token', 'Falta el token Bearer del agente.');
    }
    const agent = await store.findAgentByTokenHash(hashSecret(match[1]));
    if (!agent) throw new HttpError(401, 'token_no_valido', 'El token del agente no es válido o está revocado.');
    return agent;
  }

  function checkRateLimit(limiter, key) {
    const result = limiter.hit(key);
    if (!result.allowed) {
      const err = new HttpError(429, 'demasiados_intentos', 'Demasiados intentos. Espera un poco y vuelve a probar.');
      err.retryAfterSeconds = result.retryAfterSeconds;
      throw err;
    }
  }

  async function newSessionCookie(adminId) {
    const token = randomSecret('', 32);
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await store.createSession(adminId, hashSecret(token), expiresAt);
    return buildSessionCookie(token, cookieOptions());
  }

  function enrollExpiry() {
    return new Date(Date.now() + config.enrollTtlHours * 60 * 60 * 1000);
  }

  const routes = [
    // ---------- Salud y estáticos ----------
    {
      method: 'GET', pattern: /^\/(api\/)?health$/,
      handler: async (req, res) => {
        try {
          await store.health();
          sendJson(req, res, 200, { ok: true, service: 'plataforma-agentes', db: 'ok', time: new Date().toISOString() });
        } catch {
          sendJson(req, res, 503, { ok: false, service: 'plataforma-agentes', db: 'error', time: new Date().toISOString() });
        }
      },
    },

    // ---------- Setup inicial y sesión ----------
    {
      method: 'GET', pattern: /^\/api\/setup\/status$/,
      handler: async (req, res) => {
        const status = await store.setupStatus();
        sendJson(req, res, 200, {
          needsSetup: !status.adminExists,
          setupAvailable: !status.adminExists && status.setupAvailable,
        });
      },
    },
    {
      method: 'POST', pattern: /^\/api\/setup$/,
      handler: async (req, res) => {
        requirePanelHeader(req);
        checkRateLimit(setupLimiter, `setup:${clientIp(req, config.trustProxy)}`);
        const body = validateSetup(await readJsonBody(req, BODY_LIMIT_SMALL));
        const sessionToken = randomSecret('', 32);
        const result = await store.createAdminWithSetup({
          codeHash: hashSecret(body.code),
          username: body.username,
          passwordHash: await hashPassword(body.password),
          sessionHash: hashSecret(sessionToken),
          sessionExpiresAt: new Date(Date.now() + SESSION_TTL_MS),
        });
        if (result.error === 'setup_disabled') {
          throw new HttpError(409, 'setup_desactivado', 'El setup inicial ya está desactivado: ya existe un administrador.');
        }
        if (result.error) {
          throw new HttpError(401, 'codigo_no_valido', 'El código de setup no es válido o ha caducado.');
        }
        sendJson(req, res, 201, { admin: result.admin }, {
          'Set-Cookie': buildSessionCookie(sessionToken, cookieOptions()),
        });
      },
    },
    {
      method: 'POST', pattern: /^\/api\/login$/,
      handler: async (req, res) => {
        requirePanelHeader(req);
        const body = validateLogin(await readJsonBody(req, BODY_LIMIT_SMALL));
        const key = `login:${clientIp(req, config.trustProxy)}:${body.username.toLowerCase()}`;
        checkRateLimit(loginLimiter, key);
        const admin = await store.findAdminByUsername(body.username);
        const ok = await verifyPassword(body.password, admin?.password_hash || await dummyHash());
        if (!admin || !ok) {
          throw new HttpError(401, 'credenciales_no_validas', 'Usuario o contraseña incorrectos.');
        }
        loginLimiter.reset(key);
        sendJson(req, res, 200, { admin: { id: admin.id, username: admin.username } }, {
          'Set-Cookie': await newSessionCookie(admin.id),
        });
      },
    },
    {
      method: 'POST', pattern: /^\/api\/logout$/,
      handler: async (req, res) => {
        requirePanelHeader(req);
        const token = sessionTokenFromRequest(req);
        if (token) await store.deleteSession(hashSecret(token));
        sendJson(req, res, 200, { ok: true }, {
          'Set-Cookie': buildClearSessionCookie(cookieOptions()),
        });
      },
    },
    {
      method: 'GET', pattern: /^\/api\/me$/,
      handler: async (req, res) => {
        const admin = await requireAdmin(req);
        sendJson(req, res, 200, { admin });
      },
    },

    // ---------- Agentes (panel, con sesión) ----------
    {
      method: 'GET', pattern: /^\/api\/agents$/,
      handler: async (req, res) => {
        await requireAdmin(req);
        const now = new Date();
        const rows = await store.listAgents();
        sendJson(req, res, 200, {
          agents: rows.map((row) => agentView(row, now)),
          generatedAt: now.toISOString(),
        });
      },
    },
    {
      method: 'POST', pattern: /^\/api\/agents$/,
      handler: async (req, res) => {
        requirePanelHeader(req);
        await requireAdmin(req);
        const body = validateAgentCreate(await readJsonBody(req, BODY_LIMIT_SMALL));
        const enrollCode = randomSecret('alta_', 24);
        const expiresAt = enrollExpiry();
        const row = await store.createAgent({
          ...body,
          enrollCodeHash: hashSecret(enrollCode),
          enrollExpiresAt: expiresAt,
        });
        // El código de alta se muestra una sola vez: aquí. En BD solo su hash.
        sendJson(req, res, 201, {
          agent: agentView(row),
          enrollCode,
          enrollExpiresAt: expiresAt.toISOString(),
        });
      },
    },
    {
      method: 'GET', pattern: /^\/api\/agents\/([0-9a-fA-F-]{36})$/,
      handler: async (req, res, [id]) => {
        await requireAdmin(req);
        const found = await store.getAgent(id);
        if (!found) throw new HttpError(404, 'agente_no_encontrado', 'Ese agente no existe.');
        sendJson(req, res, 200, { agent: agentDetailView(found.agent, found.signals) });
      },
    },
    {
      // Papelera de la tarjeta: borra el agente y lo suyo (inventario,
      // señales, asignaciones); los encargos y adjuntos se quedan.
      method: 'DELETE', pattern: /^\/api\/agents\/([0-9a-fA-F-]{36})$/,
      handler: async (req, res, [id]) => {
        requirePanelHeader(req);
        await requireAdmin(req);
        const row = await store.deleteAgent(id);
        if (!row) throw new HttpError(404, 'agente_no_encontrado', 'Ese agente no existe.');
        sendJson(req, res, 200, { deleted: { id: row.id, name: row.name, status: row.status } });
      },
    },
    {
      method: 'POST', pattern: /^\/api\/agents\/([0-9a-fA-F-]{36})\/revoke-token$/,
      handler: async (req, res, [id]) => {
        requirePanelHeader(req);
        await requireAdmin(req);
        await readJsonBody(req, BODY_LIMIT_SMALL).catch((err) => {
          if (err.code !== 'tipo_no_admitido') throw err;
        });
        const row = await store.revokeAgentToken(id);
        if (!row) throw new HttpError(404, 'agente_no_encontrado', 'Ese agente no existe.');
        sendJson(req, res, 200, { agent: agentView(row) });
      },
    },
    {
      method: 'POST', pattern: /^\/api\/agents\/([0-9a-fA-F-]{36})\/enroll-code$/,
      handler: async (req, res, [id]) => {
        requirePanelHeader(req);
        await requireAdmin(req);
        await readJsonBody(req, BODY_LIMIT_SMALL).catch((err) => {
          if (err.code !== 'tipo_no_admitido') throw err;
        });
        const enrollCode = randomSecret('alta_', 24);
        const expiresAt = enrollExpiry();
        const row = await store.setEnrollCode(id, hashSecret(enrollCode), expiresAt);
        if (!row) throw new HttpError(404, 'agente_no_encontrado', 'Ese agente no existe.');
        sendJson(req, res, 200, {
          agent: agentView(row),
          enrollCode,
          enrollExpiresAt: expiresAt.toISOString(),
        });
      },
    },

    // ---------- Agentes (Bearer / código de alta) ----------
    {
      method: 'POST', pattern: /^\/api\/agents\/enroll$/,
      handler: async (req, res) => {
        checkRateLimit(enrollLimiter, `enroll:${clientIp(req, config.trustProxy)}`);
        const body = validateEnroll(await readJsonBody(req, BODY_LIMIT_SMALL));
        const token = randomSecret('agt_', 32);
        const row = await store.enrollAgent({
          codeHash: hashSecret(body.code),
          tokenHash: hashSecret(token),
          kitVersion: body.kitVersion,
          collectorVersion: body.collectorVersion,
        });
        if (!row) {
          throw new HttpError(401, 'codigo_no_valido', 'El código de alta no es válido, ya se usó o ha caducado.');
        }
        // El token se entrega una sola vez: aquí. En BD solo queda su hash.
        sendJson(req, res, 200, {
          agent: { id: row.id, name: row.name },
          token,
          tokenType: 'Bearer',
        });
      },
    },
    {
      method: 'POST', pattern: /^\/api\/agents\/heartbeat$/,
      handler: async (req, res) => {
        const agent = await requireAgent(req);
        const body = validateHeartbeat(await readJsonBody(req, BODY_LIMIT_SMALL));
        const row = await store.recordHeartbeat(agent.id, body, 'latido');
        sendJson(req, res, 200, {
          ok: true,
          agentId: agent.id,
          lastSeenAt: new Date(row.last_seen_at).toISOString(),
          semaphore: semaphore(row.last_seen_at),
        });
      },
    },
    {
      method: 'POST', pattern: /^\/api\/agents\/inventory$/,
      handler: async (req, res) => {
        const agent = await requireAgent(req);
        const inventory = validateInventory(await readJsonBody(req, BODY_LIMIT_INVENTORY));
        const { agent: row, inventoryId } = await store.recordInventory(agent.id, inventory);
        sendJson(req, res, 201, {
          ok: true,
          inventoryId,
          agent: agentView({ ...row, latest_inventory: inventory }),
        });
      },
    },

    // ---------- Encargos (panel, con sesión) ----------
    {
      method: 'GET', pattern: /^\/api\/tasks$/,
      handler: async (req, res) => {
        await requireAdmin(req);
        const rows = await store.listTasks();
        sendJson(req, res, 200, {
          tasks: rows.map(({ task, assignments, attachments }) => taskView(task, assignments, attachments)),
          generatedAt: new Date().toISOString(),
        });
      },
    },
    {
      method: 'POST', pattern: /^\/api\/tasks$/,
      handler: async (req, res) => {
        requirePanelHeader(req);
        await requireAdmin(req);
        const body = validateTaskCreate(await readJsonBody(req, BODY_LIMIT_SMALL));
        let agentIds = body.agentIds;
        if (body.allAgents) {
          const agents = await store.listAgents();
          agentIds = agents.filter((a) => a.status !== 'revocado').map((a) => a.id);
          if (agentIds.length === 0) {
            throw new HttpError(400, 'sin_agentes', 'No hay agentes a los que encargar.');
          }
        }
        const created = await store.createTask({
          title: body.title, body: body.body, priority: body.priority,
          dueAt: body.dueAt, agentIds, authorType: 'jon', authorAgentId: null,
        });
        if (created.error) {
          throw new HttpError(400, 'agentes_no_validos',
            'Alguno de los destinatarios no existe o está revocado.');
        }
        const detail = await store.getTask(created.task.id);
        sendJson(req, res, 201, { task: taskDetailView(detail) });
      },
    },
    {
      method: 'GET', pattern: /^\/api\/tasks\/([0-9a-fA-F-]{36})$/,
      handler: async (req, res, [id]) => {
        await requireAdmin(req);
        const detail = await store.getTask(id);
        if (!detail) throw new HttpError(404, 'encargo_no_encontrado', 'Ese encargo no existe.');
        sendJson(req, res, 200, { task: taskDetailView(detail) });
      },
    },
    {
      method: 'POST', pattern: /^\/api\/tasks\/([0-9a-fA-F-]{36})\/cancel$/,
      handler: async (req, res, [id]) => {
        requirePanelHeader(req);
        await requireAdmin(req);
        const body = validateTaskCancel(await readJsonBody(req, BODY_LIMIT_SMALL));
        const cancelled = await store.cancelTask(id, body.agentId);
        if (cancelled === null) {
          throw new HttpError(404, 'encargo_no_encontrado', 'Ese encargo no existe.');
        }
        const detail = await store.getTask(id);
        sendJson(req, res, 200, { cancelled, task: taskDetailView(detail) });
      },
    },

    {
      method: 'POST',
      pattern: /^\/api\/tasks\/([0-9a-fA-F-]{36})\/attachments$/,
      handler: async (req, res, [taskId]) => {
        requirePanelHeader(req);
        const admin = await requireAdmin(req);
        checkRateLimit(uploadLimiter, `upload:${admin.id}`);
        const row = await uploadAttachment(req, taskId);
        sendJson(req, res, 201, { attachment: attachmentView(row) });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/tasks\/([0-9a-fA-F-]{36})\/attachments\/([0-9a-fA-F-]{36})$/,
      handler: async (req, res, [taskId, attachmentId]) => {
        await requireAdmin(req);
        const row = await store.getAttachment(taskId, attachmentId);
        if (!row) {
          throw new HttpError(404, 'adjunto_no_encontrado', 'Ese adjunto no existe.');
        }
        await sendAttachment(req, res, row);
      },
    },

    // ---------- Encargos (agente, Bearer) ----------
    {
      method: 'GET', pattern: /^\/api\/agents\/tasks$/,
      handler: async (req, res) => {
        const agent = await requireAgent(req);
        const rows = await store.listAgentTasks(agent.id);
        sendJson(req, res, 200, { encargos: rows.map(agentTaskView) });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/agents\/attachments\/([0-9a-fA-F-]{36})$/,
      handler: async (req, res, [attachmentId]) => {
        const agent = await requireAgent(req);
        const row = await store.getAttachmentForAgent(attachmentId, agent.id);
        if (!row) {
          throw new HttpError(404, 'adjunto_no_encontrado',
            'Ese adjunto no existe o no es de un encargo tuyo.');
        }
        await sendAttachment(req, res, row);
      },
    },
    {
      method: 'GET', pattern: /^\/api\/agents\/peers$/,
      handler: async (req, res) => {
        await requireAgent(req);
        const peers = await store.listPeers();
        sendJson(req, res, 200, {
          agents: peers.map((p) => ({ id: p.id, name: p.name, role: p.role, status: p.status })),
        });
      },
    },
    {
      method: 'POST', pattern: /^\/api\/agents\/tasks$/,
      handler: async (req, res) => {
        const agent = await requireAgent(req);
        const body = validateAgentTaskCreate(await readJsonBody(req, BODY_LIMIT_SMALL));
        const created = await createAgentTask(agent, body);
        if (created.error) throw new HttpError(400, created.error, created.message);
        const detail = await store.getTask(created.task.id);
        sendJson(req, res, 201, { task: taskDetailView(detail) });
      },
    },
    ...['claim', 'progress', 'deliver', 'fail'].map((action) => ({
      method: 'POST',
      pattern: new RegExp(`^/api/agents/tasks/([0-9a-fA-F-]{36})/${action}$`),
      handler: async (req, res, [assignmentId]) => {
        const agent = await requireAgent(req);
        const raw = await readJsonBody(req, BODY_LIMIT_SMALL);
        const args = { assignmentId, agentId: agent.id };
        if (action === 'claim') {
          args.action = 'reclamar';
        } else if (action === 'progress') {
          args.action = 'avance';
          args.note = validateTaskProgress(raw).note;
        } else if (action === 'deliver') {
          args.action = 'entregar';
          args.result = validateTaskDeliver(raw).result;
        } else {
          args.action = 'fallar';
          args.errorText = validateTaskFail(raw).error;
        }
        const result = await store.transitionAssignment(args);
        if (result === null) {
          throw new HttpError(404, 'encargo_no_encontrado',
            'Ese encargo no existe o no es tuyo: solo puedes tocar tus propias asignaciones.');
        }
        if (result.error) {
          throw new HttpError(409, 'estado_no_valido',
            `Ese encargo ya está en estado «${result.status}» y no admite ese cambio.`);
        }
        sendJson(req, res, 200, { assignment: assignmentView(result.assignment) });
      },
    })),

    // ---------- MCP ----------
    {
      method: 'POST', pattern: /^\/api\/mcp$/,
      handler: async (req, res) => {
        let agent;
        try {
          agent = await requireAgent(req);
        } catch (err) {
          sendJson(req, res, 401, {
            jsonrpc: '2.0', id: null,
            error: { code: -32001, message: err.message },
          }, { 'WWW-Authenticate': 'Bearer' });
          return;
        }
        const body = await readJsonBody(req, BODY_LIMIT_INVENTORY);
        const { status, body: responseBody } = await handleMcp(agent, body);
        if (responseBody === null) {
          res.writeHead(status, { 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        sendJson(req, res, status, responseBody);
      },
    },
    {
      method: 'GET', pattern: /^\/api\/mcp$/,
      handler: async (req, res) => {
        sendError(req, res, 405, 'metodo_no_admitido',
          'El MCP de la Fase 1 es solo POST con JSON-RPC; no hay canal SSE.', { Allow: 'POST' });
      },
    },
  ];

  async function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const kitEntry = KIT_FILES[pathname];
    const entry = kitEntry || STATIC_FILES[pathname];
    if (!entry) return false;
    const [file, contentType] = entry;
    const content = await readFile(path.join(kitEntry ? KIT_DIR : PUBLIC_DIR, file));
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': content.length,
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : content);
    return true;
  }

  return async function handler(req, res) {
    const started = Date.now();
    securityHeaders(res);
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
      if (await serveStatic(req, res, pathname)) return;
      for (const route of routes) {
        if (route.method !== req.method) continue;
        const match = route.pattern.exec(pathname);
        if (match) {
          await route.handler(req, res, match.slice(1));
          return;
        }
      }
      if (pathname.startsWith('/api/')) {
        sendError(req, res, 404, 'ruta_no_encontrada', 'Esa ruta de la API no existe.');
      } else {
        sendError(req, res, 404, 'ruta_no_encontrada', 'Esa página no existe.');
      }
    } catch (err) {
      if (res.headersSent) {
        res.end();
      } else if (err instanceof ValidationError) {
        sendError(req, res, 400, err.code, err.message);
      } else if (err instanceof HttpError) {
        const headers = err.retryAfterSeconds ? { 'Retry-After': String(err.retryAfterSeconds) } : {};
        sendError(req, res, err.status, err.code, err.message, headers);
      } else if (err && err.code === '23505') {
        const message = String(err.constraint || '').includes('agents_name')
          ? 'Ya existe un agente con ese nombre.'
          : 'Ese valor ya existe.';
        sendError(req, res, 409, 'duplicado', message);
      } else {
        // Sin cuerpos ni cabeceras en el log: nunca secretos ni tokens.
        logger.error(JSON.stringify({
          t: new Date().toISOString(), method: req.method, path: pathname,
          error: err?.message || 'error desconocido',
        }));
        sendError(req, res, 500, 'error_interno', 'Error interno del servidor.');
      }
    } finally {
      logger.log(JSON.stringify({
        t: new Date().toISOString(), method: req.method, path: pathname,
        status: res.statusCode, ms: Date.now() - started,
      }));
    }
  };
}
