# GCP Setup for Factory

This document lists exactly what must be created in GCP for the factory to run.
All resources are in region `us-east1` (South Carolina).

## Prerequisites

- Google Cloud account with billing enabled
- Project created: `iker-factory` (or your chosen name)
- Budget alerts configured: $25, $50, $100

## APIs to Enable

```bash
gcloud services enable \
  run.googleapis.com \
  artifactregistry.googleapis.com \
  firestore.googleapis.com \
  secretmanager.googleapis.com \
  cloudscheduler.googleapis.com \
  iap.googleapis.com \
  iam.googleapis.com \
  iamcredentials.googleapis.com \
  sts.googleapis.com \
  logging.googleapis.com
```

## Service Accounts

Create these service accounts with the specified roles:

### 1. UI Service Account (`factory-ui@PROJECT.iam.gserviceaccount.com`)
- Roles:
  - `roles/datastore.user` (Firestore read)
  - `roles/storage.objectViewer` (Cloud Storage read)

### 2. Runner Service Account (`factory-runner@PROJECT.iam.gserviceaccount.com`)
- Roles:
  - `roles/datastore.user` (Firestore write)
  - `roles/storage.objectAdmin` (Cloud Storage read/write)
  - `roles/run.developer` (start sandbox jobs)
  - `roles/secretmanager.secretAccessor` (all secrets)

### 3. Sandbox Service Account (`factory-sandbox@PROJECT.iam.gserviceaccount.com`)
- Roles:
  - `roles/storage.objectCreator` (create objects in its run prefix only)
  - Access to `GITHUB_TOKEN` and `FACTORY_API_KEY` secrets only (not CLAUDE or NOTION tokens)

### 4. Scheduler Service Account (`factory-scheduler@PROJECT.iam.gserviceaccount.com`)
- Role:
  - `roles/run.invoker` on `factory-intake` job

### 5. Deployer Service Account (`factory-deployer@PROJECT.iam.gserviceaccount.com`)
- For GitHub Actions Workload Identity Federation
- Roles:
  - `roles/artifactregistry.writer`
  - `roles/run.admin`
  - `roles/iam.serviceAccountUser` (to deploy as other service accounts)

## Workload Identity Federation

Create a Workload Identity Pool and GitHub OIDC provider:

```bash
# Create pool
gcloud iam workload-identity-pools create github-actions \
  --location=global \
  --display-name="GitHub Actions"

# Create provider
gcloud iam workload-identity-pools providers create-oidc github \
  --location=global \
  --workload-identity-pool=github-actions \
  --issuer-uri=https://token.actions.githubusercontent.com \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository" \
  --attribute-condition="assertion.repository=='iker592/factory' && assertion.ref=='refs/heads/main'"

# Allow deployer to impersonate
gcloud iam service-accounts add-iam-policy-binding factory-deployer@PROJECT.iam.gserviceaccount.com \
  --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/github-actions/attribute.repository/iker592/factory"
```

## Artifact Registry

Create a Docker repository:

```bash
gcloud artifacts repositories create factory \
  --repository-format=docker \
  --location=us-east1 \
  --description="Factory images"

# Set cleanup policy to keep last 3 versions
gcloud artifacts repositories set-cleanup-policies factory \
  --location=us-east1 \
  --policy='{"rules":[{"id":"keep-recent","condition":{"versionNamePrefixes":[""],"olderThan":"0s"},"action":{"type":"KEEP"},"mostRecentVersions":{"keepCount":3}}]}'
```

## Firestore

Create a Firestore database in Native mode:

```bash
gcloud firestore databases create \
  --location=us-east1 \
  --type=firestore-native
```

### Indexes

Create composite indexes for queries:

```bash
# Index for reading events by runId and seq
gcloud firestore indexes composite create \
  --collection-group=events \
  --query-scope=COLLECTION \
  --field-config field-path=runId,order=ASCENDING \
  --field-config field-path=seq,order=ASCENDING
```

## Cloud Storage

Create a bucket for transcripts:

```bash
gcloud storage buckets create gs://iker-factory-transcripts \
  --location=us-east1 \
  --uniform-bucket-level-access

# Set lifecycle: delete after 180 days
gcloud storage buckets update gs://iker-factory-transcripts \
  --lifecycle-file=- <<EOF
{
  "lifecycle": {
    "rule": [{
      "action": {"type": "Delete"},
      "condition": {"age": 180}
    }]
  }
}
EOF
```

## Secret Manager

Create secrets from the secret card (values entered in Forge UI, not in this file):

```bash
# HF token (inference only)
gcloud secrets create FACTORY_API_KEY \
  --replication-policy=automatic

# Claude subscription token
gcloud secrets create CLAUDE_CODE_OAUTH_TOKEN \
  --replication-policy=automatic

# Notion token (read-only)
gcloud secrets create NOTION_TOKEN \
  --replication-policy=automatic

# GitHub token (fine-grained, iker592/factory only)
gcloud secrets create GITHUB_TOKEN \
  --replication-policy=automatic
```

Grant access:
- `factory-runner`: all secrets
- `factory-sandbox`: only `GITHUB_TOKEN` and `FACTORY_API_KEY`

## Cloud Run Jobs

### 1. factory-sandbox

```bash
gcloud run jobs create factory-sandbox \
  --region=us-east1 \
  --image=us-east1-docker.pkg.dev/PROJECT/factory/sandbox:latest \
  --service-account=factory-sandbox@PROJECT.iam.gserviceaccount.com \
  --cpu=2 \
  --memory=4Gi \
  --max-retries=0 \
  --task-timeout=1h \
  --set-secrets=GITHUB_TOKEN=GITHUB_TOKEN:latest,FACTORY_API_KEY=FACTORY_API_KEY:latest \
  --set-env-vars=GCS_BUCKET=iker-factory-transcripts
```

### 2. factory-intake

```bash
gcloud run jobs create factory-intake \
  --region=us-east1 \
  --image=us-east1-docker.pkg.dev/PROJECT/factory/runner:latest \
  --service-account=factory-runner@PROJECT.iam.gserviceaccount.com \
  --cpu=1 \
  --memory=512Mi \
  --max-retries=0 \
  --task-timeout=10m \
  --set-secrets=NOTION_TOKEN=NOTION_TOKEN:latest \
  --set-env-vars=GCP_PROJECT_ID=PROJECT,GCP_REGION=us-east1
```

### 3. factory-run-ticket

```bash
gcloud run jobs create factory-run-ticket \
  --region=us-east1 \
  --image=us-east1-docker.pkg.dev/PROJECT/factory/runner:latest \
  --service-account=factory-runner@PROJECT.iam.gserviceaccount.com \
  --cpu=1 \
  --memory=2Gi \
  --max-retries=0 \
  --task-timeout=7d \
  --set-secrets=CLAUDE_CODE_OAUTH_TOKEN=CLAUDE_CODE_OAUTH_TOKEN:latest,FACTORY_API_KEY=FACTORY_API_KEY:latest,NOTION_TOKEN=NOTION_TOKEN:latest,GITHUB_TOKEN=GITHUB_TOKEN:latest \
  --set-env-vars=GCP_PROJECT_ID=PROJECT,GCP_REGION=us-east1,GCS_BUCKET=iker-factory-transcripts
```

## Cloud Run Service (UI)

```bash
gcloud run services create factory-ui \
  --region=us-east1 \
  --image=us-east1-docker.pkg.dev/PROJECT/factory/ui:latest \
  --service-account=factory-ui@PROJECT.iam.gserviceaccount.com \
  --cpu=1 \
  --memory=512Mi \
  --min-instances=0 \
  --max-instances=10 \
  --ingress=all \
  --set-env-vars=GCS_BUCKET=iker-factory-transcripts
```

## Identity-Aware Proxy (IAP)

Enable IAP on the UI service (one-time console step in projects without an organization):

1. Go to Cloud Console > Security > Identity-Aware Proxy
2. Configure OAuth consent screen (internal)
3. Add IAP-secured Web App OAuth client
4. Enable IAP for factory-ui service
5. Grant `roles/run.invoker` to `iap.serviceAgent`
6. Add iker's Google account to the access list

## Cloud Scheduler

Create a job to trigger intake every 15 minutes:

```bash
gcloud scheduler jobs create http factory-intake-trigger \
  --location=us-east1 \
  --schedule="*/15 * * * *" \
  --uri="https://us-east1-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/PROJECT/jobs/factory-intake:run" \
  --http-method=POST \
  --oauth-service-account-email=factory-scheduler@PROJECT.iam.gserviceaccount.com
```

## GitHub Repository Variables

Add these as repository variables (not secrets) in GitHub:

- `GCP_PROJECT_ID`: your GCP project ID
- `WIF_PROVIDER`: `projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/github-actions/providers/github`
- `WIF_SERVICE_ACCOUNT`: `factory-deployer@PROJECT.iam.gserviceaccount.com`

## Smoke Tests

After deployment, verify:

1. UI loads behind IAP and refuses another Google account
2. Manual intake run claims a test Notion ticket
3. Sandbox execution writes results to Cloud Storage
4. Events appear in Firestore and in the UI

## Teardown (after migration succeeds)

With iker's approval:

1. Disable PR #8 cron workflow in `.github/workflows`
2. Delete Vercel `factory-ui` project
3. Delete Neon database
4. Delete Vercel Blob store
5. Remove copied GitHub Actions secrets (HF, Notion, etc.)

## Cost Monitoring

- Budgets alert at $25, $50, $100 per month
- Review Cloud Billing report weekly
- Compare with the cost table in the design document

## Notes

- No service account keys: Workload Identity Federation authenticates GitHub Actions
- Secrets are mounted as environment variables on jobs/services
- Egress is open by default; an allowlist adds networking cost
- Cloud Run Jobs bill the full instance lifetime, including time waiting on model calls
- Free tiers apply once per billing account per month (see design doc for details)
