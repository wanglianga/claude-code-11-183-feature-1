# 林家的私人纪念盒（Private Memorial Box）

用 **React 18 + TypeScript + Vite** 与 **Node.js 22 + Express + TypeScript + PostgreSQL** 交付的私人家庭留言盒。
同一份家庭留言交给甲、乙两个独立会话：两人都能在线阅读，但各自看到**不同的照片子集**；
40 个照片引用权限各异；约 **1.20 MiB** 的原件（MEMBOX 分帧格式：开头说明 + 恰好 80 KiB 常用照片 p01–p06 + 9 段题注）
**只有被主人指派的乙可以下载**；亲友可阅读被授权片段，经**保管人放行**后领取字节一致的原件。

> 本题所有内容（40 张确定性生成的 PNG、1.2 MiB 原件、题注文字、权限矩阵）均由 `server/src/content.ts`
> 确定性生成，无任何外部图片/字体/CDN 依赖；重复生成的原件字节完全相同。

---

## 1. 需求与实现对照

| 题目要求 | 实现与验证位置 |
| --- | --- |
| React + TypeScript + Node.js 交付 | `web/`（React+TS+Vite）、`server/`（Express+TS，编译到 `server/dist`） |
| 主人指派 | 主人控制台「原件领取指派」开关 + 40 引用 × 甲/乙/访客可见性矩阵（`PUT /api/admin/grants`、`PUT /api/admin/original-entitlements`） |
| 保管人放行 | 保管人控制台审批亲友申请，签发 30 分钟有效原件授权（`/api/access-requests/requests/:id/approve`） |
| 亲友阅读或领取原件 | `guest` 账号；受限阅读 + 申请 → 放行 → 下载；harness S3 全流程验证 |
| 甲、乙从独立新会话进入 | 5 个独立账号、不透明随机会话 token（库内仅存 SHA-256）、HttpOnly Cookie；harness 使用 6 个独立 Cookie 罐 |
| 6 Mbps、80 ms 下 1 秒内看到开头和首个获准引用 | `tools/throttle-proxy.mjs` 逐请求加 80 ms RTT + 令牌桶 6 Mbps 整形；实测甲 **214 ms**、乙 **204 ms**（阈值 1000 ms） |
| 点开首图前发布正文+媒体总响应体 ≤ 256 KiB | 首屏仅 `GET /api/reader/init`（约 6.3 KiB JSON）+ p01 缩略图（1.5 KiB）；实测 **7.67 KiB**；含全部 6 张常用缩略图的保守上界 **17.49 KiB** |
| 主人阅读中撤回中段引用，其他正文/照片仍可读 | 撤回 p20（甲连续翻到 seg-4 前）与 p24（乙只读片段后）；撤回后媒体请求实时 403，同段 p21 等仍 200；前端 5 s 同步轮询即时更新 |
| 连续翻到底 / 只读获准片段后领取原件两种会话 | harness S1（甲翻完 10 段 + 全矩阵）与 S2（乙只读开篇+seg-1 即下载）分别验证撤回与原件权限 |
| 乙下载原字节一致 | 乙下载 1,258,291 B，与 `data/lin-family-letter-original.membox` **逐字节相同**，SHA-256 `4c5e5d08…751d` 一致；放行后的 guest 同样一致 |
| 甲不能取得原件 | 甲 `GET /api/media/original` 始终 **403**（含申请被保管人拒绝后） |
| 访客拿不到未授权地址 | 未授权/撤回引用的 DTO 只含 `{id,seq,status}`，**不含任何 URL**；索引不预发后续段落地址；240 项媒体直连矩阵全部符合预期；匿名一律 401 |
| 记录首屏/首图/后续阅读各阶段响应量 | `reports/verification-report.md` 第 3 节（按会话×阶段的请求数与字节）；应用内「📊 响应量观测」面板（`GET /api/admin/metrics`，内存环形 + `request_metrics` 表） |
| 受控内容不得触发未许可动作或请求 | 留言全部以 React 文本节点渲染（无 `dangerouslySetInnerHTML`）；所有媒体 URL 由服务端签发为同源 `/api/media/...`；CSP `default-src 'self'; object-src 'none'`；harness 扫描全部响应载荷无外部 URL；前端无外部资源 |

---

## 2. 目录结构

```
/workspace/183
├── Dockerfile                # 多阶段构建（node:22-bookworm-slim），一键镜像
├── docker-compose.yml        # app + postgres:18-alpine（带健康检查与数据卷）
├── .dockerignore
├── .env.example              # 本地开发环境变量（默认指向容器自带 PostgreSQL ccdev）
├── package.json              # 根脚本：build / seed / start / verify
├── server/                   # Node.js + Express + TypeScript 后端
│   ├── src/
│   │   ├── content.ts        # 确定性内容生成：PNG 编码器、40 照片、1.2MiB MEMBOX 原件
│   │   ├── config.ts / db.ts / auth.ts / permissions.ts / metrics.ts
│   │   ├── seed.ts           # 迁移 + 种子（--reset 清空重建）
│   │   ├── app.ts / index.ts
│   │   └── routes/           # auth / reader / media / access / admin
│   └── tsconfig.json
├── web/                      # React 18 + TypeScript + Vite 前端
│   ├── index.html
│   ├── vite.config.ts
│   └── src/                  # App / api / styles / components(Login, Reader, Lightbox,
│                             #   OwnerConsole, KeeperConsole, MetricsPanel)
├── tools/
│   ├── throttle-proxy.mjs    # 6 Mbps / 80 ms 链路仿真代理
│   └── verify.mjs            # 端到端验证 harness（产出 reports/）
├── data/                     # 种子生成（运行时/卷）：原件、manifest、photos/*.png
└── reports/                  # 验证产物：verification-report.{json,md}、server.log
```

---

## 3. 本地启动（裸机，使用容器预装运行时）

当前隔离容器已预装 Node 22.14（`/opt/node-22/bin/node`，默认 PATH 已指向）与 PostgreSQL 18.1
（`127.0.0.1:5432`，库/用户/密码均为 `ccdev`，已在运行）。Redis 本项目不需要。

```bash
cd /workspace/183

# 1) 安装依赖（npm 已配置 npmmirror）
npm install

# 2) 构建后端与前端（服务端 tsc；前端 tsc 类型检查 + vite 产物到 web/dist）
npm run build

# 3) 初始化数据库并生成内容（首次或想回到干净演示状态时执行；幂等）
npm run seed:reset
#    输出应包含：原件 1258291 字节 (1.200 MiB)、常用区 81920 字节 (80.0 KiB)

# 4) 启动服务（同时同源托管 web/dist 与 /api）
npm start
#    → 打开 http://127.0.0.1:4000
```

可选：复制 `.env.example` 为 `.env` 调整 `PORT / DATABASE_URL / DATA_DIR`（默认值即可直接运行）。

开发模式（前后端热更新，两个终端）：

```bash
npm run dev:server   # tsx watch 运行 API（:4000）
npm run dev:web      # Vite 开发服务器（:5173，/api 代理到 :4000）
```

### 测试账号（密码均与用户名同名加 `123`）

| 账号 | 密码 | 角色 | 权限要点 |
| --- | --- | --- | --- |
| `owner` | `owner123` | 主人 林慧兰 | 全部阅读；指派/取消照片可见性与原件权；撤回/恢复引用；查看响应量指标 |
| `keeper` | `keeper123` | 保管人 林建 | 阅读全部未撤回照片；审批/拒绝亲友原件申请（放行签发 30 分钟授权） |
| `jia` | `jia123` | **甲 · 林晓** | 独立会话；可见 27 张照片（与乙不同）；**无原件权**；可提交领取申请 |
| `yi` | `yi123` | **乙 · 林宁** | 独立会话；可见 28 张照片（另一组）；**被主人指派可直接下载原件** |
| `guest` | `guest123` | 亲友 周阿姨 | 可见 18 张（含常用区）；无原件权；可申请，经保管人放行后下载 |

> 建议用两个浏览器/两个无痕窗口分别登录 `jia` 与 `yi`，模拟“甲乙从独立新会话进入”；
> 主人可在 `owner` 会话的「主人指派 / 撤回」页撤回 `p20`（第四段）或 `p24`（第五段），
> 阅读页每 5 秒同步一次撤回状态。

---

## 4. 一键 Docker / Compose 启动

```bash
cd /workspace/183
docker compose up --build
# 首次会构建镜像、启动 postgres:18-alpine（健康检查通过后 app 才启动），
# app 容器入口自动执行 seed（建表 + 生成内容 + 写入账号/权限），然后监听 :4000。
# 打开 http://localhost:4000 ，使用上表账号登录。
docker compose down          # 停止
docker compose down -v       # 同时删除 Postgres 与 data 卷（彻底重置）
```

- `Dockerfile` 为多阶段构建：构建阶段 `npm ci` 全量依赖并 `npm run build`；运行阶段仅 `npm ci --omit=dev`，
  复制 `server/dist` 与 `web/dist`，基础镜像 `node:22-bookworm-slim`（纯 JS 依赖，无需原生编译）。
- `docker-compose.yml` 提供 `db`（PostgreSQL 18，`ccdev/ccdev/ccdev`，带 healthcheck 与 `memorial_pgdata` 卷）
  与 `app`（`memorial_data` 卷挂载 `/app/data` 保存原件/照片/清单）。
- 构建源默认使用 `https://registry.npmmirror.com`，可用 `--build-arg NPM_REGISTRY=...` 覆盖。

> 说明：本次交付所在的验证容器内**没有 Docker CLI 与 daemon**（`/var/run/docker.sock` 不存在），
> 因此镜像未在该容器内实际构建；上述 Compose/Dockerfile 按同一套 `npm run build` + `seed.js` + `index.js`
> 入口编写，而全部功能与性能/安全结论均由第 5 节的 Node 直跑 harness 实际执行得出。

---

## 5. 验证方式与本次真实结果

### 5.1 自动化端到端验证（推荐复现）

```bash
npm run verify:all     # = npm run build && node tools/verify.mjs
# 或已构建后：npm run verify
```

`tools/verify.mjs` 会：

1. 执行 `node server/dist/seed.js --reset` 清空并重建数据库与内容；
2. 在 `:4010` 启动被测服务器、在 `:4011` 启动 `tools/throttle-proxy.mjs`
   （**6 Mbps = 750 000 B/s 令牌桶整形 + 每请求 80 ms RTT 时延**）；
3. 用 6 个独立 Cookie 客户端（anon/owner/keeper/jia/yi/guest/shell）跑完三类会话与全部安全矩阵；
4. 写出 **`reports/verification-report.json`**（机器可读）与 **`reports/verification-report.md`**（人读），
   服务日志在 `reports/server.log`；任一检查失败退出码为 1。

### 5.2 本次实际执行结果（2026-12-09，Node v22.14.0 / Linux / PostgreSQL 18.1）

命令 `npm run verify:all` 退出码 **0**：

- **检查项 87/87 全部通过；40 照片 × 6 会话媒体直连授权矩阵 240/240 符合预期。**
- 内容夹具：原件 **1,258,291 B = 1.200 MiB**；常用照片区 p01–p06 主图合计 **81,920 B = 80.00 KiB**；
  原件 SHA-256 `4c5e5d08f645664501d2b3723bd48a0347e16d32ed06e360e963102a6e86751d`。
- 性能闸门（仿真链路实测墙钟，顺序请求、保守口径）：

| 会话 | 首屏（init + p01 缩略图）墙钟 | 首屏内容响应体 | 首图 p01 full |
| --- | ---: | ---: | ---: |
| 甲（jia，连续翻到底会话） | **214 ms**（阈值 1000 ms） | **7,855 B = 7.67 KiB**（闸门 256 KiB） | 13,600 B / 95 ms |
| 乙（yi，只读片段后领取） | **204 ms** | **7,859 B = 7.67 KiB** | 13,600 B / 96 ms |

  保守上界（init + 全部 6 张常用缩略图）甲为 17,910 B = 17.49 KiB，仍远低于 256 KiB。
  应用外壳（HTML+JS+CSS）合计 195,464 B = 190.88 KiB（gzip 后 JS 约 57 KiB），仅作冷加载参考，
  不计入题目规定的「发布正文+媒体」闸门；外壳冷加载墙钟 266 ms。
- 后续阅读响应量（harness 实测，详见报告第 3 节）：
  - 甲连续翻完 10 段：`jia :: reading` 34 个请求合计 **59,567 B = 58.17 KiB**（分段 JSON + 各获准缩略图）；
  - 乙只读开篇 + seg-1 片段：`yi :: reading` 6 个请求合计 **43,287 B = 42.27 KiB**（含 seg-1 获准缩略图、p23 缩略与 p26 大图核对请求）；
  - 原件下载阶段：乙与放行后的 guest 各 1 次 **1,258,291 B（1,228.80 KiB）**，乙下载墙钟 784 ms（经 6 Mbps 整形）。
- 撤回与权限：
  - 甲阅读中途 owner 撤回 `p20` → 同步接口返回 `["p20"]`；seg-4 中 p20 为 `revoked` 且无 URL，
    同段 p21（甲有权）仍签发地址、p19（甲无权）保持 `locked`；甲直连 p20 thumb/full 均 **403**；甲原件 **403**。
  - 乙只读片段期间 owner 撤回 `p24` → 乙同步获知 `["p20","p24"]`；乙直连 p24 **403**；p23 缩略、p26 大图仍 **200**。
  - 乙下载原件与种子文件 **逐字节一致**且 SHA-256 相同；guest 经 keeper 放行后下载同样逐字节一致。
  - guest 放行前原件 403、直连未授权 p11 为 403、越权调用审批 403；甲的申请被 keeper 拒绝后原件仍 403。
  - 匿名访问 init/媒体/原件/管理/申请列表均 **401**；全部客户端响应载荷扫描**无任何 `http(s)://` 外部地址**；
    服务端与页面均下发严格 CSP。

### 5.3 手工验证要点

1. 分别用 `jia/jia123`、`yi/yi123` 在两个独立浏览器会话登录：首屏应在约 0.2–0.3 s（本机）出现开篇与 p01；
   目录芯片中两人绿色编号集合不同。
2. `owner` 登录 →「主人指派 / 撤回」→ 撤回 `#20`；回到甲的阅读页，最多 5 s 出现撤回提示，p20 卡片变为撤回占位，
   同段其他照片可正常点开；乙的「领取原件」始终可下载且页面显示 SHA-256 校验通过。
3. `guest` 登录 → 阅读页底部「申请领取原件」→ `keeper` 登录「保管人放行」→ 回到 guest 页（8 s 内自动刷新）出现领取按钮，
   下载文件大小 1,258,291 B；可用 `sha256sum data/lin-family-letter-original.membox` 与页面/报告哈希比对。
4. 不登录直接访问 `http://127.0.0.1:4000/api/media/original` 应返回 401；用甲会话访问应返回 403。

---

## 6. API 概览（同源 `/api`，Cookie 会话或 `Authorization: Bearer <token>`）

| 方法与路径 | 鉴权 | 说明 |
| --- | --- | --- |
| `POST /api/auth/login` / `POST /api/auth/logout` / `GET /api/auth/me` | 公开/登录 | 登录下发 `mb_session` HttpOnly Cookie |
| `GET /api/reader/init` | 登录 | 首屏：开篇段 + 40 引用状态索引（不预发后续段 URL）+ 首个获准引用 + 权限 |
| `GET /api/reader/segments/:ord` | 登录 | 逐段题注与该段照片 DTO（仅 granted 含 URL） |
| `GET /api/reader/sync` | 登录 | 轻量撤回同步：`{contentVersion, revokedIds}` |
| `GET /api/media/photos/:id/thumb|full` | 登录 + 实时授权 | 每次查库判定 grant/撤回；撤回即时失效 |
| `GET /api/media/original/meta` / `GET /api/media/original` | 原件权 | owner / `original_entitlements`（种子仅 yi）/ 有效期内 `original_releases` |
| `POST /api/access-requests/requests`、`GET .../mine` | 登录 | 亲友申请与我的状态 |
| `GET /api/access-requests/requests`、`POST .../:id/approve|reject` | owner/keeper | 保管人放行（签发 30 分钟授权）/拒绝 |
| `GET /api/admin/state`、`PUT /api/admin/grants`、`PUT /api/admin/original-entitlements` | owner | 指派矩阵与原件权 |
| `POST /api/admin/photos/:id/revoke|restore` | owner | 撤回/恢复引用（写 `revoked_at/revoke_reason`） |
| `GET /api/admin/metrics`、`/api/admin/overview` | owner | 阶段/路由响应量聚合与计数 |
| `GET /api/health` | 公开 | 健康检查 |

权限模型要点：照片可见性 = 非撤回 且（owner/keeper 角色 或 `grants.can_view=true`）；
撤回对除 owner 外所有角色即时生效（owner 在控制台仍可查看/恢复）。原件下载权与单图授权相互独立，
且**不随照片撤回改变原件字节**——原件是主人交付的不可变 master，题目要求的字节一致核对针对该文件。

## 7. 技术与工程说明

- **数据持久化**：PostgreSQL（users/boxes/segments/photos/grants/original_entitlements/sessions/
  access_requests/original_releases/request_metrics）；会话 token 仅存 SHA-256；密码使用 Node `scrypt` + 随机盐。
- **内容生成**：自实现 PNG 编码器（CRC、自适应 5 种行滤波、zlib），插画由确定性 PRNG + 矢量图元绘制；
  MEMBOX 为 `MAGIC + TLV 分帧（meta/text/image/pad）`；常用 6 图经私有 `mxPd` 块精确对齐到 80 KiB，
  其余 34 图分摊总差额，使原件恰好 1,258,291 B。
- **性能设计**：首屏不加载任何图片字节以外的媒体；缩略图单张约 1.6–2.5 KiB、`loading="lazy"`；
  段落无限滚动按需请求；接口响应均为小 JSON；服务端不启用压缩以保证响应体计量与字节核对清晰。
- **安全**：HttpOnly/SameSite=Lax 会话 Cookie；统一 CSP、`X-Content-Type-Options: nosniff`、
  `X-Frame-Options: SAMEORIGIN`、`Referrer-Policy: no-referrer`、Permissions-Policy；
  所有授权在服务端逐请求判定；前端不使用任何 HTML 注入与外部源。
- **验证产物**：`reports/verification-report.md` 为本次真实执行结果；重新运行 `npm run verify` 会 reset 数据并刷新报告。
