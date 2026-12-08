# Factory

A TypeScript coding-agent harness that drives LLMs through OpenAI-compatible chat completions to propose and validate code changes.

## Philosophy

Move agent judgment into types, lint, tests, and CI gates — not prompts. The model proposes code; deterministic checks decide.

## Installation

```bash
npm install
npm run build
```

## Usage

### CLI

Run a task against a repository:

```bash
npx factory run --task path/to/task.md --repo path/to/repo
```

Options:
- `--task <path>`: Path to task markdown file (required)
- `--repo <path>`: Path to target repository (required)
- `--max-attempts <number>`: Maximum retry attempts (default: 3)
- `--log <path>`: Path to run log (default: .factory/runs.jsonl)

View statistics from run log:

```bash
npx factory stats [--log <path>]
```

### SDK

```typescript
import { Runner, createModelFromEnv } from '@factory/sdk';

const model = createModelFromEnv();
const runner = new Runner(model, '.factory/runs.jsonl');

const result = await runner.run({
  taskPath: './tasks/task1.md',
  repoPath: './my-repo',
  maxAttempts: 3,
});

console.log(result.passed ? 'Success!' : 'Failed');
```

### Configuration

#### Environment Variables

- `FACTORY_BASE_URL`: OpenAI-compatible API base URL (default: https://api.openai.com/v1)
- `FACTORY_API_KEY`: API key (required)
- `FACTORY_MODEL`: Model name (default: gpt-4o-mini)

#### Target Repository

Each target repository must have a `factory.json` configuration:

```json
{
  "check": "npm test"
}
```

#### Task Format

Tasks are markdown files specifying a target file and instructions:

```markdown
file: src/calculator.ts

Implement the `add` function to return the sum of two numbers a and b.
```

## Run Log Format

Each run appends one JSON line to the log:

```json
{
  "taskId": "task1-add",
  "model": "gpt-4o-mini",
  "attempts": 2,
  "passed": true,
  "failureTypes": ["test"],
  "durationMs": 1234
}
```

## Testing with Real Endpoints

To test against a real OpenAI-compatible endpoint:

1. Set environment variables:
   ```bash
   export FACTORY_API_KEY=your-api-key
   export FACTORY_MODEL=gpt-4o-mini  # or your preferred model
   ```

2. Run a task:
   ```bash
   npx factory run --task fixtures/target-repo/tasks/task1-add.md --repo fixtures/target-repo
   ```

## Fixture Test Results

The included fixture tests use a fake model to verify the harness behavior:

- **Total tasks**: 10
- **Tasks passed**: 9 (90% pass rate)
- **Budget exhausted**: 1

Attempt breakdown:
- 6 tasks: Pass on first attempt
- 3 tasks: Pass on second attempt (after reading failure feedback)
- 1 task: Exhausts retry budget (never passes)

## Development

```bash
npm install          # Install dependencies
npm run build        # Build all packages
npm run typecheck    # Type check
npm run lint         # Lint code
npm test             # Run tests
```

## Project Structure

```
factory/
├── packages/
│   ├── sdk/         # Core SDK library
│   └── cli/         # CLI wrapper
├── fixtures/        # Test fixtures
│   └── target-repo/ # Example target repository
└── tests/           # Integration tests
```

## License

MIT
