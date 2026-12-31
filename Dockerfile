FROM node:24-trixie-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && corepack prepare pnpm@12.0.0 --activate

WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/plugins/package.json packages/plugins/
COPY packages/channel-telegram/package.json packages/channel-telegram/
COPY apps/cli/package.json apps/cli/
COPY apps/gateway/package.json apps/gateway/

RUN pnpm install --frozen-lockfile

COPY packages packages
COPY apps apps

RUN pnpm -r build \
  && pnpm exec mizar-sdk install --cache-dir /opt/mizar-cache \
  && mkdir -p /home/node/.megrez /home/node/.mizar \
  && chown -R node:node /app /home/node /opt/mizar-cache

ENV HOME=/home/node \
    MEGREZ_HOME=/home/node/.megrez \
    MIZAR_HOME=/home/node/.mizar \
    MIZAR_BIN=/opt/mizar-cache/v0.4.4/mizar \
    NODE_ENV=production

USER node

CMD ["node", "apps/gateway/dist/index.js"]
