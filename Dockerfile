# syntax=docker/dockerfile:1
# One image for the API and, from R1 on, the indexer; the role is chosen with
# ROLE when the container starts (architecture, D-16). Sources are copied, not
# built: Bun runs TypeScript directly (D-01). The files of the portal are in it
# too, so that a deployment can switch the portal on without another image (D-17).
#
# `docker build --target distroless` builds the same service on a base without
# a shell or package manager. Everything else builds the `runtime` image: it is
# what the last stage produces.
#
# Measured on 2026-11-29 (Apple Silicon): runtime 868 MB, distroless 770 MB. In
# both the native embedding addon loads in about 100 to 125 ms and answers a
# query in about 80 ms, and the service starts and stops the same way. The
# default stays `runtime`, as D-16 says: the smaller base saves about a tenth
# and gives up the shell. To switch, make `distroless` the last stage.

FROM oven/bun:1.4.5-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
COPY packages/schemas/package.json ./packages/schemas/
COPY web/package.json ./web/
# The dependencies of the portal are all devDependencies (web/package.json), so the service image holds
# none of them: its package.json is here only because the lockfile names it as a workspace.
RUN bun install --frozen-lockfile --production
# onnxruntime-node ships binaries for every platform; keep only the one for this build's architecture.
ARG TARGETARCH
RUN rm -rf node_modules/onnxruntime-node/bin/napi-v6/darwin node_modules/onnxruntime-node/bin/napi-v6/win32 \
 && rm -rf node_modules/onnxruntime-node/bin/napi-v6/linux/$([ "$TARGETARCH" = "arm64" ] && echo x64 || echo arm64)

# The files of the portal, which PORTAL_ENABLED makes the service serve (architecture, D-17):
# built here from `web/` with Vite, whose dependencies are the portal's devDependencies, and so
# are in no service image. A `web/dist` on the host is never taken into the image
# (`.dockerignore`), so the stage builds all that the portal needs. What the stage builds in
# `/app/web/dist` is what the image carries under `web/dist`, where the service looks for it
# (src/portal/files.ts). Measured on 2026-12-05 (Apple Silicon): the install of the portal's
# dependencies takes 1 s and the build 2 s.
FROM oven/bun:1.4.5-slim AS portal
WORKDIR /app
COPY package.json bun.lock ./
COPY packages/schemas/package.json ./packages/schemas/
COPY web/package.json ./web/
# The dependencies of the portal alone: its devDependencies, Vite among them.
RUN bun install --frozen-lockfile --filter @blueprint/portal
# The shared schemas, which the portal reads for two things it draws a document with: the anchor of a
# heading and the scan of the front matter (P4). The install made the link to the package; its sources
# are copied here, as `web/` is.
COPY packages/schemas ./packages/schemas
COPY web ./web
RUN bun run --cwd web build

FROM oven/bun:1.4.5-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun . .
COPY --from=deps --chown=bun:bun /app/packages/schemas/node_modules ./packages/schemas/node_modules
COPY --from=portal --chown=bun:bun /app/web/dist/ ./web/dist/
# The local embedding model is baked into the image, and its cache must be writable by the service user.
RUN mkdir -p /home/bun/.cache/blueprint/fastembed && chown -R bun:bun /home/bun/.cache/blueprint
ENV EMBEDDING_CACHE_DIR=/home/bun/.cache/blueprint/fastembed
USER bun
RUN bun run scripts/download-model.ts
EXPOSE 3000
CMD ["bun", "src/main.ts"]

# The same service on a smaller base. The native embedding addon needs the C
# and C++ libraries of the `cc` variant. What needs a shell, such as downloading
# the model, happens in the `runtime` stage and is copied from there. The base
# runs as root by default, so the service user is set here.
FROM gcr.io/distroless/cc-debian12 AS distroless
WORKDIR /app
ENV NODE_ENV=production \
    HOME=/home/nonroot \
    EMBEDDING_CACHE_DIR=/home/nonroot/.cache/blueprint/fastembed
COPY --from=oven/bun:1.4.5-slim /usr/local/bin/bun /usr/local/bin/bun
COPY --from=deps --chown=65532:65532 /app/node_modules ./node_modules
COPY --chown=65532:65532 . .
COPY --from=deps --chown=65532:65532 /app/packages/schemas/node_modules ./packages/schemas/node_modules
COPY --from=portal --chown=65532:65532 /app/web/dist/ ./web/dist/
COPY --from=runtime --chown=65532:65532 /home/bun/.cache/blueprint /home/nonroot/.cache/blueprint
USER nonroot
EXPOSE 3000
CMD ["bun", "src/main.ts"]

# The dev server of the portal for the local stack (architecture, D-17), which the Compose service
# `web` runs: it is the dev server of Vite, and Vite and what the portal needs are devDependencies,
# which the image of the service holds none of (built with `--production`, above). This image holds
# every dependency of the repository and no source: only sources are mounted into its container,
# and nothing is fetched from the registry at its start.
# On the dependencies of the service, whose packages the install then has already, so that it
# fetches the devDependencies alone.
FROM deps AS portal-dev
RUN bun install --frozen-lockfile
# Bun installs the dependencies of the workspace `web` under `web/node_modules`, as links into the
# store of the root. The service `web` of Compose mounts the `web/` of the checkout over that
# directory, which hides them: with a checkout that has no install of its own, the dev server ended
# at once (`Cannot find package 'vite'`, measured on 2026-12-05). They are linked into the
# `node_modules` of the root as well, so that a file under `web/` resolves them from wherever that
# directory is mounted. A name the root has already is left as it is.
RUN cd web/node_modules \
 && find . -mindepth 1 -maxdepth 2 -type l -not -path './.bin/*' | while read -r link; do \
      where="/app/node_modules/${link#./}"; \
      if [ ! -e "$where" ]; then mkdir -p "$(dirname "$where")"; ln -s "$(readlink -f "$link")" "$where"; fi; \
    done
# As the service runs: not as root.
USER bun
CMD ["bun", "scripts/portal-dev.ts"]

# The last stage is the default target.
FROM runtime
