#!/bin/bash
set -euo pipefail

# Cloud Run Job sandbox entrypoint
# Environment variables:
#   RUN_ID, NODE_ID, TASK_LOCATION, REPO_URL, REPO_REF
#   HF_TOKEN (also mounted as HF_API_KEY and FACTORY_API_KEY)
#   FACTORY_BASE_URL, FACTORY_MODEL, GCS_BUCKET

echo "Sandbox starting: run=${RUN_ID} node=${NODE_ID}"

# Clone repo at the ref
REPO_DIR="/workspace/repo"
git clone --depth 1 --branch "${REPO_REF}" "${REPO_URL}" "${REPO_DIR}"
cd "${REPO_DIR}"

# Create git worktree for this node
WORKTREE_DIR="/workspace/worktree-${NODE_ID}"
git worktree add "${WORKTREE_DIR}" "${REPO_REF}"
cd "${WORKTREE_DIR}"

# Run boty (the agent harness)
# Output goes to Cloud Storage via the SDK's storage interface
export RUN_ID NODE_ID GCS_BUCKET
npx factory run --task "${TASK_LOCATION}" --repo . --max-attempts 3

# Exit code signals success/failure to the executor
echo "Sandbox complete: node=${NODE_ID}"
