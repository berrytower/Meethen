FROM node:22-bookworm-slim AS web
WORKDIR /src/apps/web
RUN corepack enable
COPY apps/web/package.json apps/web/pnpm-lock.yaml apps/web/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY apps/api/meethen/languages.json /src/apps/api/meethen/languages.json
COPY apps/web/ ./
RUN pnpm build

FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim AS app
ARG INSTALL_DIARIZATION=0
ENV PYTHONUNBUFFERED=1 \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy
WORKDIR /app
RUN if [ "$INSTALL_DIARIZATION" = "1" ]; then \
      apt-get update && apt-get install -y --no-install-recommends ffmpeg \
      && rm -rf /var/lib/apt/lists/*; \
    fi
COPY pyproject.toml README.md LICENSE THIRD_PARTY.md uv.lock ./
RUN if [ "$INSTALL_DIARIZATION" = "1" ]; then \
      uv sync --frozen --no-dev --no-install-project --extra diarization; \
    else uv sync --frozen --no-dev --no-install-project; fi
COPY apps/api/ ./apps/api/
COPY alembic.ini ./
COPY alembic/ ./alembic/
COPY --from=web /src/apps/web/dist ./apps/web/dist
RUN if [ "$INSTALL_DIARIZATION" = "1" ]; then \
      uv sync --frozen --no-dev --extra diarization; \
    else uv sync --frozen --no-dev; fi
ENV PATH="/app/.venv/bin:$PATH"
EXPOSE 8000
CMD ["meethen-api"]
