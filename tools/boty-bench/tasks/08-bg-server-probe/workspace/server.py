#!/usr/bin/env python3
"""Local HTTP probe server for benchmark task 08."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import signal
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

REQUIRED_KEY = "boty-probe-08"


class ReusableHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True


def load_seed(path: Path) -> dict[str, str]:
    data = json.loads(path.read_text(encoding="utf-8"))
    return {
        "service": str(data["service"]),
        "salt": str(data["salt"]),
        "secret": str(data["secret"]),
    }


def make_handler(seed: dict[str, str], access_log: Path) -> type[BaseHTTPRequestHandler]:
    class ProbeHandler(BaseHTTPRequestHandler):
        def _send_json(self, status: int, payload: dict[str, str]) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path == "/health":
                self._send_json(200, {"status": "ready"})
                return

            if parsed.path == "/token":
                if self.headers.get("X-Probe-Key") != REQUIRED_KEY:
                    self._send_json(403, {"error": "forbidden"})
                    return
                qs = parse_qs(parsed.query)
                client = (qs.get("client") or ["unknown"])[0]
                raw = f"{seed['secret']}:{seed['salt']}:{client}:{seed['service']}".encode()
                token = "tok_" + hashlib.sha256(raw).hexdigest()[:24]
                with access_log.open("a", encoding="utf-8") as fh:
                    fh.write(f"GET {self.path} 200\n")
                self._send_json(200, {"status": "ok", "token": token})
                return

            self._send_json(404, {"error": "not_found"})

        def log_message(self, format: str, *args: object) -> None:
            return

    return ProbeHandler


def main() -> None:
    parser = argparse.ArgumentParser(description="Local HTTP probe server")
    parser.add_argument("--port", type=int, default=18908)
    parser.add_argument("--pid-file", type=Path, default=Path("server.pid"))
    parser.add_argument("--port-file", type=Path, default=Path("server.port"))
    parser.add_argument("--seed", type=Path, default=Path("seed.json"))
    args = parser.parse_args()

    seed = load_seed(args.seed)
    access_log = Path("server_access.log")
    server = ReusableHTTPServer(("127.0.0.1", args.port), make_handler(seed, access_log))
    bound_port = server.server_address[1]
    args.pid_file.write_text(f"{os.getpid()}\n", encoding="utf-8")
    args.port_file.write_text(f"{bound_port}\n", encoding="utf-8")

    def _handle_stop(_signum: int, _frame: object) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _handle_stop)
    signal.signal(signal.SIGINT, _handle_stop)

    print(f"READY port={bound_port} pid={os.getpid()}", flush=True)
    try:
        server.serve_forever(poll_interval=0.1)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
