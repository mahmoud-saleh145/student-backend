# syntax=docker/dockerfile:1

# -----------------------------------------------------------------------------
# base — ffmpeg is required by the transcoding worker, and the API image shares
# it so a single image can run either role. python3 runs the post-upload PDF
# optimizer (tools/pdf-optimizer): worker-only, and off unless
# PDF_OPTIMIZATION_ENABLED=true.
# -----------------------------------------------------------------------------
FROM node:20-bookworm-slim AS base
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg openssl ca-certificates dumb-init python3 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production

# -----------------------------------------------------------------------------
# pdfopt: pinned pikepdf (qpdf) + Pillow for the PDF optimizer, in a venv.
# Binary wheels only (no compiler, no package build scripts at install time).
# -----------------------------------------------------------------------------
FROM base AS pdfopt
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3-venv \
 && rm -rf /var/lib/apt/lists/*
COPY tools/pdf-optimizer/requirements.txt /tmp/pdfopt-requirements.txt
RUN python3 -m venv /opt/pdfopt \
 && /opt/pdfopt/bin/pip install --no-cache-dir --disable-pip-version-check --only-binary=:all: -r /tmp/pdfopt-requirements.txt \
 && /opt/pdfopt/bin/python -c "import pikepdf, PIL; print('pikepdf', pikepdf.__version__, 'qpdf', pikepdf.__libqpdf_version__, 'Pillow', PIL.__version__)"

# -----------------------------------------------------------------------------
# deps
# -----------------------------------------------------------------------------
FROM base AS deps
COPY package*.json ./
COPY prisma ./prisma
RUN npm ci --include=dev

# -----------------------------------------------------------------------------
# development — hot reload, full dev dependencies
# -----------------------------------------------------------------------------
FROM base AS development
ENV NODE_ENV=development
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npx prisma generate
EXPOSE 3000
CMD ["npm", "run", "start:dev"]

# -----------------------------------------------------------------------------
# build
# -----------------------------------------------------------------------------
FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npx prisma generate && npm run build && npm prune --omit=dev

# -----------------------------------------------------------------------------
# production
# -----------------------------------------------------------------------------
FROM base AS production
ENV NODE_ENV=production
# The commit this image was built from, reported in the worker heartbeat and
# /meta/health/deep so a release can confirm API and worker match:
#   docker build --build-arg BUILD_COMMIT=$(git rev-parse HEAD) ...
# Render sets RENDER_GIT_COMMIT itself; this covers the PC-hosted worker.
ARG BUILD_COMMIT=
ENV BUILD_COMMIT=${BUILD_COMMIT}
RUN groupadd -r app && useradd -r -g app -m app

COPY --from=build --chown=app:app /app/node_modules ./node_modules
COPY --from=build --chown=app:app /app/dist ./dist
COPY --from=build --chown=app:app /app/prisma ./prisma
COPY --chown=app:app package.json ./

# PDF optimizer: the Python tool, its pdf.js validator (pdfjs-dist is a runtime
# dependency, already in node_modules above) and the pinned interpreter.
# Root-owned, so the app user can run but not modify them.
COPY --from=pdfopt /opt/pdfopt /opt/pdfopt
COPY tools/pdf-optimizer/pdf_optimizer.py tools/pdf-optimizer/validate.mjs ./tools/pdf-optimizer/
ENV PDF_OPTIMIZER_PYTHON=/opt/pdfopt/bin/python \
    PDF_OPTIMIZER_DIR=/app/tools/pdf-optimizer

# The Prisma CLI is a runtime dependency (see package.json) because the release
# gate runs `prisma migrate status` inside this image. `npm prune --omit=dev`
# above would otherwise remove it and `npm run db:gate:prod` would fail with
# "prisma: not found" in exactly the environment the gate exists for.

USER app
EXPOSE 3000

# Role-aware: the API checks its HTTP endpoint, the worker checks its Redis
# heartbeat because it opens no listener. A single HTTP-only check here marked
# the worker permanently unhealthy and restarted it in a loop.
# See scripts/healthcheck.ts.
HEALTHCHECK --interval=30s --timeout=10s --start-period=45s --retries=3 \
  CMD node dist/scripts/healthcheck.js

ENTRYPOINT ["dumb-init", "--"]
# `nest build` emits to dist/src/ (prisma/ and scripts/ are compiled too, so
# the common root is the repository). dist/main.js never existed.
# Run the worker from this same image with: node dist/src/worker.js
CMD ["node", "dist/src/main.js"]
