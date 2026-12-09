import { Router } from 'express';
import crypto from 'node:crypto';
import { query, withTx } from '../db';
import { requireAuth, requireRole, type AuthedRequest, type PublicUser } from '../auth';

/**
 * 共同揭阅会话（co-reading）
 *
 * 规则（对应题目约束）：
 *  - 主持人（owner）发起会话并向三位亲友发出不透明邀约；只有四位参与者能看到会话与彼此在场状态。
 *  - 章节（chapter）与获准照片的外部说明（note）是「会话共享内容」：全员看到同一版本，
 *    章节用单调递增 chapter_version 做乐观锁，迟到的旧章节写入会被 409 拒绝，不能覆盖新章节。
 *  - 在场（presence）与领取决定（claim_decision）是「个人状态」：按人成行保存，
 *    暂离可回来、退出保留决定、拒领/同意不随章节切换改变。
 *  - 说明是纯文本、只对「在场」参与者开放读取；说明不含任何可执行动作，不能代替签到、同意或领取。
 */
export const coReadingRouter = Router();

const BOX_ID = 'lin-family-memorial';
const NOTE_MAX = 2000;
/** 心跳活跃窗口：状态读取时据此给出 live 提示（权威在场状态仍以 presence 列为准）。 */
const LIVE_WINDOW_MS = 15_000;

type Presence = 'invited' | 'present' | 'away' | 'left';
type ClaimDecision = 'pending' | 'accepted' | 'declined';

interface SessionRow {
  id: string;
  box_id: string;
  host_user_id: number;
  status: 'active' | 'ended';
  chapter_id: string;
  chapter_seq: number;
  chapter_version: number;
  note: string;
  note_version: number;
  opened_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface ParticipantRow {
  id: number;
  session_id: string;
  user_id: number;
  invite_hash: string;
  is_host: boolean;
  presence: Presence;
  claim_decision: ClaimDecision;
  claim_reason: string;
  decided_at: Date | null;
  last_seen_note_version: number;
  joined_at: Date;
  last_seen_at: Date;
  username: string;
  display_name: string;
  role: PublicUser['role'];
}

interface ChapterRow {
  id: string;
  ord: number;
  title: string;
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function newId(bytes: number): string {
  return crypto.randomBytes(bytes).toString('hex');
}

/**
 * 说明消毒：受控内容只允许作为纯文本存在。
 *  - 删除控制字符（保留 \t \n \r）并封顶长度，避免说明被滥用为放大响应体的渠道；
 *  - 不做 HTML 实体转义：前端一律以 React 文本节点渲染（与题注正文同路），标签原样可见但不执行；
 *  - 外链协议与脚本协议改为全角符号：保留可读内容，同时保证载荷里不存在可发起请求的外部地址
 *    （配合 CSP default-src 'self' 与无 dangerouslySetInnerHTML，形成纵深防御）。
 */
export function sanitizeNote(input: unknown): string {
  if (typeof input !== 'string') return '';
  const noControl = Array.from(input)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code === 0x09 || code === 0x0a || code === 0x0d || code >= 0x20;
    })
    .join('');
  return noControl
    .replace(/javascript:/gi, 'javascript：')
    .replace(/vbscript:/gi, 'vbscript：')
    .replace(/(https?:)\/\//gi, '$1／／')
    .slice(0, NOTE_MAX);
}

async function loadChapters(): Promise<ChapterRow[]> {
  return query<ChapterRow>(
    'SELECT id, ord, title FROM segments WHERE box_id = $1 ORDER BY ord',
    [BOX_ID],
  );
}

async function loadSession(id: string): Promise<SessionRow | null> {
  const rows = await query<SessionRow>(
    `SELECT id, box_id, host_user_id, status, chapter_id, chapter_seq, chapter_version,
            note, note_version, opened_at, created_at, updated_at
       FROM co_reading_sessions WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

async function loadParticipants(sessionId: string): Promise<ParticipantRow[]> {
  return query<ParticipantRow>(
    `SELECT p.id, p.session_id, p.user_id, p.invite_hash, p.is_host, p.presence,
            p.claim_decision, p.claim_reason, p.decided_at, p.last_seen_note_version,
            p.joined_at, p.last_seen_at,
            u.username, u.display_name, u.role
       FROM co_reading_participants p JOIN users u ON u.id = p.user_id
      WHERE p.session_id = $1
      ORDER BY p.is_host DESC, p.id`,
    [sessionId],
  );
}

async function myParticipation(sessionId: string, userId: number): Promise<ParticipantRow | null> {
  const rows = await query<ParticipantRow>(
    `SELECT p.id, p.session_id, p.user_id, p.invite_hash, p.is_host, p.presence,
            p.claim_decision, p.claim_reason, p.decided_at, p.last_seen_note_version,
            p.joined_at, p.last_seen_at,
            u.username, u.display_name, u.role
       FROM co_reading_participants p JOIN users u ON u.id = p.user_id
      WHERE p.session_id = $1 AND p.user_id = $2`,
    [sessionId, userId],
  );
  return rows[0] ?? null;
}

function participantDto(p: ParticipantRow, now: number) {
  const live = now - new Date(p.last_seen_at).getTime() < LIVE_WINDOW_MS;
  return {
    userId: p.user_id,
    username: p.username,
    displayName: p.display_name,
    role: p.role,
    isHost: p.is_host,
    presence: p.presence,
    live,
    claimDecision: p.claim_decision,
    claimReason: p.claim_reason,
    decidedAt: p.decided_at ? p.decided_at.toISOString() : null,
    joinedAt: p.joined_at.toISOString(),
    lastSeenAt: p.last_seen_at.toISOString(),
    lastSeenNoteVersion: p.last_seen_note_version,
    // 明文邀约 token 不进状态 DTO：仅在创建/轮换时单独返回一次。
  };
}

async function serializeState(session: SessionRow, me: ParticipantRow) {
  const [chapters, participants] = await Promise.all([loadChapters(), loadParticipants(session.id)]);
  const chapter = chapters.find((c) => c.id === session.chapter_id) ?? null;
  const now = Date.now();
  return {
    session: {
      id: session.id,
      status: session.status,
      hostUserId: session.host_user_id,
      chapterId: session.chapter_id,
      chapterSeq: session.chapter_seq,
      chapterVersion: session.chapter_version,
      // 说明文本不进共享状态：只有在场者通过 /note 端点才能读到，暂离/退出者只见版本号。
      noteVersion: session.note_version,
      openedAt: session.opened_at ? session.opened_at.toISOString() : null,
      createdAt: session.created_at.toISOString(),
      updatedAt: session.updated_at.toISOString(),
    },
    chapter,
    chapters: chapters.map((c) => ({ id: c.id, ord: c.ord, title: c.title })),
    participants: participants.map((p) => participantDto(p, now)),
    my: {
      userId: me.user_id,
      isHost: me.is_host,
      presence: me.presence,
      claimDecision: me.claim_decision,
      claimReason: me.claim_reason,
      lastSeenNoteVersion: me.last_seen_note_version,
    },
  };
}

/* ---------------- 主持人：发起会话 ---------------- */

coReadingRouter.post('/sessions', requireRole('owner'), async (req: AuthedRequest, res, next) => {
  try {
    const body = (req.body ?? {}) as { inviteeUsernames?: unknown; chapterId?: unknown; note?: unknown };
    const invitees = Array.isArray(body.inviteeUsernames)
      ? body.inviteeUsernames.filter((u): u is string => typeof u === 'string').map((u) => u.trim())
      : [];
    if (invitees.length !== 3 || new Set(invitees).size !== 3) {
      res.status(400).json({ error: 'bad_request', message: '共同揭阅需要恰好三位互不相同的亲友' });
      return;
    }
    if (invitees.includes(req.user!.username)) {
      res.status(400).json({ error: 'bad_request', message: '主持人不能把自己列为受邀亲友' });
      return;
    }
    const chapters = await loadChapters();
    const chapterId = typeof body.chapterId === 'string' ? body.chapterId : chapters[0]?.id;
    if (!chapterId || !chapters.some((c) => c.id === chapterId)) {
      res.status(400).json({ error: 'bad_chapter', message: '起始章节不存在' });
      return;
    }
    const chapter = chapters.find((c) => c.id === chapterId)!;
    const users = await query<{ id: number; username: string }>(
      `SELECT id, username FROM users WHERE username = ANY($1::text[])`,
      [invitees],
    );
    if (users.length !== 3) {
      res.status(404).json({ error: 'user_not_found', message: '受邀账号中有不存在的用户' });
      return;
    }

    const sessionId = newId(12);
    const note = sanitizeNote(body.note);
    const tokens = new Map<number, string>();

    await withTx(async (client) => {
      await client.query(
        `INSERT INTO co_reading_sessions
           (id, box_id, host_user_id, status, chapter_id, chapter_seq, chapter_version, note, note_version, opened_at)
         VALUES ($1,$2,$3,'active',$4,$5,1,$6, CASE WHEN $6 = '' THEN 0 ELSE 1 END, now())`,
        [sessionId, BOX_ID, req.user!.id, chapter.id, chapter.ord, note],
      );
      // 主持人占一个主持席位（同样按个人保存在场/决定）；主持席位不需要邀约，存一次性随机哈希占位。
      await client.query(
        `INSERT INTO co_reading_participants
           (session_id, user_id, invite_hash, is_host, presence, last_seen_at)
         VALUES ($1,$2,$3,true,'present',now())`,
        [sessionId, req.user!.id, sha256(newId(24))],
      );
      for (const u of users) {
        const token = newId(24);
        tokens.set(u.id, token);
        await client.query(
          `INSERT INTO co_reading_participants
             (session_id, user_id, invite_hash, is_host, presence, last_seen_at)
           VALUES ($1,$2,$3,false,'invited',now())`,
          [sessionId, u.id, sha256(token)],
        );
      }
    });

    const session = (await loadSession(sessionId))!;
    const me = (await myParticipation(sessionId, req.user!.id))!;
    const state = await serializeState(session, me);
    // 明文邀约仅在此处返回一次（库内只存 SHA-256）；丢失后主持人可走 rotate 重新生成。
    const invites = users.map((u) => ({
      userId: u.id,
      username: u.username,
      token: tokens.get(u.id)!,
      invitePath: `/#/invite?token=${tokens.get(u.id)!}`,
    }));
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(201).json({ ok: true, invites, ...state });
  } catch (err) {
    next(err);
  }
});

/* ---------------- 会话列表（只返回自己参与的会话） ---------------- */

coReadingRouter.get('/sessions', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const rows = await query<
      SessionRow & { participant_count: string; present_count: string }
    >(
      `SELECT s.*,
              (SELECT count(*)::text FROM co_reading_participants p WHERE p.session_id = s.id) AS participant_count,
              (SELECT count(*)::text FROM co_reading_participants p WHERE p.session_id = s.id AND p.presence = 'present') AS present_count
         FROM co_reading_sessions s
        WHERE s.host_user_id = $1
           OR EXISTS (SELECT 1 FROM co_reading_participants p WHERE p.session_id = s.id AND p.user_id = $1)
        ORDER BY s.created_at DESC`,
      [req.user!.id],
    );
    res.json({
      sessions: rows.map((s) => ({
        id: s.id,
        status: s.status,
        chapterId: s.chapter_id,
        chapterVersion: s.chapter_version,
        noteVersion: s.note_version,
        isHost: s.host_user_id === req.user!.id,
        participantCount: Number(s.participant_count),
        presentCount: Number(s.present_count),
        createdAt: s.created_at.toISOString(),
      })),
    });
  } catch (err) {
    next(err);
  }
});

/* ---------------- 邀约进入：token 解析 + 签到 ---------------- */

coReadingRouter.post('/join', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const { token } = (req.body ?? {}) as { token?: unknown };
    if (typeof token !== 'string' || !token) {
      res.status(400).json({ error: 'bad_request', message: '缺少邀约 token' });
      return;
    }
    const rows = await query<{ session_id: string; user_id: number }>(
      'SELECT session_id, user_id FROM co_reading_participants WHERE invite_hash = $1',
      [sha256(token)],
    );
    const target = rows[0];
    if (!target) {
      res.status(404).json({ error: 'invite_invalid', message: '邀约无效或已失效' });
      return;
    }
    if (target.user_id !== req.user!.id) {
      // 邀约与账号绑定：他人持 token 也不能顶替签到。
      res.status(403).json({ error: 'invite_forbidden', message: '这份邀约不属于当前账号' });
      return;
    }
    const session = await loadSession(target.session_id);
    if (!session) {
      res.status(404).json({ error: 'session_not_found' });
      return;
    }
    if (session.status !== 'active') {
      res.status(409).json({ error: 'session_ended', message: '会话已结束，不能再签到' });
      return;
    }
    const me = await myParticipation(session.id, req.user!.id);
    if (!me) {
      res.status(404).json({ error: 'participant_not_found' });
      return;
    }
    if (me.presence === 'left') {
      res.status(409).json({ error: 'already_left', message: '你已退出本次共同揭阅；个人领取决定仍保留' });
      return;
    }
    // 签到 / 回来：显式回到在场，并刷新心跳时间。
    await query(
      `UPDATE co_reading_participants SET presence = 'present', last_seen_at = now()
        WHERE id = $1`,
      [me.id],
    );
    const fresh = (await myParticipation(session.id, req.user!.id))!;
    const updated = (await loadSession(session.id))!;
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ ok: true, ...(await serializeState(updated, fresh)) });
  } catch (err) {
    next(err);
  }
});

/* ---------------- 会话状态（参与者轮询；在场者顺带心跳） ---------------- */

coReadingRouter.get('/sessions/:id', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const session = await loadSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: 'session_not_found', message: '共同揭阅会话不存在' });
      return;
    }
    const me = await myParticipation(session.id, req.user!.id);
    if (!me) {
      // 不是参与者：不泄露会话是否存在之外的任何内容。
      res.status(403).json({ error: 'forbidden', message: '你不在这次共同揭阅的受邀名单中' });
      return;
    }
    // 在场者打开/轮询房间即续心跳；暂离与退出不会被轮询自动改回在场。
    if (me.presence === 'present' && session.status === 'active') {
      await query('UPDATE co_reading_participants SET last_seen_at = now() WHERE id = $1', [me.id]);
      me.last_seen_at = new Date();
    }
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(await serializeState(session, me));
  } catch (err) {
    next(err);
  }
});

/* ---------------- 主持人：重新生成某位亲友的邀约（轮换，旧 token 即时失效） ---------------- */

coReadingRouter.post('/sessions/:id/invites/rotate', requireRole('owner'), async (req: AuthedRequest, res, next) => {
  try {
    const { username } = (req.body ?? {}) as { username?: unknown };
    if (typeof username !== 'string') {
      res.status(400).json({ error: 'bad_request', message: '需要 username' });
      return;
    }
    const session = await loadSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: 'session_not_found' });
      return;
    }
    if (session.host_user_id !== req.user!.id) {
      res.status(403).json({ error: 'forbidden', message: '只有本场主持人才可以轮换邀约' });
      return;
    }
    const rows = await query<{ id: number; user_id: number }>(
      `SELECT p.id, p.user_id FROM co_reading_participants p
         JOIN users u ON u.id = p.user_id
        WHERE p.session_id = $1 AND u.username = $2 AND p.is_host = false`,
      [session.id, username],
    );
    const seat = rows[0];
    if (!seat) {
      res.status(404).json({ error: 'seat_not_found', message: '该会话中没有这位亲友的席位' });
      return;
    }
    const token = newId(24);
    await query('UPDATE co_reading_participants SET invite_hash = $2 WHERE id = $1', [seat.id, sha256(token)]);
    res.json({ ok: true, username, token, invitePath: `/#/invite?token=${token}` });
  } catch (err) {
    next(err);
  }
});

/* ---------------- 个人在场状态：暂离 / 回来 / 退出 ---------------- */

coReadingRouter.post('/sessions/:id/presence', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const { presence } = (req.body ?? {}) as { presence?: unknown };
    if (presence !== 'present' && presence !== 'away' && presence !== 'left') {
      res.status(400).json({ error: 'bad_request', message: 'presence 必须是 present / away / left' });
      return;
    }
    const session = await loadSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: 'session_not_found' });
      return;
    }
    if (session.status !== 'active') {
      res.status(409).json({ error: 'session_ended', message: '会话已结束' });
      return;
    }
    const me = await myParticipation(session.id, req.user!.id);
    if (!me) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    if (me.presence === 'left' && presence !== 'left') {
      res.status(409).json({ error: 'already_left', message: '已退出的席位不能重新签到（暂离请使用 away）' });
      return;
    }
    await query(
      `UPDATE co_reading_participants
          SET presence = $2,
              last_seen_at = CASE WHEN $2 = 'present' THEN now() ELSE last_seen_at END
        WHERE id = $1`,
      [me.id, presence],
    );
    const fresh = (await myParticipation(session.id, req.user!.id))!;
    res.json({ ok: true, presence: fresh.presence, claimDecision: fresh.claim_decision });
  } catch (err) {
    next(err);
  }
});

/* ---------------- 个人领取决定（同意 / 拒领，按个人持久保存） ---------------- */

coReadingRouter.post('/sessions/:id/claim', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const { decision, reason } = (req.body ?? {}) as { decision?: unknown; reason?: unknown };
    if (decision !== 'accepted' && decision !== 'declined') {
      res.status(400).json({ error: 'bad_request', message: 'decision 必须是 accepted / declined' });
      return;
    }
    const session = await loadSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: 'session_not_found' });
      return;
    }
    const me = await myParticipation(session.id, req.user!.id);
    if (!me) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    const cleanReason = typeof reason === 'string' ? reason.slice(0, 300) : '';
    // 决定按个人成行保存：章节切换、主持人操作、其他参与者均不影响该行。
    await query(
      `UPDATE co_reading_participants
          SET claim_decision = $2, claim_reason = $3, decided_at = now()
        WHERE id = $1`,
      [me.id, decision, cleanReason],
    );
    const fresh = (await myParticipation(session.id, req.user!.id))!;
    res.json({
      ok: true,
      userId: fresh.user_id,
      claimDecision: fresh.claim_decision,
      claimReason: fresh.claim_reason,
      decidedAt: fresh.decided_at ? fresh.decided_at.toISOString() : null,
    });
  } catch (err) {
    next(err);
  }
});

/* ---------------- 主持人：切换共享章节（乐观锁） ---------------- */

coReadingRouter.put('/sessions/:id/chapter', requireRole('owner'), async (req: AuthedRequest, res, next) => {
  try {
    const { chapterId, expectedVersion } = (req.body ?? {}) as {
      chapterId?: unknown;
      expectedVersion?: unknown;
    };
    if (typeof chapterId !== 'string' || typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion)) {
      res.status(400).json({ error: 'bad_request', message: '需要 chapterId 与整数 expectedVersion' });
      return;
    }
    const chapters = await loadChapters();
    const target = chapters.find((c) => c.id === chapterId);
    if (!target) {
      res.status(404).json({ error: 'chapter_not_found', message: '章节不存在' });
      return;
    }
    const result = await withTx(async (client) => {
      const got = await client.query<SessionRow>(
        'SELECT * FROM co_reading_sessions WHERE id = $1 FOR UPDATE',
        [req.params.id],
      );
      const s = got.rows[0];
      if (!s) return { status: 404 as const, body: { error: 'session_not_found' } };
      if (s.host_user_id !== req.user!.id) {
        return { status: 403 as const, body: { error: 'forbidden', message: '只有本场主持人才可以切换章节' } };
      }
      if (s.status !== 'active') return { status: 409 as const, body: { error: 'session_ended' } };
      // 乐观锁：迟到的旧章节（expectedVersion 落后）一律拒绝，不能覆盖新章节。
      if (expectedVersion !== s.chapter_version) {
        return {
          status: 409 as const,
          body: {
            error: 'version_conflict',
            message: '章节已被更新，迟到的旧章节不能覆盖新章节',
            currentChapterId: s.chapter_id,
            currentChapterVersion: s.chapter_version,
          },
        };
      }
      if (s.chapter_id === chapterId) {
        return { status: 200 as const, body: { ok: true, changed: false, chapterVersion: s.chapter_version } };
      }
      const upd = await client.query<SessionRow>(
        `UPDATE co_reading_sessions SET chapter_id = $2, chapter_seq = $3,
                chapter_version = chapter_version + 1, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [s.id, target.id, target.ord],
      );
      return {
        status: 200 as const,
        body: { ok: true, changed: true, chapterId: target.id, chapterVersion: upd.rows[0].chapter_version },
      };
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

/* ---------------- 主持人：替换共享说明（独立版本号，消毒后保存） ---------------- */

coReadingRouter.put('/sessions/:id/note', requireRole('owner'), async (req: AuthedRequest, res, next) => {
  try {
    const { note, expectedVersion } = (req.body ?? {}) as { note?: unknown; expectedVersion?: unknown };
    if (typeof note !== 'string' || typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion)) {
      res.status(400).json({ error: 'bad_request', message: '需要 note 文本与整数 expectedVersion' });
      return;
    }
    const clean = sanitizeNote(note);
    const result = await withTx(async (client) => {
      const got = await client.query<SessionRow>(
        'SELECT * FROM co_reading_sessions WHERE id = $1 FOR UPDATE',
        [req.params.id],
      );
      const s = got.rows[0];
      if (!s) return { status: 404 as const, body: { error: 'session_not_found' } };
      if (s.host_user_id !== req.user!.id) {
        return { status: 403 as const, body: { error: 'forbidden' } };
      }
      if (s.status !== 'active') return { status: 409 as const, body: { error: 'session_ended' } };
      if (expectedVersion !== s.note_version) {
        return {
          status: 409 as const,
          body: {
            error: 'version_conflict',
            message: '说明已被替换，请基于最新版本修改',
            currentNoteVersion: s.note_version,
          },
        };
      }
      const upd = await client.query<SessionRow>(
        `UPDATE co_reading_sessions SET note = $2, note_version = note_version + 1, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [s.id, clean],
      );
      return {
        status: 200 as const,
        body: { ok: true, noteVersion: upd.rows[0].note_version, sanitizedNote: clean },
      };
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

/* ---------------- 读取当次说明：仅在场者，读后登记已读版本 ---------------- */

coReadingRouter.get('/sessions/:id/note', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const session = await loadSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: 'session_not_found' });
      return;
    }
    const me = await myParticipation(session.id, req.user!.id);
    if (!me) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    if (session.status !== 'active') {
      res.status(409).json({ error: 'session_ended', message: '会话已结束' });
      return;
    }
    // 说明不能代替签到：只有显式在场（present）的席位能读到文本。
    if (me.presence !== 'present') {
      res.status(403).json({
        error: 'not_present',
        message: '只有在场成员可以阅读当次说明；请先签到或从暂离中回来',
        noteVersion: session.note_version,
      });
      return;
    }
    if (me.last_seen_note_version < session.note_version) {
      await query(
        'UPDATE co_reading_participants SET last_seen_note_version = $2 WHERE id = $1',
        [me.id, session.note_version],
      );
    }
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      note: session.note,
      version: session.note_version,
      chapterId: session.chapter_id,
      chapterVersion: session.chapter_version,
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

/* ---------------- 主持人：结束会话（个人决定仍保留） ---------------- */

coReadingRouter.post('/sessions/:id/end', requireRole('owner'), async (req: AuthedRequest, res, next) => {
  try {
    const rows = await query<SessionRow>(
      `UPDATE co_reading_sessions SET status = 'ended', updated_at = now()
        WHERE id = $1 AND host_user_id = $2 RETURNING *`,
      [req.params.id, req.user!.id],
    );
    if (!rows[0]) {
      res.status(404).json({ error: 'session_not_found', message: '会话不存在或不属于当前主持人' });
      return;
    }
    res.json({ ok: true, status: rows[0].status });
  } catch (err) {
    next(err);
  }
});
