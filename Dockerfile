# Coil as a server: the engine and the browser editor, without the desktop window.
# See docs/docker.md.

FROM node:22-trixie-slim AS build
WORKDIR /src
COPY . .
RUN npm ci --no-audit --no-fund \
 && npm run fetch-binaries \
 && npm run build \
 && npm run build:server \
 && mkdir -p /out/packages/engine/cli /out/apps/desktop /out/licenses \
 && cp out/server/cli.mjs /out/packages/engine/cli/ \
 && cp -r apps/desktop/dist /out/apps/desktop/ \
 && cp LICENSE /out/ \
 && cp .binaries/mediamtx/*/LICENSE /out/licenses/MediaMTX-LICENSE \
 && cp .binaries/mediamtx/*/mediamtx /out/mediamtx

# Ubuntu 26.04 packages the FFmpeg 8 and Node 22 that Coil needs, with security updates.
FROM ubuntu:26.04
# procps: the engine asks `ps` which processes an earlier run left. fonts-liberation stands in for Arial.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates ffmpeg fontconfig fonts-liberation nodejs procps tini \
 && rm -rf /var/lib/apt/lists/* \
 && (getent passwd 1000 >/dev/null && userdel -r "$(getent passwd 1000 | cut -d: -f1)" || true) \
 && useradd --uid 1000 --user-group --no-create-home --home-dir /data coil \
 && mkdir -p /data /media \
 && chown coil:coil /data /media
COPY --from=build /out /app
RUN mv /app/mediamtx /usr/local/bin/mediamtx
ENV NODE_ENV=production COIL_STATE_DIR=/data
USER coil
WORKDIR /data
VOLUME /data
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4747/').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["tini", "--", "node", "/app/packages/engine/cli/cli.mjs"]
CMD ["serve", "--resume"]
