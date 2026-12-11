# Factory Control UI

From the repository root, run the following commands.

```sh
npm install
NEXT_TELEMETRY_DISABLED=1 npm run build
NEXT_TELEMETRY_DISABLED=1 npm run dev -w @factory/ui
```

Open http://localhost:3000.

- `/` lists runs and shows factory metrics.
- `/runs/[runId]` shows the DAG, board, and run metrics. Select a node in the DAG to open its agent page.
- `/runs/[runId]/agents/[nodeId]` shows a live stream that becomes a transcript once complete.
- The events and stream API routes accept an exclusive sequence cursor via `?after=seq`.

Data is fixture-backed until the Postgres and object-storage proposal is approved. The live fixture starts on the server's first data request and completes after 57 seconds. Restart the server to replay it.

## Tickets

The read-only `/tickets` view lists Factory Tickets from Notion. Use **File a new ticket** to open the database in Notion.

- `NOTION_TOKEN` is the server-side Notion integration token. iker sets it in Vercel. The integration must be shared with the Factory Tickets database.
- `NOTION_TICKETS_DB_ID` identifies the database. `NOTION_TICKETS_DATABASE_ID` is accepted as a fallback.
- `NOTION_TICKETS_DATA_SOURCE_ID` is optional. When omitted, the UI looks up the database's first data source.
