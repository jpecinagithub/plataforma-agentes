// Acceso a PostgreSQL. Migraciones idempotentes al arrancar y consultas
// parametrizadas. En BD nunca se guardan secretos en claro: contraseñas con
// scrypt y tokens/códigos/sesiones solo como hash SHA-256.
import { randomUUID } from 'node:crypto';

const MIGRATIONS = `
CREATE TABLE IF NOT EXISTS admins (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS admins_username_lower_idx ON admins (lower(username));

CREATE TABLE IF NOT EXISTS setup_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  admin_id TEXT NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_admin_idx ON sessions (admin_id);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT,
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'pendiente_alta'
    CHECK (status IN ('pendiente_alta', 'activo', 'revocado')),
  token_hash TEXT UNIQUE,
  token_revoked_at TIMESTAMPTZ,
  enroll_code_hash TEXT UNIQUE,
  enroll_expires_at TIMESTAMPTZ,
  enroll_used_at TIMESTAMPTZ,
  kit_version TEXT,
  collector_version TEXT,
  current_task TEXT,
  quota JSONB,
  disk JSONB,
  machine JSONB,
  last_seen_at TIMESTAMPTZ,
  last_inventory_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE agents ADD COLUMN IF NOT EXISTS account_email TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS agents_name_lower_idx ON agents (lower(name));
CREATE INDEX IF NOT EXISTS agents_token_hash_idx ON agents (token_hash) WHERE token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS agents_enroll_hash_idx ON agents (enroll_code_hash) WHERE enroll_code_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS inventories (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  reported_at TIMESTAMPTZ,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inventories_agent_created_idx ON inventories (agent_id, created_at DESC);

CREATE TABLE IF NOT EXISTS signals (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('alta', 'latido', 'inventario', 'mcp', 'encargo')),
  detail JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS signals_agent_created_idx ON signals (agent_id, created_at DESC);

-- Fase 2: encargos y difusión. Un encargo puede ir a varios agentes; cada
-- destinatario tiene su asignación con su propio estado. El autor es Jon
-- (panel) o un agente: un encargo de agente NO es una orden de Jon y el
-- panel lo marca siempre.
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  author_type TEXT NOT NULL CHECK (author_type IN ('jon', 'agente')),
  author_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  priority TEXT NOT NULL DEFAULT 'normal'
    CHECK (priority IN ('baja', 'normal', 'alta', 'urgente')),
  due_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tasks_created_idx ON tasks (created_at DESC);

CREATE TABLE IF NOT EXISTS task_assignments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pendiente'
    CHECK (status IN ('pendiente', 'reclamado', 'en_curso', 'entregado', 'fallado', 'cancelado')),
  progress_note TEXT,
  result_text TEXT,
  error_text TEXT,
  claimed_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (task_id, agent_id)
);
CREATE INDEX IF NOT EXISTS task_assignments_agent_idx
  ON task_assignments (agent_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS task_assignments_task_idx
  ON task_assignments (task_id);

CREATE TABLE IF NOT EXISTS task_events (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  assignment_id TEXT REFERENCES task_assignments(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('jon', 'agente', 'sistema')),
  kind TEXT NOT NULL
    CHECK (kind IN ('creado', 'reclamado', 'avance', 'entregado', 'fallado', 'cancelado')),
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS task_events_task_idx ON task_events (task_id, created_at);

-- Adjuntos de un encargo (fotos, PDF, audios… que Jon deja en el panel).
-- El fichero vive en el volumen de adjuntos con nombre aleatorio
-- (storage_name); aquí solo metadatos. Nada público: se sirve con sesión
-- del panel o con el token de un agente destinatario del encargo.
CREATE TABLE IF NOT EXISTS task_attachments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  original_name TEXT NOT NULL,
  storage_name TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  sha256 TEXT NOT NULL,
  uploaded_by TEXT NOT NULL DEFAULT 'jon' CHECK (uploaded_by IN ('jon', 'agente')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS task_attachments_task_idx
  ON task_attachments (task_id, created_at);

-- En BD de Fase 1 la tabla signals ya existe con el CHECK antiguo: se
-- amplía para admitir señales de encargo. Idempotente.
DO $$
BEGIN
  ALTER TABLE signals DROP CONSTRAINT IF EXISTS signals_kind_check;
  ALTER TABLE signals ADD CONSTRAINT signals_kind_check
    CHECK (kind IN ('alta', 'latido', 'inventario', 'mcp', 'encargo'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
`;

export async function createPool(databaseUrl) {
  // Import dinámico: los tests unitarios no necesitan tener pg instalado.
  const { default: pg } = await import('pg');
  return new pg.Pool({ connectionString: databaseUrl, max: 10 });
}

export function createStore(pool) {
  async function withTransaction(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  return {
    async migrate() {
      await withTransaction(async (client) => {
        // Evita que dos arranques simultáneos migren a la vez.
        await client.query('SELECT pg_advisory_xact_lock($1)', [394001]);
        await client.query(MIGRATIONS);
      });
    },

    async health() {
      await pool.query('SELECT 1');
      return true;
    },

    // Registra el hash del SETUP_CODE solo si no hay admin ni un código de
    // setup válido sin usar. Devuelve true si lo ha registrado.
    async ensureSetupCode(codeHash, expiresAt) {
      return withTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [394002]);
        const admin = await client.query('SELECT 1 FROM admins LIMIT 1');
        if (admin.rowCount > 0) return false;
        const valid = await client.query(
          'SELECT 1 FROM setup_codes WHERE used_at IS NULL AND expires_at > now() LIMIT 1',
        );
        if (valid.rowCount > 0) return false;
        // Invalida códigos caducados sin usar antes de registrar el nuevo.
        await client.query('UPDATE setup_codes SET used_at = now() WHERE used_at IS NULL');
        await client.query(
          'INSERT INTO setup_codes (id, code_hash, expires_at) VALUES ($1, $2, $3) ON CONFLICT (code_hash) DO NOTHING',
          [randomUUID(), codeHash, expiresAt],
        );
        return true;
      });
    },

    async setupStatus() {
      const { rows } = await pool.query(`
        SELECT
          EXISTS (SELECT 1 FROM admins) AS admin_exists,
          EXISTS (SELECT 1 FROM setup_codes WHERE used_at IS NULL AND expires_at > now()) AS setup_available
      `);
      return {
        adminExists: rows[0].admin_exists === true,
        setupAvailable: rows[0].setup_available === true,
      };
    },

    // Crea el primer (y único) administrador consumiendo el código de setup.
    // Todo en una transacción con bloqueo de fila: el código es de un solo uso.
    async createAdminWithSetup({ codeHash, username, passwordHash, sessionHash, sessionExpiresAt }) {
      return withTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [394002]);
        const admin = await client.query('SELECT 1 FROM admins LIMIT 1');
        if (admin.rowCount > 0) return { error: 'setup_disabled' };
        const code = await client.query(
          'SELECT id, expires_at, used_at FROM setup_codes WHERE code_hash = $1 FOR UPDATE',
          [codeHash],
        );
        if (code.rowCount === 0 || code.rows[0].used_at !== null
            || new Date(code.rows[0].expires_at).getTime() <= Date.now()) {
          return { error: 'invalid_code' };
        }
        const adminId = randomUUID();
        await client.query(
          'INSERT INTO admins (id, username, password_hash) VALUES ($1, $2, $3)',
          [adminId, username, passwordHash],
        );
        await client.query('UPDATE setup_codes SET used_at = now() WHERE id = $1', [code.rows[0].id]);
        await client.query(
          'INSERT INTO sessions (token_hash, admin_id, expires_at) VALUES ($1, $2, $3)',
          [sessionHash, adminId, sessionExpiresAt],
        );
        return { admin: { id: adminId, username } };
      });
    },

    async findAdminByUsername(username) {
      const { rows } = await pool.query(
        'SELECT id, username, password_hash FROM admins WHERE lower(username) = lower($1)',
        [username],
      );
      return rows[0] || null;
    },

    async createSession(adminId, sessionHash, expiresAt) {
      await pool.query(
        'INSERT INTO sessions (token_hash, admin_id, expires_at) VALUES ($1, $2, $3)',
        [sessionHash, adminId, expiresAt],
      );
    },

    async findSessionAdmin(sessionHash) {
      const { rows } = await pool.query(`
        SELECT a.id, a.username, s.expires_at
        FROM sessions s JOIN admins a ON a.id = s.admin_id
        WHERE s.token_hash = $1
      `, [sessionHash]);
      if (rows.length === 0) return null;
      if (new Date(rows[0].expires_at).getTime() <= Date.now()) {
        await pool.query('DELETE FROM sessions WHERE token_hash = $1', [sessionHash]);
        return null;
      }
      await pool.query('UPDATE sessions SET last_seen_at = now() WHERE token_hash = $1', [sessionHash]);
      return { id: rows[0].id, username: rows[0].username };
    },

    async deleteSession(sessionHash) {
      await pool.query('DELETE FROM sessions WHERE token_hash = $1', [sessionHash]);
    },

    async createAgent({ name, role, tags, enrollCodeHash, enrollExpiresAt }) {
      const id = randomUUID();
      const { rows } = await pool.query(`
        INSERT INTO agents (id, name, role, tags, status, enroll_code_hash, enroll_expires_at)
        VALUES ($1, $2, $3, $4::jsonb, 'pendiente_alta', $5, $6)
        RETURNING *
      `, [id, name, role, JSON.stringify(tags), enrollCodeHash, enrollExpiresAt]);
      return rows[0];
    },

    async listAgents() {
      const { rows } = await pool.query(`
        SELECT a.*,
               inv.payload AS latest_inventory,
               inv.created_at AS latest_inventory_received_at,
               COALESCE(tc.pending_tasks, 0)::int AS pending_tasks,
               COALESCE(tc.active_tasks, 0)::int AS active_tasks
        FROM agents a
        LEFT JOIN LATERAL (
          SELECT payload, created_at FROM inventories
          WHERE agent_id = a.id ORDER BY created_at DESC LIMIT 1
        ) inv ON true
        LEFT JOIN LATERAL (
          SELECT
            count(*) FILTER (WHERE status = 'pendiente') AS pending_tasks,
            count(*) FILTER (WHERE status IN ('reclamado', 'en_curso')) AS active_tasks
          FROM task_assignments WHERE agent_id = a.id
        ) tc ON true
        ORDER BY lower(a.name)
      `);
      return rows;
    },

    async getAgent(id) {
      const { rows } = await pool.query(`
        SELECT a.*,
               inv.payload AS latest_inventory,
               inv.created_at AS latest_inventory_received_at
        FROM agents a
        LEFT JOIN LATERAL (
          SELECT payload, created_at FROM inventories
          WHERE agent_id = a.id ORDER BY created_at DESC LIMIT 1
        ) inv ON true
        WHERE a.id = $1
      `, [id]);
      if (rows.length === 0) return null;
      const signals = await pool.query(
        'SELECT kind, detail, created_at FROM signals WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 20',
        [id],
      );
      return { agent: rows[0], signals: signals.rows };
    },

    // Borra un agente del todo (orden de Jon desde la papelera de su
    // tarjeta). Transaccional: las FK se encargan del resto —
    // inventarios, señales y asignaciones suyas caen en cascada (con
    // sus eventos); los encargos que él dejó a otros se quedan con
    // autor «desconocido» (SET NULL) y los adjuntos de Jon no se tocan.
    // Su código de alta y su token dejan de valer al desaparecer la fila.
    async deleteAgent(id) {
      return withTransaction(async (client) => {
        const { rows } = await client.query(
          'DELETE FROM agents WHERE id = $1 RETURNING id, name, status',
          [id],
        );
        return rows[0] || null;
      });
    },

    async revokeAgentToken(id) {
      const { rows } = await pool.query(`
        UPDATE agents
        SET token_hash = NULL,
            token_revoked_at = now(),
            status = CASE WHEN enroll_code_hash IS NOT NULL AND enroll_expires_at > now()
                          THEN 'pendiente_alta' ELSE 'revocado' END,
            updated_at = now()
        WHERE id = $1
        RETURNING *
      `, [id]);
      return rows[0] || null;
    },

    // Genera un código de alta nuevo e invalida el anterior. Si el agente
    // tenía token, sigue válido hasta que el nuevo alta lo sustituya
    // (para cortar el acceso ya, primero se revoca el token).
    async setEnrollCode(id, enrollCodeHash, enrollExpiresAt) {
      const { rows } = await pool.query(`
        UPDATE agents
        SET enroll_code_hash = $2,
            enroll_expires_at = $3,
            enroll_used_at = NULL,
            status = CASE WHEN token_hash IS NOT NULL THEN 'activo' ELSE 'pendiente_alta' END,
            updated_at = now()
        WHERE id = $1
        RETURNING *
      `, [id, enrollCodeHash, enrollExpiresAt]);
      return rows[0] || null;
    },

    // Consume el código de alta y emite el token del agente (solo hash en BD).
    async enrollAgent({ codeHash, tokenHash, kitVersion, collectorVersion }) {
      return withTransaction(async (client) => {
        const found = await client.query(
          'SELECT * FROM agents WHERE enroll_code_hash = $1 FOR UPDATE',
          [codeHash],
        );
        if (found.rowCount === 0) return null;
        const agent = found.rows[0];
        if (!agent.enroll_expires_at
            || new Date(agent.enroll_expires_at).getTime() <= Date.now()) {
          return null;
        }
        const { rows } = await client.query(`
          UPDATE agents
          SET token_hash = $2,
              token_revoked_at = NULL,
              enroll_code_hash = NULL,
              enroll_expires_at = NULL,
              enroll_used_at = now(),
              status = 'activo',
              kit_version = COALESCE($3, kit_version),
              collector_version = COALESCE($4, collector_version),
              last_seen_at = now(),
              updated_at = now()
          WHERE id = $1
          RETURNING *
        `, [agent.id, tokenHash, kitVersion, collectorVersion]);
        await client.query(
          'INSERT INTO signals (id, agent_id, kind) VALUES ($1, $2, $3)',
          [randomUUID(), agent.id, 'alta'],
        );
        // Primera incorporación: tarea de prueba de ida y vuelta para que
        // Jon verifique en el panel que el agente recoge, reclama y entrega.
        if (!agent.enroll_used_at) {
          const taskId = randomUUID();
          await client.query(
            `INSERT INTO tasks (id, title, body, author_type, priority)
             VALUES ($1, $2, $3, 'jon', 'normal')`,
            [taskId,
              'Tarea de prueba de incorporación',
              'Prueba de ida y vuelta del onboarding: reclama este encargo, '
              + 'reporta un avance y entrégalo indicando la versión del kit y de '
              + 'las instrucciones que has instalado, la hora de tu tarea diaria '
              + 'y si tu primer inventario salió con cupo real o sin cupo. '
              + 'Con eso Jon verifica tu alta en el panel.'],
          );
          const assignmentId = randomUUID();
          await client.query(
            'INSERT INTO task_assignments (id, task_id, agent_id) VALUES ($1, $2, $3)',
            [assignmentId, taskId, agent.id],
          );
          await client.query(
            `INSERT INTO task_events (id, task_id, assignment_id, agent_id, actor_type, kind, detail)
             VALUES ($1, $2, $3, $4, 'sistema', 'creado', $5)`,
            [randomUUID(), taskId, assignmentId, agent.id,
              'Tarea de prueba creada al completar el alta.'],
          );
        }
        return rows[0];
      });
    },

    async findAgentByTokenHash(tokenHash) {
      const { rows } = await pool.query(
        "SELECT * FROM agents WHERE token_hash = $1 AND status = 'activo'",
        [tokenHash],
      );
      return rows[0] || null;
    },

    async recordHeartbeat(agentId, data, kind = 'latido') {
      return withTransaction(async (client) => {
        const { rows } = await client.query(`
          UPDATE agents
          SET last_seen_at = now(),
              kit_version = COALESCE($2, kit_version),
              collector_version = COALESCE($3, collector_version),
              current_task = $4,
              account_email = COALESCE($7, account_email),
              quota = COALESCE($5::jsonb, quota),
              disk = COALESCE($6::jsonb, disk),
              updated_at = now()
          WHERE id = $1
          RETURNING *
        `, [
          agentId,
          data.kitVersion,
          data.collectorVersion,
          data.currentTask,
          data.quota ? JSON.stringify(data.quota) : null,
          data.disk ? JSON.stringify(data.disk) : null,
          data.accountEmail || null,
        ]);
        await client.query(
          'INSERT INTO signals (id, agent_id, kind, detail) VALUES ($1, $2, $3, $4::jsonb)',
          [randomUUID(), agentId, kind, JSON.stringify({ currentTask: data.currentTask })],
        );
        return rows[0];
      });
    },

    async recordInventory(agentId, inventory) {
      return withTransaction(async (client) => {
        const inventoryId = randomUUID();
        await client.query(
          'INSERT INTO inventories (id, agent_id, reported_at, payload) VALUES ($1, $2, $3, $4::jsonb)',
          [inventoryId, agentId, inventory.reportedAt, JSON.stringify(inventory)],
        );
        const { rows } = await client.query(`
          UPDATE agents
          SET last_seen_at = now(),
              last_inventory_at = now(),
              kit_version = COALESCE($2, kit_version),
              collector_version = COALESCE($3, collector_version),
              current_task = $4,
              quota = COALESCE($5::jsonb, quota),
              disk = COALESCE($6::jsonb, disk),
              machine = COALESCE($7::jsonb, machine),
              account_email = COALESCE($8, account_email),
              updated_at = now()
          WHERE id = $1
          RETURNING *
        `, [
          agentId,
          inventory.kitVersion,
          inventory.collectorVersion,
          inventory.currentTask,
          inventory.quota ? JSON.stringify(inventory.quota) : null,
          inventory.disk ? JSON.stringify(inventory.disk) : null,
          inventory.machine ? JSON.stringify(inventory.machine) : null,
          inventory.accountEmail || null,
        ]);
        await client.query(
          'INSERT INTO signals (id, agent_id, kind) VALUES ($1, $2, $3)',
          [randomUUID(), agentId, 'inventario'],
        );
        return { agent: rows[0], inventoryId };
      });
    },

    // ---------- Encargos (Fase 2) ----------

    // Crea un encargo para uno o varios agentes. authorType: 'jon' (panel)
    // o 'agente' (con authorAgentId). Los destinatarios deben existir y
    // estar activos o pendientes de alta (para poder dejarle trabajo a un
    // agente que aún no se ha incorporado); revocados no.
    // Devuelve { task, assignments } o { error: 'agentes_no_validos', missing }.
    async createTask({ title, body, priority, dueAt, agentIds, authorType, authorAgentId }) {
      return withTransaction(async (client) => {
        const found = await client.query(
          "SELECT id, name, status FROM agents WHERE id = ANY($1::text[])",
          [agentIds],
        );
        const validIds = new Set(
          found.rows.filter((r) => r.status !== 'revocado').map((r) => r.id),
        );
        const missing = agentIds.filter((id) => !validIds.has(id));
        if (missing.length > 0) return { error: 'agentes_no_validos', missing };

        const taskId = randomUUID();
        const { rows: taskRows } = await client.query(
          `INSERT INTO tasks (id, title, body, author_type, author_agent_id, priority, due_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
          [taskId, title, body, authorType, authorAgentId || null, priority, dueAt],
        );
        const assignments = [];
        for (const agentId of agentIds) {
          const assignmentId = randomUUID();
          const { rows } = await client.query(
            `INSERT INTO task_assignments (id, task_id, agent_id)
             VALUES ($1, $2, $3) RETURNING *`,
            [assignmentId, taskId, agentId],
          );
          assignments.push(rows[0]);
          await client.query(
            `INSERT INTO task_events (id, task_id, assignment_id, agent_id, actor_type, kind)
             VALUES ($1, $2, $3, $4, $5, 'creado')`,
            [randomUUID(), taskId, assignmentId, agentId, authorType],
          );
        }
        return { task: taskRows[0], assignments };
      });
    },

    // Lista para el panel: encargos recientes con sus asignaciones.
    async listTasks(limit = 100) {
      const { rows: tasks } = await pool.query(
        `SELECT t.*, a.name AS author_agent_name
         FROM tasks t LEFT JOIN agents a ON a.id = t.author_agent_id
         ORDER BY t.created_at DESC LIMIT $1`,
        [limit],
      );
      if (tasks.length === 0) return [];
      const { rows: assignments } = await pool.query(
        `SELECT ta.*, ag.name AS agent_name
         FROM task_assignments ta JOIN agents ag ON ag.id = ta.agent_id
         WHERE ta.task_id = ANY($1::text[])
         ORDER BY lower(ag.name)`,
        [tasks.map((t) => t.id)],
      );
      const byTask = new Map(tasks.map((t) => [t.id, { task: t, assignments: [], attachments: [] }]));
      for (const assignment of assignments) {
        byTask.get(assignment.task_id)?.assignments.push(assignment);
      }
      const { rows: attachments } = await pool.query(
        `SELECT * FROM task_attachments
         WHERE task_id = ANY($1::text[]) ORDER BY created_at ASC`,
        [tasks.map((t) => t.id)],
      );
      for (const attachment of attachments) {
        byTask.get(attachment.task_id)?.attachments.push(attachment);
      }
      return [...byTask.values()];
    },

    async getTask(id) {
      const { rows: tasks } = await pool.query(
        `SELECT t.*, a.name AS author_agent_name
         FROM tasks t LEFT JOIN agents a ON a.id = t.author_agent_id
         WHERE t.id = $1`,
        [id],
      );
      if (tasks.length === 0) return null;
      const { rows: assignments } = await pool.query(
        `SELECT ta.*, ag.name AS agent_name
         FROM task_assignments ta JOIN agents ag ON ag.id = ta.agent_id
         WHERE ta.task_id = $1 ORDER BY lower(ag.name)`,
        [id],
      );
      const { rows: events } = await pool.query(
        `SELECT e.*, ag.name AS agent_name
         FROM task_events e LEFT JOIN agents ag ON ag.id = e.agent_id
         WHERE e.task_id = $1 ORDER BY e.created_at ASC`,
        [id],
      );
      const { rows: attachments } = await pool.query(
        'SELECT * FROM task_attachments WHERE task_id = $1 ORDER BY created_at ASC',
        [id],
      );
      return { task: tasks[0], assignments, events, attachments };
    },

    // Encargos de un agente: abiertos siempre; cerrados solo los recientes.
    async listAgentTasks(agentId) {
      const { rows } = await pool.query(
        `SELECT ta.*, t.title, t.body, t.author_type, t.author_agent_id,
                t.priority, t.due_at, t.created_at AS task_created_at,
                aa.name AS author_agent_name
         FROM task_assignments ta
         JOIN tasks t ON t.id = ta.task_id
         LEFT JOIN agents aa ON aa.id = t.author_agent_id
         WHERE ta.agent_id = $1
           AND (ta.status IN ('pendiente', 'reclamado', 'en_curso')
                OR ta.updated_at > now() - interval '7 days')
         ORDER BY CASE t.priority
                    WHEN 'urgente' THEN 0 WHEN 'alta' THEN 1
                    WHEN 'normal' THEN 2 ELSE 3 END,
                  t.created_at ASC`,
        [agentId],
      );
      if (rows.length === 0) return rows;
      const { rows: attachments } = await pool.query(
        `SELECT * FROM task_attachments
         WHERE task_id = ANY($1::text[]) ORDER BY created_at ASC`,
        [[...new Set(rows.map((r) => r.task_id))]],
      );
      const byTask = new Map();
      for (const attachment of attachments) {
        if (!byTask.has(attachment.task_id)) byTask.set(attachment.task_id, []);
        byTask.get(attachment.task_id).push(attachment);
      }
      for (const row of rows) row.attachments = byTask.get(row.task_id) || [];
      return rows;
    },

    // Directorio mínimo para que un agente encargue a otro por nombre.
    async listPeers() {
      const { rows } = await pool.query(
        `SELECT id, name, role, status FROM agents
         WHERE status = 'activo' ORDER BY lower(name)`,
      );
      return rows;
    },

    // Transición de una asignación por su propio agente. Solo puede tocar
    // las suyas: si la asignación es de otro, devuelve null (no existe
    // para él). Devuelve { assignment } o { error: 'estado_no_valido', status }.
    async transitionAssignment({ assignmentId, agentId, action, note, result, errorText }) {
      return withTransaction(async (client) => {
        const found = await client.query(
          'SELECT * FROM task_assignments WHERE id = $1 AND agent_id = $2 FOR UPDATE',
          [assignmentId, agentId],
        );
        if (found.rowCount === 0) return null;
        const current = found.rows[0];
        const terminal = ['entregado', 'fallado', 'cancelado'].includes(current.status);
        if (terminal) return { error: 'estado_no_valido', status: current.status };

        let sql;
        let params;
        let eventKind;
        let eventDetail = null;
        if (action === 'reclamar') {
          if (current.status !== 'pendiente') {
            return { error: 'estado_no_valido', status: current.status };
          }
          sql = `UPDATE task_assignments
                 SET status = 'reclamado', claimed_at = now(), updated_at = now()
                 WHERE id = $1 RETURNING *`;
          params = [assignmentId];
          eventKind = 'reclamado';
        } else if (action === 'avance') {
          sql = `UPDATE task_assignments
                 SET status = 'en_curso', progress_note = $2,
                     claimed_at = COALESCE(claimed_at, now()), updated_at = now()
                 WHERE id = $1 RETURNING *`;
          params = [assignmentId, note];
          eventKind = 'avance';
          eventDetail = note;
        } else if (action === 'entregar') {
          sql = `UPDATE task_assignments
                 SET status = 'entregado', result_text = $2,
                     claimed_at = COALESCE(claimed_at, now()),
                     delivered_at = now(), updated_at = now()
                 WHERE id = $1 RETURNING *`;
          params = [assignmentId, result];
          eventKind = 'entregado';
          eventDetail = result;
        } else if (action === 'fallar') {
          sql = `UPDATE task_assignments
                 SET status = 'fallado', error_text = $2,
                     failed_at = now(), updated_at = now()
                 WHERE id = $1 RETURNING *`;
          params = [assignmentId, errorText];
          eventKind = 'fallado';
          eventDetail = errorText;
        } else {
          return { error: 'accion_no_valida', status: current.status };
        }
        const { rows } = await client.query(sql, params);
        await client.query(
          `INSERT INTO task_events (id, task_id, assignment_id, agent_id, actor_type, kind, detail)
           VALUES ($1, $2, $3, $4, 'agente', $5, $6)`,
          [randomUUID(), current.task_id, assignmentId, agentId, eventKind, eventDetail],
        );
        await client.query(
          "UPDATE agents SET last_seen_at = now(), updated_at = now() WHERE id = $1",
          [agentId],
        );
        await client.query(
          "UPDATE tasks SET updated_at = now() WHERE id = $1",
          [current.task_id],
        );
        return { assignment: rows[0] };
      });
    },

    // ---------- Adjuntos de encargos ----------

    async attachmentStats(taskId) {
      const { rows } = await pool.query(
        `SELECT count(*)::int AS count,
                COALESCE(sum(size_bytes), 0)::bigint AS total_bytes,
                EXISTS (SELECT 1 FROM tasks WHERE id = $1) AS task_exists
         FROM task_attachments WHERE task_id = $1`,
        [taskId],
      );
      return {
        count: rows[0].count,
        totalBytes: Number(rows[0].total_bytes),
        taskExists: rows[0].task_exists === true,
      };
    },

    async addAttachment({ id, taskId, originalName, storageName, mimeType, sizeBytes, sha256, uploadedBy }) {
      const { rows } = await pool.query(
        `INSERT INTO task_attachments
           (id, task_id, original_name, storage_name, mime_type, size_bytes, sha256, uploaded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [id, taskId, originalName, storageName, mimeType, sizeBytes, sha256, uploadedBy],
      );
      await pool.query("UPDATE tasks SET updated_at = now() WHERE id = $1", [taskId]);
      return rows[0];
    },

    // Adjunto para el panel (con sesión): debe pertenecer a ese encargo.
    async getAttachment(taskId, attachmentId) {
      const { rows } = await pool.query(
        'SELECT * FROM task_attachments WHERE id = $1 AND task_id = $2',
        [attachmentId, taskId],
      );
      return rows[0] || null;
    },

    // Adjunto para un agente: solo si el encargo está asignado a él.
    // Si no, null (404: para él no existe, como el resto de aislamiento).
    async getAttachmentForAgent(attachmentId, agentId) {
      const { rows } = await pool.query(
        `SELECT att.* FROM task_attachments att
         JOIN task_assignments ta ON ta.task_id = att.task_id
         WHERE att.id = $1 AND ta.agent_id = $2`,
        [attachmentId, agentId],
      );
      return rows[0] || null;
    },

    // Cancelación desde el panel (Jon): una asignación o todas las abiertas
    // del encargo. Devuelve el nº de asignaciones canceladas o null si el
    // encargo no existe.
    async cancelTask(id, agentId = null) {
      return withTransaction(async (client) => {
        const task = await client.query('SELECT id FROM tasks WHERE id = $1', [id]);
        if (task.rowCount === 0) return null;
        const { rows } = await client.query(
          `UPDATE task_assignments
           SET status = 'cancelado', cancelled_at = now(), updated_at = now()
           WHERE task_id = $1
             AND status IN ('pendiente', 'reclamado', 'en_curso')
             AND ($2::text IS NULL OR agent_id = $2)
           RETURNING *`,
          [id, agentId],
        );
        for (const assignment of rows) {
          await client.query(
            `INSERT INTO task_events (id, task_id, assignment_id, agent_id, actor_type, kind)
             VALUES ($1, $2, $3, $4, 'jon', 'cancelado')`,
            [randomUUID(), id, assignment.id, assignment.agent_id],
          );
        }
        await client.query("UPDATE tasks SET updated_at = now() WHERE id = $1", [id]);
        return rows.length;
      });
    },
  };
}
