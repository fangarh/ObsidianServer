ARG NODE_IMAGE=node:24.18.0-bookworm
FROM ${NODE_IMAGE}
WORKDIR /workspace
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/contracts/src/ packages/contracts/src/
WORKDIR /workspace/apps/server
COPY apps/server/package.json apps/server/package-lock.json apps/server/.npmrc ./
RUN --mount=type=bind,from=npm-cache,target=/npm-cache \
    --mount=type=tmpfs,target=/root/.npm \
    cp -a /npm-cache/. /root/.npm/ \
    && npm ci --offline --omit=dev --ignore-scripts --no-audit --no-fund
RUN ln -s /workspace/apps/server/node_modules /workspace/node_modules
COPY apps/server/src/ src/
COPY apps/server/migrations/ migrations/
COPY apps/worker/src/symbols/GitSnapshot.ts /workspace/apps/worker/src/symbols/
COPY apps/worker/src/analysis/HermesClient.ts /workspace/apps/worker/src/analysis/
COPY apps/worker/src/review/CiReportWriter.ts apps/worker/src/review/FindingEvidenceValidator.ts /workspace/apps/worker/src/review/
COPY apps/worker/src/skills/ /workspace/apps/worker/src/skills/
RUN node --import tsx --input-type=module -e "await import('./src/bootstrap/App.ts')"
USER node
CMD ["node", "--import", "tsx", "src/main.ts"]
