/**
 * Google Cloud Trace Explorer deep links.
 *
 * A ticket run's `traceId` (32-char lowercase hex) is persisted on
 * `runs/{runId}` by the SDK and surfaced on Boty session `done` events, so the
 * UI can link straight to the trace in Cloud Trace Explorer.
 */

export const DEFAULT_TRACE_PROJECT_ID = 'iker-factory';

/** Build a Cloud Trace Explorer URL for `traceId` in `projectId`. */
export function buildTraceExplorerUrl(traceId: string, projectId?: string): string {
  const project = projectId?.trim() || process.env.GCP_PROJECT_ID?.trim() || DEFAULT_TRACE_PROJECT_ID;
  return (
    'https://console.cloud.google.com/traces/explorer' +
    `?project=${encodeURIComponent(project)}` +
    `&tid=${encodeURIComponent(traceId)}`
  );
}
