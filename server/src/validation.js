// Validación y normalización de todo lo que entra por la API.
// Sin dependencias y sin BD: testeable en unitario.

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.status = 400;
    this.code = 'validacion';
  }
}

function fail(message) {
  throw new ValidationError(message);
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function requireObject(v, campo) {
  if (!isPlainObject(v)) fail(`«${campo}» debe ser un objeto JSON.`);
  return v;
}

function rejectUnknownKeys(obj, allowed, campo) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(`Campo no admitido en ${campo}: «${key}».`);
  }
}

function optString(v, campo, max) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') fail(`«${campo}» debe ser texto.`);
  const s = v.trim();
  if (s.length > max) fail(`«${campo}» supera los ${max} caracteres.`);
  return s === '' ? null : s;
}

function reqString(v, campo, { min = 1, max }) {
  if (typeof v !== 'string') fail(`«${campo}» es obligatorio y debe ser texto.`);
  const s = v.trim();
  if (s.length < min) fail(`«${campo}» debe tener al menos ${min} caracteres.`);
  if (s.length > max) fail(`«${campo}» supera los ${max} caracteres.`);
  return s;
}

function optNumber(v, campo, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`«${campo}» debe ser un número.`);
  if (v < min || v > max) fail(`«${campo}» debe estar entre ${min} y ${max}.`);
  return v;
}

function optInt(v, campo, opts) {
  const n = optNumber(v, campo, opts);
  if (n === null) return null;
  if (!Number.isInteger(n)) fail(`«${campo}» debe ser un entero.`);
  return n;
}

function optBool(v, campo) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'boolean') fail(`«${campo}» debe ser verdadero o falso.`);
  return v;
}

function optIsoDate(v, campo) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') fail(`«${campo}» debe ser una fecha ISO.`);
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) fail(`«${campo}» no es una fecha válida.`);
  return d.toISOString();
}

function optArray(v, campo, maxItems) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) fail(`«${campo}» debe ser una lista.`);
  if (v.length > maxItems) fail(`«${campo}» supera el máximo de ${maxItems} elementos.`);
  return v;
}

// Rutas que jamás deben salir de la máquina de un agente, ni como metadato.
const SECRET_PATH = /(^|[/\\])(\.env(\..*)?|id_rsa.*|id_ed25519.*|.*\.pem|.*\.key|credentials.*|.*secret.*|\.ssh|\.aws|\.gnupg)([/\\]|$)/i;

function optPath(v, campo, max = 512) {
  const s = optString(v, campo, max);
  if (s === null) return null;
  if (s.includes('\0')) fail(`«${campo}» contiene caracteres no válidos.`);
  if (SECRET_PATH.test(s)) {
    fail(`«${campo}» parece apuntar a un secreto y no se admite en el inventario.`);
  }
  return s;
}

// ---------- Setup / login ----------

export function validateSetup(body) {
  requireObject(body, 'cuerpo');
  rejectUnknownKeys(body, ['code', 'username', 'password'], 'setup');
  const code = reqString(body.code, 'code', { min: 8, max: 200 });
  const username = reqString(body.username, 'username', { min: 3, max: 40 });
  if (!/^[\p{L}\p{N}._-]+$/u.test(username)) {
    fail('«username» solo admite letras, números, punto, guion y guion bajo.');
  }
  if (typeof body.password !== 'string' || body.password.length < 8) {
    fail('La contraseña debe tener al menos 8 caracteres.');
  }
  if (body.password.length > 200) fail('La contraseña supera los 200 caracteres.');
  return { code, username, password: body.password };
}

export function validateLogin(body) {
  requireObject(body, 'cuerpo');
  rejectUnknownKeys(body, ['username', 'password'], 'login');
  const username = reqString(body.username, 'username', { min: 1, max: 40 });
  if (typeof body.password !== 'string' || body.password.length === 0 || body.password.length > 200) {
    fail('«password» es obligatoria.');
  }
  return { username, password: body.password };
}

// ---------- Agentes ----------

export function validateAgentCreate(body) {
  requireObject(body, 'cuerpo');
  rejectUnknownKeys(body, ['name', 'role', 'tags'], 'agente');
  const name = reqString(body.name, 'name', { min: 1, max: 80 });
  const role = optString(body.role, 'role', 120);
  const tagsRaw = optArray(body.tags, 'tags', 20);
  const tags = [];
  for (const t of tagsRaw) {
    const tag = reqString(t, 'tags[]', { min: 1, max: 40 });
    if (!tags.includes(tag)) tags.push(tag);
  }
  return { name, role, tags };
}

export function validateEnroll(body) {
  requireObject(body, 'cuerpo');
  rejectUnknownKeys(body, ['code', 'kitVersion', 'collectorVersion'], 'alta');
  return {
    code: reqString(body.code, 'code', { min: 8, max: 200 }),
    kitVersion: optString(body.kitVersion, 'kitVersion', 60),
    collectorVersion: optString(body.collectorVersion, 'collectorVersion', 60),
  };
}

// Correo de la cuenta Muse del agente: dato que aporta el agente, como el
// cupo. Opcional (kit viejo no lo manda) y validado en formato.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export function validateAccountEmail(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.trim().length > 254 || !EMAIL_RE.test(v.trim())) {
    fail('«accountEmail» no es un correo válido.');
  }
  return v.trim().toLowerCase();
}

// ---------- Cupo / disco / máquina (compartidos latido e inventario) ----------

function validateQuota(v) {
  if (v === undefined || v === null) return null;
  requireObject(v, 'quota');
  rejectUnknownKeys(v, ['usedPercent', 'resetsAt', 'used', 'limit', 'unit', 'note'], 'quota');
  return {
    usedPercent: optNumber(v.usedPercent, 'quota.usedPercent', { min: 0, max: 100 }),
    resetsAt: optIsoDate(v.resetsAt, 'quota.resetsAt'),
    used: optNumber(v.used, 'quota.used'),
    limit: optNumber(v.limit, 'quota.limit'),
    unit: optString(v.unit, 'quota.unit', 40),
    note: optString(v.note, 'quota.note', 200),
  };
}

function validateDisk(v) {
  if (v === undefined || v === null) return null;
  requireObject(v, 'disk');
  rejectUnknownKeys(v, ['totalBytes', 'usedBytes', 'freeBytes', 'workspaceBytes'], 'disk');
  const disk = {
    totalBytes: optInt(v.totalBytes, 'disk.totalBytes'),
    usedBytes: optInt(v.usedBytes, 'disk.usedBytes'),
    freeBytes: optInt(v.freeBytes, 'disk.freeBytes'),
    workspaceBytes: optInt(v.workspaceBytes, 'disk.workspaceBytes'),
  };
  if (disk.totalBytes !== null && disk.usedBytes !== null && disk.usedBytes > disk.totalBytes) {
    fail('«disk.usedBytes» no puede superar «disk.totalBytes».');
  }
  return disk;
}

function validateMachine(v) {
  if (v === undefined || v === null) return null;
  requireObject(v, 'machine');
  rejectUnknownKeys(v, ['hostname', 'os', 'arch', 'cpuCount', 'ramTotalBytes', 'ramFreeBytes'], 'machine');
  return {
    hostname: optString(v.hostname, 'machine.hostname', 120),
    os: optString(v.os, 'machine.os', 120),
    arch: optString(v.arch, 'machine.arch', 40),
    cpuCount: optInt(v.cpuCount, 'machine.cpuCount', { min: 1, max: 1024 }),
    ramTotalBytes: optInt(v.ramTotalBytes, 'machine.ramTotalBytes'),
    ramFreeBytes: optInt(v.ramFreeBytes, 'machine.ramFreeBytes'),
  };
}

// ---------- Latido ----------

export function validateHeartbeat(body) {
  requireObject(body, 'cuerpo');
  rejectUnknownKeys(body, ['kitVersion', 'collectorVersion', 'currentTask', 'accountEmail', 'quota', 'disk'], 'latido');
  return {
    kitVersion: optString(body.kitVersion, 'kitVersion', 60),
    collectorVersion: optString(body.collectorVersion, 'collectorVersion', 60),
    currentTask: optString(body.currentTask, 'currentTask', 300),
    accountEmail: validateAccountEmail(body.accountEmail),
    quota: validateQuota(body.quota),
    disk: validateDisk(body.disk),
  };
}

// ---------- Inventario ----------

export const INVENTORY_LIMITS = {
  softwarePorLista: 500,
  projects: 500,
  folders: 2000,
  connectors: 200,
  skills: 500,
  scheduledTasks: 200,
};

function validateSoftwareItem(v, campo) {
  if (typeof v === 'string') {
    return { name: reqString(v, campo, { min: 1, max: 120 }), version: null, sizeBytes: null, path: null };
  }
  requireObject(v, campo);
  rejectUnknownKeys(v, ['name', 'version', 'sizeBytes', 'path'], campo);
  return {
    name: reqString(v.name, `${campo}.name`, { min: 1, max: 120 }),
    version: optString(v.version, `${campo}.version`, 60),
    sizeBytes: optInt(v.sizeBytes, `${campo}.sizeBytes`),
    path: optPath(v.path, `${campo}.path`),
  };
}

function validateSoftware(v) {
  if (v === undefined || v === null) return { deSerie: [], instaladoPorUsuario: [] };
  requireObject(v, 'software');
  rejectUnknownKeys(v, ['deSerie', 'instaladoPorUsuario', 'system', 'userInstalled'], 'software');
  // Claves canónicas en español (las dos listas fijadas por Jon); se aceptan
  // los alias en inglés y se normalizan.
  const deSerieRaw = v.deSerie ?? v.system;
  const usuarioRaw = v.instaladoPorUsuario ?? v.userInstalled;
  return {
    deSerie: optArray(deSerieRaw, 'software.deSerie', INVENTORY_LIMITS.softwarePorLista)
      .map((item, i) => validateSoftwareItem(item, `software.deSerie[${i}]`)),
    instaladoPorUsuario: optArray(usuarioRaw, 'software.instaladoPorUsuario', INVENTORY_LIMITS.softwarePorLista)
      .map((item, i) => validateSoftwareItem(item, `software.instaladoPorUsuario[${i}]`)),
  };
}

function validateProjects(v) {
  return optArray(v, 'projects', INVENTORY_LIMITS.projects).map((item, i) => {
    const campo = `projects[${i}]`;
    requireObject(item, campo);
    rejectUnknownKeys(item, ['name', 'path', 'sizeBytes', 'lastActivityAt', 'repo'], campo);
    let repo = null;
    if (item.repo !== undefined && item.repo !== null) {
      requireObject(item.repo, `${campo}.repo`);
      rejectUnknownKeys(item.repo, ['branch', 'lastCommit', 'dirty', 'ahead', 'behind', 'remote'], `${campo}.repo`);
      repo = {
        branch: optString(item.repo.branch, `${campo}.repo.branch`, 120),
        lastCommit: optString(item.repo.lastCommit, `${campo}.repo.lastCommit`, 64),
        dirty: optBool(item.repo.dirty, `${campo}.repo.dirty`),
        ahead: optInt(item.repo.ahead, `${campo}.repo.ahead`, { min: 0, max: 100000 }),
        behind: optInt(item.repo.behind, `${campo}.repo.behind`, { min: 0, max: 100000 }),
        remote: optString(item.repo.remote, `${campo}.repo.remote`, 300),
      };
    }
    return {
      name: reqString(item.name, `${campo}.name`, { min: 1, max: 160 }),
      path: optPath(item.path, `${campo}.path`),
      sizeBytes: optInt(item.sizeBytes, `${campo}.sizeBytes`),
      lastActivityAt: optIsoDate(item.lastActivityAt, `${campo}.lastActivityAt`),
      repo,
    };
  });
}

function validateFolders(v) {
  return optArray(v, 'folders', INVENTORY_LIMITS.folders).map((item, i) => {
    const campo = `folders[${i}]`;
    if (typeof item === 'string') {
      return { path: optPath(item, campo), sizeBytes: null, modifiedAt: null, kind: null };
    }
    requireObject(item, campo);
    rejectUnknownKeys(item, ['path', 'sizeBytes', 'modifiedAt', 'kind'], campo);
    const path = optPath(item.path, `${campo}.path`);
    if (path === null) fail(`«${campo}.path» es obligatoria.`);
    return {
      path,
      sizeBytes: optInt(item.sizeBytes, `${campo}.sizeBytes`),
      modifiedAt: optIsoDate(item.modifiedAt, `${campo}.modifiedAt`),
      kind: optString(item.kind, `${campo}.kind`, 40),
    };
  });
}

function validateNamedList(v, campo, maxItems, extraKeys = []) {
  return optArray(v, campo, maxItems).map((item, i) => {
    const c = `${campo}[${i}]`;
    if (typeof item === 'string') {
      const out = { name: reqString(item, c, { min: 1, max: 160 }) };
      for (const k of extraKeys) out[k] = null;
      return out;
    }
    requireObject(item, c);
    rejectUnknownKeys(item, ['name', ...extraKeys], c);
    const out = { name: reqString(item.name, `${c}.name`, { min: 1, max: 160 }) };
    for (const k of extraKeys) out[k] = optString(item[k], `${c}.${k}`, 200);
    return out;
  });
}

// ---------- Encargos (Fase 2) ----------

export const TASK_PRIORITIES = ['baja', 'normal', 'alta', 'urgente'];
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function validatePriority(v) {
  if (v === undefined || v === null || v === '') return 'normal';
  if (!TASK_PRIORITIES.includes(v)) {
    fail(`«priority» debe ser una de: ${TASK_PRIORITIES.join(', ')}.`);
  }
  return v;
}

function validateAgentIds(v, campo = 'agentIds') {
  if (!Array.isArray(v) || v.length === 0) {
    fail(`«${campo}» debe ser una lista con al menos un agente.`);
  }
  if (v.length > 50) fail(`«${campo}» supera el máximo de 50 agentes.`);
  const ids = [];
  for (const id of v) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) {
      fail(`«${campo}» contiene un identificador de agente no válido.`);
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

// Encargo desde el panel (Jon): destinatarios por id o todos.
export function validateTaskCreate(body) {
  requireObject(body, 'cuerpo');
  rejectUnknownKeys(body, ['title', 'body', 'agentIds', 'allAgents', 'priority', 'dueAt'], 'encargo');
  const allAgents = optBool(body.allAgents, 'allAgents') === true;
  return {
    title: reqString(body.title, 'title', { min: 1, max: 200 }),
    body: optString(body.body, 'body', 20000) || '',
    agentIds: allAgents ? null : validateAgentIds(body.agentIds),
    allAgents,
    priority: validatePriority(body.priority),
    dueAt: optIsoDate(body.dueAt, 'dueAt'),
  };
}

// Encargo desde un agente: destinatarios por id o por nombre exacto.
export function validateAgentTaskCreate(body) {
  requireObject(body, 'cuerpo');
  rejectUnknownKeys(body, ['title', 'body', 'agentIds', 'agentNames', 'priority', 'dueAt'], 'encargo');
  const hasIds = body.agentIds !== undefined && body.agentIds !== null;
  const hasNames = body.agentNames !== undefined && body.agentNames !== null;
  if (hasIds === hasNames) {
    fail('Indica los destinatarios con «agentIds» o con «agentNames», uno de los dos.');
  }
  let agentNames = null;
  if (hasNames) {
    if (!Array.isArray(body.agentNames) || body.agentNames.length === 0 || body.agentNames.length > 50) {
      fail('«agentNames» debe ser una lista con al menos un nombre.');
    }
    agentNames = [];
    for (const n of body.agentNames) {
      const name = reqString(n, 'agentNames[]', { min: 1, max: 80 });
      if (!agentNames.some((x) => x.toLowerCase() === name.toLowerCase())) agentNames.push(name);
    }
  }
  return {
    title: reqString(body.title, 'title', { min: 1, max: 200 }),
    body: optString(body.body, 'body', 20000) || '',
    agentIds: hasIds ? validateAgentIds(body.agentIds) : null,
    agentNames,
    priority: validatePriority(body.priority),
    dueAt: optIsoDate(body.dueAt, 'dueAt'),
  };
}

export function validateTaskProgress(body) {
  requireObject(body, 'cuerpo');
  rejectUnknownKeys(body, ['note'], 'avance');
  return { note: reqString(body.note, 'note', { min: 1, max: 5000 }) };
}

export function validateTaskDeliver(body) {
  requireObject(body, 'cuerpo');
  rejectUnknownKeys(body, ['result'], 'entrega');
  return { result: reqString(body.result, 'result', { min: 1, max: 50000 }) };
}

export function validateTaskFail(body) {
  requireObject(body, 'cuerpo');
  rejectUnknownKeys(body, ['error'], 'fallo');
  return { error: reqString(body.error, 'error', { min: 1, max: 5000 }) };
}

export function validateTaskCancel(body) {
  if (body === undefined || body === null) return { agentId: null };
  requireObject(body, 'cuerpo');
  rejectUnknownKeys(body, ['agentId'], 'cancelación');
  if (body.agentId === undefined || body.agentId === null) return { agentId: null };
  if (typeof body.agentId !== 'string' || !UUID_RE.test(body.agentId)) {
    fail('«agentId» no es un identificador válido.');
  }
  return { agentId: body.agentId };
}

export function validateInventory(body) {
  requireObject(body, 'inventario');
  rejectUnknownKeys(body, [
    'reportedAt', 'kitVersion', 'collectorVersion', 'currentTask', 'accountEmail',
    'quota', 'disk', 'machine', 'software', 'projects', 'folders',
    'connectors', 'skills', 'scheduledTasks', 'capabilities',
  ], 'inventario');
  const reportedAt = optIsoDate(body.reportedAt, 'reportedAt');
  if (reportedAt !== null && new Date(reportedAt).getTime() > Date.now() + 24 * 60 * 60 * 1000) {
    fail('«reportedAt» no puede estar en el futuro.');
  }
  return {
    reportedAt,
    kitVersion: optString(body.kitVersion, 'kitVersion', 60),
    collectorVersion: optString(body.collectorVersion, 'collectorVersion', 60),
    currentTask: optString(body.currentTask, 'currentTask', 300),
    accountEmail: validateAccountEmail(body.accountEmail),
    quota: validateQuota(body.quota),
    disk: validateDisk(body.disk),
    machine: validateMachine(body.machine),
    software: validateSoftware(body.software),
    projects: validateProjects(body.projects),
    folders: validateFolders(body.folders),
    connectors: validateNamedList(body.connectors, 'connectors', INVENTORY_LIMITS.connectors, ['status']),
    skills: validateNamedList(body.skills, 'skills', INVENTORY_LIMITS.skills, []),
    scheduledTasks: validateNamedList(body.scheduledTasks, 'scheduledTasks', INVENTORY_LIMITS.scheduledTasks, ['schedule', 'status']),
    capabilities: optArray(body.capabilities, 'capabilities', 50)
      .map((c, i) => reqString(c, `capabilities[${i}]`, { min: 1, max: 80 })),
  };
}
