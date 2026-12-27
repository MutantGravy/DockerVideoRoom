# The shared web browser, a separate container (see docker-compose.yml)
FROM node:lts-slim AS browser-fonts
WORKDIR /parts
COPY browser/package.json browser/package-lock.json ./
RUN npm ci && mkdir -p out/fonts \
  && find node_modules/@expo-google-fonts -name '*.ttf' -exec cp {} out/fonts/ \; \
  && for f in node_modules/@expo-google-fonts/*; do mkdir -p out/licenses/$(basename $f) && cp $f/LICENSE* out/licenses/$(basename $f)/ || exit 1; done

FROM node:lts-slim AS browser
RUN apt-get update && apt-get install -y --no-install-recommends chromium && rm -rf /var/lib/apt/lists/*
COPY --from=browser-fonts /parts/out/fonts /usr/share/fonts/truetype/room
COPY --from=browser-fonts /parts/out/licenses /usr/share/doc/room-fonts
COPY browser/policies.json /etc/chromium/policies/managed/room.json
COPY LICENSE THIRD-PARTY-NOTICES.md browser/package.json browser/host.js /app/
COPY browser/sound /app/sound
RUN mkdir -p /link && chown 1000:1000 /link
USER 1000
CMD ["node", "/app/host.js"]

# The room itself
FROM node:lts-slim

# FFmpeg and FFprobe as single self-contained programs
COPY --from=mwader/static-ffmpeg:9.1-1 /ffmpeg /ffprobe /usr/local/bin/

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY LICENSE THIRD-PARTY-NOTICES.md ./
COPY server ./server
COPY public ./public

ENV NODE_ENV=production DATA_DIR=/data
RUN mkdir -p /link && chown 1000:1000 /link
VOLUME /data
# Starts as root to open the ports, then runs the room as the user "node".
# With normal port mapping: 8080 is the admin page (HTTP), 8443 the room (HTTPS).
EXPOSE 8080 8443
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["node", "server/health.js"]
CMD ["node", "server/launcher.js"]
