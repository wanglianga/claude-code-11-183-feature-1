import { useCallback, useEffect, useState } from 'react';
import { api, type AccessRequest } from '../api';

function fmtTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}

export default function KeeperConsole() {
  const [requests, setRequests] = useState<AccessRequest[] | null>(null);
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const reload = useCallback(async () => {
    const r = await api.listRequests();
    setRequests(r.requests);
  }, []);

  useEffect(() => {
    reload().catch((err) => setNotice({ kind: 'error', text: err instanceof Error ? err.message : '申请列表加载失败' }));
    const t = setInterval(() => void reload().catch(() => undefined), 5000);
    return () => clearInterval(t);
  }, [reload]);

  const decide = async (r: AccessRequest, decision: 'approve' | 'reject') => {
    setBusyId(r.id);
    setNotice(null);
    try {
      if (decision === 'approve') {
        await api.approveRequest(r.id);
        setNotice({ kind: 'info', text: `已放行 ${r.display_name ?? r.username} 的原件领取申请，30 分钟内可下载字节一致的原件。` });
      } else {
        await api.rejectRequest(r.id);
        setNotice({ kind: 'info', text: `已拒绝 ${r.display_name ?? r.username} 的申请。` });
      }
      await reload();
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : '处理失败' });
    } finally {
      setBusyId(null);
    }
  };

  const pending = requests?.filter((r) => r.status === 'pending') ?? [];
  const decided = requests?.filter((r) => r.status !== 'pending') ?? [];

  return (
    <div className="console-grid">
      <section className="panel">
        <div className="panel-head">
          <h2>保管人放行台</h2>
          <span className="spacer" />
          <span className="tag tag-pending">{pending.length} 条待处理</span>
          <button className="btn btn-ghost btn-sm" onClick={() => void reload()}>刷新</button>
        </div>
        <p className="panel-desc">
          亲友在阅读页提交原件领取申请后出现在这里。「放行」会签发一张 30 分钟有效的领取授权，
          服务端在每次下载时实时校验；甲（jia）在本流程中未获放行前始终 403。
        </p>
        {notice && (
          <div className={`notice notice-${notice.kind === 'error' ? 'error' : 'info'}`} style={{ marginBottom: 14 }}>
            {notice.kind === 'error' ? '⚠ ' : '✓ '}{notice.text}
          </div>
        )}
        {!requests ? (
          <div className="empty-state"><span className="big">⏳</span>正在载入申请…</div>
        ) : requests.length === 0 ? (
          <div className="empty-state"><span className="big">📭</span>还没有领取申请。亲友可在阅读页提交。</div>
        ) : (
          <div className="request-list">
            {pending.map((r) => (
              <div className="request-card" key={r.id}>
                <span style={{ fontSize: 26 }}>🙋</span>
                <div className="r-main">
                  <b>{r.display_name ?? r.username} <span className="mono" style={{ fontSize: 12, color: 'var(--ink-soft)' }}>@{r.username}</span></b>
                  <div className="r-meta">申请 #{r.id} · 提交于 {fmtTime(r.created_at)}</div>
                  <p>{r.reason || '（未填写说明）'}</p>
                </div>
                <div className="request-actions">
                  <button className="btn btn-primary btn-sm" disabled={busyId === r.id} onClick={() => void decide(r, 'approve')}>
                    {busyId === r.id ? '处理中…' : '✓ 放行领取原件'}
                  </button>
                  <button className="btn btn-ghost btn-sm" disabled={busyId === r.id} onClick={() => void decide(r, 'reject')}>
                    拒绝
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {decided.length > 0 && (
        <section className="panel">
          <div className="panel-head"><h2>已处理记录</h2></div>
          <div className="table-wrap">
            <table className="matrix">
              <thead>
                <tr><th>申请</th><th>申请人</th><th>说明</th><th>状态</th><th>处理时间</th></tr>
              </thead>
              <tbody>
                {decided.map((r) => (
                  <tr key={r.id}>
                    <td className="mono">#{r.id}</td>
                    <td className="photo-cell"><b>{r.display_name ?? r.username}</b><span className="mono">{r.username}</span></td>
                    <td style={{ textAlign: 'left', maxWidth: 320 }}>{r.reason || '—'}</td>
                    <td><span className={`tag tag-${r.status}`}>{r.status === 'approved' ? '已放行' : '已拒绝'}</span></td>
                    <td>{r.decided_at ? fmtTime(r.decided_at) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
