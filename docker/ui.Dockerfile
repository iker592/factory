# Dockerfile for factory-ui Cloud Run service
# Next.js standalone build for Cloud Run

FROM node:22-slim AS base

WORKDIR /app

# Copy package files
COPY package*.json ./
COPY apps/ui/package.json ./apps/ui/
COPY packages/observability/package.json ./packages/observability/

# Install dependencies
RUN npm ci --ignore-scripts

# Copy source
COPY apps/ui ./apps/ui
COPY packages/observability ./packages/observability
COPY tsconfig.json ./

# Build observability first, then UI
RUN npm run build --workspace=packages/observability
RUN mkdir -p apps/ui/public && npm run build --workspace=apps/ui

# Runtime stage
FROM node:22-slim

WORKDIR /app

# Copy standalone build
COPY --from=base /app/apps/ui/.next/standalone ./
COPY --from=base /app/apps/ui/.next/static ./apps/ui/.next/static
COPY --from=base /app/apps/ui/public ./apps/ui/public

# Cloud Run sets PORT
ENV PORT=8080
ENV NODE_ENV=production

EXPOSE 8080

CMD ["node", "apps/ui/server.js"]
