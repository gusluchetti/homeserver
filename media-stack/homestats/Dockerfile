# homestats: metrics collector, weekly email report, alerts, internal stats API. No runtime dependencies.
FROM oven/bun:1.4.5-slim
WORKDIR /app
ENV NODE_ENV=production STATE_DIR=/state PORT=8790
COPY package.json ./
COPY src ./src
USER bun
EXPOSE 8790
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s \
  CMD bun -e "fetch('http://127.0.0.1:8790/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["bun", "run", "src/index.ts"]
