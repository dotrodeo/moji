# syntax=docker/dockerfile:1

# ── Build stage: install workspaces, build shared + client + server ──
FROM node:24-alpine AS builder
WORKDIR /app

# Install deps first (better layer caching). Lockfile is required by `npm ci`.
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/client/package.json packages/client/
RUN npm ci

# Build everything: shared -> client -> server
COPY . .
RUN npm run build

# Drop devDependencies so only runtime deps ship in the final image.
RUN npm prune --omit=dev
# npm hoists the server's dependencies to the root today, but can nest one here
# when versions conflict. Make sure the folder exists so it can always ship.
RUN mkdir -p packages/server/node_modules

# ── Runtime stage: single process serves API + built client ──
FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
# Tell the server where the built client lives (see server/src/index.ts).
ENV CLIENT_DIST=/app/packages/client/dist

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/server/package.json ./packages/server/package.json
COPY --from=builder /app/packages/server/node_modules ./packages/server/node_modules
COPY --from=builder /app/packages/server/dist ./packages/server/dist
# Migration SQL must ship so the server can auto-migrate on boot (see
# db/bootstrap.ts). drizzle-orm's migrator is a runtime dep; drizzle-kit is not.
COPY --from=builder /app/packages/server/drizzle ./packages/server/drizzle
COPY --from=builder /app/packages/client/dist ./packages/client/dist

EXPOSE 3000
# Run as the image's unprivileged user. The server only reads its files and
# listens on 3000; nothing in it needs root.
USER node
CMD ["node", "packages/server/dist/index.js"]
