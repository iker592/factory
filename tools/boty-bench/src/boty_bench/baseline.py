"""Clean Python ReAct baseline harness modeled on FreeHand / mini-swe-agent.

Uses the exact same OpenAI-compatible `/chat/completions` endpoint, model,
system prompt style, and single `bash(command, timeout_s?)` tool schema as
`crates/boty-kernel`, with zero external dependencies.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from boty_bench import __version__
from boty_bench.pricing import (
    DEFAULT_API_BASE,
    DEFAULT_MODEL,
    TokenUsage,
    calculate_cost_usd,
)

DEFAULT_MAX_TURNS = 100
DEFAULT_MAX_OUTPUT_BYTES = 16_384
DEFAULT_BASH_TIMEOUT_S = 120
MIN_BASH_TIMEOUT_S = 1
MAX_BASH_TIMEOUT_S = 86_400

BASELINE_SYSTEM_PROMPT = (
    "You are an autonomous coding agent running inside a single ReAct loop.\n\n"
    "Runtime contract:\n"
    "- You have one tool: `bash(command, timeout_s?)`. `timeout_s` defaults to 120 seconds "
    "(range 1..=86400). Commands execute in an isolated process group inside the task workspace. "
    "Oversized tool output is middle-truncated; the full output is saved under "
    "`<session>/log/outputs/` and its path is included in the result.\n"
    "- Inspect the workspace, make the required changes, and verify your work using `bash`.\n"
    "- To finish and return your final response, reply without calling any tool."
)

BASH_TOOL_SCHEMA: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "bash",
        "description": "Execute a bash command in the workspace.",
        "parameters": {
            "type": "object",
            "properties": {
                "command": {
                    "type": "string",
                    "description": "Shell command to execute via bash -c.",
                },
                "timeout_s": {
                    "type": "integer",
                    "minimum": MIN_BASH_TIMEOUT_S,
                    "maximum": MAX_BASH_TIMEOUT_S,
                    "description": "Optional timeout in seconds (default 120, range 1..=86400).",
                },
            },
            "required": ["command"],
        },
    },
}


@dataclass
class BaselineConfig:
    base_url: str = DEFAULT_API_BASE
    model: str = DEFAULT_MODEL
    api_key: str | None = None
    max_turns: int = DEFAULT_MAX_TURNS
    max_cost_usd: float | None = None
    max_output_bytes: int = DEFAULT_MAX_OUTPUT_BYTES
    default_timeout_s: int = DEFAULT_BASH_TIMEOUT_S
    temperature: float | None = None
    max_tokens: int | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> BaselineConfig:
        return cls(
            base_url=str(data.get("base_url") or DEFAULT_API_BASE),
            model=str(data.get("model") or DEFAULT_MODEL),
            api_key=data.get("api_key"),
            max_turns=int(data.get("max_turns", DEFAULT_MAX_TURNS)),
            max_cost_usd=(
                float(data["max_cost_usd"]) if data.get("max_cost_usd") is not None else None
            ),
            max_output_bytes=int(data.get("max_output_bytes", DEFAULT_MAX_OUTPUT_BYTES)),
            default_timeout_s=int(data.get("default_timeout_s", DEFAULT_BASH_TIMEOUT_S)),
            temperature=(
                float(data["temperature"]) if data.get("temperature") is not None else None
            ),
            max_tokens=(int(data["max_tokens"]) if data.get("max_tokens") is not None else None),
        )

    def resolved_api_key(self) -> str | None:
        if self.api_key and self.api_key.strip():
            return self.api_key.strip()
        for env_name in ("HF_TOKEN", "OPENAI_API_KEY"):
            val = os.environ.get(env_name, "").strip()
            if val:
                return val
        return None


@dataclass
class LlmCompletion:
    content: str | None
    tool_calls: list[dict[str, Any]]
    usage: TokenUsage


def clamp_timeout_s(timeout_s: int | None, default_s: int) -> int:
    val = default_s if timeout_s is None else timeout_s
    return max(MIN_BASH_TIMEOUT_S, min(MAX_BASH_TIMEOUT_S, val))


def middle_truncate(text: str, max_bytes: int) -> tuple[str, bool]:
    raw = text.encode("utf-8", errors="replace")
    if len(raw) <= max_bytes:
        return text, False
    half = max(1, max_bytes // 2)
    head = raw[:half].decode("utf-8", errors="ignore")
    tail = raw[-half:].decode("utf-8", errors="ignore")
    omitted = len(raw) - (len(head.encode("utf-8")) + len(tail.encode("utf-8")))
    return f"{head}\n...[{omitted} bytes omitted]...\n{tail}", True


def run_bash_tool(
    *,
    command: str,
    workdir: Path,
    outputs_dir: Path,
    call_id: str,
    timeout_s: int,
    max_output_bytes: int,
) -> str:
    """Execute a bash command in an isolated process group and format the tool result."""
    started = time.monotonic()
    timed_out = False
    exit_code: int | None = None

    proc = subprocess.Popen(
        ["bash", "-c", command],
        cwd=str(workdir),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    try:
        stdout_b, stderr_b = proc.communicate(timeout=timeout_s)
        exit_code = proc.returncode
    except subprocess.TimeoutExpired:
        timed_out = True
        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGKILL)
        stdout_b, stderr_b = proc.communicate()

    duration_ms = int((time.monotonic() - started) * 1000)
    stdout_s = stdout_b.decode("utf-8", errors="replace")
    stderr_s = stderr_b.decode("utf-8", errors="replace")

    combined = stdout_s
    if stderr_s:
        combined = f"{combined}\n[stderr]\n{stderr_s}" if combined else f"[stderr]\n{stderr_s}"

    display, truncated = middle_truncate(combined, max_output_bytes)
    output_path_note = ""
    if truncated:
        safe_id = "".join(ch if ch.isalnum() or ch in ("-", "_") else "_" for ch in call_id)
        out_file = outputs_dir / f"{safe_id}.log"
        out_file.write_text(combined, encoding="utf-8")
        output_path_note = f" full_output={out_file}"

    header = (
        f"[bash exit_code={exit_code} timed_out={str(timed_out).lower()} "
        f"duration_ms={duration_ms}{output_path_note}]"
    )
    return f"{header}\n{display}" if display else header


def _parse_usage(usage_obj: object) -> TokenUsage:
    if not isinstance(usage_obj, dict):
        return TokenUsage()
    prompt_tokens = int(usage_obj.get("prompt_tokens") or usage_obj.get("input_tokens") or 0)
    output_tokens = int(usage_obj.get("completion_tokens") or usage_obj.get("output_tokens") or 0)
    cached_tokens = int(usage_obj.get("cached_tokens") or 0)
    prompt_details = usage_obj.get("prompt_tokens_details")
    if isinstance(prompt_details, dict) and prompt_details.get("cached_tokens") is not None:
        cached_tokens = int(prompt_details["cached_tokens"])
    return TokenUsage(
        input_tokens=prompt_tokens,
        cached_tokens=cached_tokens,
        output_tokens=output_tokens,
    )


def call_chat_completions(
    config: BaselineConfig,
    messages: list[dict[str, Any]],
) -> LlmCompletion:
    """Call OpenAI-compatible `/chat/completions` with streaming SSE (and JSON fallback)."""
    url = f"{config.base_url.rstrip('/')}/chat/completions"
    payload: dict[str, Any] = {
        "model": config.model,
        "messages": messages,
        "tools": [BASH_TOOL_SCHEMA],
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    if config.temperature is not None:
        payload["temperature"] = config.temperature
    if config.max_tokens is not None:
        payload["max_tokens"] = config.max_tokens

    headers = {
        "Content-Type": "application/json",
        "Accept": "text/event-stream, application/json",
    }
    api_key = config.resolved_api_key()
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
        method="POST",
    )

    try:
        with urllib.request.urlopen(req, timeout=300) as resp:
            content_type = (resp.headers.get("Content-Type") or "").lower()
            if "text/event-stream" not in content_type:
                body = json.loads(resp.read().decode("utf-8"))
                return _parse_non_streaming_response(body)
            return _parse_sse_stream(resp)
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {exc.code} from {url}: {err_body}") from exc


def _parse_non_streaming_response(body: dict[str, Any]) -> LlmCompletion:
    choices = body.get("choices") or []
    message = choices[0].get("message", {}) if choices else {}
    content = message.get("content")
    tool_calls = message.get("tool_calls") or []
    usage = _parse_usage(body.get("usage"))
    return LlmCompletion(content=content, tool_calls=tool_calls, usage=usage)


def _parse_sse_stream(resp: Iterable[bytes]) -> LlmCompletion:
    content_parts: list[str] = []
    tool_calls_by_idx: dict[int, dict[str, Any]] = {}
    usage = TokenUsage()

    for raw_line in resp:
        line = raw_line.decode("utf-8", errors="replace").strip()
        if not line or not line.startswith("data:"):
            continue
        data_str = line[5:].strip()
        if data_str == "[DONE]":
            break
        try:
            chunk = json.loads(data_str)
        except json.JSONDecodeError:
            continue

        if chunk.get("usage"):
            usage = _parse_usage(chunk["usage"])

        for choice in chunk.get("choices") or []:
            delta = choice.get("delta") or {}
            delta_content = delta.get("content")
            if isinstance(delta_content, str) and delta_content:
                content_parts.append(delta_content)

            for tc in delta.get("tool_calls") or []:
                idx = int(tc.get("index", 0))
                entry = tool_calls_by_idx.setdefault(
                    idx,
                    {
                        "id": "",
                        "type": "function",
                        "function": {"name": "", "arguments": ""},
                    },
                )
                if tc.get("id"):
                    entry["id"] = str(tc["id"])
                if tc.get("type"):
                    entry["type"] = str(tc["type"])
                fn = tc.get("function") or {}
                if fn.get("name"):
                    entry["function"]["name"] += str(fn["name"])
                if fn.get("arguments"):
                    entry["function"]["arguments"] += str(fn["arguments"])

    tool_calls = [tool_calls_by_idx[i] for i in sorted(tool_calls_by_idx.keys())]
    content = "".join(content_parts) if content_parts else None
    return LlmCompletion(content=content, tool_calls=tool_calls, usage=usage)


def run_baseline_task(
    session_dir: Path,
    workdir: Path,
    config: BaselineConfig,
    task_text: str,
) -> dict[str, Any]:
    """Run the Python ReAct baseline loop and persist session artifacts."""
    started = time.monotonic()
    state_dir = session_dir / ".state"
    log_dir = session_dir / "log"
    outputs_dir = log_dir / "outputs"
    state_dir.mkdir(parents=True, exist_ok=True)
    outputs_dir.mkdir(parents=True, exist_ok=True)

    meta_path = state_dir / "meta.json"
    result_path = log_dir / "result.md"
    transcript_path = session_dir / "transcript.json"

    messages: list[dict[str, Any]] = [
        {"role": "system", "content": BASELINE_SYSTEM_PROMPT},
        {"role": "user", "content": task_text},
    ]

    meta: dict[str, Any] = {
        "session_id": session_dir.name,
        "model": config.model,
        "api_mode": "chat_completions",
        "turns": 0,
        "total_input_tokens": 0,
        "total_cached_tokens": 0,
        "total_output_tokens": 0,
        "total_cost_usd": 0.0,
        "elapsed_s": 0.0,
        "status": "running",
        "stop_reason": None,
    }
    meta_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")

    last_assistant_text = ""

    def finalize(status: str, stop_reason: str) -> dict[str, Any]:
        meta["elapsed_s"] = time.monotonic() - started
        meta["status"] = status
        meta["stop_reason"] = stop_reason
        meta_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")
        transcript_path.write_text(json.dumps(messages, indent=2), encoding="utf-8")
        result_path.write_text(last_assistant_text, encoding="utf-8")
        print(
            json.dumps(
                {
                    "type": "done",
                    "stop_reason": stop_reason,
                    "turns": meta["turns"],
                    "total_cost_usd": meta["total_cost_usd"],
                    "result_path": str(result_path),
                }
            ),
            flush=True,
        )
        return meta

    while True:
        if meta["turns"] >= config.max_turns:
            return finalize("completed", "max_turns")

        if config.max_cost_usd is not None and meta["total_cost_usd"] >= config.max_cost_usd:
            return finalize("completed", "max_cost_usd")

        try:
            completion = call_chat_completions(config, messages)
        except Exception as exc:
            meta["elapsed_s"] = time.monotonic() - started
            meta["status"] = "error"
            meta["stop_reason"] = "error"
            meta_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")
            print(json.dumps({"type": "error", "message": str(exc)}), flush=True)
            raise

        meta["turns"] += 1
        meta["total_input_tokens"] += completion.usage.input_tokens
        meta["total_cached_tokens"] += completion.usage.cached_tokens
        meta["total_output_tokens"] += completion.usage.output_tokens
        meta["total_cost_usd"] += calculate_cost_usd(config.model, completion.usage)

        if completion.content:
            last_assistant_text = completion.content

        assistant_msg: dict[str, Any] = {"role": "assistant"}
        if completion.content is not None:
            assistant_msg["content"] = completion.content
        if completion.tool_calls:
            assistant_msg["tool_calls"] = completion.tool_calls
        messages.append(assistant_msg)

        if not completion.tool_calls:
            return finalize("completed", "end_turn")

        for tc in completion.tool_calls:
            call_id = str(tc.get("id") or f"call_{meta['turns']}")
            fn = tc.get("function") or {}
            tool_name = str(fn.get("name") or "")
            raw_args = str(fn.get("arguments") or "{}")

            if tool_name != "bash":
                tool_result = f"[error] unknown tool: {tool_name}"
            else:
                try:
                    parsed = json.loads(raw_args)
                    command = str(parsed["command"])
                    timeout_s = clamp_timeout_s(
                        int(parsed["timeout_s"]) if parsed.get("timeout_s") is not None else None,
                        config.default_timeout_s,
                    )
                    tool_result = run_bash_tool(
                        command=command,
                        workdir=workdir,
                        outputs_dir=outputs_dir,
                        call_id=call_id,
                        timeout_s=timeout_s,
                        max_output_bytes=config.max_output_bytes,
                    )
                except Exception as exc:
                    tool_result = f"[error] invalid bash arguments: {exc}"

            messages.append(
                {
                    "role": "tool",
                    "tool_call_id": call_id,
                    "name": tool_name or "bash",
                    "content": tool_result,
                }
            )

        transcript_path.write_text(json.dumps(messages, indent=2), encoding="utf-8")
        meta_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")


def _load_config(raw: str) -> BaselineConfig:
    trimmed = raw.strip()
    if trimmed.startswith("{"):
        return BaselineConfig.from_dict(json.loads(trimmed))
    return BaselineConfig.from_dict(json.loads(Path(trimmed).read_text(encoding="utf-8")))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="boty-baseline",
        description="Python ReAct baseline harness for BOTY-2 head-to-head benchmarks",
    )
    parser.add_argument("--version", action="version", version=f"boty-baseline {__version__}")
    sub = parser.add_subparsers(dest="command")

    run_p = sub.add_parser("run", help="Run a single-shot headless ReAct session")
    run_p.add_argument("--session", required=True, type=Path)
    run_p.add_argument("--workdir", required=True, type=Path)
    run_p.add_argument("--config", required=True, type=str)
    run_p.add_argument("--task", required=True, type=Path)

    args = parser.parse_args(argv)
    if args.command != "run":
        parser.print_help()
        return 2

    cfg = _load_config(args.config)
    task_text = args.task.read_text(encoding="utf-8")
    try:
        run_baseline_task(args.session, args.workdir, cfg, task_text)
    except Exception as exc:
        print(f"boty-baseline error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
