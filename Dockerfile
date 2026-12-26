FROM node:26-trixie-slim

# FFmpeg and FFprobe as single self-contained programs
COPY --from=mwader/static-ffmpeg:9.1-1 /ffmpeg /ffprobe /usr/local/bin/

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY LICENSE THIRD-PARTY-NOTICES.md ./
COPY server ./server
COPY public ./public

ENV NODE_ENV=production DATA_DIR=/data
VOLUME /data
# Starts as root to open the ports, then runs the room as the user "node".
# With normal port mapping: 8080 is the admin page (HTTP), 8443 the room (HTTPS).
EXPOSE 8080 8443
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["node", "server/health.js"]
CMD ["node", "server/launcher.js"]
