FROM node:24.18.0-bookworm
WORKDIR /workspace
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/contracts/src/ packages/contracts/src/
WORKDIR /workspace/apps/server
COPY apps/server/package.json apps/server/package-lock.json apps/server/.npmrc ./
RUN --mount=type=bind,from=npm-cache,target=/npm-cache \
    --mount=type=tmpfs,target=/root/.npm \
    cp -a /npm-cache/. /root/.npm/ \
    && npm ci --offline --omit=dev --ignore-scripts --no-audit --no-fund
COPY apps/server/src/ src/
COPY apps/server/migrations/ migrations/
COPY apps/worker/src/symbols/GitSnapshot.ts /workspace/apps/worker/src/symbols/
USER node
CMD ["node", "--import", "tsx", "src/main.ts"]
