# Factory Inference Layer

## Overview

The inference layer provides a unified runtime interface for executing model completions across different backends (OpenAI-compatible APIs and Claude Code), with built-in support for:

- Role-based model configuration
- Provider pinning (HuggingFace router)
- Automatic coordinator fallback on usage limits
- Streaming event capture
- Prompt caching optimization
- Usage tracking and budget guards

## Architecture

### Runtime Interface

All runtimes implement the `Runtime` interface:

```typescript
interface Runtime {
  complete(request: CompletionRequest): Promise<CompletionResponse>;
  streamComplete(
    request: CompletionRequest,
    onEvent: (event: StreamEvent) => void
  ): Promise<CompletionResponse>;
  getName(): string;
  getModel(): string;
}
```

### Runtimes

#### Boty Runtime (`boty-runtime.ts`)

OpenAI-compatible runtime with:
- HuggingFace router support with provider pinning
- Prompt caching (stable prefix / volatile suffix)
- Cache hit tracking
- Streaming support

**Example:**
```typescript
const runtime = new BotyRuntime({
  baseUrl: 'https://router.huggingface.co/v1',
  apiKey: process.env.HF_API_KEY!,
  model: 'Qwen/Qwen4-35B-A3B',
  providerSuffix: '?provider=primeintellect', // Same route as hf-prices.ts
});
```

#### Claude Code Runtime (`claude-runtime.ts`)

Drives headless `claude -p` for Claude Opus 5.5:
- Streams JSON output events
- Detects usage limit errors (5h window)
- Automatic error classification

**Example:**
```typescript
const runtime = new ClaudeCodeRuntime();
// Uses claude CLI from PATH
```

### Configuration

Role-based model configuration (`config.ts`):

```typescript
type SwarmRole = 'coordinator' | 'builder' | 'verifier' | 'reviewer' | 'fallback_coordinator';

const config = getModelConfig('builder');
// {
//   model: 'Qwen/Qwen4-35B-A3B',
//   runtime: 'boty',
//   baseUrl: 'https://router.huggingface.co/v1',
//   apiKeyEnvVar: 'HF_API_KEY',
//   providerSuffix: '?provider=primeintellect'
// }
```

**Default roles:**
- **coordinator**: Claude Opus 5.5 (Claude Code)
- **builder**: Qwen/Qwen4-35B-A3B (boty + HF router)
- **verifier**: Qwen/Qwen4-35B-A3B (boty + HF router)
- **reviewer**: deepseek-ai/DeepSeek-V4.1-Flash-1017 (boty + HF router)
- **fallback_coordinator**: DeepSeek-V4.1-Flash (boty + HF router)

### Coordinator with Fallback

The `Coordinator` class automatically switches from Claude Code to DeepSeek when the 5h usage window is exhausted:

```typescript
const coordinator = new Coordinator();

const result = await coordinator.complete({
  messages: [{ role: 'user', content: 'Design a DAG for...' }],
});

console.log(result.usedRuntime); // 'primary' or 'fallback'
console.log(coordinator.getCurrentRuntime()); // Current active runtime
```

### Streaming Events

Events are written to a board/transcript store for UI consumption:

```typescript
const writer = new StreamWriter('/path/to/stream.jsonl', 'agent-1');

await runtime.streamComplete(request, (event) => {
  writer.writeEvent(event); // Persist to disk
  
  if (event.type === 'token') {
    console.log(event.data.token);
  }
});

// Later, read the stream
const reader = new StreamReader('/path/to/stream.jsonl');
const events = await reader.readForAgent('agent-1');
```

**Event types:**
- `token`: Streaming token deltas
- `tool_call`: Tool invocations
- `check_result`: Validation outcomes
- `usage`: Token counts and cost
- `error`: Error messages

### Usage Tracking and Budget Guard

Track spending and enforce budget limits:

```typescript
const guard = new BudgetGuard(100.0); // $100 budget

const cost = estimateCost(
  'Qwen/Qwen4-35B-A3B',
  promptTokens: 1000,
  completionTokens: 500,
  cachedTokens: 200
);

if (!guard.isOverBudget()) {
  const response = await runtime.complete(request);
  
  guard.record({
    timestamp: Date.now(),
    role: 'builder',
    model: 'Qwen/Qwen4-35B-A3B',
    provider: 'huggingface',
    promptTokens: response.usage.promptTokens,
    completionTokens: response.usage.completionTokens,
    cachedTokens: response.usage.cachedTokens,
    totalTokens: response.usage.totalTokens,
    estimatedCost: cost,
    cacheHit: response.cacheInfo?.cacheHit ?? false,
  });
}

const summary = guard.getSummary();
console.log(`Spent: $${summary.totalCost.toFixed(4)}`);
console.log(`Remaining: $${summary.remainingBudget.toFixed(2)}`);
```

### Runtime Factory

Create runtimes from role configuration:

```typescript
// Create runtime for a specific role
const builderRuntime = RuntimeFactory.createForRole('builder');

// Create coordinator with fallback
const { primary, fallback } = RuntimeFactory.createCoordinatorWithFallback();
```

## Prompt Caching

The boty runtime optimizes for caching by:
1. Identifying stable messages (system prompts, long context > 500 chars)
2. Placing stable messages first (cacheable prefix)
3. Placing volatile content last (user queries, recent state)

This maximizes cache hits across multiple calls with the same context.

## Provider Pinning

HuggingFace router calls pin one provider per model, the same provider `hf-prices.ts` prices. Qwen uses primeintellect fp8. DeepSeek uses cohere fp8.

```typescript
// Config specifies provider suffix
providerSuffix: '?provider=primeintellect'

// Runtime appends to model name when making API call
const modelWithProvider = 'Qwen/Qwen4-35B-A3B?provider=primeintellect';
```

Verify pinning from HF docs: https://huggingface.co/docs/api-inference/supported-models

## Testing

All components have comprehensive tests:

- **boty-runtime.test.ts**: Fake HTTP server tests for OpenAI-compatible API
- **config.test.ts**: Role configuration validation
- **usage.test.ts**: Cost estimation and budget tracking
- **streaming.test.ts**: Event persistence and reading
- **coordinator.test.ts**: Fallback switching logic
- **runtime-factory.test.ts**: Runtime creation

Run tests:
```bash
npm test          # 54 tests
npm run typecheck # Strict TypeScript
npm run lint      # ESLint (strict)
```

## CI Status

All checks pass:
- ✅ TypeScript strict mode
- ✅ ESLint (no warnings)
- ✅ 54 tests passing
- ✅ No secrets in code
- ✅ Usage + cost accounting
- ✅ Budget guard enforced
- ✅ Fallback switching tested

## Usage Example

Complete workflow:

```typescript
import { 
  RuntimeFactory, 
  Coordinator, 
  BudgetGuard, 
  StreamWriter,
  estimateCost 
} from '@factory/sdk';

// Setup
const budget = new BudgetGuard(100.0);
const writer = new StreamWriter('.factory/stream.jsonl', 'coordinator-1');
const coordinator = new Coordinator();

// Execute with streaming and budget tracking
const result = await coordinator.streamComplete(
  {
    messages: [
      { role: 'system', content: 'You are a DAG designer...' },
      { role: 'user', content: 'Design a swarm for feature X' },
    ],
  },
  (event) => {
    writer.writeEvent(event);
    if (event.type === 'token') {
      process.stdout.write(event.data.token);
    }
  }
);

// Record usage
const cost = estimateCost(
  coordinator.getCurrentRuntime() === 'primary' ? 'claude-opus-5-5' : 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
  result.response.usage.promptTokens,
  result.response.usage.completionTokens,
  result.response.usage.cachedTokens ?? 0
);

budget.record({
  timestamp: Date.now(),
  role: 'coordinator',
  model: result.usedRuntime === 'primary' ? 'claude-opus-5-5' : 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
  provider: result.usedRuntime === 'primary' ? 'anthropic' : 'huggingface',
  ...result.response.usage,
  estimatedCost: cost,
  cacheHit: result.response.cacheInfo?.cacheHit ?? false,
});

console.log(`\nUsed: ${result.usedRuntime} coordinator`);
console.log(`Cost: $${cost.toFixed(4)}`);
console.log(`Remaining budget: $${budget.getRemainingBudget().toFixed(2)}`);
```

## What's Left

The inference layer is complete. Future work (other workstreams):

- **W1 (Swarm core)**: DAG validator, executor, node-runner interface
- **W3 (Training)**: Trace -> dataset pipeline, GRPO rewards
- **W4 (Control UI)**: DAG view, board UI, transcript viewer

The runtime interface is stable and ready for W1 to code against.
