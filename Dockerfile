# syntax=docker/dockerfile:1
# F11: образ Hub (spec 6.1, H2). Bridge в Docker не нужен — он ставится на устройство.

FROM node:22-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app

# Манифесты отдельно от исходников: слой зависимостей переиспользуется.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages

RUN pnpm install --frozen-lockfile
RUN pnpm -r build
RUN pnpm --filter cli deploy --prod /out


FROM node:22-slim AS runtime
ENV NODE_ENV=production
ENV DISHIVE_DATA_DIR=/data
ENV DISHIVE_CONFIG=/data/hub.yaml
WORKDIR /app

COPY --from=build /out ./

# Имя бинарника без пакетного менеджера: entrypoint-обёртка в PATH образа.
RUN printf '#!/bin/sh\nexec node /app/dist/hub.js "$@"\n' > /usr/local/bin/dis-hive-hub \
  && printf '#!/bin/sh\nexec node /app/dist/bridge.js "$@"\n' > /usr/local/bin/dis-hive-bridge \
  && chmod +x /usr/local/bin/dis-hive-hub /usr/local/bin/dis-hive-bridge

# Non-root пользователь и каталог данных (spec 6.1: Hub хранит БД и конфиг).
RUN groupadd --system dishive \
  && useradd --system --gid dishive --home /app --shell /usr/sbin/nologin dishive \
  && mkdir -p /data \
  && chown -R dishive:dishive /data /app

USER dishive
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
  CMD ["dis-hive-hub", "doctor", "--quiet"]

# Без конфига doctor завершится FAIL — это ожидаемо для пустого тома (F11).
CMD ["dis-hive-hub", "doctor"]
