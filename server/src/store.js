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
  kind TEXT NOT NULL CHECK (kind IN ('alta', 'latido', 'inventario', 'mcp')),
  detail JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS signals_agent_created_idx ON signals (agent_id, created_at DESC);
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
               inv.created_at AS latest_inventory_received_at
        FROM agents a
        LEFT JOIN LATERAL (
          SELECT payload, created_at FROM inventories
          WHERE agent_id = a.id ORDER BY created_at DESC LIMIT 1
        ) inv ON true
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
        ]);
        await client.query(
          'INSERT INTO signals (id, agent_id, kind) VALUES ($1, $2, $3)',
          [randomUUID(), agentId, 'inventario'],
        );
        return { agent: rows[0], inventoryId };
      });
    },
  };
}
