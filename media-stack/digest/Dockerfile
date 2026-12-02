# digest: Tuesday/Thursday email of headlines and links from Miniflux. No runtime dependencies.
FROM oven/bun:1.4.5-slim
WORKDIR /app
ENV NODE_ENV=production STATE_DIR=/state
COPY package.json ./
COPY src ./src
USER bun
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s \
  CMD bun -e "const t=+require('fs').readFileSync('/tmp/heartbeat','utf8');process.exit(Date.now()-t<180000?0:1)"
CMD ["bun", "run", "src/index.ts"]
