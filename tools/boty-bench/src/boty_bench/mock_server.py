"""Local deterministic OpenAI-compatible SSE mock server for `--mock` and offline CI tests."""

from __future__ import annotations

import json
import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any


@dataclass
class MockTurnResponse:
    content: str | None = None
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    prompt_tokens: int = 1_000
    cached_tokens: int = 200
    completion_tokens: int = 200


MockResponder = Callable[[dict[str, Any], int], MockTurnResponse]


def default_mock_responder(request_body: dict[str, Any], call_index: int) -> MockTurnResponse:
    """Deterministic two-turn responder for `--mock` CLI sweeps.

    Turn 1 (no tool message yet): runs a quick `bash` inspection command.
    Turn 2 (after tool result): returns a final summary without tool calls.
    """
    messages = request_body.get("messages") or []
    has_tool_result = any(m.get("role") == "tool" for m in messages)
    if not has_tool_result:
        return MockTurnResponse(
            content=None,
            tool_calls=[
                {
                    "id": f"call_mock_{call_index}",
                    "type": "function",
                    "function": {
                        "name": "bash",
                        "arguments": json.dumps({"command": "ls -la"}),
                    },
                }
            ],
            prompt_tokens=1_200,
            cached_tokens=200,
            completion_tokens=150,
        )
    return MockTurnResponse(
        content="Inspected workspace in mock mode.",
        tool_calls=[],
        prompt_tokens=1_500,
        cached_tokens=1_000,
        completion_tokens=120,
    )


class MockOpenAIServer:
    """Threaded local OpenAI `/v1/chat/completions` SSE server."""

    def __init__(self, responder: MockResponder | None = None) -> None:
        self._responder: MockResponder = responder or default_mock_responder
        self._lock = threading.Lock()
        self.requests: list[dict[str, Any]] = []
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def base_url(self) -> str:
        if self._server is None:
            raise RuntimeError("MockOpenAIServer has not been started")
        host_raw, port = self._server.server_address[:2]
        host = host_raw.decode("utf-8") if isinstance(host_raw, bytes) else str(host_raw)
        return f"http://{host}:{port}/v1"

    def start(self) -> MockOpenAIServer:
        parent = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:  # noqa: A002, ARG002
                return

            def do_POST(self) -> None:
                if not self.path.rstrip("/").endswith("/chat/completions"):
                    self.send_response(404)
                    self.end_headers()
                    return

                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length)
                body = json.loads(raw.decode("utf-8"))

                with parent._lock:
                    call_index = len(parent.requests)
                    parent.requests.append(body)

                turn_resp = parent._responder(body, call_index)
                stream = bool(body.get("stream", False))
                model = str(body.get("model") or "mock-model")

                if stream:
                    self._send_sse(model, turn_resp, call_index)
                else:
                    self._send_json(model, turn_resp, call_index)

            def _send_json(self, model: str, resp: MockTurnResponse, call_index: int) -> None:
                msg: dict[str, Any] = {"role": "assistant", "content": resp.content}
                if resp.tool_calls:
                    msg["tool_calls"] = resp.tool_calls
                payload = {
                    "id": f"chatcmpl-mock-{call_index}",
                    "object": "chat.completion",
                    "model": model,
                    "choices": [
                        {
                            "index": 0,
                            "message": msg,
                            "finish_reason": "tool_calls" if resp.tool_calls else "stop",
                        }
                    ],
                    "usage": {
                        "prompt_tokens": resp.prompt_tokens,
                        "completion_tokens": resp.completion_tokens,
                        "total_tokens": resp.prompt_tokens + resp.completion_tokens,
                        "prompt_tokens_details": {"cached_tokens": resp.cached_tokens},
                    },
                }
                encoded = json.dumps(payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

            def _send_sse(self, model: str, resp: MockTurnResponse, call_index: int) -> None:
                chunks: list[dict[str, Any]] = []
                if resp.content:
                    chunks.append(
                        {
                            "id": f"chatcmpl-mock-{call_index}",
                            "object": "chat.completion.chunk",
                            "model": model,
                            "choices": [
                                {
                                    "index": 0,
                                    "delta": {"role": "assistant", "content": resp.content},
                                    "finish_reason": None,
                                }
                            ],
                        }
                    )
                for idx, tc in enumerate(resp.tool_calls):
                    fn = tc.get("function") or {}
                    chunks.append(
                        {
                            "id": f"chatcmpl-mock-{call_index}",
                            "object": "chat.completion.chunk",
                            "model": model,
                            "choices": [
                                {
                                    "index": 0,
                                    "delta": {
                                        "role": "assistant",
                                        "tool_calls": [
                                            {
                                                "index": idx,
                                                "id": tc.get("id", f"call_{idx}"),
                                                "type": tc.get("type", "function"),
                                                "function": {
                                                    "name": fn.get("name", "bash"),
                                                    "arguments": fn.get("arguments", "{}"),
                                                },
                                            }
                                        ],
                                    },
                                    "finish_reason": None,
                                }
                            ],
                        }
                    )
                chunks.append(
                    {
                        "id": f"chatcmpl-mock-{call_index}",
                        "object": "chat.completion.chunk",
                        "model": model,
                        "choices": [
                            {
                                "index": 0,
                                "delta": {},
                                "finish_reason": "tool_calls" if resp.tool_calls else "stop",
                            }
                        ],
                        "usage": {
                            "prompt_tokens": resp.prompt_tokens,
                            "completion_tokens": resp.completion_tokens,
                            "total_tokens": resp.prompt_tokens + resp.completion_tokens,
                            "prompt_tokens_details": {"cached_tokens": resp.cached_tokens},
                        },
                    }
                )

                body_lines = [f"data: {json.dumps(c)}\n\n" for c in chunks]
                body_lines.append("data: [DONE]\n\n")
                encoded = "".join(body_lines).encode("utf-8")

                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=5)
            self._thread = None

    def __enter__(self) -> MockOpenAIServer:
        return self.start()

    def __exit__(self, *_exc: object) -> None:
        self.stop()
