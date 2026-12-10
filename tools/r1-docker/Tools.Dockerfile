FROM node:24.18.0-bookworm
WORKDIR /workspace
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/contracts/src/ packages/contracts/src/
COPY tools/r0-identity/package.json tools/r0-identity/package-lock.json tools/r0-identity/
WORKDIR /workspace/tools/r0-identity
RUN --mount=type=bind,from=npm-cache,target=/npm-cache \
    --mount=type=tmpfs,target=/root/.npm \
    cp -a /npm-cache/. /root/.npm/ \
    && npm ci --install-links --offline --omit=dev --ignore-scripts --no-audit --no-fund
WORKDIR /workspace
COPY tools/r0-identity/issuer.ts tools/r0-identity/
COPY tools/r1-docker/certificates.sh tools/r1-docker/gateway.mjs tools/r1-docker/oidc.ts \
     tools/r1-docker/registry.mjs tools/r1-docker/repositories.json \
     tools/r1-docker/web-repositories.json tools/r1-docker/
USER node
