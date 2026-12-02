# DSU backend (Fastify API + sync/ranking worker + PDF document workers).
# Production dependencies only; runs as the unprivileged `node` user.
# scripts/ and supabase/ are included so migrations and storage setup can run
# from the same image:  docker compose run --rm api npm run db:migrate

FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node mcp ./mcp
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node supabase ./supabase
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4000/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]
