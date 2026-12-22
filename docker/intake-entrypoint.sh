#!/bin/bash
set -euo pipefail

# Cloud Scheduler triggers this every 15 minutes
# Claims each New ticket in Notion and starts a run-ticket job for it

echo "Intake: checking for new tickets"

# Environment variables:
#   NOTION_TOKEN, NOTION_DATABASE_ID
#   GCP_PROJECT_ID=iker-factory, GCP_REGION=us-east1

cd /app
node packages/cli/dist/intake.js

echo "Intake complete"
