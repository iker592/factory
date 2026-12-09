# Dockerfile for factory-intake and factory-run-ticket Cloud Run Jobs
# Runs the coordinator and executor

FROM node:20-slim AS base

# Install curl for health checks
RUN apt-get update && apt-get install -y \
    curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy package files
COPY package*.json ./
COPY packages/sdk/package.json ./packages/sdk/
COPY packages/cli/package.json ./packages/cli/

# Install dependencies
RUN npm ci --ignore-scripts

# Copy source
COPY packages/sdk ./packages/sdk
COPY packages/cli ./packages/cli
COPY tsconfig.json ./

# Build
RUN npm run build

# Runtime stage
FROM node:20-slim

RUN apt-get update && apt-get install -y \
    curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy built artifacts
COPY --from=base /app /app

# Copy entrypoints
COPY docker/intake-entrypoint.sh /intake-entrypoint.sh
COPY docker/run-ticket-entrypoint.sh /run-ticket-entrypoint.sh
RUN chmod +x /intake-entrypoint.sh /run-ticket-entrypoint.sh

# Default to intake, can be overridden
ENTRYPOINT ["/intake-entrypoint.sh"]
