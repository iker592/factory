#!/bin/bash
set -euo pipefail

# Runs the coordinator, validator and executor for one ticket
# Ticket ID passed as first argument

echo "Running ticket: ${1}"

# Environment variables:
#   CLAUDE_CODE_OAUTH_TOKEN (for Opus coordinator)
#   HF_TOKEN (also mounted as HF_API_KEY and FACTORY_API_KEY)
#   NOTION_TOKEN
#   GCP_PROJECT_ID, GCP_REGION, GCS_BUCKET, HF_MONTHLY_CAP_USD

cd /app
node packages/cli/dist/run-ticket.js "${1}"

echo "Ticket complete: ${1}"
