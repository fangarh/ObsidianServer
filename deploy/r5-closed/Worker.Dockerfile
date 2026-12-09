ARG NODE_IMAGE
FROM ${NODE_IMAGE}
WORKDIR /workspace
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/contracts/src/ packages/contracts/src/
WORKDIR /workspace/apps/worker
COPY apps/worker/package.json apps/worker/package-lock.json ./
RUN --mount=type=bind,from=npm-cache,target=/npm-cache \
    --mount=type=tmpfs,target=/root/.npm \
    cp -a /npm-cache/. /root/.npm/ \
    && npm ci --offline --omit=dev --ignore-scripts --no-audit --no-fund
COPY apps/worker/src/ src/
USER node
CMD ["node", "--preserve-symlinks", "src/worker/ci-worker.ts"]
