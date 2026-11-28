# syntax=docker/dockerfile:1
FROM node:22-alpine AS build
RUN npm install -g pnpm@12
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

FROM node:22-alpine
RUN npm install -g pnpm@12
WORKDIR /app
ENV NODE_ENV=production
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod && pnpm store prune
COPY --from=build /app/dist ./dist
COPY public ./public
COPY config ./config
USER node
EXPOSE 8765
HEALTHCHECK --interval=30s --timeout=3s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-8765}/healthz" >/dev/null || exit 1
# node:sqlite still prints an experimental warning; the CLI uses the same flag: docker exec ai-switch node --disable-warning=ExperimentalWarning dist/cli.js ...
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/index.js"]
