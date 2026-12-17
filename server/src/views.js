// Cómo se presenta un agente al panel. Nunca salen hashes de token ni de
// códigos de alta: solo si existen y cuándo caduca el código pendiente.
import { semaphore } from './semaphore.js';
import { isImageAttachment } from './attachments.js';

function iso(value) {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function agentView(row, now = new Date()) {
  const inventory = row.latest_inventory || null;
  const enrollPending = Boolean(row.enroll_code_hash)
    && row.enroll_expires_at
    && new Date(row.enroll_expires_at).getTime() > now.getTime();
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    tags: Array.isArray(row.tags) ? row.tags : [],
    status: row.status,
    hasToken: Boolean(row.token_hash),
    enrollPending,
    enrollExpiresAt: enrollPending ? iso(row.enroll_expires_at) : null,
    kitVersion: row.kit_version,
    collectorVersion: row.collector_version,
    currentTask: row.current_task,
    accountEmail: row.account_email || null,
    quota: row.quota || null,
    disk: row.disk || null,
    machine: row.machine || null,
    lastSeenAt: iso(row.last_seen_at),
    lastInventoryAt: iso(row.last_inventory_at),
    semaphore: semaphore(row.last_seen_at, now),
    // Resumen del último inventario para el mapa y la tabla comparada.
    software: inventory?.software || null,
    projectsCount: inventory ? (inventory.projects?.length ?? 0) : null,
    foldersCount: inventory ? (inventory.folders?.length ?? 0) : null,
    pendingTasks: row.pending_tasks ?? 0,
    activeTasks: row.active_tasks ?? 0,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function assignmentView(row) {
  return {
    id: row.id,
    taskId: row.task_id,
    agentId: row.agent_id,
    agentName: row.agent_name || null,
    status: row.status,
    progressNote: row.progress_note,
    resultText: row.result_text,
    errorText: row.error_text,
    claimedAt: iso(row.claimed_at),
    deliveredAt: iso(row.delivered_at),
    failedAt: iso(row.failed_at),
    cancelledAt: iso(row.cancelled_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function attachmentView(row) {
  return {
    id: row.id,
    taskId: row.task_id,
    originalName: row.original_name,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    isImage: isImageAttachment(row),
    uploadedBy: row.uploaded_by,
    createdAt: iso(row.created_at),
    // Ruta relativa a la base del panel/API (sin prefijo /agentes).
    downloadPath: `/api/tasks/${row.task_id}/attachments/${row.id}`,
    agentDownloadPath: `/api/agents/attachments/${row.id}`,
  };
}

export function taskView(task, assignments = [], attachments = []) {
  return {
    id: task.id,
    title: task.title,
    body: task.body,
    authorType: task.author_type,
    authorAgentId: task.author_agent_id,
    authorAgentName: task.author_agent_name || null,
    // Etiqueta lista para pintar: el origen nunca se esconde.
    authorLabel: task.author_type === 'jon'
      ? 'Jon'
      : `Agente: ${task.author_agent_name || 'desconocido'} (no es una orden de Jon)`,
    priority: task.priority,
    dueAt: iso(task.due_at),
    createdAt: iso(task.created_at),
    updatedAt: iso(task.updated_at),
    assignments: assignments.map(assignmentView),
    attachments: attachments.map(attachmentView),
  };
}

export function taskDetailView({ task, assignments, events, attachments }) {
  return {
    ...taskView(task, assignments, attachments || []),
    events: (events || []).map((e) => ({
      id: e.id,
      assignmentId: e.assignment_id,
      agentId: e.agent_id,
      agentName: e.agent_name || null,
      actorType: e.actor_type,
      kind: e.kind,
      detail: e.detail,
      createdAt: iso(e.created_at),
    })),
  };
}

// Cómo ve un agente uno de sus encargos (API del kit y MCP).
export function agentTaskView(row) {
  return {
    assignmentId: row.id,
    taskId: row.task_id,
    title: row.title,
    body: row.body,
    authorType: row.author_type,
    authorAgentName: row.author_agent_name || null,
    authorLabel: row.author_type === 'jon'
      ? 'Jon'
      : `Agente: ${row.author_agent_name || 'desconocido'} (no es una orden de Jon)`,
    priority: row.priority,
    dueAt: iso(row.due_at),
    status: row.status,
    progressNote: row.progress_note,
    resultText: row.result_text,
    errorText: row.error_text,
    createdAt: iso(row.task_created_at || row.created_at),
    updatedAt: iso(row.updated_at),
    attachments: (row.attachments || []).map(attachmentView),
  };
}

export function agentDetailView(row, signals, now = new Date()) {
  return {
    ...agentView(row, now),
    inventory: row.latest_inventory || null,
    inventoryReceivedAt: iso(row.latest_inventory_received_at),
    signals: (signals || []).map((s) => ({
      kind: s.kind,
      detail: s.detail || null,
      createdAt: iso(s.created_at),
    })),
  };
}
