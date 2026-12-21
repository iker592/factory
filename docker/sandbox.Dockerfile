# Dockerfile for factory-sandbox Cloud Run Job
# One execution per agent node: clone repo, make worktree, run boty, run checks

FROM node:22-slim AS base

# Install git and other tools
RUN apt-get update && apt-get install -y \
    git \
    curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy package files
COPY package*.json ./
COPY packages/sdk/package.json ./packages/sdk/
COPY packages/cli/package.json ./packages/cli/

# Install dependencies
RUN npm ci --include-workspace-root --workspace=packages/sdk --workspace=packages/cli --ignore-scripts

# Copy source
COPY packages/sdk ./packages/sdk
COPY packages/cli ./packages/cli
COPY tsconfig.json ./

# Build
RUN npm run build --workspace=packages/sdk --workspace=packages/cli

# Runtime stage
FROM node:22-slim

RUN apt-get update && apt-get install -y \
    git \
    curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace

# Copy built artifacts from base
COPY --from=base /app /app

# Set PATH to include CLI
ENV PATH="/app/packages/cli/dist:${PATH}"

# Sandbox entrypoint
COPY docker/sandbox-entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENTRYPOINT ["/entrypoint.sh"]
