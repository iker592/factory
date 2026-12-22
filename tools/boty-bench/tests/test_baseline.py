"""Unit and integration tests for the Python ReAct baseline harness."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import Any

from boty_bench.mock_server import MockOpenAIServer, MockTurnResponse


def test_baseline_subprocess_solves_task_via_sse(tmp_path: Path) -> None:
    workdir = tmp_path / "work"
    workdir.mkdir()
    session = tmp_path / "session"
    task_file = tmp_path / "task.md"
    task_file.write_text("Create hello.txt containing 'world'.", encoding="utf-8")

    def responder(body: dict[str, Any], call_index: int) -> MockTurnResponse:
        assert body["model"] == "Qwen/Qwen4-35B-A3B:primeintellect"
        assert body["tools"][0]["function"]["name"] == "bash"
        has_tool = any(m.get("role") == "tool" for m in body["messages"])
        if not has_tool:
            return MockTurnResponse(
                tool_calls=[
                    {
                        "id": f"call_{call_index}",
                        "type": "function",
                        "function": {
                            "name": "bash",
                            "arguments": json.dumps({"command": "printf 'world' > hello.txt"}),
                        },
                    }
                ],
                prompt_tokens=1_000,
                cached_tokens=200,
                completion_tokens=100,
            )
        return MockTurnResponse(
            content="Created hello.txt.",
            prompt_tokens=1_200,
            cached_tokens=800,
            completion_tokens=50,
        )

    with MockOpenAIServer(responder=responder) as srv:
        cfg_path = tmp_path / "cfg.json"
        cfg_path.write_text(
            json.dumps(
                {
                    "base_url": srv.base_url,
                    "model": "Qwen/Qwen4-35B-A3B:primeintellect",
                    "api_key": "test-key",
                    "max_turns": 5,
                }
            ),
            encoding="utf-8",
        )
        proc = subprocess.run(
            [
                sys.executable,
                "-m",
                "boty_bench.baseline",
                "run",
                "--session",
                str(session),
                "--workdir",
                str(workdir),
                "--config",
                str(cfg_path),
                "--task",
                str(task_file),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        assert proc.returncode == 0, proc.stderr
        assert len(srv.requests) == 2

    assert (workdir / "hello.txt").read_text(encoding="utf-8") == "world"
    meta = json.loads((session / ".state" / "meta.json").read_text(encoding="utf-8"))
    assert meta["turns"] == 2
    assert meta["total_input_tokens"] == 2_200
    assert meta["total_cached_tokens"] == 1_000
    assert meta["total_output_tokens"] == 150
    assert meta["total_cost_usd"] > 0.0
    assert meta["stop_reason"] == "end_turn"
    assert (session / "log" / "result.md").read_text(encoding="utf-8") == "Created hello.txt."
