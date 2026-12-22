#!/bin/bash
set -euo pipefail

# Cloud Run Job sandbox entrypoint
# Environment variables:
#   RUN_ID, NODE_ID, TASK_LOCATION, REPO_URL, REPO_REF
#   HF_TOKEN (also mounted as HF_API_KEY and FACTORY_API_KEY)
#   GITHUB_TOKEN — Secret Manager secret GITHUB_TOKEN, a fine-grained
#     read-only PAT (Contents: Read) for the repository in REPO_URL.
#     Used only as a git credential. Never written into the remote URL,
#     git config, or this script's output.
#   FACTORY_BASE_URL, FACTORY_MODEL, GCS_BUCKET

echo "Sandbox starting: run=${RUN_ID} node=${NODE_ID}"

ASKPASS=""
cleanup() {
  if [ -n "${ASKPASS}" ]; then
    rm -f "${ASKPASS}"
  fi
}
trap cleanup EXIT

# Askpass reads GITHUB_TOKEN from the environment when git prompts.
# The script file does not contain the token.
if [ -n "${GITHUB_TOKEN:-}" ]; then
  ASKPASS="$(mktemp)"
  cat > "${ASKPASS}" <<'EOF'
#!/bin/sh
case "$1" in
  *Username*) printf '%s\n' 'x-access-token' ;;
  *) printf '%s\n' "$GITHUB_TOKEN" ;;
esac
EOF
  chmod 700 "${ASKPASS}"
  export GIT_ASKPASS="${ASKPASS}"
  export GIT_TERMINAL_PROMPT=0
fi

# Clone repo at the ref. The URL is used unchanged.
# SANDBOX_ROOT defaults to the Cloud Run workspace. Tests set it to a temp dir.
ROOT="${SANDBOX_ROOT:-/workspace}"
REPO_DIR="${ROOT}/repo"
git clone --depth 1 --branch "${REPO_REF}" "${REPO_URL}" "${REPO_DIR}"
cd "${REPO_DIR}"

# Create git worktree for this node
WORKTREE_DIR="${ROOT}/worktree-${NODE_ID}"
git worktree add "${WORKTREE_DIR}" "${REPO_REF}"
cd "${WORKTREE_DIR}"

# Run boty (the agent harness)
# Output goes to Cloud Storage via the SDK's storage interface
export RUN_ID NODE_ID GCS_BUCKET
npx factory run --task "${TASK_LOCATION}" --repo . --max-attempts 3

# Exit code signals success/failure to the executor
echo "Sandbox complete: node=${NODE_ID}"
