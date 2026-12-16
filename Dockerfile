# syntax=docker/dockerfile:1

# 组装阶段：产物与 CPU 架构无关，始终在构建机原生架构上跑一次
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-fund --no-audit
COPY versions.json ./
COPY client ./client
COPY server ./server
COPY scripts/assemble.mjs ./scripts/
RUN CACHE_DIR=/tmp/cache node scripts/assemble.mjs \
	&& rm -rf /tmp/cache \
	&& mkdir dist/data

FROM node:24-alpine
WORKDIR /app
# 素材单独一层，上游只改代码时不用重新拉取
COPY --from=build /src/dist/media/ ./public/
COPY --from=build /src/dist/code/ ./public/
COPY --from=build /src/dist/gzip/ ./gzip/
COPY --from=build /src/dist/server.mjs /src/dist/manifest.json /src/dist/versions.json ./
COPY --from=build --chown=node:node /src/dist/data/ /data/
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data FS_WRITE=0
USER node
EXPOSE 8080
VOLUME /data
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
	CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server.mjs"]
