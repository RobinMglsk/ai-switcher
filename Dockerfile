# syntax=docker/dockerfile:1
FROM node:24-alpine AS build
RUN npm install -g pnpm@12
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

FROM node:24-alpine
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
HEALTHCHECK --interval=30s --timeout=6s --retries=3 \
  CMD ["node", "dist/healthcheck.js"]
# node:sqlite still prints an experimental warning; the CLI uses the same flag: docker exec ai-switch node --disable-warning=ExperimentalWarning dist/cli.js ...
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/index.js"]
