# ============================================================
# Dockerfile — SocialLinkOne Backend
# Multi-stage build optimisé
# ============================================================

FROM node:20-alpine AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci --only=production

COPY . .
RUN npm run build

# ── Image finale légère ───────────────────────────────────

FROM node:20-alpine AS runner

WORKDIR /app

RUN addgroup --system slo && adduser --system --group slo
USER slo

COPY --from=builder --chown=slo:slo /app/dist ./dist
COPY --from=builder --chown=slo:slo /app/node_modules ./node_modules
COPY --from=builder --chown=slo:slo /app/package.json ./

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3000/api/v1/health || exit 1

CMD ["node", "dist/main"]
