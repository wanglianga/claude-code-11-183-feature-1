import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  api,
  type CoClaimDecision,
  type CoCreatedState,
  type CoNoteResponse,
  type CoPresence,
  type CoSessionState,
  type CoSessionSummary,
  type UserInfo,
} from '../api';

/* ---------------- hash 邀约路由（#/invite?token=...） ---------------- */

function readInviteToken(): string | null {
  const hash = window.location.hash;
  if (!hash.startsWith('#/invite')) return null;
  const q = hash.split('?')[1] ?? '';
  const params = new URLSearchParams(q);
  const token = params.get('token');
  return token && /^[0-9a-f]{16,128}$/.test(token) ? token : null;
}

function clearInviteHash(): void {
  if (window.location.hash.startsWith('#/invite')) {
    history.replaceState(null, '', window.location.pathname + window.location.search);
  }
}

/* 主持人创建响应里的明文邀约只返回一次，本地持久化以便刷新后仍可分发。 */
interface StoredInvite {
  username: string;
  token: string;
  invitePath: string;
}

function loadStoredInvites(sessionId: string): StoredInvite[] {
  try {
    const raw = localStorage.getItem(`mb-co-invites-${sessionId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as StoredInvite[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveStoredInvites(sessionId: string, invites: StoredInvite[]): void {
  try {
    localStorage.setItem(`mb-co-invites-${sessionId}`, JSON.stringify(invites));
  } catch {
    /* 隐私模式等场景下降级为仅内存保存 */
  }
}

const PRESENCE_LABEL: Record<CoPresence, string> = {
  invited: '待签到',
  present: '在场',
  away: '暂离',
  left: '已退出',
};

const DECISION_LABEL: Record<CoClaimDecision, string> = {
  pending: '待决定',
  accepted: '同意领取',
  declined: '已拒领',
};

function fmt(iso: string | null): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}

/* ---------------- 主组件 ---------------- */

export default function CoReading({ user }: { user: UserInfo }) {
  const [sessions, setSessions] = useState<CoSessionSummary[] | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [inviteToken, setInviteToken] = useState<string | null>(() => readInviteToken());
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joining, setJoining] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);

  useEffect(() => {
    const onHash = () => setInviteToken(readInviteToken());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const reloadList = useCallback(async () => {
    const r = await api.coList();
    setSessions(r.sessions);
  }, []);

  useEffect(() => {
    reloadList().catch((err) => setNotice({ kind: 'error', text: err instanceof Error ? err.message : '会话列表加载失败' }));
  }, [reloadList]);

  const acceptInvite = useCallback(async () => {
    if (!inviteToken) return;
    setJoining(true);
    setJoinError(null);
    try {
      const state = await api.coJoin(inviteToken);
      clearInviteHash();
      setInviteToken(null);
      setActiveId(state.session.id);
      await reloadList();
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : '邀约进入失败');
    } finally {
      setJoining(false);
    }
  }, [inviteToken, reloadList]);

  const onCreated = useCallback(
    (created: CoCreatedState) => {
      saveStoredInvites(
        created.session.id,
        created.invites.map((i) => ({ username: i.username, token: i.token, invitePath: i.invitePath })),
      );
      setActiveId(created.session.id);
      void reloadList();
    },
    [reloadList],
  );

  if (activeId) {
    return (
      <CoRoom
        user={user}
        sessionId={activeId}
        onExit={() => {
          setActiveId(null);
          void reloadList();
        }}
        onNotice={setNotice}
      />
    );
  }

  return (
    <div className="console-grid">
      {notice && (
        <div className={`notice notice-${notice.kind === 'error' ? 'error' : 'info'}`} style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          <span>{notice.kind === 'error' ? '⚠' : '✓'}</span>
          <span style={{ flex: 1 }}>{notice.text}</span>
          <button className="btn btn-ghost btn-sm" onClick={() => setNotice(null)}>知道了</button>
        </div>
      )}

      {inviteToken && (
        <section className="panel co-invite-panel">
          <div className="panel-head">
            <h2>🤝 共同揭阅邀约</h2>
          </div>
          <p className="panel-desc">
            你收到一条共同揭阅邀约。接受后将以 <b>{user.displayName}</b>（<code className="mono">@{user.username}</code>）的身份签到入场，
            同场只有主持人与另外两位亲友能看到你的在场状态与领取决定。
          </p>
          {joinError && <div className="login-error" style={{ marginBottom: 12 }}>⚠ {joinError}</div>}
          <div className="co-invite-actions">
            <button className="btn btn-primary" disabled={joining} onClick={() => void acceptInvite()}>
              {joining ? '正在签到…' : '接受邀约并签到'}
            </button>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => {
                clearInviteHash();
                setInviteToken(null);
              }}
            >
              暂不进入
            </button>
          </div>
        </section>
      )}

      {user.role === 'owner' && !inviteToken && <CoCreatePanel onCreated={onCreated} onNotice={setNotice} />}

      <section className="panel">
        <div className="panel-head">
          <h2>我的共同揭阅会话</h2>
          <span className="spacer" />
          <button className="btn btn-ghost btn-sm" onClick={() => void reloadList()}>刷新</button>
        </div>
        {!sessions ? (
          <div className="empty-state"><span className="big">⏳</span>正在载入会话…</div>
        ) : sessions.length === 0 ? (
          <div className="empty-state">
            <span className="big">📭</span>
            {user.role === 'owner'
              ? '还没有共同揭阅会话，可在上方发起一场并邀约三位亲友。'
              : '你还没有共同揭阅会话；主持人发出的邀约链接会以 #/invite?token=… 形式打开。'}
          </div>
        ) : (
          <div className="co-session-list">
            {sessions.map((s) => (
              <button key={s.id} type="button" className="co-session-card" onClick={() => setActiveId(s.id)}>
                <div className="co-sc-main">
                  <b>
                    章节 <code className="mono">{s.chapterId}</code>
                    <span className="tag tag-common" style={{ marginLeft: 8 }}>v{s.chapterVersion}</span>
                    {s.status === 'ended' && <span className="tag tag-revoked" style={{ marginLeft: 6 }}>已结束</span>}
                  </b>
                  <span className="co-sc-meta">
                    {s.isHost ? '我是主持人' : '我是受邀亲友'} · 在场 {s.presentCount}/{s.participantCount} · 说明 v{s.noteVersion} · {fmt(s.createdAt)}
                  </span>
                </div>
                <span className="co-sc-go">进入房间 →</span>
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

/* ---------------- 主持人发起面板 ---------------- */

function CoCreatePanel({
  onCreated,
  onNotice,
}: {
  onCreated: (created: CoCreatedState) => void;
  onNotice: (n: { kind: 'info' | 'error'; text: string }) => void;
}) {
  const [invitees, setInvitees] = useState<string[]>(['jia', 'yi', 'guest']);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const toggle = (username: string) => {
    setInvitees((prev) => (prev.includes(username) ? prev.filter((u) => u !== username) : [...prev, username]));
  };

  const submit = async () => {
    if (invitees.length !== 3) {
      onNotice({ kind: 'error', text: '共同揭阅需要恰好三位亲友。' });
      return;
    }
    setBusy(true);
    try {
      const created = await api.coCreate(invitees, note);
      onCreated(created);
      onNotice({ kind: 'info', text: '会话已发起：三位亲友均已占座，把下方邀约分别发给本人即可。' });
    } catch (err) {
      onNotice({ kind: 'error', text: err instanceof Error ? err.message : '发起失败' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>发起共同揭阅</h2>
        <span className="spacer" />
        <span className="tag tag-pending">主持人专用</span>
      </div>
      <p className="panel-desc">
        一场共同揭阅恰好邀约三位亲友（甲 / 乙 / 亲友访客）。章节与外部说明是全场共享内容；
        在场、暂离、拒领等均按个人保存。说明只是文字材料，<b>不能代替任何人的签到、同意或领取</b>。
      </p>
      <div className="co-create-grid">
        <div className="field">
          <label>受邀亲友（选满三人）</label>
          <div className="co-invitee-pick">
            {['jia', 'yi', 'guest'].map((u) => (
              <label key={u} className={`co-invitee-chip ${invitees.includes(u) ? 'on' : ''}`}>
                <input type="checkbox" checked={invitees.includes(u)} onChange={() => toggle(u)} />
                <span>
                  {u === 'jia' ? '甲 · 林晓' : u === 'yi' ? '乙 · 林宁' : '亲友 · 周阿姨'}
                  <code className="mono">@{u}</code>
                </span>
              </label>
            ))}
          </div>
        </div>
        <div className="field">
          <label htmlFor="co-init-note">当次外部说明（可选，纯文本，最长 2000 字）</label>
          <textarea
            id="co-init-note"
            rows={4}
            value={note}
            maxLength={2000}
            onChange={(e) => setNote(e.target.value)}
            placeholder="例如：今天先一起看「春日小院」，说明仅作导览，领取与否由每个人自己决定。"
          />
        </div>
      </div>
      <div className="co-create-actions">
        <button className="btn btn-primary" disabled={busy || invitees.length !== 3} onClick={() => void submit()}>
          {busy ? '发起中…' : '发起会话并生成三份邀约'}
        </button>
      </div>
    </section>
  );
}

/* ---------------- 房间 ---------------- */

function CoRoom({
  user,
  sessionId,
  onExit,
  onNotice,
}: {
  user: UserInfo;
  sessionId: string;
  onExit: () => void;
  onNotice: (n: { kind: 'info' | 'error'; text: string }) => void;
}) {
  const [state, setState] = useState<CoSessionState | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [note, setNote] = useState<CoNoteResponse | null>(null);
  const [noteForbidden, setNoteForbidden] = useState(false);
  const [claimReason, setClaimReason] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [draftChapter, setDraftChapter] = useState<string>('');
  const [draftNote, setDraftNote] = useState('');
  const [invites, setInvites] = useState<StoredInvite[]>(() => loadStoredInvites(sessionId));
  const stateRef = useRef<CoSessionState | null>(null);
  stateRef.current = state;

  /* 1 秒轮询共享状态（章节/说明版本/每个人的在场与决定）。 */
  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      try {
        const s = await api.coState(sessionId);
        if (!cancelled) {
          setState(s);
          setFatal(null);
        }
      } catch (err) {
        if (!cancelled) setFatal(err instanceof Error ? err.message : '房间状态加载失败');
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [sessionId]);

  const me = state?.participants.find((p) => p.userId === user.id) ?? null;
  const iAmPresent = me?.presence === 'present';
  const sessionActive = state?.session.status === 'active';

  /* 在场者每 1 秒读取当次说明；暂离/退出后立即停止，且不保留旧文本以外的任何新内容。 */
  useEffect(() => {
    if (!sessionActive || !iAmPresent) {
      setNoteForbidden(!iAmPresent);
      return;
    }
    let cancelled = false;
    const pull = async () => {
      try {
        const n = await api.coNote(sessionId);
        if (!cancelled) {
          setNote(n);
          setNoteForbidden(false);
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 403) setNoteForbidden(true);
      }
    };
    void pull();
    const timer = setInterval(() => void pull(), 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [sessionId, iAmPresent, sessionActive, state?.session.noteVersion]);

  const refresh = useCallback(async () => {
    setState(await api.coState(sessionId));
  }, [sessionId]);

  const setPresence = useCallback(
    async (presence: CoPresence) => {
      setBusy(`presence-${presence}`);
      try {
        await api.coPresence(sessionId, presence);
        await refresh();
      } catch (err) {
        onNotice({ kind: 'error', text: err instanceof Error ? err.message : '在场状态更新失败' });
      } finally {
        setBusy(null);
      }
    },
    [sessionId, refresh, onNotice],
  );

  const decide = useCallback(
    async (decision: 'accepted' | 'declined') => {
      setBusy(`claim-${decision}`);
      try {
        await api.coClaim(sessionId, decision, claimReason.trim());
        await refresh();
        onNotice({
          kind: 'info',
          text: decision === 'declined' ? '你的拒领决定已按个人保存，换章或退出都不会改变它。' : '你已同意领取，决定按个人保存。',
        });
      } catch (err) {
        onNotice({ kind: 'error', text: err instanceof Error ? err.message : '领取决定提交失败' });
      } finally {
        setBusy(null);
      }
    },
    [sessionId, claimReason, refresh, onNotice],
  );

  const changeChapter = useCallback(async () => {
    const cur = stateRef.current;
    if (!cur || !draftChapter) return;
    setBusy('chapter');
    try {
      const r = await api.coChangeChapter(sessionId, draftChapter, cur.session.chapterVersion);
      if (r.changed) onNotice({ kind: 'info', text: `共享章节已切换到 ${draftChapter}（v${r.chapterVersion}）。` });
      await refresh();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        onNotice({ kind: 'error', text: '章节版本冲突：迟到的旧章节被服务端拒绝，已为你刷新到最新章节。' });
      } else {
        onNotice({ kind: 'error', text: err instanceof Error ? err.message : '章节切换失败' });
      }
      await refresh().catch(() => undefined);
    } finally {
      setBusy(null);
    }
  }, [sessionId, draftChapter, refresh, onNotice]);

  const replaceNote = useCallback(async () => {
    const cur = stateRef.current;
    if (!cur) return;
    setBusy('note');
    try {
      const r = await api.coReplaceNote(sessionId, draftNote, cur.session.noteVersion);
      setDraftNote(r.sanitizedNote);
      onNotice({ kind: 'info', text: `说明已替换为 v${r.noteVersion}；外链与脚本协议会被中和，内容仅作文字展示。` });
      await refresh();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        onNotice({ kind: 'error', text: '说明版本冲突：已有更新版本，请基于最新版本修改。' });
      } else {
        onNotice({ kind: 'error', text: err instanceof Error ? err.message : '说明替换失败' });
      }
      await refresh().catch(() => undefined);
    } finally {
      setBusy(null);
    }
  }, [sessionId, draftNote, refresh, onNotice]);

  const rotateInvite = useCallback(
    async (username: string) => {
      setBusy(`rotate-${username}`);
      try {
        const r = await api.coRotate(sessionId, username);
        const next = [...invites.filter((i) => i.username !== username), { username, token: r.token, invitePath: r.invitePath }];
        setInvites(next);
        saveStoredInvites(sessionId, next);
        onNotice({ kind: 'info', text: `${username} 的邀约已轮换，旧链接立即失效。` });
      } catch (err) {
        onNotice({ kind: 'error', text: err instanceof Error ? err.message : '邀约轮换失败' });
      } finally {
        setBusy(null);
      }
    },
    [sessionId, invites, onNotice],
  );

  const endSession = useCallback(async () => {
    if (!window.confirm('结束后所有人不能再签到或读取说明；个人领取决定仍会保留。确认结束？')) return;
    setBusy('end');
    try {
      await api.coEnd(sessionId);
      await refresh();
      onNotice({ kind: 'info', text: '会话已结束；领取决定仍按个人保留在记录中。' });
    } catch (err) {
      onNotice({ kind: 'error', text: err instanceof Error ? err.message : '结束会话失败' });
    } finally {
      setBusy(null);
    }
  }, [sessionId, refresh, onNotice]);

  const chapterTitle = useMemo(() => state?.chapter?.title ?? state?.session.chapterId ?? '—', [state]);

  if (fatal && !state) {
    return (
      <div className="panel">
        <div className="notice notice-error">房间打开失败：{fatal}。<button className="btn btn-ghost btn-sm" onClick={onExit}>返回列表</button></div>
      </div>
    );
  }
  if (!state || !me) {
    return <div className="panel"><div className="loading-note"><span className="spinner" /> 正在进入共同揭阅房间…</div></div>;
  }

  return (
    <div className="console-grid co-room">
      <section className="panel co-room-head">
        <div>
          <div className="panel-head" style={{ padding: 0, border: 'none' }}>
            <h2>🤝 共同揭阅房间</h2>
            <span className="spacer" />
            <span className={`tag ${state.session.status === 'active' ? 'tag-common' : 'tag-revoked'}`}>
              {state.session.status === 'active' ? '进行中' : '已结束'}
            </span>
            <button className="btn btn-ghost btn-sm" style={{ marginLeft: 8 }} onClick={onExit}>← 返回列表</button>
          </div>
          <p className="panel-desc" style={{ margin: '8px 0 0' }}>
            会话 <code className="mono">{state.session.id.slice(0, 12)}…</code> · 每秒同步一次在场、章节与说明版本
          </p>
        </div>
        <div className="co-shared-state">
          <div className="co-state-pill">
            <span className="k">共享章节</span>
            <b>{chapterTitle}</b>
            <span className="mono">{state.session.chapterId} · v{state.session.chapterVersion}</span>
          </div>
          <div className="co-state-pill">
            <span className="k">说明版本</span>
            <b>v{state.session.noteVersion}</b>
            <span>{note ? `已读 v${note.version}` : '尚未读取'}</span>
          </div>
        </div>
      </section>

      {/* 参与者：只有同场四人可见彼此 */}
      <section className="panel">
        <div className="panel-head">
          <h2>在场与领取决定（仅同场可见）</h2>
          <span className="spacer" />
          <span className="panel-desc" style={{ margin: 0 }}>在场状态与领取决定按个人成行保存，互不替代</span>
        </div>
        <div className="co-people">
          {state.participants.map((p) => (
            <div key={p.userId} className={`co-person ${p.presence}`}>
              <div className="co-person-top">
                <div className="avatar">{p.displayName.slice(0, 1)}</div>
                <div>
                  <b>
                    {p.displayName}
                    {p.isHost && <span className="tag tag-common" style={{ marginLeft: 6 }}>主持人</span>}
                    {p.userId === user.id && <span className="tag tag-pending" style={{ marginLeft: 6 }}>我</span>}
                  </b>
                  <div className="co-person-meta">
                    <code className="mono">@{p.username}</code>
                    {p.live && p.presence === 'present' && <span className="live-dot" title="15 秒内心跳">● live</span>}
                  </div>
                </div>
              </div>
              <div className={`co-presence-badge ${p.presence}`}>{PRESENCE_LABEL[p.presence]}</div>
              <div className={`co-decision-badge decision-${p.claimDecision}`}>{DECISION_LABEL[p.claimDecision]}</div>
              {p.claimReason && <p className="co-reason">“{p.claimReason}”</p>}
              <div className="co-person-time">签到 {fmt(p.joinedAt)} · 最近心跳 {fmt(p.lastSeenAt)}</div>
            </div>
          ))}
        </div>
      </section>

      <div className="co-two-col">
        {/* 我的个人状态 */}
        <section className="panel">
          <div className="panel-head"><h2>我的席位（个人状态）</h2></div>
          <p className="panel-desc">
            暂离后其他人会看到「暂离」，回来一键恢复在场；退出会保留你的领取决定。说明不能代替这些操作。
          </p>
          <div className="co-my-actions">
            <button className="btn btn-primary btn-sm" disabled={!sessionActive || busy !== null || me.presence === 'present'} onClick={() => void setPresence('present')}>
              {me.presence === 'present' ? '✓ 我在场' : '我回来了（签到）'}
            </button>
            <button className="btn btn-ghost btn-sm" disabled={!sessionActive || busy !== null || me.presence === 'away'} onClick={() => void setPresence('away')}>
              暂离片刻
            </button>
            <button className="btn btn-danger btn-sm" disabled={!sessionActive || busy !== null || me.presence === 'left'} onClick={() => void setPresence('left')}>
              退出会话
            </button>
          </div>
          <div className="co-claim-box">
            <div className="field">
              <label htmlFor="co-claim-reason">我的领取说明（可选）</label>
              <input
                id="co-claim-reason"
                value={claimReason}
                maxLength={300}
                disabled={me.presence === 'left'}
                onChange={(e) => setClaimReason(e.target.value)}
                placeholder="例如：我先只在线阅读，原件请留给乙"
              />
            </div>
            <div className="co-my-actions">
              <button className="btn btn-gold btn-sm" disabled={!sessionActive || busy !== null} onClick={() => void decide('accepted')}>
                同意领取
              </button>
              <button className="btn btn-danger btn-sm" disabled={!sessionActive || busy !== null} onClick={() => void decide('declined')}>
                拒领（保留决定）
              </button>
            </div>
            <p className="panel-desc" style={{ marginBottom: 0 }}>
              当前决定：<b>{DECISION_LABEL[me.claimDecision]}</b>{me.decidedAt ? `（${fmt(me.decidedAt)}）` : ''}
              ；决定只属于你自己，主持人换章或替换说明都不会改写它。
            </p>
          </div>
        </section>

        {/* 当次说明：仅在场者可读 */}
        <section className="panel">
          <div className="panel-head">
            <h2>当次外部说明（主持人提供）</h2>
            <span className="spacer" />
            {note && <span className="tag tag-common">v{note.version}</span>}
          </div>
          {!sessionActive ? (
            <div className="empty-state"><span className="big">🔕</span>会话已结束，说明不再开放读取。</div>
          ) : !iAmPresent ? (
            <div className="empty-state">
              <span className="big">🚪</span>
              你当前为「{PRESENCE_LABEL[me.presence]}」状态，<b>未在场期间不能读取说明</b>（服务端 403）；
              {me.presence === 'left'
                ? '你已退出本场会话，领取决定仍保留。'
                : '点击「我回来了（签到）」恢复在场后即可继续阅读，个人决定不受影响。'}
            </div>
          ) : noteForbidden ? (
            <div className="empty-state"><span className="big">⏳</span>正在确认在场状态…</div>
          ) : (
            <div className="co-note-text">{note?.note || '（主持人还没有写入说明）'}</div>
          )}
          <p className="panel-desc" style={{ marginBottom: 0 }}>
            说明以纯文本渲染，脚本标签原样显示但不会执行，外部链接会被中和为不可点击文本；它只是导览材料，不触发任何请求或领取动作。
          </p>
        </section>
      </div>

      {/* 主持人控制区 */}
      {me.isHost && (
        <section className="panel">
          <div className="panel-head">
            <h2>主持人控制台（共享内容）</h2>
            <span className="spacer" />
            <button className="btn btn-danger btn-sm" disabled={!sessionActive || busy !== null} onClick={() => void endSession()}>
              结束会话
            </button>
          </div>
          <div className="co-host-grid">
            <div className="field">
              <label htmlFor="co-chapter">切换共享章节（乐观锁 v{state.session.chapterVersion}）</label>
              <select id="co-chapter" value={draftChapter || state.session.chapterId} onChange={(e) => setDraftChapter(e.target.value)}>
                {state.chapters.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title}（{c.id}）
                  </option>
                ))}
              </select>
              <button className="btn btn-primary btn-sm" style={{ marginTop: 10 }} disabled={!sessionActive || busy !== null} onClick={() => void changeChapter()}>
                切换章节
              </button>
            </div>
            <div className="field">
              <label htmlFor="co-note-edit">替换外部说明（基于 v{state.session.noteVersion}）</label>
              <textarea
                id="co-note-edit"
                rows={4}
                maxLength={2000}
                value={draftNote}
                onChange={(e) => setDraftNote(e.target.value)}
                placeholder="写入新章节配套的说明；保存后在场者下一次（≤1 秒）轮询即可读到新版本。"
              />
              <button className="btn btn-primary btn-sm" style={{ marginTop: 10 }} disabled={!sessionActive || busy !== null} onClick={() => void replaceNote()}>
                替换说明
              </button>
            </div>
          </div>

          <div className="panel-head" style={{ marginTop: 18 }}>
            <h3 style={{ fontSize: 16 }}>邀约入口（明文只在生成时出现一次，请分别转交本人）</h3>
          </div>
          {invites.length === 0 ? (
            <p className="panel-desc">本场邀约未保存在本浏览器（可能换过设备）。可点击下方轮换生成新链接，旧链接立即失效。</p>
          ) : (
            <div className="co-invite-list">
              {invites.map((inv) => (
                <div key={inv.username} className="co-invite-row">
                  <b>{inv.username === 'jia' ? '甲 · 林晓' : inv.username === 'yi' ? '乙 · 林宁' : '亲友 · 周阿姨'}</b>
                  <code className="mono co-invite-path">{window.location.origin}{inv.invitePath}</code>
                  <button className="btn btn-ghost btn-sm" disabled={!sessionActive || busy !== null} onClick={() => void rotateInvite(inv.username)}>
                    轮换
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
