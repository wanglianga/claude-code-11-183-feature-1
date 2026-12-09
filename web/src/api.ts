/**
 * 前端 API 客户端：同源 Cookie 会话；所有媒体地址均由服务端按权限签发为
 * /api/media/... 相对路径，前端不拼接任何外部地址。
 */

export type Role = 'owner' | 'keeper' | 'member' | 'visitor';

export interface UserInfo {
  id: number;
  username: string;
  displayName: string;
  role: Role;
}

export interface Permissions {
  canOriginal: boolean;
  canManage: boolean;
  canApprove: boolean;
}

export type PhotoStatus = 'granted' | 'locked' | 'revoked';

export interface PhotoDto {
  id: string;
  seq: number;
  segmentId: string;
  status: PhotoStatus;
  title?: string;
  caption?: string;
  common?: boolean;
  thumbUrl?: string;
  fullUrl?: string;
  thumbBytes?: number;
  fullBytes?: number;
}

export interface SegmentDto {
  id: string;
  ord: number;
  title: string;
  body: string;
  photos: PhotoDto[];
}

export interface ReferenceIndexItem {
  id: string;
  seq: number;
  segmentId: string;
  status: PhotoStatus;
  thumbUrl: string | null;
}

export interface InitResponse {
  box: {
    id: string;
    title: string;
    subtitle: string;
    originalFilename: string;
    originalSize: number;
    originalSha256: string;
    originalCommonBytes: number;
  };
  viewer: UserInfo;
  permissions: Permissions;
  contentVersion: number;
  revokedIds: string[];
  opening: SegmentDto;
  references: ReferenceIndexItem[];
  firstGranted: {
    id: string;
    seq: number;
    title?: string;
    thumbUrl: string;
    fullUrl: string;
    thumbBytes?: number;
    fullBytes?: number;
  } | null;
  segmentCount: number;
}

export interface AccessRequest {
  id: number;
  box_id: string;
  user_id: number;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
  decided_by: number | null;
  decided_at: string | null;
  created_at: string;
  username?: string;
  display_name?: string;
}

export interface AdminPhotoMatrix {
  id: string;
  seq: number;
  segmentId: string;
  title: string;
  caption: string;
  common: boolean;
  revokedAt: string | null;
  revokeReason: string | null;
  grants: { jia: boolean; yi: boolean; guest: boolean };
}

export interface AdminState {
  users: Array<{ id: number; username: string; displayName: string; role: Role; originalEntitled: boolean }>;
  photos: AdminPhotoMatrix[];
}

export interface MetricEvent {
  ts: number;
  method: string;
  route: string;
  status: number;
  reqBytes: number;
  resBytes: number;
  durationMs: number;
  userId: number | null;
  stage: string | null;
}

export interface MetricsResponse {
  stages: Array<{ stage: string; requests: number; resBytes: number; errorCount: number; avgMs: number }>;
  routes: Array<{ key: string; requests: number; bytes: string; errors: number; avgMs: string }>;
  recent: MetricEvent[];
}

/* ---------------- 共同揭阅会话 ---------------- */

export type CoPresence = 'invited' | 'present' | 'away' | 'left';
export type CoClaimDecision = 'pending' | 'accepted' | 'declined';

export interface CoParticipant {
  userId: number;
  username: string;
  displayName: string;
  role: Role;
  isHost: boolean;
  presence: CoPresence;
  live: boolean;
  claimDecision: CoClaimDecision;
  claimReason: string;
  decidedAt: string | null;
  joinedAt: string;
  lastSeenAt: string;
  lastSeenNoteVersion: number;
}

export interface CoChapter {
  id: string;
  ord: number;
  title: string;
}

export interface CoSessionInfo {
  id: string;
  status: 'active' | 'ended';
  hostUserId: number;
  chapterId: string;
  chapterSeq: number;
  chapterVersion: number;
  noteVersion: number;
  openedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CoSessionState {
  session: CoSessionInfo;
  chapter: CoChapter | null;
  chapters: CoChapter[];
  participants: CoParticipant[];
  my: {
    userId: number;
    isHost: boolean;
    presence: CoPresence;
    claimDecision: CoClaimDecision;
    claimReason: string;
    lastSeenNoteVersion: number;
  };
}

export interface CoInvite {
  userId: number;
  username: string;
  token: string;
  invitePath: string;
}

export interface CoCreatedState extends CoSessionState {
  invites: CoInvite[];
}

export interface CoNoteResponse {
  note: string;
  version: number;
  chapterId: string;
  chapterVersion: number;
  serverTime: string;
}

export interface CoSessionSummary {
  id: string;
  status: 'active' | 'ended';
  chapterId: string;
  chapterVersion: number;
  noteVersion: number;
  isHost: boolean;
  participantCount: number;
  presentCount: number;
  createdAt: string;
}

export class ApiError extends Error {
  status: number;
  data: unknown;
  constructor(status: number, message: string, data: unknown) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

interface RequestOptions extends RequestInit {
  stage?: string;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  if (options.stage) headers.set('X-Stage', options.stage);
  const res = await fetch(path, { credentials: 'same-origin', ...options, headers });
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const msg =
      typeof data === 'object' && data && 'message' in data
        ? String((data as { message: unknown }).message)
        : `请求失败（${res.status}）`;
    throw new ApiError(res.status, msg, data);
  }
  return data as T;
}

/** 只允许同源 /api/media 相对地址进入 <img src>。 */
export function safeMediaUrl(url: string | undefined | null): string | undefined {
  if (typeof url !== 'string') return undefined;
  if (url.startsWith('/api/media/') && !url.includes('//')) return url;
  return undefined;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(2)} MiB`;
}

export async function sha256Hex(buf: ArrayBuffer): Promise<string | null> {
  // 127.0.0.1/localhost 为安全上下文；经 LAN http 访问时 subtle 可能不可用，
  // 此时返回 null，由调用方跳过浏览器端哈希（字节一致性由服务端清单与 verify harness 权威核对）。
  if (!globalThis.crypto?.subtle) return null;
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const api = {
  me: () => request<{ user: UserInfo; permissions: Permissions }>('/api/auth/me'),
  login: (username: string, password: string) =>
    request<{ user: UserInfo; permissions: Permissions }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
      stage: 'auth',
    }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  init: () => request<InitResponse>('/api/reader/init', { stage: 'first-screen' }),
  segment: (ord: number) =>
    request<{ segment: SegmentDto; nextOrd: number | null }>(`/api/reader/segments/${ord}`, { stage: 'reading' }),
  sync: () =>
    request<{ contentVersion: number; revokedIds: string[]; serverTime: string }>('/api/reader/sync', {
      stage: 'sync',
    }),

  originalMeta: () =>
    request<{ filename: string; size: number; sha256: string; commonPhotoBytes: number }>(
      '/api/media/original/meta',
      { stage: 'download-meta' },
    ),
  async downloadOriginal(): Promise<{ bytes: number; sha256: string | null; blob: Blob }> {
    const res = await fetch('/api/media/original', {
      credentials: 'same-origin',
      headers: { 'X-Stage': 'original-download' },
    });
    if (!res.ok) {
      let message = `原件下载失败（${res.status}）`;
      try {
        const body = await res.json();
        if (body?.message) message = body.message;
      } catch {
        /* ignore */
      }
      throw new ApiError(res.status, message, null);
    }
    const buf = await res.arrayBuffer();
    return { bytes: buf.byteLength, sha256: await sha256Hex(buf), blob: new Blob([buf], { type: 'application/octet-stream' }) };
  },

  createAccessRequest: (reason: string) =>
    request<{ request: AccessRequest }>('/api/access-requests/requests', {
      method: 'POST',
      body: JSON.stringify({ reason }),
      stage: 'access-request',
    }),
  myRequests: () =>
    request<{ requests: AccessRequest[]; activeReleases: Array<{ id: number; expires_at: string; created_at: string }> }>(
      '/api/access-requests/requests/mine',
    ),
  listRequests: () => request<{ requests: AccessRequest[] }>('/api/access-requests/requests'),
  approveRequest: (id: number) =>
    request<{ ok: boolean; decision: string }>(`/api/access-requests/requests/${id}/approve`, { method: 'POST' }),
  rejectRequest: (id: number) =>
    request<{ ok: boolean; decision: string }>(`/api/access-requests/requests/${id}/reject`, { method: 'POST' }),

  adminState: () => request<AdminState>('/api/admin/state'),
  updateGrants: (updates: Array<{ username: string; photoId: string; canView: boolean }>) =>
    request<{ ok: boolean; changed: number }>('/api/admin/grants', {
      method: 'PUT',
      body: JSON.stringify({ updates }),
      stage: 'admin-assign',
    }),
  setOriginalEntitlement: (username: string, granted: boolean) =>
    request<{ ok: boolean; username: string; granted: boolean }>('/api/admin/original-entitlements', {
      method: 'PUT',
      body: JSON.stringify({ username, granted }),
      stage: 'admin-assign',
    }),
  revokePhoto: (id: string, reason: string) =>
    request<{ ok: boolean; id: string; revokedAt: string }>(`/api/admin/photos/${id}/revoke`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
      stage: 'admin-revoke',
    }),
  restorePhoto: (id: string) =>
    request<{ ok: boolean; id: string; restored: boolean }>(`/api/admin/photos/${id}/restore`, {
      method: 'POST',
      stage: 'admin-restore',
    }),
  metrics: () => request<MetricsResponse>('/api/admin/metrics', { stage: 'admin-metrics' }),
  overview: () =>
    request<{ photos: number; revoked: number; pendingRequests: number; users: number }>('/api/admin/overview'),

  /* 共同揭阅会话 */
  coList: () => request<{ sessions: CoSessionSummary[] }>('/api/co-reading/sessions', { stage: 'co-reading' }),
  coCreate: (inviteeUsernames: string[], note: string, chapterId?: string) =>
    request<CoCreatedState>('/api/co-reading/sessions', {
      method: 'POST',
      body: JSON.stringify({ inviteeUsernames, note, chapterId }),
      stage: 'co-reading',
    }),
  coJoin: (token: string) =>
    request<CoSessionState>('/api/co-reading/join', { method: 'POST', body: JSON.stringify({ token }), stage: 'co-reading' }),
  coState: (id: string) =>
    request<CoSessionState>(`/api/co-reading/sessions/${id}`, { stage: 'co-reading' }),
  coPresence: (id: string, presence: CoPresence) =>
    request<{ ok: boolean; presence: CoPresence; claimDecision: CoClaimDecision }>(
      `/api/co-reading/sessions/${id}/presence`,
      { method: 'POST', body: JSON.stringify({ presence }), stage: 'co-reading' },
    ),
  coClaim: (id: string, decision: 'accepted' | 'declined', reason: string) =>
    request<{ ok: boolean; userId: number; claimDecision: CoClaimDecision; claimReason: string; decidedAt: string | null }>(
      `/api/co-reading/sessions/${id}/claim`,
      { method: 'POST', body: JSON.stringify({ decision, reason }), stage: 'co-reading' },
    ),
  coChangeChapter: (id: string, chapterId: string, expectedVersion: number) =>
    request<{ ok: boolean; changed: boolean; chapterId?: string; chapterVersion: number }>(
      `/api/co-reading/sessions/${id}/chapter`,
      { method: 'PUT', body: JSON.stringify({ chapterId, expectedVersion }), stage: 'co-reading' },
    ),
  coReplaceNote: (id: string, note: string, expectedVersion: number) =>
    request<{ ok: boolean; noteVersion: number; sanitizedNote: string }>(
      `/api/co-reading/sessions/${id}/note`,
      { method: 'PUT', body: JSON.stringify({ note, expectedVersion }), stage: 'co-reading' },
    ),
  coNote: (id: string) =>
    request<CoNoteResponse>(`/api/co-reading/sessions/${id}/note`, { stage: 'co-reading-note' }),
  coRotate: (id: string, username: string) =>
    request<{ ok: boolean; username: string; token: string; invitePath: string }>(
      `/api/co-reading/sessions/${id}/invites/rotate`,
      { method: 'POST', body: JSON.stringify({ username }), stage: 'co-reading' },
    ),
  coEnd: (id: string) =>
    request<{ ok: boolean; status: 'active' | 'ended' }>(`/api/co-reading/sessions/${id}/end`, {
      method: 'POST',
      stage: 'co-reading',
    }),
};
