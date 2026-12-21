# Factory Training Pipeline

Training workstream (W3) for the factory: trace->dataset pipeline, check-based rewards, and SFT+GRPO via TRL on HF Jobs.

## Components

1. **Trace -> Dataset Pipeline**: Reads factory run logs/transcripts, filters golden runs (all checks passed + reviewer approved), and builds:
   - SFT dataset: golden trajectories
   - GRPO prompts: task + repo snapshot reference

2. **Rewards from Checks**: Deterministic reward function that runs repo checks (typecheck, lint, tests) on a model's proposed patch in a sandbox.

3. **Training**: SFT warm start then GRPO with LoRA via TRL:
   - Target models: Qwen/Qwen2.5-Coder-7B-Instruct (proof), Qwen/Qwen4-35B-A3B (later)
   - HF Jobs launcher with flavor presets and cost estimation

4. **Eval**: Factory eval set (fixture tasks) with candidate vs current checkpoint, pass rate comparison, promotion gate.

## Installation

```bash
pip install -e .                    # Core only
pip install -e ".[train]"           # With training deps (GPU)
pip install -e ".[dev]"             # With dev tools
```

## Usage

### Dataset Building

```bash
# Build dataset from factory run logs
factory-train build-dataset \
  --runs-log /path/to/.factory/runs.jsonl \
  --transcripts-dir /path/to/.factory/transcripts \
  --output-dir ./datasets/factory-v1
```

### Training on HF Jobs

```bash
# Dry run (prints cost estimate, no launch)
factory-train launch \
  --model Qwen/Qwen2.5-Coder-7B-Instruct \
  --dataset iker592/factory-sft-v1 \
  --flavor a10g-small

# Launch with confirmation
factory-train launch \
  --model Qwen/Qwen2.5-Coder-7B-Instruct \
  --dataset iker592/factory-sft-v1 \
  --flavor a10g-small \
  --confirm
```

### Evaluation

```bash
# Eval checkpoint against fixtures
factory-train eval \
  --checkpoint ./checkpoints/step-1000 \
  --fixtures ../fixtures \
  --baseline current
```

## Development

```bash
# Type check
mypy src/training tests

# Lint
ruff check .

# Format
ruff format .

# Test (CPU-only, no GPU/network/spend)
pytest -v
```

## Rules

- **NO GPU or paid jobs in CI**: Tests use tiny models or mocks, no network, no spend
- **NO secrets in code**: HF_TOKEN via environment only
- **Cost approval required**: Never launch paid HF Jobs without iker's approval
- **Opus exclusion**: Dataset build FAILS if any example contains Opus/coordinator traces (provenance check)
