# multibase Studio: the real Supabase Studio, patched for many projects.
#
#   docker build -t mb-studio:dev studio/          (context = this directory)
#
# Stage `src` fetches upstream at the pinned commit (UPSTREAM_SHA), applies patches/ with
# `git apply` and copies overlay/ (new files) on top. The remaining stages are upstream's own
# apps/studio/Dockerfile at that commit, unchanged except that the source comes from `src`
# instead of the build context. Bumping Studio = change UPSTREAM_SHA, rebase patches/ (see README).

ARG UPSTREAM_SHA=9778232496f9f96133d56b914eaa6ce0616fe955

FROM node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

# Fixes issues with Sentry CLI and SSL certificates during build
# Git is needed here for `src` and, as upstream notes, to build libpg
RUN apt-get update -qq && \
  apt-get install -y --no-install-recommends \
  git \
  python3 \
  ca-certificates \
  build-essential && \
  rm -rf /var/lib/apt/lists/* && \
  update-ca-certificates

RUN npm install -g pnpm@12.21.0

WORKDIR /app

# ---- multibase: pinned upstream + our patches ------------------------------------------------
FROM base AS src
ARG UPSTREAM_SHA
RUN git init -q /src && cd /src && \
  git remote add origin https://github.com/supabase/supabase.git && \
  git fetch -q --depth 1 origin "$UPSTREAM_SHA" && \
  git checkout -q FETCH_HEAD && \
  test "$(git rev-parse HEAD)" = "$UPSTREAM_SHA"
COPY patches/ /patches/
COPY overlay/ /overlay/
RUN cd /src && \
  for p in /patches/*.patch; do echo "applying $p" && git apply --whitespace=nowarn "$p"; done && \
  cp -a /overlay/. /src/ && \
  # what upstream's .dockerignore keeps out of the context
  rm -rf .git .github about docker examples i18n supabase tests apps/docs/spec

# ---- upstream apps/studio/Dockerfile from here ------------------------------------------------
# Prune unneeded dependencies with turbo (from apps/ for example)
FROM base AS turbo
COPY --from=src /src .

RUN pnpm dlx turbo@2.11.10 prune studio --docker

# Install dev dependencies (only if needed)
FROM base AS deps
COPY --from=turbo /app/out/json ./
COPY --from=turbo /app/out/pnpm-lock.yaml ./
COPY --from=src /src/patches/ ./patches

# The production stage copies only the self-contained build output, so the
# install cache never reaches the final image.
RUN pnpm install --frozen-lockfile

# dev contains dependencies and source code not compiled
FROM deps AS dev
COPY --from=turbo /app/out/full ./
ENTRYPOINT ["docker-entrypoint.sh"]
EXPOSE 8082
CMD ["pnpm", "dev:studio"]

# Compile TanStack Start (Vite + Nitro)
FROM dev AS build
RUN NODE_OPTIONS=--max-old-space-size=4096 pnpm --filter studio run build

# Assemble the runtime tree at /srv (self-contained Nitro output + the .env shim)
RUN mkdir -p /srv/apps/studio && \
  cp -a apps/studio/.output /srv/apps/studio/.output && \
  cp apps/studio/package.json apps/studio/.env /srv/apps/studio/ && \
  printf "process.loadEnvFile(new URL('.env', import.meta.url))\nawait import('./.output/server/index.mjs')\n" > /srv/apps/studio/server.js

# Copy only compiled code and dependencies
FROM base AS production
COPY --from=build /srv ./
# multibase: run as the image's unprivileged `node` user (uid 1000). The only path Studio writes is the SQL snippets folder
# (SNIPPETS_MANAGEMENT_FOLDER=/snippets, a named volume in compose.yaml); a volume created before this change is root-owned and
# needs one `chown 1000:1000` (README, "Studio runs as non-root").
RUN mkdir -p /snippets && chown node:node /snippets
USER node
ENV PORT=3000
EXPOSE 3000
ENTRYPOINT ["docker-entrypoint.sh"]
HEALTHCHECK --interval=5s --timeout=5s --retries=3 CMD node -e "fetch('http://localhost:3000/api/platform/profile').then((r) => {if (r.status !== 200) throw new Error(r.status)})"
CMD ["node", "apps/studio/server.js"]
