# GCP setup for factory

Region is `us-east1`. Hugging Face still hosts the models. This page matches the project Forge already created, then lists what is still left.

## Already created

| Resource | Name |
| --- | --- |
| Project | `iker-factory` (number `359465530233`) |
| Region | `us-east1` |
| Firestore | database `(default)`, Native mode |
| Transcript bucket | `gs://iker-factory-transcripts` |
| Artifact Registry | Docker repository `factory` in `us-east1` |
| Secrets | `HF_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `NOTION_TOKEN` |
| Service accounts | `factory-ui`, `factory-runner`, `factory-sandbox`, `factory-scheduler`, `factory-deployer` (all `@iker-factory.iam.gserviceaccount.com`) |
| Workload Identity | `projects/359465530233/locations/global/workloadIdentityPools/github/providers/github-oidc` |

`factory-deployer` can be impersonated only from `refs/heads/main` on `iker592/factory`. That condition is on the provider. The deploy workflow also runs only on pushes to `main`.

Images are `us-east1-docker.pkg.dev/iker-factory/factory/<name>:<git-sha>` for `sandbox`, `runner`, and `ui`.

## Names the jobs use

`.github/workflows/deploy.yml` deploys these on `main`.

| Workload | Service account | Secrets mounted | Entrypoint |
| --- | --- | --- | --- |
| Cloud Run Job `factory-intake` | `factory-runner` | `NOTION_TOKEN` | `/intake-entrypoint.sh` → `node packages/cli/dist/intake.js` |
| Cloud Run Job `factory-run-ticket` | `factory-runner` | `HF_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `NOTION_TOKEN` | `/run-ticket-entrypoint.sh` → `node packages/cli/dist/run-ticket.js <ticketId>` |
| Cloud Run Job `factory-sandbox` | `factory-sandbox` | `HF_TOKEN` | `/entrypoint.sh` |
| Cloud Run service `factory-ui` | `factory-ui` | none | `node apps/ui/server.js` |

`HF_TOKEN` is also mounted as `HF_API_KEY` and `FACTORY_API_KEY`, which is what the harness reads. The secret value stays in Secret Manager.

Shared env: `GCP_PROJECT_ID=iker-factory`, `GCP_REGION=us-east1`, `GCS_BUCKET=iker-factory-transcripts`. Run-ticket also sets `HF_MONTHLY_CAP_USD=50`.

`GITHUB_TOKEN` is not in Secret Manager yet. The sandbox entrypoint reads that env var. See [Sandbox git credential](#sandbox-git-credential).

## Firestore documents

```
runs/{runId}                         run summary
runs/{runId}/events/{seq}            board event (seq is the document id)
spend/{YYYY-MM}                      totalUsd, updatedAt
spend/{YYYY-MM}/calls/{callId}       one Hugging Face model_call
```

`totalUsd` is the UTC month-to-date HF cost, including an in-flight reservation until that call settles. `model_call` events record the priced cost. A DAG that would pass the cap appends `run_done` with `reason: budget_exceeded` and does not start the next call.

## Remaining for Forge

These three are not done yet. Do the role grants before the first deploy, or the deploy workflow cannot act as the runtime service accounts.

### 1. Role grants

- `factory-ui`: `roles/datastore.user`; `roles/storage.objectViewer` on `gs://iker-factory-transcripts`
- `factory-runner`: `roles/datastore.user`; `roles/storage.objectAdmin` on the bucket; `roles/run.developer` on `factory-sandbox` and `factory-run-ticket`; `roles/secretmanager.secretAccessor` on `HF_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, and `NOTION_TOKEN`
- `factory-sandbox`: `roles/storage.objectCreator` on the bucket; `roles/secretmanager.secretAccessor` on `HF_TOKEN` only
- `factory-scheduler`: `roles/run.invoker` on the `factory-intake` job (after that job exists)
- `factory-deployer`: `roles/artifactregistry.writer` on repo `factory`; `roles/run.admin`; `roles/iam.serviceAccountUser` on `factory-ui`, `factory-runner`, and `factory-sandbox`

### 2. Cloud Run deploys

Push to `main` runs `.github/workflows/deploy.yml`, which builds the three images and deploys `factory-intake`, `factory-run-ticket`, `factory-sandbox`, and `factory-ui`. Until that workflow succeeds, those workloads do not exist. IAP on `factory-ui` is still a one-time console step (OAuth client in a project with no organization).

### 3. Scheduler job

After `factory-intake` exists and `factory-scheduler` can invoke it:

```bash
gcloud scheduler jobs create http factory-intake-trigger \
  --project=iker-factory \
  --location=us-east1 \
  --schedule="*/15 * * * *" \
  --uri="https://us-east1-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/iker-factory/jobs/factory-intake:run" \
  --http-method=POST \
  --oauth-service-account-email=factory-scheduler@iker-factory.iam.gserviceaccount.com
```

## Job entrypoints

**factory-intake** (every 15 minutes, once the Scheduler job exists):

1. Query Notion for tickets with status New.
2. Claim each ticket.
3. Start `factory-run-ticket` with the ticket id.

The claim and job start are still a stub in `packages/cli/src/intake.ts`. The spend guard runs in run-ticket, not in intake.

**factory-run-ticket**:

1. Price the next HF call from `packages/sdk/src/hf-prices.ts` (default 20,000 input and 1,500 output tokens on `Qwen/Qwen4-35B-A3B`, unless `HF_NEXT_MODEL` is set).
2. In one transaction on `spend/{YYYY-MM}`, add that estimate to `totalUsd` and write `spend/{YYYY-MM}/calls/admit:{ticketId}`. If the sum would pass `HF_MONTHLY_CAP_USD` (default $50), the transaction writes nothing, the job logs `budget_exceeded`, and the ticket does not start. Two tickets that start together cannot both pass.
3. The first model call takes that reservation in the same kind of transaction, so the estimate is not added twice.
4. Otherwise build a `DagExecutor` with `hfSpend` set to that guard and run the ticket DAG (builder, then verifier, then reviewer, unless a caller supplies another DAG). Each `model_call` is priced. When the next call would pass the cap, the executor appends `run_done` with `reason: budget_exceeded` and does not start that call.

**factory-sandbox** (one execution per DAG node):

1. Clone the repo and make a worktree. Authentication uses the `GITHUB_TOKEN` secret described below.
2. Run boty and the checks.
3. Write transcripts under `gs://iker-factory-transcripts`.

## Sandbox git credential

Forge still creates this secret. The sandbox entrypoint reads the env var `GITHUB_TOKEN` and passes it to git through an ephemeral `GIT_ASKPASS` helper. The token is not written into the remote URL, into git config, or into the entrypoint's output.

Secret Manager name: `GITHUB_TOKEN`. Mount it on the `factory-sandbox` job as the env var `GITHUB_TOKEN`. The value is a fine-grained read-only personal access token with Contents: Read on the repository in `REPO_URL`.

After the secret exists, grant `factory-sandbox` `roles/secretmanager.secretAccessor` on `GITHUB_TOKEN` and add it to the sandbox deploy:

```bash
--set-secrets=HF_TOKEN=HF_TOKEN:latest,HF_API_KEY=HF_TOKEN:latest,FACTORY_API_KEY=HF_TOKEN:latest,GITHUB_TOKEN=GITHUB_TOKEN:latest
```

The deploy workflow does not mount `GITHUB_TOKEN` yet, because the secret is not there and the deploy would fail.

## Smoke checks after the remaining steps

1. UI loads behind IAP and refuses another Google account.
2. An intake run claims a test Notion ticket.
3. A sandbox execution writes to `gs://iker-factory-transcripts`.
4. A board event appears in Firestore `(default)` and in the UI.
5. A month document `spend/{YYYY-MM}` grows when a model call is recorded, and a ticket is refused when that total plus the next estimate would pass the cap.
