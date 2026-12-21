# Swarm DAG Coordinator Interfaces (W1)

**Status**: Interface proposal for W2, W3, W4 review  
**Workstream**: W1 (Swarm Core)

## DAG Spec Types

### Core Types (`packages/sdk/src/dag-types.ts`)

```typescript
export type NodeRole = 'builder' | 'verifier' | 'reviewer';

export interface NodeBudget {
  maxAttempts: number;
  timeoutMs: number;
}

export interface DagNode {
  id: string;
  role: NodeRole;
  task: string;
  fileScope: string[];
  inputs: string[];
  budget: NodeBudget;
}

export interface DagEdge {
  from: string;
  to: string;
}

export interface DagSpec {
  nodes: DagNode[];
  edges: DagEdge[];
  maxParallelism: number;
  totalBudgetCap: number;
}
```

## Board Event Schema

Board events are appended to a JSONL file (one JSON object per line).

```typescript
export interface DagExecutionEvent {
  timestamp: number;
  type: 'node_start' | 'node_complete' | 'node_failed' | 'dag_start' | 'dag_complete' | 'dag_failed';
  nodeId?: string;
  data?: Record<string, unknown>;
}
```

### Event Types

- `dag_start`: DAG execution begins
  - `data`: `{ totalNodes: number }`
- `dag_complete`: All nodes succeeded
  - `data`: `{ totalNodes: number, successfulNodes: number }`
- `dag_failed`: At least one node failed
  - `data`: `{ totalNodes: number, successfulNodes: number }`
- `node_start`: Node execution begins
  - `nodeId`: Node ID
  - `data`: `{ role: string, task: string }`
- `node_complete`: Node succeeded
  - `nodeId`: Node ID
  - `data`: `{ attempts: number, output: string }`
- `node_failed`: Node exhausted retries
  - `nodeId`: Node ID
  - `data`: `{ attempts: number, error: string }`

## Node Runner Interface (for W2)

The executor expects a `Model` interface that W2's harness runtimes must implement:

```typescript
export interface ModelRequest {
  task: string;
  currentCode: string;
  previousAttempts: Array<{
    proposedCode: string;
    checkOutput: string;
  }>;
}

export interface ModelResponse {
  code: string;
}

export interface Model {
  propose(request: ModelRequest): Promise<ModelResponse>;
  getName(): string;
}
```

## Role-to-Model Configuration

Role models are configured via environment variables (see `packages/sdk/src/role-config.ts`):

```bash
# Builder (Qwen4-35B-A3B)
FACTORY_BUILDER_BASE_URL=https://router.huggingface.co/v1
FACTORY_BUILDER_API_KEY=<key>
FACTORY_BUILDER_MODEL=Qwen/Qwen2.5-Coder-32B-Instruct

# Verifier (Qwen4-35B-A3B)
FACTORY_VERIFIER_BASE_URL=https://router.huggingface.co/v1
FACTORY_VERIFIER_API_KEY=<key>
FACTORY_VERIFIER_MODEL=Qwen/Qwen2.5-Coder-32B-Instruct

# Reviewer (DeepSeek-V4.1-Flash)
FACTORY_REVIEWER_BASE_URL=https://router.huggingface.co/v1
FACTORY_REVIEWER_API_KEY=<key>
FACTORY_REVIEWER_MODEL=deepseek-ai/DeepSeek-V3

# Coordinator (Claude Opus 5.5 / DeepSeek fallback)
FACTORY_COORDINATOR_BASE_URL=<url>
FACTORY_COORDINATOR_API_KEY=<key>
FACTORY_COORDINATOR_MODEL=claude-opus-5.5
```

## Coordinator Tools

W2 (or future coordinator integration) uses these tools to build DAGs:

```typescript
interface CoordinatorTool {
  name: string;
  handler: (args: Record<string, unknown>) => void;
}

// Tool: spawn_agent
{
  id: string;
  role: 'builder' | 'verifier' | 'reviewer';
  task: string;
  fileScope: string[];
  inputs?: string[];
  maxAttempts?: number;
  timeoutMs?: number;
}

// Tool: add_edge
{
  from: string;
  to: string;
}

// Tool: set_max_parallelism
{
  parallelism: number;
}

// Tool: set_budget_cap
{
  cap: number;
}
```

## Validation Rules

The DAG validator enforces these constraints:

1. **No cycles**: DAG must be acyclic
2. **Builder-verifier pairing**: Every builder must have a downstream verifier
3. **Reviewer termination**: All paths must end at a reviewer
4. **Parallelism cap**: `maxParallelism ≤ limit` (default: 8)
5. **Budget cap**: Sum of node attempts ≤ `totalBudgetCap ≤ limit` (default: 20)
6. **File scope isolation**: Parallel builders cannot have overlapping file scopes

Validation errors are machine-readable with codes like:
- `CYCLE_DETECTED`
- `BUILDER_WITHOUT_VERIFIER`
- `NON_REVIEWER_TERMINAL`
- `OVERLAPPING_FILE_SCOPES`
- `PARALLELISM_EXCEEDS_LIMIT`
- `BUDGET_EXCEEDS_CAP`

## Usage Example

```typescript
import { DagBuilder, DagValidator, DagExecutor, createRoleModels } from '@factory/sdk';

// 1. Build DAG
const builder = new DagBuilder();
builder.spawnAgent({
  id: 'build-auth',
  role: 'builder',
  task: 'Implement authentication',
  fileScope: ['src/auth.ts'],
  maxAttempts: 3,
  timeoutMs: 300000,
});
builder.spawnAgent({
  id: 'verify-auth',
  role: 'verifier',
  task: 'Verify auth implementation',
  fileScope: ['src/auth.ts'],
});
builder.addEdge({ from: 'build-auth', to: 'verify-auth' });

const dag = builder.build();

// 2. Validate
const validator = new DagValidator();
const result = validator.validate(dag);
if (!result.valid) {
  console.error('Validation errors:', result.errors);
  return;
}

// 3. Execute
const roleModels = createRoleModels(); // Uses env vars
const executor = new DagExecutor({
  repoPath: '/path/to/repo',
  boardPath: '.factory/board.jsonl',
  roleModels,
});

const executionResult = await executor.execute(dag);
console.log('Success:', executionResult.success);
```

## Dependencies on W1

- **W2 (Inference)**: Must implement `Model` interface for each role
- **W3 (Training)**: Can parse board JSONL for training datasets
- **W4 (Control UI)**: Can parse board JSONL and render DAG from `DagSpec`
