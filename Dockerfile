# syntax=docker/dockerfile:1
# 私人纪念盒 · 一键镜像：多阶段构建（前端 Vite + 后端 tsc），运行时仅含生产依赖与编译产物。

# ---------- build stage ----------
FROM node:22-bookworm-slim AS build
WORKDIR /app

# 国内构建可通过 --build-arg NPM_REGISTRY 覆盖；默认使用 npmmirror。
ARG NPM_REGISTRY=https://registry.npmmirror.com
RUN npm config set registry "${NPM_REGISTRY}"

COPY package.json package-lock.json ./
# 全量依赖（含 TypeScript / Vite / React 构建链）。
RUN npm ci --no-audit --no-fund

COPY server ./server
COPY web ./web

# 构建服务端（tsc → server/dist）与前端（tsc 类型检查 + vite → web/dist）。
RUN npm run build

# ---------- runtime stage ----------
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=4000 \
    DATA_DIR=/app/data \
    WEB_DIST_DIR=/app/web/dist

ARG NPM_REGISTRY=https://registry.npmmirror.com
RUN npm config set registry "${NPM_REGISTRY}"

COPY package.json package-lock.json ./
# 仅生产依赖（express、pg）。
RUN npm ci --omit=dev --no-audit --no-fund \
    && npm cache clean --force

COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/web/dist ./web/dist

RUN mkdir -p /app/data
VOLUME ["/app/data"]
EXPOSE 4000

# 入口先幂等迁移/种子（生成 1.2MiB 原件与 40 张照片、写入账号与权限矩阵），再启动服务；
# 服务启动时会再次幂等校验，重复重启不会覆盖主人的撤回/授权变更。
CMD ["sh", "-c", "node server/dist/seed.js && exec node server/dist/index.js"]
