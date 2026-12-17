// Cómo se presenta un agente al panel. Nunca salen hashes de token ni de
// códigos de alta: solo si existen y cuándo caduca el código pendiente.
import { semaphore } from './semaphore.js';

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
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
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
