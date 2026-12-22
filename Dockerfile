FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev \
    && groupadd --gid 10001 bgraph \
    && useradd --uid 10001 --gid 10001 --no-create-home bgraph \
    && mkdir /data \
    && chown 10001:10001 /data
COPY src ./src
USER 10001:10001
WORKDIR /data
EXPOSE 8000
ENTRYPOINT ["node", "/app/src/cli.mjs"]
