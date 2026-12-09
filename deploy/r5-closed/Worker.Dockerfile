ARG NODE_IMAGE
FROM ${NODE_IMAGE}
WORKDIR /workspace
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/contracts/src/ packages/contracts/src/
COPY packages/cli/src/memory/McpMemoryClient.ts packages/cli/src/memory/
WORKDIR /workspace/apps/worker
COPY apps/worker/package.json apps/worker/package-lock.json ./
RUN --mount=type=bind,from=npm-cache,target=/npm-cache \
    --mount=type=tmpfs,target=/root/.npm \
    cp -a /npm-cache/. /root/.npm/ \
    && npm ci --offline --omit=dev --ignore-scripts --no-audit --no-fund
RUN ln -s /workspace/apps/worker/node_modules /workspace/node_modules
RUN node --input-type=module -e "await import('@project-memory/contracts/repository-analysis')"
COPY apps/worker/src/ src/
USER node
CMD ["node", "src/worker/ci-worker.ts"]
