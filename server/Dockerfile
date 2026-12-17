# Imagen ligera para el Oracle (ARM64 y x86_64: node:24-alpine es multi-arquitectura).
FROM node:24-alpine

ENV NODE_ENV=production \
    PORT=3940 \
    HOST=0.0.0.0

WORKDIR /app

# Única dependencia: pg.
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force

COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --chown=node:node kit ./kit
RUN mkdir -p /app/data/attachments && chown -R node:node /app/data \
    && chmod -R a+rX /app

USER node
EXPOSE 3940

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:3940/health || exit 1

CMD ["node", "src/server.js"]
