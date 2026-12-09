/**
 * 数据库迁移 + 种子。
 *   node server/dist/seed.js            幂等：建表、补齐账号/权限/内容（保留撤回等运行态）
 *   node server/dist/seed.js --reset     清空全部表并重新生成内容与权限矩阵（验证前使用）
 */
import { config } from './config';
import { migrate, resetAllData, pool, closeDb } from './db';
import { hashPassword } from './auth';
import {
  generateContent,
  BOX_ID,
  BOX_TITLE,
  BOX_SUBTITLE,
  ORIGINAL_FILENAME,
  type ContentManifest,
} from './content';

interface AccountSeed {
  username: string;
  password: string;
  displayName: string;
  role: 'owner' | 'keeper' | 'member' | 'visitor';
  note: string;
}

export const ACCOUNTS: AccountSeed[] = [
  { username: 'owner', password: 'owner123', displayName: '林慧兰 · 主人', role: 'owner', note: '纪念盒主人：指派权限、撤回引用、查看指标' },
  { username: 'keeper', password: 'keeper123', displayName: '林建 · 保管人', role: 'keeper', note: '保管人：审批亲友的原件领取申请（放行/拒绝）' },
  { username: 'jia', password: 'jia123', displayName: '甲 · 林晓', role: 'member', note: '甲：独立会话阅读，可见被指派的 27 张照片，无原件权' },
  { username: 'yi', password: 'yi123', displayName: '乙 · 林宁', role: 'member', note: '乙：独立会话阅读，可见另一组照片，被主人指派可下载原件' },
  { username: 'guest', password: 'guest123', displayName: '周阿姨 · 亲友', role: 'visitor', note: '亲友访客：可读常用与被授权照片，可申请保管人放行领取原件' },
];

async function ensureUsers(): Promise<Map<string, number>> {
  const ids = new Map<string, number>();
  for (const acc of ACCOUNTS) {
    const { salt, hash } = hashPassword(acc.password);
    const rows = await pool.query<{ id: number }>(
      `INSERT INTO users (username, display_name, role, password_salt, password_hash)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (username) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [acc.username, acc.displayName, acc.role, salt, hash],
    );
    ids.set(acc.username, rows.rows[0].id);
  }
  return ids;
}

async function seedContent(manifest: ContentManifest, userIds: Map<string, number>): Promise<void> {
  const ownerId = userIds.get('owner')!;

  await pool.query(
    `INSERT INTO boxes (id, title, subtitle, owner_user_id, original_filename, original_size, original_sha256, original_common_bytes, content_version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1)
     ON CONFLICT (id) DO NOTHING`,
    [
      BOX_ID, BOX_TITLE, BOX_SUBTITLE, ownerId,
      ORIGINAL_FILENAME, manifest.original.size, manifest.original.sha256,
      manifest.original.commonPhotoBytes,
    ],
  );

  for (const seg of manifest.segments) {
    await pool.query(
      `INSERT INTO segments (id, box_id, ord, title, body)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (id) DO NOTHING`,
      [seg.id, BOX_ID, seg.ord, seg.title, seg.body],
    );
  }

  for (const p of manifest.photos) {
    await pool.query(
      `INSERT INTO photos
        (id, box_id, seq, segment_id, title, caption, common, style,
         full_file, thumb_file, master_size, thumb_size, master_sha256, thumb_sha256)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (id) DO NOTHING`,
      [
        p.id, BOX_ID, p.seq, p.segmentId, p.title, p.caption, p.common, p.style,
        p.fullFile, p.thumbFile, p.masterSize, p.thumbSize, p.masterSha256, p.thumbSha256,
      ],
    );
  }

  // 权限矩阵：为 jia/yi/guest 三个账号写入全部 40 行 can_view（false 也显式落库，便于管理台调整）。
  for (const username of ['jia', 'yi', 'guest'] as const) {
    const userId = userIds.get(username)!;
    for (const p of manifest.photos) {
      const canView = p.grant[username] === true;
      await pool.query(
        `INSERT INTO grants (user_id, photo_id, can_view) VALUES ($1,$2,$3)
         ON CONFLICT (user_id, photo_id) DO NOTHING`,
        [userId, p.id, canView],
      );
    }
  }

  // 主人指派：乙拥有原件下载权（种子状态下唯一的非主人原件持有人）。
  const yiId = userIds.get('yi')!;
  await pool.query(
    `INSERT INTO original_entitlements (user_id, granted_by, note)
     VALUES ($1,$2,$3)
     ON CONFLICT (user_id) DO NOTHING`,
    [yiId, ownerId, '主人指派：乙是家庭原件保管人，可下载与原件字节一致的 MEMBOX 文件'],
  );
}

export async function runSeed(options: { reset?: boolean } = {}): Promise<void> {
  await migrate();
  if (options.reset) {
    await resetAllData();
    // 重置后 users 为空，重新插入。
  }
  const content = generateContent(config.dataDir);
  const userIds = await ensureUsers();
  await seedContent(content.manifest, userIds);

  // 清理过期会话/释放（幂等维护）。
  await pool.query('DELETE FROM sessions WHERE expires_at < now()');

  const jiaCount = content.manifest.photos.filter((p) => p.grant.jia).length;
  const yiCount = content.manifest.photos.filter((p) => p.grant.yi).length;
  const guestCount = content.manifest.photos.filter((p) => p.grant.guest).length;
  console.log('[seed] 纪念盒内容已就绪');
  console.log(`[seed] DATA_DIR=${config.dataDir}`);
  console.log(`[seed] 原件 ${content.originalSize} 字节 (${(content.originalSize / 1024 / 1024).toFixed(3)} MiB) sha256=${content.originalSha256.slice(0, 24)}…`);
  console.log(`[seed] 常用照片区 p01–p06 主图合计 ${content.commonPhotoBytes} 字节 (${(content.commonPhotoBytes / 1024).toFixed(1)} KiB)`);
  console.log(`[seed] 照片 40 张；可见数 甲=${jiaCount} 乙=${yiCount} 访客=${guestCount}`);
  console.log('[seed] 测试账号: owner/owner123 keeper/keeper123 jia/jia123 yi/yi123 guest/guest123');
}

async function main(): Promise<void> {
  const reset = process.argv.includes('--reset');
  try {
    await runSeed({ reset });
  } catch (err) {
    console.error('[seed] 失败:', err);
    process.exitCode = 1;
  } finally {
    await closeDb();
  }
}

// 仅在作为 CLI 直接运行时执行 main（被 verify 等以模块方式复用时不自动执行）。
if (require.main === module) {
  void main();
}
