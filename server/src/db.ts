import { Pool } from 'pg';
import { config } from './config';

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

export async function query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]> {
  const res = await pool.query(text, params);
  return res.rows as T[];
}

export async function withTx<T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function pingDb(): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','keeper','member','visitor')),
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS boxes (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL,
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  original_filename TEXT NOT NULL,
  original_size BIGINT NOT NULL,
  original_sha256 TEXT NOT NULL,
  original_common_bytes INTEGER NOT NULL,
  content_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS segments (
  id TEXT PRIMARY KEY,
  box_id TEXT NOT NULL REFERENCES boxes(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS photos (
  id TEXT PRIMARY KEY,
  box_id TEXT NOT NULL REFERENCES boxes(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  segment_id TEXT NOT NULL REFERENCES segments(id),
  title TEXT NOT NULL,
  caption TEXT NOT NULL,
  common BOOLEAN NOT NULL DEFAULT false,
  style INTEGER NOT NULL DEFAULT 0,
  full_file TEXT NOT NULL,
  thumb_file TEXT NOT NULL,
  master_size INTEGER NOT NULL,
  thumb_size INTEGER NOT NULL,
  master_sha256 TEXT NOT NULL,
  thumb_sha256 TEXT NOT NULL,
  revoked_at TIMESTAMPTZ,
  revoke_reason TEXT,
  UNIQUE (box_id, seq)
);

CREATE TABLE IF NOT EXISTS grants (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  photo_id TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  can_view BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, photo_id)
);

CREATE TABLE IF NOT EXISTS original_entitlements (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  granted_by INTEGER REFERENCES users(id),
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS access_requests (
  id BIGSERIAL PRIMARY KEY,
  box_id TEXT NOT NULL REFERENCES boxes(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_by INTEGER REFERENCES users(id),
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_access_requests_status ON access_requests(status);

CREATE TABLE IF NOT EXISTS original_releases (
  id BIGSERIAL PRIMARY KEY,
  request_id BIGINT REFERENCES access_requests(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  granted_by INTEGER NOT NULL REFERENCES users(id),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_releases_user ON original_releases(user_id);

CREATE TABLE IF NOT EXISTS request_metrics (
  id BIGSERIAL PRIMARY KEY,
  ts TIMESTAMPTZ NOT NULL DEFAULT now(),
  method TEXT NOT NULL,
  route TEXT NOT NULL,
  status INTEGER NOT NULL,
  req_bytes BIGINT NOT NULL DEFAULT 0,
  res_bytes BIGINT NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  user_id INTEGER,
  stage TEXT
);
CREATE INDEX IF NOT EXISTS idx_metrics_ts ON request_metrics(ts);
CREATE INDEX IF NOT EXISTS idx_metrics_route ON request_metrics(route);

/* ---------------- 共同揭阅会话（co-reading） ---------------- */

CREATE TABLE IF NOT EXISTS co_reading_sessions (
  id TEXT PRIMARY KEY,
  box_id TEXT NOT NULL REFERENCES boxes(id) ON DELETE CASCADE,
  host_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended')),
  -- 共享内容：当前章节与随会话单调递增的版本号（乐观锁，迟到旧章节不能覆盖新章节）。
  chapter_id TEXT NOT NULL,
  chapter_seq INTEGER NOT NULL,
  chapter_version INTEGER NOT NULL DEFAULT 1,
  note TEXT NOT NULL DEFAULT '',
  note_version INTEGER NOT NULL DEFAULT 0,
  -- 发起（首次签到）时间：发起后 1 秒内仍在场者可读当次说明。
  opened_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_co_sessions_host ON co_reading_sessions(host_user_id);
CREATE INDEX IF NOT EXISTS idx_co_sessions_status ON co_reading_sessions(status);

CREATE TABLE IF NOT EXISTS co_reading_participants (
  id BIGSERIAL PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES co_reading_sessions(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- 不透明邀约 token：库内只存 SHA-256，与登录会话同等级保护。
  invite_hash TEXT NOT NULL,
  is_host BOOLEAN NOT NULL DEFAULT false,
  -- 个人状态：invited=已受邀未签到，present=在场（签到/心跳），away=暂离（可回来），left=已退出。
  presence TEXT NOT NULL DEFAULT 'present' CHECK (presence IN ('invited','present','away','left')),
  -- 个人领取决定：pending 未决定 / accepted 同意领取 / declined 拒领；按个人保存，不受章节切换影响。
  claim_decision TEXT NOT NULL DEFAULT 'pending' CHECK (claim_decision IN ('pending','accepted','declined')),
  claim_reason TEXT NOT NULL DEFAULT '',
  decided_at TIMESTAMPTZ,
  -- 该参与者最后读到的说明版本（用于核对“当次说明”到达）。
  last_seen_note_version INTEGER NOT NULL DEFAULT 0,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (session_id, user_id),
  UNIQUE (invite_hash)
);
CREATE INDEX IF NOT EXISTS idx_co_participants_session ON co_reading_participants(session_id);
CREATE INDEX IF NOT EXISTS idx_co_participants_user ON co_reading_participants(user_id);
`;

export async function migrate(): Promise<void> {
  await pool.query(SCHEMA_SQL);
  // 幂等升级：早期版本的 presence 约束只有 present/away/left，
  // 建表语句的 IF NOT EXISTS 不会修改既有约束，这里显式替换为含 invited 的版本。
  await pool.query(`
    ALTER TABLE co_reading_participants
      DROP CONSTRAINT IF EXISTS co_reading_participants_presence_check;
    ALTER TABLE co_reading_participants
      ADD CONSTRAINT co_reading_participants_presence_check
      CHECK (presence IN ('invited','present','away','left'));
  `);
}

/** 验证用：清空全部业务表（保留表结构），随后由 seed 重新写入。 */
export async function resetAllData(): Promise<void> {
  await pool.query(`
    TRUNCATE request_metrics, original_releases, access_requests, sessions,
             original_entitlements, grants, photos, segments,
             co_reading_participants, co_reading_sessions, boxes, users
    RESTART IDENTITY CASCADE;
  `);
}

export async function closeDb(): Promise<void> {
  await pool.end();
}
