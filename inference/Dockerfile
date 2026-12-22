# SAIP Inference Gateway
FROM node:22-slim

# Git is a runtime dependency of knowledge collection sync: the inference gateway clones its
# configured public repositories inside this image. Without it every git source fails ENOENT.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install dependencies
COPY shared/package.json shared/tsconfig.json ./shared/
COPY extensions/package.json extensions/tsconfig.json ./extensions/
COPY inference/package.json inference/tsconfig.json ./inference/
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml* ./
RUN npm install -g pnpm && pnpm install --frozen-lockfile || pnpm install

# Copy source
COPY shared/src ./shared/src/
COPY extensions/src ./extensions/src/
COPY inference/src ./inference/src/
# The build script records a content hash of the sources it compiled (#413); the image build
# needs the script itself, not just the package sources.
COPY tools/write-build-manifest.mjs ./tools/

# Build
RUN pnpm --filter @saip/shared build && pnpm --filter @saip/extensions build && pnpm --filter @saip/inference build

EXPOSE 8000

CMD ["node", "inference/dist/index.js"]
