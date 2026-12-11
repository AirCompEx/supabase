FROM node:22-bookworm-slim AS build
WORKDIR /app/controlplane
COPY controlplane/package.json controlplane/package-lock.json ./
RUN npm ci
COPY controlplane/tsconfig.json ./
COPY controlplane/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app/controlplane
COPY --from=build /app/controlplane/node_modules ./node_modules
COPY --from=build /app/controlplane/dist ./dist
COPY controlplane/package.json ./
COPY db /app/db
COPY functions /app/functions
# runs as root on purpose: it owns the Docker socket (spec 7)
CMD ["node", "dist/index.js"]
