# Required Secrets for Live Factory Run

The factory needs these secrets configured in GitHub Actions to run:

## Required Secrets

1. **NOTION_TOKEN**
   - Notion API token for accessing the Factory Tickets board
   - Used by: Intake worker to query and update tickets
   - Get from: https://www.notion.so/my-integrations

2. **NOTION_TICKETS_DATABASE_ID**
   - Database ID of the Factory Tickets board
   - Used by: Intake worker to query new tickets
   - Format: 32-character hex string

3. **NOTION_TICKETS_DATA_SOURCE_ID** (optional)
   - Data source ID for Notion (if using connected data sources)
   - Used by: Notion client for advanced queries

4. **HF_TOKEN**
   - Hugging Face API token for model inference
   - Used by: Builder, verifier, and reviewer runtimes (HF router)
   - Get from: https://huggingface.co/settings/tokens

5. **CLAUDE_CODE_OAUTH_TOKEN** (optional)
   - OAuth token for Claude Code (Opus 5.5)
   - Used by: Coordinator primary runtime (falls back to DeepSeek if missing)
   - Get from: Claude Code OAuth flow

6. **DATABASE_URL**
   - Postgres connection string (Neon)
   - Used by: Event persistence to store board events
   - Format: `postgresql://user:password@host/database`

7. **BLOB_READ_WRITE_TOKEN**
   - Vercel Blob storage token
   - Used by: Transcript persistence to store full agent logs
   - Get from: Vercel dashboard

## Configuration

Add these secrets in your GitHub repository:
1. Go to repository Settings
2. Select Secrets and variables > Actions
3. Click "New repository secret"
4. Add each secret with its name and value

## Fallback Behavior

If secrets are missing, the workflow will:
- Skip cleanly with exit code 0 (won't fail CI)
- Log which secrets are missing
- Provide a URL to configure secrets

The factory will never:
- Use fake/mock data in production mode
- Fall back to hardcoded values
- Silently continue with missing configuration
