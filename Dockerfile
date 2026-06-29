# ── Stage 1: build ───────────────────────────────────────────────────────────
FROM node:22-alpine AS builder

WORKDIR /app

COPY package*.json tsconfig.json ./
RUN npm ci

COPY src/ ./src/
RUN npm run build

# ── Stage 2: runtime ─────────────────────────────────────────────────────────
FROM node:22-alpine

LABEL org.opencontainers.image.title="postgres-mcp-js"
LABEL org.opencontainers.image.description="PostgreSQL MCP server — dual-DB, credential-safe, extended diagnostics"
LABEL org.opencontainers.image.licenses="MIT"

WORKDIR /app

# Only production dependencies
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist

# Non-root user for security
RUN addgroup -S mcpuser && adduser -S mcpuser -G mcpuser
USER mcpuser

ENV NODE_ENV=production
ENV ACCESS_MODE=restricted

ENTRYPOINT ["node", "dist/index.js"]
