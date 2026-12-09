ARG NODE_IMAGE=node:24.18.0-bookworm
FROM ${NODE_IMAGE} AS build
WORKDIR /workspace/apps/web
COPY package.json package-lock.json ./
RUN --mount=type=bind,from=web-npm-cache,target=/npm-cache \
    --mount=type=tmpfs,target=/root/.npm \
    cp -a /npm-cache/. /root/.npm/ \
    && npm ci --offline --ignore-scripts --no-audit --no-fund
COPY . ./
RUN npm run build

FROM scratch AS web-dist
COPY --from=build /workspace/apps/web/dist/ /

FROM ${NODE_IMAGE} AS gateway
WORKDIR /workspace
COPY --from=gateway-source gateway.mjs tools/r1-docker/
COPY --from=web-dist / /r1-web/
ENV R1_WEB_DIST=/r1-web
USER node
CMD ["node", "/workspace/tools/r1-docker/gateway.mjs"]
