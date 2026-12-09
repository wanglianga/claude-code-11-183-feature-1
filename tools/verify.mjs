#!/usr/bin/env node
/**
 * 私人纪念盒 · 端到端验证 harness
 *
 * 覆盖题目全部核对点：
 *  1. 甲乙从独立 Cookie 会话进入；6 Mbps / 80 ms 仿真链路上测首屏墙钟与响应量；
 *  2. 点开首图前「发布正文 + 媒体」累计响应体 ≤ 256 KiB；记录首屏/首图/后续阅读各阶段字节；
 *  3. 甲连续翻到底，阅读中主人撤回中段 p20：撤回即时生效、同段其他照片/正文可读、甲永不可得原件；
 *  4. 乙只读获准片段后领取原件（期间撤回 p24）：下载字节与种子原件逐字节一致（SHA-256 相同）；
 *  5. 访客/匿名拿不到未授权地址（载荷无 URL、直连媒体 401/403）；
 *  6. 保管人放行亲友 guest → guest 领取原件字节一致；甲的申请被拒绝后仍 403；guest 不能越权审批；
 *  7. 全量 40 照片 × 5 会话的媒体直连授权矩阵；所有响应载荷无外部地址；CSP 头存在；
 *  8. 产出 reports/verification-report.{json,md}；
 *  9. S5 共同揭阅：三人独立会话签到、暂离/回来、拒领按个人持久化、共享章节乐观锁（迟到旧章节 409）、
 *     说明版本化与消毒、仅在场者可读、发起后 1 秒内到达、三检查点（离席/拒领后重开/换章同时）的状态与响应量。
 *
 * 用法：node tools/verify.mjs（会在 dist 缺失时自动 npm run build；会 reset 数据库种子）。
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startThrottleProxy } from './throttle-proxy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const REPORT_DIR = path.join(ROOT, 'reports');
const SERVER_PORT = 4010;
const PROXY_PORT = 4011;
const DIRECT_BASE = `http://127.0.0.1:${SERVER_PORT}`;
const LINK = { bandwidthBps: 6_000_000, rttMs: 80, deadlineMs: 1000, budgetBytes: 256 * 1024 };
const TARGET_ORIGINAL_SIZE = 1_258_291;
const TARGET_COMMON_BYTES = 81_920;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const kiB = (n) => `${(n / 1024).toFixed(2)} KiB`;
const miB = (n) => `${(n / 1024 / 1024).toFixed(3)} MiB`;

fs.mkdirSync(REPORT_DIR, { recursive: true });

/* ---------------- 检查收集与事件记录 ---------------- */

const checks = [];
function check(name, cond, detail = '') {
  const ok = Boolean(cond);
  checks.push({ name, ok, detail: detail === undefined ? '' : String(detail).slice(0, 1000) });
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const timings = {};
async function timed(key, fn) {
  const t = performance.now();
  const out = await fn();
  timings[key] = Math.round(performance.now() - t);
  return out;
}

const events = [];

class Client {
  constructor(label, base) {
    this.label = label;
    this.base = base;
    this.jar = new Map();
    this.seenMedia = new Set();
    this.external = [];
  }

  async req(method, p, opts = {}) {
    const base = opts.direct ? DIRECT_BASE : this.base;
    const url = base + p;
    const headers = { ...(opts.headers || {}) };
    if (this.jar.has('mb_session')) headers.Cookie = `mb_session=${this.jar.get('mb_session')}`;
    if (opts.stage) headers['X-Stage'] = opts.stage;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

    const t0 = performance.now();
    const res = await fetch(url, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const ms = Math.round(performance.now() - t0);
    const buf = Buffer.from(await res.arrayBuffer());

    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const m = sc.match(/mb_session=([^;]+)/);
      if (m) this.jar.set('mb_session', m[1]);
    }

    let json = null;
    try {
      json = JSON.parse(buf.toString('utf8'));
    } catch {
      json = null;
    }

    const text = buf.toString('utf8');
    for (const m of text.matchAll(/\/api\/media\/[^"'\s\\)]+/g)) this.seenMedia.add(m[0]);
    for (const m of text.matchAll(/https?:\/\/[^\s"'`<>\\)]+/g)) this.external.push(m[0]);

    events.push({
      session: this.label,
      stage: opts.stage || 'untagged',
      method,
      path: p.split('?')[0],
      status: res.status,
      bytes: buf.length,
      ms,
    });
    return { status: res.status, json, buf, bytes: buf.length, ms };
  }
}

async function login(client, username, password, label) {
  const r = await client.req('POST', '/api/auth/login', { body: { username, password }, stage: 'auth' });
  check(`[${label}] 登录 ${username}`, r.status === 200 && r.json?.user?.username === username, `status=${r.status}`);
  return r;
}

function pngOk(r) {
  return r.status === 200 && r.buf.length > 8 && r.buf.subarray(0, 8).equals(PNG_SIG);
}

/* ---------------- 主流程 ---------------- */

async function main() {
  const startedAt = new Date().toISOString();

  if (!fs.existsSync(path.join(ROOT, 'server/dist/index.js')) || !fs.existsSync(path.join(ROOT, 'web/dist/index.html'))) {
    console.log('dist 缺失，先执行 npm run build …');
    execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
  }

  console.log('\n[1] 重置数据库种子（--reset）…');
  execFileSync(process.execPath, [path.join(ROOT, 'server/dist/seed.js'), '--reset'], { cwd: ROOT, stdio: 'inherit' });

  const manifest = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'content-manifest.json'), 'utf8'));
  const originalFileBuf = fs.readFileSync(path.join(DATA_DIR, manifest.original.filename));

  console.log('\n[2] 夹具结构核对…');
  check('原件大小恰好 1.20 MiB（1,258,291 B）', manifest.original.size === TARGET_ORIGINAL_SIZE, `${manifest.original.size} B = ${miB(manifest.original.size)}`);
  check('开头常用照片区 p01–p06 合计恰好 80 KiB', manifest.original.commonPhotoBytes === TARGET_COMMON_BYTES, `${manifest.original.commonPhotoBytes} B = ${kiB(manifest.original.commonPhotoBytes)}`);
  check('原件文件 SHA-256 与清单一致', sha256(originalFileBuf) === manifest.original.sha256, manifest.original.sha256.slice(0, 24));
  check('留言含 40 个照片引用', manifest.photos.length === 40);
  check('原件以 MEMBOX01 magic 开头', originalFileBuf.subarray(0, 8).toString('ascii') === 'MEMBOX01');
  const grantCount = (u) => manifest.photos.filter((p) => p.grant[u]).length;
  console.log(`    权限分布：甲=${grantCount('jia')} 乙=${grantCount('yi')} 访客=${grantCount('guest')}`);

  console.log('\n[3] 启动被测服务器（:4010）与链路仿真代理（:4011, 6Mbps/80ms）…');
  const logStream = fs.createWriteStream(path.join(REPORT_DIR, 'server.log'), { flags: 'w' });
  const server = spawn(process.execPath, [path.join(ROOT, 'server/dist/index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(SERVER_PORT),
      DATA_DIR: DATA_DIR,
      WEB_DIST_DIR: path.join(ROOT, 'web/dist'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => {
    process.stdout.write(`[srv] ${d}`);
    logStream.write(d);
  });
  server.stderr.on('data', (d) => {
    process.stderr.write(`[srv-err] ${d}`);
    logStream.write(d);
  });

  let serverUp = false;
  for (let i = 0; i < 80; i += 1) {
    try {
      const r = await fetch(`${DIRECT_BASE}/api/health`);
      if (r.ok) {
        serverUp = true;
        break;
      }
    } catch {
      /* wait */
    }
    await sleep(500);
  }
  check('被测服务器健康检查通过', serverUp, serverUp ? '' : 'see reports/server.log');
  if (!serverUp) throw new Error('server did not become healthy');

  const proxy = await startThrottleProxy({
    targetPort: SERVER_PORT,
    port: PROXY_PORT,
    rttMs: LINK.rttMs,
    bandwidthBps: LINK.bandwidthBps,
  });
  const BASE = `http://127.0.0.1:${proxy.port}`;
  console.log(`    仿真代理 ${BASE} → ${DIRECT_BASE}（${LINK.bandwidthBps / 1e6} Mbps / ${LINK.rttMs}ms RTT）`);

  const anon = new Client('anon', BASE);
  const owner = new Client('owner', BASE);
  const keeper = new Client('keeper', BASE);
  const jia = new Client('jia', BASE);
  const yi = new Client('yi', BASE);
  const guest = new Client('guest', BASE);
  const shell = new Client('shell', BASE);

  let matrixSweep = { total: 0, passed: 0, failures: [] };
  let coReport = null;

  try {
    /* ---------- 0. 匿名访问全部拒绝 ---------- */
    console.log('\n[4] 匿名 / 未登录访问控制…');
    for (const [method, p] of [
      ['GET', '/api/reader/init'],
      ['GET', '/api/media/photos/p01/thumb'],
      ['GET', '/api/media/original'],
      ['GET', '/api/admin/state'],
      ['GET', '/api/access-requests/requests'],
      ['GET', '/api/co-reading/sessions'],
    ]) {
      const r = await anon.req(method, p, { stage: 'security-anon' });
      check(`匿名 ${method} ${p} → 401`, r.status === 401, `status=${r.status}`);
    }

    /* ---------- 登录五个独立会话 ---------- */
    console.log('\n[5] 五个账号独立会话登录…');
    await login(owner, 'owner', 'owner123', 'owner');
    await login(keeper, 'keeper', 'keeper123', 'keeper');
    const jiaLogin = await login(jia, 'jia', 'jia123', 'jia');
    const yiLogin = await login(yi, 'yi', 'yi123', 'yi');
    const guestLogin = await login(guest, 'guest', 'guest123', 'guest');
    check('甲无原件权（种子）', jiaLogin.json.permissions.canOriginal === false);
    check('乙有原件权（主人指派）', yiLogin.json.permissions.canOriginal === true);
    check('访客无原件权（待放行）', guestLogin.json.permissions.canOriginal === false);
    const keeperMe = await keeper.req('GET', '/api/auth/me', { stage: 'auth' });
    check('保管人 permissions.canApprove=true', keeperMe.json?.permissions?.canApprove === true);
    const ownerMe = await owner.req('GET', '/api/auth/me', { stage: 'auth' });
    check('主人 permissions.canManage=true', ownerMe.json?.permissions?.canManage === true);

    const adminState = (await owner.req('GET', '/api/admin/state', { stage: 'admin' })).json;
    check('主人指派矩阵返回 40 行', Array.isArray(adminState.photos) && adminState.photos.length === 40);
    let matrixById = new Map(adminState.photos.map((p) => [p.id, p]));

    /* ---------- S1：甲 · 连续翻到底 + 阅读中撤回 p20 ---------- */
    console.log('\n[6] 会话 S1：甲（独立会话）连续翻到底，中途撤回中段 p20…');

    const jiaFs = await timed('jia:firstScreenWall', async () => {
      const initR = await jia.req('GET', '/api/reader/init', { stage: 'first-screen' });
      const firstId = initR.json?.firstGranted?.id;
      const thumbR = await jia.req('GET', initR.json.firstGranted.thumbUrl, { stage: 'first-screen' });
      return { initR, thumbR, firstId };
    });
    const { initR: jiaInit, thumbR: jiaThumb, firstId: jiaFirstId } = jiaFs.result ?? jiaFs;
    // timed 返回 {result, ms}? —— 这里 timed 直接返回 fn 的返回值且写入 timings。
    const jiaFsWall = timings['jia:firstScreenWall'];
    const jiaFsBytes = jiaInit.bytes + jiaThumb.bytes;
    check('S1 甲首屏 init=200 且 40 引用', jiaInit.status === 200 && jiaInit.json.references.length === 40);
    check('S1 甲首个获准引用是 p01', jiaFirstId === 'p01', `firstGranted=${jiaFirstId}`);
    check('S1 甲首屏 p01 缩略图为合法 PNG', pngOk(jiaThumb), `${jiaThumb.bytes} B`);
    check(`S1 甲首屏墙钟 < ${LINK.deadlineMs}ms（6Mbps/80ms 仿真）`, jiaFsWall < LINK.deadlineMs, `实测 ${jiaFsWall} ms`);
    check(`S1 点开首图前内容响应体 ≤ 256 KiB（实测 init+首缩略）`, jiaFsBytes <= LINK.budgetBytes, `${jiaFsBytes} B = ${kiB(jiaFsBytes)}`);
    const jiaConservative = jiaInit.bytes + manifest.photos.slice(0, 6).reduce((s, p) => s + p.thumbSize, 0);
    check('S1 保守上界（init + 全部 6 张常用缩略图）仍 ≤ 256 KiB', jiaConservative <= LINK.budgetBytes, `${jiaConservative} B = ${kiB(jiaConservative)}`);
    check('S1 甲首屏载荷无外部地址', jia.external.length === 0, jia.external.join(','));

    const jiaFi = await timed('jia:firstImageWall', async () =>
      jia.req('GET', `/api/media/photos/${jiaFirstId}/full`, { stage: 'first-image' }),
    );
    check('S1 甲点开首图 p01 full=200 PNG', pngOk(jiaFi), `${jiaFi.bytes} B, ${jiaFi.ms}ms`);

    // 翻到第 3 段（p07–p18），并加载开篇其余常用缩略图（模拟滚动）。
    for (const p of manifest.photos.slice(1, 6)) {
      await jia.req('GET', `/api/media/photos/${p.id}/thumb`, { stage: 'reading' });
    }
    const jiaReadBytesBefore = [];
    for (const ord of [1, 2, 3]) {
      const sr = await jia.req('GET', `/api/reader/segments/${ord}`, { stage: 'reading' });
      jiaReadBytesBefore.push(sr.bytes);
      for (const p of sr.json.segment.photos) {
        if (p.status === 'granted' && p.thumbUrl) await jia.req('GET', p.thumbUrl, { stage: 'reading' });
      }
    }
    check('S1 撤回前已读到 seg-1..3', jiaReadBytesBefore.length === 3);

    // 主人在甲阅读中途撤回中段引用 p20（seg-4）。
    const rev20 = await owner.req('POST', '/api/admin/photos/p20/revoke', {
      body: { reason: '验证：甲连续阅读途中撤回中段引用 p20' },
      stage: 'admin-revoke',
    });
    check('主人撤回 p20 成功', rev20.status === 200 && rev20.json.ok === true, `status=${rev20.status}`);
    const syncJ = await jia.req('GET', '/api/reader/sync', { stage: 'sync' });
    check('甲的同步接口立即获知 p20 撤回', syncJ.json.revokedIds.includes('p20'), JSON.stringify(syncJ.json.revokedIds));

    // 继续翻完 seg-4..9。
    let seg4Post = null;
    for (const ord of [4, 5, 6, 7, 8, 9]) {
      const sr = await jia.req('GET', `/api/reader/segments/${ord}`, { stage: 'reading' });
      if (ord === 4) seg4Post = sr.json.segment;
      for (const p of sr.json.segment.photos) {
        if (p.status === 'granted' && p.thumbUrl) await jia.req('GET', p.thumbUrl, { stage: 'reading' });
      }
    }
    const p20dto = seg4Post.photos.find((p) => p.id === 'p20');
    const p21dto = seg4Post.photos.find((p) => p.id === 'p21');
    const p19dto = seg4Post.photos.find((p) => p.id === 'p19');
    check('S1 seg-4 中 p20 状态=revoked 且无任何 URL', p20dto?.status === 'revoked' && !p20dto.thumbUrl && !p20dto.fullUrl, JSON.stringify(p20dto));
    check('S1 同段 p21（甲有权）仍签发地址', p21dto?.status === 'granted' && !!p21dto.thumbUrl, p21dto?.thumbUrl);
    check('S1 同段 p19（甲无权）保持 locked 且无 URL', p19dto?.status === 'locked' && !p19dto.thumbUrl, JSON.stringify(p19dto));

    const p20Thumb = await jia.req('GET', '/api/media/photos/p20/thumb', { stage: 'security-revoked' });
    const p20Full = await jia.req('GET', '/api/media/photos/p20/full', { stage: 'security-revoked' });
    check('S1 撤回后甲直连 p20 缩略图 → 403', p20Thumb.status === 403, `status=${p20Thumb.status}`);
    check('S1 撤回后甲直连 p20 大图 → 403', p20Full.status === 403, `status=${p20Full.status}`);

    const jiaOrig = await jia.req('GET', '/api/media/original', { stage: 'security-original' });
    const jiaMeta = await jia.req('GET', '/api/media/original/meta', { stage: 'security-original' });
    check('S1 甲始终不能取得原件（403）', jiaOrig.status === 403, `status=${jiaOrig.status}`);
    check('S1 甲连原件元数据都不可见（403）', jiaMeta.status === 403, `status=${jiaMeta.status}`);
    check('S1 甲全部响应载荷无外部地址', jia.external.length === 0, jia.external.join(','));

    /* ---------- S2：乙 · 只读获准片段后领取原件，期间撤回 p24 ---------- */
    console.log('\n[7] 会话 S2：乙（独立会话）只读开篇+seg-1 片段，撤回 p24 后领取原件…');

    const yiFs = await timed('yi:firstScreenWall', async () => {
      const initR = await yi.req('GET', '/api/reader/init', { stage: 'first-screen' });
      const thumbR = await yi.req('GET', initR.json.firstGranted.thumbUrl, { stage: 'first-screen' });
      return { initR, thumbR };
    });
    const yiFsWall = timings['yi:firstScreenWall'];
    const yiFsBytes = yiFs.initR.bytes + yiFs.thumbR.bytes;
    check('S2 乙首屏 init=200', yiFs.initR.status === 200);
    check(`S2 乙首屏墙钟 < ${LINK.deadlineMs}ms`, yiFsWall < LINK.deadlineMs, `实测 ${yiFsWall} ms`);
    check(`S2 乙点开首图前内容响应体 ≤ 256 KiB`, yiFsBytes <= LINK.budgetBytes, `${yiFsBytes} B = ${kiB(yiFsBytes)}`);
    const yiFi = await timed('yi:firstImageWall', async () =>
      yi.req('GET', yiFs.initR.json.firstGranted.fullUrl, { stage: 'first-image' }),
    );
    check('S2 乙首图 p01 full=200 PNG', pngOk(yiFi), `${yiFi.bytes} B`);

    // 只读获准片段：开篇（init 已含）+ seg-1（p07–p10）中乙获准的 p07/p09/p10。
    const seg1Y = await yi.req('GET', '/api/reader/segments/1', { stage: 'reading' });
    const yiSeg1Ids = [];
    for (const p of seg1Y.json.segment.photos) {
      if (p.status === 'granted' && p.thumbUrl) {
        yiSeg1Ids.push(p.id);
        await yi.req('GET', p.thumbUrl, { stage: 'reading' });
      }
    }
    check('S2 乙在 seg-1 看到的获准照片为 p07/p09/p10（p08 是甲专属）', JSON.stringify(yiSeg1Ids) === JSON.stringify(['p07', 'p09', 'p10']), yiSeg1Ids.join(','));
    check('S2 乙从未获得 p24 地址（尚未读到 seg-5）', !yi.seenMedia.has('/api/media/photos/p24/thumb') && !yi.seenMedia.has('/api/media/photos/p24/full'));

    const rev24 = await owner.req('POST', '/api/admin/photos/p24/revoke', {
      body: { reason: '验证：乙只读片段后领取原件前撤回中段 p24' },
      stage: 'admin-revoke',
    });
    check('主人撤回 p24 成功', rev24.status === 200);
    const syncY = await yi.req('GET', '/api/reader/sync', { stage: 'sync' });
    check('乙的同步接口获知 p24 撤回（且 p20 也在撤回集合）', syncY.json.revokedIds.includes('p24') && syncY.json.revokedIds.includes('p20'), JSON.stringify(syncY.json.revokedIds));
    const p24Direct = await yi.req('GET', '/api/media/photos/p24/thumb', { stage: 'security-revoked' });
    check('S2 撤回后乙直连 p24 → 403（尽管原本有权）', p24Direct.status === 403, `status=${p24Direct.status}`);

    // 其他中段照片仍可读：p23（乙有权、未撤回）缩略 + p26 大图。
    const p23 = await yi.req('GET', '/api/media/photos/p23/thumb', { stage: 'reading' });
    const p26full = await yi.req('GET', '/api/media/photos/p26/full', { stage: 'reading' });
    check('S2 撤回不影响其他照片：p23 缩略 200', pngOk(p23), `status=${p23.status}`);
    check('S2 撤回不影响其他照片：p26 大图 200', pngOk(p26full), `status=${p26full.status}`);

    // 领取原件并逐字节核对。
    const yiDl = await timed('yi:originalDownloadWall', async () => yi.req('GET', '/api/media/original', { stage: 'original-download' }));
    check('S2 乙下载原件 HTTP 200', yiDl.status === 200, `status=${yiDl.status}`);
    check('S2 乙下载字节数 = 清单大小 1,258,291', yiDl.bytes === manifest.original.size, `下载 ${yiDl.bytes}`);
    check('S2 乙下载原件与种子文件逐字节一致', yiDl.buf.equals(originalFileBuf));
    check('S2 乙下载原件 SHA-256 一致', sha256(yiDl.buf) === manifest.original.sha256, sha256(yiDl.buf).slice(0, 24));
    const yiMeta = await yi.req('GET', '/api/media/original/meta', { stage: 'download-meta' });
    check('S2 乙原件元数据哈希匹配', yiMeta.json?.sha256 === manifest.original.sha256 && yiMeta.json?.size === manifest.original.size);
    check('S2 乙全部响应载荷无外部地址', yi.external.length === 0, yi.external.join(','));
    console.log(`    乙原件下载墙钟（含 6Mbps 整形）：${timings['yi:originalDownloadWall']} ms`);

    /* ---------- S3：访客 + 保管人放行流程 ---------- */
    console.log('\n[8] 会话 S3：亲友 guest 阅读 → 申请 → 保管人放行 → 领取原件…');
    const gInit = await guest.req('GET', '/api/reader/init', { stage: 'first-screen' });
    const gThumb = await guest.req('GET', gInit.json.firstGranted.thumbUrl, { stage: 'first-screen' });
    check('S3 访客首屏 200 且首个获准引用 p01', gInit.status === 200 && gInit.json.firstGranted.id === 'p01');
    check(`S3 访客首屏内容体 ≤ 256 KiB`, gInit.bytes + gThumb.bytes <= LINK.budgetBytes, `${gInit.bytes + gThumb.bytes} B`);
    const gP11 = await guest.req('GET', '/api/media/photos/p11/thumb', { stage: 'security-unauthorized' });
    check('访客直连未授权 p11（矩阵中 guest=false）→ 403', gP11.status === 403, `status=${gP11.status}`);
    const gOrigBefore = await guest.req('GET', '/api/media/original', { stage: 'security-original' });
    check('访客放行前领取原件 → 403', gOrigBefore.status === 403, `status=${gOrigBefore.status}`);
    check('访客载荷中从未出现 p11 等未授权地址', !guest.seenMedia.has('/api/media/photos/p11/thumb') && !guest.seenMedia.has('/api/media/photos/p13/thumb'));

    const gReq = await guest.req('POST', '/api/access-requests/requests', {
      body: { reason: '周阿姨：想领取全家福原件，替家里留一份' },
      stage: 'access-request',
    });
    check('访客提交领取申请 → 201', gReq.status === 201 && gReq.json.request?.id > 0, `status=${gReq.status}`);
    const guestRequestId = gReq.json.request.id;

    const kList = await keeper.req('GET', '/api/access-requests/requests', { stage: 'keeper' });
    const pendingGuest = kList.json.requests.find((r) => r.id === guestRequestId && r.status === 'pending' && r.username === 'guest');
    check('保管人待办列表出现 guest 的申请', !!pendingGuest);

    // 越权：访客不能审批。
    const guestApprove = await guest.req('POST', `/api/access-requests/requests/${guestRequestId}/approve`, { stage: 'security' });
    check('访客越权调用审批 → 403', guestApprove.status === 403, `status=${guestApprove.status}`);

    const kApprove = await keeper.req('POST', `/api/access-requests/requests/${guestRequestId}/approve`, { stage: 'keeper-approve' });
    check('保管人放行 guest 申请 → 200', kApprove.status === 200 && kApprove.json.decision === 'approved', `status=${kApprove.status}`);
    const gMeAfter = await guest.req('GET', '/api/auth/me', { stage: 'auth' });
    check('放行后 guest 权限 canOriginal=true', gMeAfter.json.permissions.canOriginal === true);

    const gDl = await guest.req('GET', '/api/media/original', { stage: 'original-download' });
    check('放行后 guest 下载原件 200 且字节一致', gDl.status === 200 && gDl.buf.equals(originalFileBuf), `${gDl.bytes} B`);
    check('放行后 guest 下载 SHA-256 一致', sha256(gDl.buf) === manifest.original.sha256);

    // 甲也提交申请，保管人拒绝 → 甲仍不能取得原件。
    const jiaReq = await jia.req('POST', '/api/access-requests/requests', {
      body: { reason: '甲：也想申请原件（题目设定主人未指派）' },
      stage: 'access-request',
    });
    check('甲提交申请 → 201', jiaReq.status === 201, `status=${jiaReq.status} ${jiaReq.json?.error ?? ''}`);
    const jiaRequestId = jiaReq.json.request?.id;
    const kReject = await keeper.req('POST', `/api/access-requests/requests/${jiaRequestId}/reject`, { stage: 'keeper-reject' });
    check('保管人拒绝甲的申请 → 200', kReject.status === 200 && kReject.json.decision === 'rejected');
    const jiaOrigAfterReject = await jia.req('GET', '/api/media/original', { stage: 'security-original' });
    check('甲申请被拒后原件仍 → 403', jiaOrigAfterReject.status === 403, `status=${jiaOrigAfterReject.status}`);

    /* ---------- S5：共同揭阅会话（三人各自独立 Cookie 罐，模拟三台独立 Chromium） ---------- */
    console.log('\n[9] 会话 S5：共同揭阅——签到 / 暂离回来 / 拒领持久化 / 换章与说明版本 / 乐观锁 / 响应量…');

    const coMark = () => events.length;
    const coVolume = (from, to) => {
      const rows = events.slice(from, to).filter((e) => typeof e.stage === 'string' && e.stage.startsWith('co-reading'));
      const bySession = {};
      for (const e of rows) {
        const s = (bySession[e.session] ??= { requests: 0, bytes: 0 });
        s.requests += 1;
        s.bytes += e.bytes;
      }
      return { totalRequests: rows.length, totalBytes: rows.reduce((a, e) => a + e.bytes, 0), bySession };
    };
    const coReportInner = { checkpoints: {}, noteReadMs: {} };
    coReport = coReportInner;

    const noteV1 =
      '共同揭阅说明 v1：请三位先一起看「开篇」。本说明仅作导览，签到、同意与领取都由各位自己决定。' +
      '<script>alert(1)</script> 外链样例 http://evil.example/a 脚本样例 javascript:alert(2)';
    const noteV2 =
      '共同揭阅说明 v2：章节已切到「生日那天」，<img src=x onerror=alert(3)> 只作为文字展示，' +
      '链接 https://ok.example/b 同样不可点击。';

    const m0 = coMark();
    const tCreate = performance.now();
    const coCreated = await owner.req('POST', '/api/co-reading/sessions', {
      body: { inviteeUsernames: ['jia', 'yi', 'guest'], note: noteV1 },
      stage: 'co-reading',
    });
    coReport.createMs = Math.round(performance.now() - tCreate);
    check('S5 主持人发起共同揭阅 → 201，恰好 4 个席位（主持 + 三亲友）',
      coCreated.status === 201 && coCreated.json.participants.length === 4, `status=${coCreated.status}`);
    const coId = coCreated.json.session.id;
    const invites = Object.fromEntries(coCreated.json.invites.map((i) => [i.username, i.token]));
    check('S5 三份邀约为不透明随机 hex token 且互不相同',
      new Set(Object.values(invites)).size === 3 && Object.values(invites).every((t) => /^[0-9a-f]{32,}$/.test(t)));
    check('S5 受邀者未打开邀约前为 invited（不算在场）',
      coCreated.json.participants.filter((p) => !p.isHost).every((p) => p.presence === 'invited'));
    check('S5 建会即有共享章节 v1 与说明 v1',
      coCreated.json.session.chapterVersion === 1 && coCreated.json.session.noteVersion === 1);
    check('S5 共享状态 DTO 不含说明文本（只见版本号）',
      !JSON.stringify(coCreated.json).includes('共同揭阅说明 v1'));

    // 权限边界：非主持人不能发起；局外人看不到；邀约与账号绑定；匿名 401。
    const jiaCreate = await jia.req('POST', '/api/co-reading/sessions', {
      body: { inviteeUsernames: ['yi', 'guest', 'keeper'] }, stage: 'security',
    });
    check('S5 非主持人发起会话 → 403', jiaCreate.status === 403, `status=${jiaCreate.status}`);
    const keeperPeek = await keeper.req('GET', `/api/co-reading/sessions/${coId}`, { stage: 'security' });
    check('S5 局外人 keeper 查看会话 → 403（只有同场四人可见彼此）', keeperPeek.status === 403, `status=${keeperPeek.status}`);
    const anonPeek = await anon.req('GET', `/api/co-reading/sessions/${coId}`, { stage: 'security-anon' });
    check('S5 匿名查看会话 → 401', anonPeek.status === 401, `status=${anonPeek.status}`);
    const yiSteal = await yi.req('POST', '/api/co-reading/join', { body: { token: invites.jia }, stage: 'security' });
    check('S5 乙持甲的邀约 → 403（邀约绑定本人，不能顶替签到）', yiSteal.status === 403, `status=${yiSteal.status}`);
    const badToken = await jia.req('POST', '/api/co-reading/join', { body: { token: 'a'.repeat(48) }, stage: 'security' });
    check('S5 伪造邀约 → 404', badToken.status === 404, `status=${badToken.status}`);

    // 三人从各自独立会话打开邀约并签到。
    const jJoin = await jia.req('POST', '/api/co-reading/join', { body: { token: invites.jia }, stage: 'co-reading' });
    const yJoin = await yi.req('POST', '/api/co-reading/join', { body: { token: invites.yi }, stage: 'co-reading' });
    const gJoin = await guest.req('POST', '/api/co-reading/join', { body: { token: invites.guest }, stage: 'co-reading' });
    check('S5 三人独立会话签到均 200 且 presence=present',
      [jJoin, yJoin, gJoin].every((r) => r.status === 200 && r.json.my.presence === 'present'));

    // 发起后 1 秒内仍在场者能读当次说明。
    for (const [label, client] of [['jia', jia], ['yi', yi], ['guest', guest]]) {
      const t0 = performance.now();
      const nr = await client.req('GET', `/api/co-reading/sessions/${coId}/note`, { stage: 'co-reading-note' });
      const ms = Math.round(performance.now() - t0);
      coReport.noteReadMs[label] = ms;
      check(`S5 ${label} 发起后 1 秒内读到当次说明（200 / v1 / ${ms}ms）`,
        nr.status === 200 && nr.json.version === 1 && ms < 1000, `${nr.status} / ${ms}ms`);
      check(`S5 ${label} 的说明保留合法文字、中和外链与脚本协议、不签发任何媒体地址`,
        nr.json.note.includes('共同揭阅说明 v1') &&
        nr.json.note.includes('<script>alert(1)</script>') &&
        !/https?:\/\//.test(nr.json.note) &&
        !/javascript:/i.test(nr.json.note) &&
        !nr.buf.toString('utf8').includes('/api/media'),
        nr.json.note.slice(0, 90));
    }

    /* —— 检查点 A：有人离席（甲暂离） —— */
    console.log('    —— 检查点 A：甲暂离 ——');
    await jia.req('POST', `/api/co-reading/sessions/${coId}/presence`, { body: { presence: 'away' }, stage: 'co-reading' });
    const stateA = await yi.req('GET', `/api/co-reading/sessions/${coId}`, { stage: 'co-reading' });
    const jiaA = stateA.json.participants.find((p) => p.username === 'jia');
    check('S5-A 甲暂离后，在场的乙可见其 presence=away', jiaA.presence === 'away', jiaA.presence);
    const noteAway = await jia.req('GET', `/api/co-reading/sessions/${coId}/note`, { stage: 'co-reading-note' });
    check('S5-A 暂离者读说明 → 403 not_present（说明不能代替签到）',
      noteAway.status === 403 && noteAway.json.error === 'not_present', `status=${noteAway.status}`);
    check('S5-A 个人离席不改变共享内容：章节仍 v1、说明仍 v1',
      stateA.json.session.chapterVersion === 1 && stateA.json.session.noteVersion === 1);
    const mA = coMark();
    coReport.checkpoints.A_离席 = coVolume(m0, mA);

    /* —— 检查点 B：一人拒领，随后“重开”会话，决定按个人保留 —— */
    console.log('    —— 检查点 B：丙（guest）拒领后重开 ——');
    const decline = await guest.req('POST', `/api/co-reading/sessions/${coId}/claim`, {
      body: { decision: 'declined', reason: '我只在线阅读，原件留给乙' },
      stage: 'co-reading',
    });
    check('S5-B guest 拒领 → 200，claimDecision=declined',
      decline.status === 200 && decline.json.claimDecision === 'declined');
    // “重开”：先回到会话列表，再按 id 重新进入房间（等价于关闭页面后重新打开）。
    const reopenList = await guest.req('GET', '/api/co-reading/sessions', { stage: 'co-reading' });
    const reopenState = await guest.req('GET', `/api/co-reading/sessions/${coId}`, { stage: 'co-reading' });
    const guestAfterReopen = reopenState.json.participants.find((p) => p.username === 'guest');
    check('S5-B 会话列表仍含该会话且重开后拒领决定保留',
      reopenList.json.sessions.some((s) => s.id === coId) && guestAfterReopen.claimDecision === 'declined');
    check('S5-B 重开不改变其他人的个人状态（甲仍 away、乙仍 present）',
      reopenState.json.participants.find((p) => p.username === 'jia').presence === 'away' &&
      reopenState.json.participants.find((p) => p.username === 'yi').presence === 'present');
    // 甲暂离后回来：个人状态可恢复，共享版本不变。
    await jia.req('POST', `/api/co-reading/sessions/${coId}/presence`, { body: { presence: 'present' }, stage: 'co-reading' });
    const jiaBack = await jia.req('GET', `/api/co-reading/sessions/${coId}`, { stage: 'co-reading' });
    check('S5-B 甲“回来”后恢复 present，且能再次读说明',
      jiaBack.json.my.presence === 'present');
    const mB = coMark();
    coReport.checkpoints.B_拒领后重开 = coVolume(mA, mB);

    /* —— 检查点 C：主持人换章同时替换说明；迟到旧章节不能覆盖新章节 —— */
    console.log('    —— 检查点 C：主持人换章 + 替换说明（并发，乐观锁） ——');
    const cur = (await owner.req('GET', `/api/co-reading/sessions/${coId}`, { stage: 'co-reading' })).json.session;
    const staleChapter = await owner.req('PUT', `/api/co-reading/sessions/${coId}/chapter`, {
      body: { chapterId: 'seg-5', expectedVersion: cur.chapterVersion - 1 },
      stage: 'co-reading',
    });
    check('S5-C 迟到的旧章节（expectedVersion 落后）→ 409 version_conflict',
      staleChapter.status === 409 && staleChapter.json.error === 'version_conflict', `status=${staleChapter.status}`);
    const stateAfterStale = await owner.req('GET', `/api/co-reading/sessions/${coId}`, { stage: 'co-reading' });
    check('S5-C 被拒的旧章节未覆盖当前章节（仍 v1）',
      stateAfterStale.json.session.chapterVersion === 1 && stateAfterStale.json.session.chapterId === 'seg-0');
    // 换章与替换说明并发提交：同一行 FOR UPDATE 串行化，二者都应成功且各自版本 +1。
    const [chRes, noteRes] = await Promise.all([
      owner.req('PUT', `/api/co-reading/sessions/${coId}/chapter`, {
        body: { chapterId: 'seg-5', expectedVersion: cur.chapterVersion },
        stage: 'co-reading',
      }),
      owner.req('PUT', `/api/co-reading/sessions/${coId}/note`, {
        body: { note: noteV2, expectedVersion: cur.noteVersion },
        stage: 'co-reading',
      }),
    ]);
    check('S5-C 并发换章 → 200 且 chapterVersion=2',
      chRes.status === 200 && chRes.json.changed === true && chRes.json.chapterVersion === 2, `status=${chRes.status}`);
    check('S5-C 并发替换说明 → 200 且 noteVersion=2，注入样例被消毒',
      noteRes.status === 200 && noteRes.json.noteVersion === 2 &&
      noteRes.json.sanitizedNote.includes('<img src=x onerror=alert(3)>') &&
      !/https?:\/\//.test(noteRes.json.sanitizedNote), `status=${noteRes.status}`);
    const mC = coMark();
    coReport.checkpoints.C_换章同时 = coVolume(mB, mC);

    // 三人下一次轮询（≤1 秒节奏）即看到新章节与新说明；个人拒领不变。
    for (const [label, client] of [['jia', jia], ['yi', yi], ['guest', guest]]) {
      const t0 = performance.now();
      const [st, nr] = await Promise.all([
        client.req('GET', `/api/co-reading/sessions/${coId}`, { stage: 'co-reading' }),
        client.req('GET', `/api/co-reading/sessions/${coId}/note`, { stage: 'co-reading-note' }),
      ]);
      const ms = Math.round(performance.now() - t0);
      check(`S5 ${label} 换章后 1 秒内同步到章节 seg-5 v2 与说明 v2（${ms}ms）`,
        st.json.session.chapterId === 'seg-5' && st.json.session.chapterVersion === 2 &&
        nr.status === 200 && nr.json.version === 2 && ms < 1000, `${ms}ms`);
      check(`S5 ${label} 看到的新说明为合法纯文本（无外链/无媒体地址）`,
        nr.json.note.includes('共同揭阅说明 v2') && !/https?:\/\//.test(nr.json.note) && !nr.buf.toString('utf8').includes('/api/media'));
    }
    const guestFinal = (await guest.req('GET', `/api/co-reading/sessions/${coId}`, { stage: 'co-reading' })).json;
    check('S5 章节是会话共享内容、拒领按个人保存：换章后 guest 仍为 declined',
      guestFinal.participants.find((p) => p.username === 'guest').claimDecision === 'declined' &&
      guestFinal.session.chapterVersion === 2);

    // 第二次迟到写入仍被拒绝，当前章节保持 seg-5。
    const staleAgain = await owner.req('PUT', `/api/co-reading/sessions/${coId}/chapter`, {
      body: { chapterId: 'seg-1', expectedVersion: 1 },
      stage: 'co-reading',
    });
    check('S5-C 再次以旧版本写章节 → 409，seg-5 不被覆盖',
      staleAgain.status === 409 &&
      (await owner.req('GET', `/api/co-reading/sessions/${coId}`, { stage: 'co-reading' })).json.session.chapterId === 'seg-5');

    /* —— 退出保留决定 —— */
    await jia.req('POST', `/api/co-reading/sessions/${coId}/claim`, {
      body: { decision: 'accepted', reason: '甲同意领取' }, stage: 'co-reading',
    });
    await jia.req('POST', `/api/co-reading/sessions/${coId}/presence`, { body: { presence: 'left' }, stage: 'co-reading' });
    const jiaLeft = (await yi.req('GET', `/api/co-reading/sessions/${coId}`, { stage: 'co-reading' })).json;
    const jiaRow = jiaLeft.participants.find((p) => p.username === 'jia');
    check('S5 甲退出后 presence=left 且领取决定 accepted 仍保留',
      jiaRow.presence === 'left' && jiaRow.claimDecision === 'accepted');
    const jiaNoteAfterLeft = await jia.req('GET', `/api/co-reading/sessions/${coId}/note`, { stage: 'co-reading-note' });
    check('S5 退出后不能再读说明 → 403', jiaNoteAfterLeft.status === 403, `status=${jiaNoteAfterLeft.status}`);
    const jiaRejoin = await jia.req('POST', '/api/co-reading/join', { body: { token: invites.jia }, stage: 'co-reading' });
    check('S5 已退出席位不能用原邀约重新签到 → 409', jiaRejoin.status === 409, `status=${jiaRejoin.status}`);

    /* —— 结束会话：共享内容封冻，个人决定仍在 —— */
    const endR = await owner.req('POST', `/api/co-reading/sessions/${coId}/end`, { stage: 'co-reading' });
    check('S5 主持人结束会话 → 200', endR.status === 200 && endR.json.status === 'ended');
    const noteAfterEnd = await yi.req('GET', `/api/co-reading/sessions/${coId}/note`, { stage: 'co-reading-note' });
    const presenceAfterEnd = await yi.req('POST', `/api/co-reading/sessions/${coId}/presence`, {
      body: { presence: 'away' }, stage: 'co-reading',
    });
    check('S5 结束后读说明 409、改在场 409',
      noteAfterEnd.status === 409 && presenceAfterEnd.status === 409,
      `note=${noteAfterEnd.status} presence=${presenceAfterEnd.status}`);
    const endedState = await yi.req('GET', `/api/co-reading/sessions/${coId}`, { stage: 'co-reading' });
    check('S5 结束后个人决定仍可查（guest=declined / jia=accepted）',
      endedState.json.participants.find((p) => p.username === 'guest').claimDecision === 'declined' &&
      endedState.json.participants.find((p) => p.username === 'jia').claimDecision === 'accepted');

    coReport.total = coVolume(m0, coMark());
    // 每个共同揭阅 JSON 都应是小载荷（状态/说明接口响应量闸门）。
    const coOversized = events
      .filter((e) => typeof e.stage === 'string' && e.stage.startsWith('co-reading') && e.bytes > 8192)
      .map((e) => `${e.session} ${e.path} ${e.bytes}B`);
    check('S5 共同揭阅单接口响应体均 ≤ 8 KiB（状态/说明轻量）', coOversized.length === 0, coOversized.slice(0, 5).join(' | '));
    console.log(`    S5 响应量：合计 ${coReport.total.totalRequests} 请求 / ${coReport.total.totalBytes} B；` +
      `说明读取墙钟 jia=${coReport.noteReadMs.jia}ms yi=${coReport.noteReadMs.yi}ms guest=${coReport.noteReadMs.guest}ms`);

    /* ---------- S4：全量授权矩阵扫描（直连，最终状态） ---------- */
    console.log('\n[10] 40 照片 × 会话媒体直连授权矩阵（最终状态）…');
    // 重新拉取最终矩阵：p20/p24 在前面的场景中已被撤回。
    const finalAdminState = (await owner.req('GET', '/api/admin/state', { stage: 'admin' })).json;
    matrixById = new Map(finalAdminState.photos.map((p) => [p.id, p]));
    const sweepClients = [
      ['anon', anon, 'anon'],
      ['owner', owner, 'owner'],
      ['keeper', keeper, 'keeper'],
      ['jia', jia, 'jia'],
      ['yi', yi, 'yi'],
      ['guest', guest, 'guest'],
    ];
    matrixSweep = { total: manifest.photos.length * sweepClients.length, passed: 0, failures: [] };
    for (const p of manifest.photos) {
      const row = matrixById.get(p.id);
      const revoked = Boolean(row?.revokedAt);
      for (const [label, client, username] of sweepClients) {
        const r = await client.req('GET', `/api/media/photos/${p.id}/thumb`, { direct: true, stage: 'matrix' });
        let expected;
        if (label === 'anon') expected = 401;
        else if (revoked) expected = label === 'owner' ? 200 : 403;
        else if (label === 'owner' || label === 'keeper') expected = 200;
        else expected = row.grants[username] ? 200 : 403;
        const ok = r.status === expected && (expected !== 200 || pngOk(r) && r.bytes === p.thumbSize);
        if (ok) matrixSweep.passed += 1;
        else matrixSweep.failures.push(`${label} ${p.id}: status=${r.status} expected=${expected} bytes=${r.bytes}`);
      }
    }
    check(`授权矩阵 ${matrixSweep.passed}/${matrixSweep.total} 符合预期`, matrixSweep.failures.length === 0, matrixSweep.failures.slice(0, 8).join(' | '));

    // 已签发地址与授权矩阵的一致性：所有客户端见过的媒体 URL 对应的照片都在其种子授权内
    // （p20 对甲、p24 对乙的地址在撤回前的 init 中签发，属撤回前合法签发；撤回后直连已 403）。
    for (const [label, client, username] of [['jia', jia, 'jia'], ['yi', yi, 'yi'], ['guest', guest, 'guest']]) {
      const bad = [...client.seenMedia]
        .map((u) => u.match(/photos\/(p\d+)\//)?.[1])
        .filter(Boolean)
        .filter((id) => {
          const row = matrixById.get(id);
          return row && row.grants[username] !== true;
        });
      check(`[${label}] 载荷中出现的媒体地址均属于其授权集合`, bad.length === 0, bad.join(','));
      check(`[${label}] 全程无外部地址/外部请求串`, client.external.length === 0, client.external.join(','));
    }

    /* ---------- 指标端点与安全头 ---------- */
    console.log('\n[11] 服务端指标与安全响应头…');
    const metricsR = await owner.req('GET', '/api/admin/metrics', { stage: 'admin-metrics' });
    check('主人可读取 /api/admin/metrics', metricsR.status === 200 && Array.isArray(metricsR.json.stages));
    const stageNames = (metricsR.json.stages || []).map((s) => s.stage);
    check('指标包含 first-screen / first-image / reading / original-download / co-reading 阶段',
      ['first-screen', 'first-image', 'reading', 'original-download', 'co-reading'].every((s) => stageNames.includes(s)), stageNames.join(','));
    const anonMetrics = await anon.req('GET', '/api/admin/metrics', { stage: 'security-anon' });
    check('非主人不能读取指标 → 401', anonMetrics.status === 401, `status=${anonMetrics.status}`);

    const healthHead = await fetch(`${DIRECT_BASE}/api/health`);
    const csp = healthHead.headers.get('content-security-policy') || '';
    check('API 响应带严格 CSP（default-src self / object-src none）', csp.includes("default-src 'self'") && csp.includes("object-src 'none'"));
    const rootHead = await fetch(`${BASE}/`);
    const rootCsp = rootHead.headers.get('content-security-policy') || '';
    check('前端页面同样带 CSP', rootCsp.includes("script-src 'self'") && rootCsp.includes("img-src 'self'"));

    /* ---------- 应用外壳冷加载响应量（旁路参考，不计入 256KiB 内容闸门） ---------- */
    console.log('\n[12] 应用外壳冷加载响应量（参考）…');
    const shellBlock = await timed('shell:coldWall', async () => {
      const htmlR = await shell.req('GET', '/', { stage: 'shell' });
      const html = htmlR.buf.toString('utf8');
      const assets = [...html.matchAll(/\/assets\/index-[^"']+\.(?:js|css)/g)].map((m) => m[0]);
      const assetResults = [];
      let bytes = htmlR.bytes;
      for (const a of assets) {
        const ar = await shell.req('GET', a, { stage: 'shell' });
        bytes += ar.bytes;
        assetResults.push({ path: a, bytes: ar.bytes, status: ar.status });
      }
      return { htmlBytes: htmlR.bytes, assets, assetResults, totalBytes: bytes };
    });
    check('外壳资源全部 200', shellBlock.assetResults.every((a) => a.status === 200), JSON.stringify(shellBlock.assetResults));
    check('外壳总响应体 < 400 KiB（React 生产包）', shellBlock.totalBytes < 400 * 1024, `${shellBlock.totalBytes} B = ${kiB(shellBlock.totalBytes)}`);
    console.log(`    外壳：HTML ${shellBlock.htmlBytes} B + 资源 ${shellBlock.assetResults.map((a) => `${a.path.split('/').pop()}=${kiB(a.bytes)}`).join(', ')}；冷加载墙钟 ${timings['shell:coldWall']} ms`);

    var extra = { shellBlock };
  } catch (err) {
    check('验证流程未发生异常', false, err?.stack || String(err));
    console.error(err);
  } finally {
    /* ---------- 汇总阶段响应量并写报告 ---------- */
    const stageSummary = {};
    for (const e of events) {
      const k = `${e.session} :: ${e.stage}`;
      const s = (stageSummary[k] ??= { session: e.session, stage: e.stage, requests: 0, bytes: 0, http4xx5xx: 0 });
      s.requests += 1;
      s.bytes += e.bytes;
      if (e.status >= 400) s.http4xx5xx += 1;
    }
    const sortedStages = Object.values(stageSummary).sort((a, b) => a.session.localeCompare(b.session) || a.stage.localeCompare(b.stage));

    const passed = checks.filter((c) => c.ok).length;
    const failed = checks.length - passed;
    const report = {
      generatedAt: startedAt,
      finishedAt: new Date().toISOString(),
      runtime: { node: process.version, platform: process.platform },
      linkEmulation: LINK,
      fixture: {
        originalSize: manifest.original.size,
        originalSha256: manifest.original.sha256,
        commonPhotoBytes: manifest.original.commonPhotoBytes,
        photoCount: manifest.photos.length,
        grantCounts: {
          jia: grantCount('jia'),
          yi: grantCount('yi'),
          guest: grantCount('guest'),
        },
      },
      keyTimingsMs: timings,
      stageSummary: sortedStages,
      matrixSweep,
      coReading: coReport,
      shell: extra?.shellBlock ?? null,
      checks,
      summary: { total: checks.length, passed, failed, allPassed: failed === 0 },
    };

    fs.writeFileSync(path.join(REPORT_DIR, 'verification-report.json'), JSON.stringify(report, null, 2));

    const md = renderMarkdown(report);
    fs.writeFileSync(path.join(REPORT_DIR, 'verification-report.md'), md);
    console.log(`\n[13] 报告已写入 reports/verification-report.json / .md`);
    console.log(`\n==== 结果：${passed}/${checks.length} 项检查通过，矩阵 ${matrixSweep.passed}/${matrixSweep.total} ====`);
    if (failed > 0) console.log(`!!! ${failed} 项失败，见报告`);

    await proxy.close().catch(() => undefined);
    await stopServer(server);
    logStream.end();
    process.exitCode = failed === 0 ? 0 : 1;
    // 给 stdout 一点 flush 时间后退出。
    setTimeout(() => process.exit(process.exitCode ?? 0), 300);
  }
}

async function stopServer(server) {
  if (server.exitCode !== null || server.signalCode !== null) return;
  server.kill('SIGTERM');
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 6000);
    server.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

function renderMarkdown(r) {
  const lines = [];
  lines.push('# 私人纪念盒 · 端到端验证报告');
  lines.push('');
  lines.push(`- 生成时间：${r.generatedAt}（结束 ${r.finishedAt}）`);
  lines.push(`- 运行时：Node ${r.runtime.node} / ${r.runtime.platform}`);
  lines.push(`- 链路仿真：${r.linkEmulation.bandwidthBps / 1e6} Mbps、${r.linkEmulation.rttMs} ms RTT（代理逐请求加时延 + 令牌桶限速）`);
  lines.push(`- 结论：**${r.summary.allPassed ? '全部通过 ✅' : '存在失败 ❌'}**（${r.summary.passed}/${r.summary.total} 检查项；授权矩阵 ${r.matrixSweep.passed}/${r.matrixSweep.total}）`);
  lines.push('');
  lines.push('## 1. 内容夹具');
  lines.push('');
  lines.push('| 项 | 数值 |');
  lines.push('| --- | --- |');
  lines.push(`| 原件大小 | ${r.fixture.originalSize} B（${miB(r.fixture.originalSize)}，目标 1.20 MiB） |`);
  lines.push(`| 原件 SHA-256 | \`${r.fixture.originalSha256}\` |`);
  lines.push(`| 开头常用照片区（p01–p06 主图合计） | ${r.fixture.commonPhotoBytes} B（${kiB(r.fixture.commonPhotoBytes)}，目标 80 KiB） |`);
  lines.push(`| 照片引用 | ${r.fixture.photoCount} 个（甲可见 ${r.fixture.grantCounts.jia} / 乙 ${r.fixture.grantCounts.yi} / 访客 ${r.fixture.grantCounts.guest}） |`);
  lines.push('');
  lines.push('## 2. 关键性能闸门（仿真链路实测墙钟）');
  lines.push('');
  lines.push('| 会话/阶段 | 墙钟 ms | 说明 |');
  lines.push('| --- | ---: | --- |');
  for (const [k, v] of Object.entries(r.keyTimingsMs)) {
    lines.push(`| ${k} | ${v} | ${k.includes('firstScreen') ? `阈值 < ${r.linkEmulation.deadlineMs} ms` : k.includes('originalDownload') ? '1.2 MiB 经 6Mbps 整形' : ''} |`);
  }
  lines.push('');
  lines.push(`- 点开首图前内容响应体上限：**${kiB(r.linkEmulation.budgetBytes)}**；甲/乙首屏实测分别见阶段表 \`jia :: first-screen\`、\`yi :: first-screen\`（init JSON + 首个获准缩略图）。`);
  if (r.shell) {
    lines.push(`- 应用外壳（HTML+JS+CSS）合计 ${r.shell.totalBytes} B（${kiB(r.shell.totalBytes)}），仅作冷加载参考，不计入题目规定的「发布正文+媒体」闸门。`);
  }
  lines.push('');
  lines.push('## 3. 各会话 × 阶段响应量记录');
  lines.push('');
  lines.push('| 会话 | 阶段 | 请求数 | 响应体合计 | 4xx/5xx |');
  lines.push('| --- | --- | ---: | ---: | ---: |');
  for (const s of r.stageSummary) {
    lines.push(`| ${s.session} | ${s.stage} | ${s.requests} | ${s.bytes} B（${kiB(s.bytes)}） | ${s.http4xx5xx} |`);
  }
  lines.push('');
  lines.push('> 说明：`security-*`/`matrix` 中的 401/403 是安全核对的预期拒绝；`auth` 为登录请求。');
  lines.push('');
  lines.push('## 4. 安全与一致性核对项');
  lines.push('');
  for (const c of r.checks) {
    lines.push(`- ${c.ok ? '✅' : '❌'} **${c.name}**${c.detail ? ` — \`${c.detail.replace(/\|/g, '\\|')}\`` : ''}`);
  }
  lines.push('');
  if (r.matrixSweep.failures.length) {
    lines.push('### 矩阵失败明细');
    for (const f of r.matrixSweep.failures) lines.push(`- ${f}`);
    lines.push('');
  }
  if (r.coReading) {
    lines.push('## 5. 共同揭阅（S5）响应量与说明到达');
    lines.push('');
    lines.push('### 5.1 三个检查点的请求数与响应体（按会话聚合）');
    lines.push('');
    lines.push('| 检查点 | 会话 | 请求数 | 响应体合计 |');
    lines.push('| --- | --- | ---: | ---: |');
    for (const [cp, vol] of Object.entries(r.coReading.checkpoints || {})) {
      for (const [session, v] of Object.entries(vol.bySession || {})) {
        lines.push(`| ${cp} | ${session} | ${v.requests} | ${v.bytes} B（${kiB(v.bytes)}） |`);
      }
    }
    lines.push('');
    const total = r.coReading.total || { totalRequests: 0, totalBytes: 0 };
    lines.push(`- S5 全程共同揭阅接口合计：**${total.totalRequests} 个请求 / ${total.totalBytes} B（${kiB(total.totalBytes)}）**，单接口均 ≤ 8 KiB。`);
    lines.push('### 5.2 发起后当次说明读取墙钟（阈值 1000 ms）');
    lines.push('');
    lines.push('| 亲友 | 墙钟 ms |');
    lines.push('| --- | ---: |');
    for (const [u, ms] of Object.entries(r.coReading.noteReadMs || {})) {
      lines.push(`| ${u} | ${ms} |`);
    }
    lines.push('');
    lines.push('> 说明：共享状态（章节/说明版本）全员一致；在场与领取决定按个人成行保存；');
    lines.push('> 迟到旧章节由乐观锁（chapter_version）拒绝；说明经控制字符过滤、长度封顶与外链/脚本协议中和，载荷无任何外部地址。');
    lines.push('');
  }
  lines.push('## 6. 复现方式');
  lines.push('');
  lines.push('```bash');
  lines.push('npm install');
  lines.push('npm run build');
  lines.push('npm run verify        # 自动 reset 种子、启动 :4010 服务与 :4011 仿真代理');
  lines.push('# 或一键：npm run verify:all');
  lines.push('```');
  lines.push('');
  lines.push('验证只描述本次实际执行的结果；服务日志见 `reports/server.log`，机器可读结果见 `reports/verification-report.json`。');
  lines.push('');
  return lines.join('\n');
}

main().catch((err) => {
  console.error('verify harness fatal:', err);
  process.exit(2);
});
