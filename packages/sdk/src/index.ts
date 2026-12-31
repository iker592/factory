// Legacy exports (milestone 1)
export { Runner } from './runner.js';
export { RunLogger } from './logger.js';
export { OpenAIModel, createModelFromEnv } from './model.js';
export type { Model } from './model.js';
export type {
  FactoryConfig,
  TaskConfig,
  AttemptResult,
  RunResult,
  ModelRequest,
  ModelResponse,
} from './types.js';

// DAG and coordinator exports (W1)
export { DagBuilder, createCoordinatorTools, Coordinator } from './coordinator.js';
export type { CoordinatorTool, CoordinatorRun } from './coordinator.js';
export { DagValidator } from './dag-validator.js';
export { DagExecutor } from './dag-executor.js';
export type { DagAgent, DagExecutorConfig, DagExecutionResult } from './dag-executor.js';
export type {
  NodeRole,
  NodeBudget,
  DagNode,
  DagEdge,
  DagSpec,
  DagValidationError,
  DagValidationResult,
  NodeStatus,
  NodeExecution,
  DagExecutionEvent,
} from './dag-types.js';
export { generateSampleBoardEvents } from './board-event-schema.js';
export type { BoardEvent } from './board-event-schema.js';

// Inference layer (W2)
export { BotyRuntime } from './boty-runtime.js';
export { ClaudeCodeRuntime, ClaudeUsageLimitError } from './claude-runtime.js';
export { RuntimeFactory } from './runtime-factory.js';
export { StreamWriter, StreamReader } from './streaming.js';
export { BudgetGuard, BudgetExceededError, estimateCost } from './usage.js';
export { DEFAULT_ROLE_CONFIG, loadRoleConfig, getModelConfig, validateApiKeys } from './config.js';

export { RuntimeCallError } from './runtime.js';
export type {
  Runtime,
  RuntimeMessage,
  RuntimeUsage,
  RuntimeCallErrorOptions,
  CompletionRequest,
  CompletionResponse,
  StreamEvent,
} from './runtime.js';
export type { SwarmRole, ModelConfig, RoleConfig } from './config.js';
export type { UsageRecord } from './usage.js';
export { HF_PRICES, DEFAULT_HF_MONTHLY_CAP_USD } from './hf-prices.js';
export {
  HfSpendGuard,
  priceModelCall,
  readHfMonthlyCapUsd,
  utcMonthId,
  previousUtcMonthId,
  wouldPassCap,
} from './hf-spend.js';
export {
  REQUIRED_CI_CHECKS,
  CODE_REVIEW_CHECK_NAME,
  ciCommands,
  runCiCommand,
  runLocalVerification,
  groupGithubActionsChecks,
  isRunPassed,
  judgeCheckRuns,
  fetchAllCheckRuns,
  collectCodeReviewFindings,
  waitForCiChecks,
  resolvePullRequestHeadSha,
  assertRequiredChecksInWorkflows,
} from './verify-gate.js';
export type {
  CiCommand,
  CommandResult,
  LocalVerifyOptions,
  LocalVerifyResult,
  CheckRunLike,
  CheckGateOptions,
  CheckGateOutcome,
  CodeReviewInfo,
} from './verify-gate.js';
export {
  DEFAULT_TICKET_REPO,
  generateTraceId,
  buildRepairTask,
  applyRepairFeedback,
  runGuardedTicket,
  runTicketDag,
  defaultTicketDag,
  buildTicketDagFromTicket,
  resolveTicketRepo,
  ticketBranchName,
  ensureGitHubPullRequest,
  createFirestoreTicketGuard,
  resolveRunRepo,
  readBotyExecutionMode,
  createTicketRoleRuntimes,
} from './ticket-runner.js';
export {
  GkeBotyRunner,
  GkeBotyRuntime,
  buildBotyJobManifest,
  parseBotyKernelLogs,
  resolveGkeBotyConfig,
  sanitizeK8sName,
  defaultGcpAccessTokenProvider,
  DEFAULT_GKE_CLUSTER_NAME,
  DEFAULT_GKE_REGION,
  DEFAULT_GKE_PROJECT_ID,
  DEFAULT_GKE_NAMESPACE,
  DEFAULT_BOTY_KERNEL_IMAGE,
  DEFAULT_LOG_READ_TIMEOUT_MS,
} from './gke-boty-runner.js';
export type {
  GkeBotyRunnerConfig,
  ResolvedGkeBotyConfig,
  GkeBotyJobRequest,
  GkeBotyJobResult,
  GkeBotyJobUsage,
  GkeBotyRuntimeOptions,
  K8sJobManifest,
  K8sJobResponse,
  ParsedBotyLogs,
} from './gke-boty-runner.js';
export {
  exportVerifyCheckSpans,
  buildVerifyCheckOtlpPayload,
  redactSecrets,
  isValidTraceId,
  TRACE_SERVICE_NAME,
  DEFAULT_TELEMETRY_ENDPOINT,
  METADATA_TOKEN_URL,
} from './otel-trace.js';
export type {
  VerifyCheckSpanInput,
  ExportVerifyCheckSpansOptions,
} from './otel-trace.js';
export { createFirestoreSpendLedger, createFirestoreSpendLedgerFromClient } from './spend-firestore.js';
export {
  FirestoreEventSink,
  FirestoreRunStore,
  CloudStorageTranscriptStore,
  createFirestoreEventSink,
  createFirestoreRunStore,
  createFirestoreRunPersistence,
  createCloudStorageTranscriptStore,
} from './storage-gcp.js';
export type { RunStore, RunSummaryDoc, RunStatus } from './storage-gcp.js';
export type { BoardEvent as StorageBoardEvent, EventSink, TranscriptStore, StreamChunk } from './storage.js';
export type { PricedCall, SpendDecision, ModelCallEvent, ModelCallEventData } from './hf-spend.js';
export type { CostSource, UnknownReservation, ReconcileResult } from './spend-ledger.js';
export { MIN_RECONCILE_AGE_MS } from './spend-ledger.js';
export type {
  TicketRunDeps,
  TicketDagDeps,
  TicketDagSource,
  TicketRunResult,
  BotyExecutionMode,
  CreateTicketRoleRuntimesOptions,
  EnsureGitHubPrInput,
  EnsureGitHubPrResult,
  RepairFeedback,
} from './ticket-runner.js';
export type { TranscriptEntry } from './streaming.js';

// Notion intake
export { RealNotionClient } from './notion-client.js';
export { IntakeWorker } from './intake-worker.js';
export type { NotionClient, NotionTicket, NotionUpdateRequest } from './notion-client.js';
export type { IntakeWorkerConfig, IntakeResult, IntakeWorkerState } from './intake-worker.js';
