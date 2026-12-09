#!/bin/bash
set -euo pipefail

# Runs the coordinator, validator and executor for one ticket
# Ticket ID passed as first argument

echo "Running ticket: ${1}"

# Environment variables:
#   CLAUDE_CODE_OAUTH_TOKEN (for Opus coordinator)
#   FACTORY_API_KEY, FACTORY_BASE_URL, FACTORY_MODEL (for DeepSeek fallback)
#   NOTION_TOKEN, GITHUB_TOKEN
#   GCP_PROJECT_ID, GCP_REGION, GCS_BUCKET

cd /app
node packages/cli/dist/run-ticket.js "${1}"

echo "Ticket complete: ${1}"
