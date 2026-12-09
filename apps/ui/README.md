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
