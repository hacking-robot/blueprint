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
RUN bun install --frozen-lockfile --production
# onnxruntime-node ships binaries for every platform; keep only the one for this build's architecture.
ARG TARGETARCH
RUN rm -rf node_modules/onnxruntime-node/bin/napi-v6/darwin node_modules/onnxruntime-node/bin/napi-v6/win32 \
 && rm -rf node_modules/onnxruntime-node/bin/napi-v6/linux/$([ "$TARGETARCH" = "arm64" ] && echo x64 || echo arm64)

# The files of the portal, which PORTAL_ENABLED makes the service serve (architecture, D-17). The
# portal has no build of its own yet (P3 gives it one), so the stage has nothing to build and holds
# the files of `web/` as they are. What the stage leaves in `/web/dist` is what the image carries
# under `web/dist`, where the service looks for it (src/portal/files.ts).
FROM oven/bun:1.4.5-slim AS portal
WORKDIR /web/dist
COPY web/index.html ./

FROM oven/bun:1.4.5-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun . .
COPY --from=deps --chown=bun:bun /app/packages/schemas/node_modules ./packages/schemas/node_modules
COPY --from=portal --chown=bun:bun /web/dist/ ./web/dist/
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
COPY --from=portal --chown=65532:65532 /web/dist/ ./web/dist/
COPY --from=runtime --chown=65532:65532 /home/bun/.cache/blueprint /home/nonroot/.cache/blueprint
USER nonroot
EXPOSE 3000
CMD ["bun", "src/main.ts"]

# The last stage is the default target.
FROM runtime
