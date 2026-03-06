import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { Pool } from 'pg';

export type Role = 'owner' | 'editor';

export type Actor = {
  id: number;
  authSource: string;
  externalId: string;
  displayName: string;
  email: string | null;
};

export type TokenLookup = {
  projectId: string;
  role: Role;
  actor: Actor;
};

export type MemberRecord = Actor & {
  role: Role;
  createdAt: string;
};

export type AuditEventInput = {
  projectId: string | null;
  actorId: number | null;
  eventType: string;
  filePath?: string;
  detail: unknown;
};

export type ActorInput = {
  authSource: string;
  externalId: string;
  displayName: string;
  email: string | null;
};

export type ProjectTokenInsert = {
  tokenId: string;
  projectId: string;
  actorId: number;
  role: Role;
  label: string;
  tokenHash: string;
  createdAt: string;
  expiresAt: string | null;
};

export interface AuthStore {
  backend: 'sqlite' | 'postgres';
  upsertActor(input: ActorInput): Promise<Actor>;
  projectExists(projectId: string): Promise<boolean>;
  createProject(projectId: string, actorId: number | null, createdAt: string): Promise<void>;
  membershipRole(projectId: string, actorId: number): Promise<Role | undefined>;
  upsertMembership(projectId: string, actorId: number, role: Role, createdAt: string): Promise<void>;
  listMembers(projectId: string): Promise<MemberRecord[]>;
  insertProjectToken(input: ProjectTokenInsert): Promise<void>;
  findTokenByHash(tokenHash: string, nowIso: string): Promise<TokenLookup | undefined>;
  touchTokenUse(tokenHash: string, nowIso: string): Promise<void>;
  insertAuditEvent(input: AuditEventInput, createdAt: string): Promise<void>;
}

export async function createAuthStore(dataRoot: string): Promise<AuthStore> {
  const backend = (process.env.UNDERROOT_DB_BACKEND ?? 'sqlite') as 'sqlite' | 'postgres';
  if (backend === 'postgres') {
    return createPostgresStore();
  }
  return createSqliteStore(dataRoot);
}

async function createSqliteStore(dataRoot: string): Promise<AuthStore> {
  await fs.mkdir(dataRoot, { recursive: true });
  const sqlitePath = process.env.UNDERROOT_SQLITE_PATH ?? path.join(dataRoot, 'underroot.db');
  const db = new DatabaseSync(sqlitePath);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS actors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      auth_source TEXT NOT NULL,
      external_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      email TEXT,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      UNIQUE(auth_source, external_id)
    );
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      created_by_actor_id INTEGER REFERENCES actors(id),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_memberships (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      actor_id INTEGER NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(project_id, actor_id)
    );
    CREATE TABLE IF NOT EXISTS project_tokens (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      actor_id INTEGER NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      label TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT,
      last_used_at TEXT
    );
    CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT,
      actor_id INTEGER REFERENCES actors(id),
      event_type TEXT NOT NULL,
      file_path TEXT,
      detail_json TEXT,
      created_at TEXT NOT NULL
    );
  `);

  return {
    backend: 'sqlite',
    async upsertActor(input) {
      const timestamp = new Date().toISOString();
      db.prepare(`
        INSERT INTO actors (auth_source, external_id, display_name, email, created_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(auth_source, external_id)
        DO UPDATE SET display_name = excluded.display_name, email = excluded.email, last_seen_at = excluded.last_seen_at
      `).run(input.authSource, input.externalId, input.displayName, input.email, timestamp, timestamp);
      const row = db.prepare(`
        SELECT id, auth_source, external_id, display_name, email
        FROM actors
        WHERE auth_source = ? AND external_id = ?
      `).get(input.authSource, input.externalId) as SqlActorRow;
      return mapActorRow(row);
    },
    async projectExists(projectId) {
      return Boolean(db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId));
    },
    async createProject(projectId, actorId, createdAt) {
      db.prepare('INSERT INTO projects (id, created_by_actor_id, created_at) VALUES (?, ?, ?)').run(projectId, actorId, createdAt);
    },
    async membershipRole(projectId, actorId) {
      const row = db.prepare('SELECT role FROM project_memberships WHERE project_id = ? AND actor_id = ?').get(projectId, actorId) as { role: Role } | undefined;
      return row?.role;
    },
    async upsertMembership(projectId, actorId, role, createdAt) {
      db.prepare(`
        INSERT INTO project_memberships (project_id, actor_id, role, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(project_id, actor_id) DO UPDATE SET role = excluded.role
      `).run(projectId, actorId, role, createdAt);
    },
    async listMembers(projectId) {
      const rows = db.prepare(`
        SELECT a.id, a.auth_source, a.external_id, a.display_name, a.email, m.role, m.created_at
        FROM project_memberships m
        JOIN actors a ON a.id = m.actor_id
        WHERE m.project_id = ?
        ORDER BY m.created_at ASC
      `).all(projectId) as SqlMemberRow[];
      return rows.map(mapMemberRow);
    },
    async insertProjectToken(input) {
      db.prepare(`
        INSERT INTO project_tokens (id, project_id, actor_id, role, label, token_hash, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(input.tokenId, input.projectId, input.actorId, input.role, input.label, input.tokenHash, input.createdAt, input.expiresAt);
    },
    async findTokenByHash(tokenHash, nowIso) {
      const row = db.prepare(`
        SELECT t.project_id, t.role, a.id, a.auth_source, a.external_id, a.display_name, a.email
        FROM project_tokens t
        JOIN actors a ON a.id = t.actor_id
        WHERE t.token_hash = ?
          AND t.revoked_at IS NULL
          AND (t.expires_at IS NULL OR t.expires_at > ?)
      `).get(tokenHash, nowIso) as SqlTokenRow | undefined;
      if (!row) {
        return undefined;
      }
      return {
        projectId: row.project_id,
        role: row.role,
        actor: mapActorRow(row),
      };
    },
    async touchTokenUse(tokenHash, nowIso) {
      db.prepare('UPDATE project_tokens SET last_used_at = ? WHERE token_hash = ?').run(nowIso, tokenHash);
    },
    async insertAuditEvent(input, createdAt) {
      db.prepare(`
        INSERT INTO audit_events (project_id, actor_id, event_type, file_path, detail_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(input.projectId, input.actorId, input.eventType, input.filePath ?? null, JSON.stringify(input.detail), createdAt);
    },
  };
}

async function createPostgresStore(): Promise<AuthStore> {
  const connectionString = process.env.UNDERROOT_POSTGRES_URL;
  if (!connectionString) {
    throw new Error('UNDERROOT_POSTGRES_URL is required when UNDERROOT_DB_BACKEND=postgres');
  }
  const pool = new Pool({ connectionString });
  await pool.query(`
    CREATE TABLE IF NOT EXISTS actors (
      id BIGSERIAL PRIMARY KEY,
      auth_source TEXT NOT NULL,
      external_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      email TEXT,
      created_at TIMESTAMPTZ NOT NULL,
      last_seen_at TIMESTAMPTZ NOT NULL,
      UNIQUE(auth_source, external_id)
    );
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      created_by_actor_id BIGINT REFERENCES actors(id),
      created_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_memberships (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      actor_id BIGINT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL,
      UNIQUE(project_id, actor_id)
    );
    CREATE TABLE IF NOT EXISTS project_tokens (
      id UUID PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      actor_id BIGINT NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      label TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL,
      expires_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ,
      last_used_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS audit_events (
      id BIGSERIAL PRIMARY KEY,
      project_id TEXT,
      actor_id BIGINT REFERENCES actors(id),
      event_type TEXT NOT NULL,
      file_path TEXT,
      detail_json JSONB,
      created_at TIMESTAMPTZ NOT NULL
    );
  `);

  return {
    backend: 'postgres',
    async upsertActor(input) {
      const timestamp = new Date().toISOString();
      const result = await pool.query<SqlActorRow>(`
        INSERT INTO actors (auth_source, external_id, display_name, email, created_at, last_seen_at)
        VALUES ($1, $2, $3, $4, $5, $5)
        ON CONFLICT (auth_source, external_id)
        DO UPDATE SET display_name = EXCLUDED.display_name, email = EXCLUDED.email, last_seen_at = EXCLUDED.last_seen_at
        RETURNING id, auth_source, external_id, display_name, email
      `, [input.authSource, input.externalId, input.displayName, input.email, timestamp]);
      return mapActorRow(result.rows[0]);
    },
    async projectExists(projectId) {
      const result = await pool.query('SELECT 1 FROM projects WHERE id = $1', [projectId]);
      return (result.rowCount ?? 0) > 0;
    },
    async createProject(projectId, actorId, createdAt) {
      await pool.query('INSERT INTO projects (id, created_by_actor_id, created_at) VALUES ($1, $2, $3)', [projectId, actorId, createdAt]);
    },
    async membershipRole(projectId, actorId) {
      const result = await pool.query<{ role: Role }>('SELECT role FROM project_memberships WHERE project_id = $1 AND actor_id = $2', [projectId, actorId]);
      return result.rows[0]?.role;
    },
    async upsertMembership(projectId, actorId, role, createdAt) {
      await pool.query(`
        INSERT INTO project_memberships (project_id, actor_id, role, created_at)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (project_id, actor_id) DO UPDATE SET role = EXCLUDED.role
      `, [projectId, actorId, role, createdAt]);
    },
    async listMembers(projectId) {
      const result = await pool.query<SqlMemberRow>(`
        SELECT a.id, a.auth_source, a.external_id, a.display_name, a.email, m.role, m.created_at
        FROM project_memberships m
        JOIN actors a ON a.id = m.actor_id
        WHERE m.project_id = $1
        ORDER BY m.created_at ASC
      `, [projectId]);
      return result.rows.map(mapMemberRow);
    },
    async insertProjectToken(input) {
      await pool.query(`
        INSERT INTO project_tokens (id, project_id, actor_id, role, label, token_hash, created_at, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `, [input.tokenId, input.projectId, input.actorId, input.role, input.label, input.tokenHash, input.createdAt, input.expiresAt]);
    },
    async findTokenByHash(tokenHash, nowIso) {
      const result = await pool.query<SqlTokenRow>(`
        SELECT t.project_id, t.role, a.id, a.auth_source, a.external_id, a.display_name, a.email
        FROM project_tokens t
        JOIN actors a ON a.id = t.actor_id
        WHERE t.token_hash = $1
          AND t.revoked_at IS NULL
          AND (t.expires_at IS NULL OR t.expires_at > $2)
      `, [tokenHash, nowIso]);
      const row = result.rows[0];
      if (!row) {
        return undefined;
      }
      return {
        projectId: row.project_id,
        role: row.role,
        actor: mapActorRow(row),
      };
    },
    async touchTokenUse(tokenHash, nowIso) {
      await pool.query('UPDATE project_tokens SET last_used_at = $1 WHERE token_hash = $2', [nowIso, tokenHash]);
    },
    async insertAuditEvent(input, createdAt) {
      await pool.query(`
        INSERT INTO audit_events (project_id, actor_id, event_type, file_path, detail_json, created_at)
        VALUES ($1, $2, $3, $4, $5::jsonb, $6)
      `, [input.projectId, input.actorId, input.eventType, input.filePath ?? null, JSON.stringify(input.detail), createdAt]);
    },
  };
}

type SqlActorRow = {
  id: number | string;
  auth_source: string;
  external_id: string;
  display_name: string;
  email: string | null;
};

type SqlTokenRow = SqlActorRow & {
  project_id: string;
  role: Role;
};

type SqlMemberRow = SqlActorRow & {
  role: Role;
  created_at: string;
};

function mapActorRow(row: SqlActorRow): Actor {
  return {
    id: Number(row.id),
    authSource: row.auth_source,
    externalId: row.external_id,
    displayName: row.display_name,
    email: row.email,
  };
}

function mapMemberRow(row: SqlMemberRow): MemberRecord {
  return {
    ...mapActorRow(row),
    role: row.role,
    createdAt: row.created_at,
  };
}
