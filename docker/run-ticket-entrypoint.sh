#!/bin/bash
set -euo pipefail

# Admits one ticket, then runs its DAG on DagExecutor with hfSpend.
# Ticket ID passed as first argument

echo "Running ticket: ${1}"

# Environment variables:
#   CLAUDE_CODE_OAUTH_TOKEN (for Opus coordinator)
#   HF_TOKEN (also mounted as HF_API_KEY and FACTORY_API_KEY)
#   NOTION_TOKEN
#   GCP_PROJECT_ID, GCP_REGION, GCS_BUCKET, HF_MONTHLY_CAP_USD

cd /app
LOG_FILE="$(mktemp)"
set +e
node packages/cli/dist/run-ticket.js "${1}" 2>&1 | tee "${LOG_FILE}"
NODE_EXIT="${PIPESTATUS[0]}"
set -e

# A run-ticket invocation that produced no result JSON is a failure, even if
# node exited 0: the Cloud Run Job must never report success for a run that
# never reported what happened.
if ! grep -q '"type":"run_ticket_result"' "${LOG_FILE}"; then
  echo "run-ticket produced no result JSON for ticket ${1}" >&2
  rm -f "${LOG_FILE}"
  exit 1
fi
rm -f "${LOG_FILE}"

if [ "${NODE_EXIT}" -ne 0 ]; then
  echo "Ticket failed: ${1} (exit ${NODE_EXIT})" >&2
  exit "${NODE_EXIT}"
fi

echo "Ticket complete: ${1}"
