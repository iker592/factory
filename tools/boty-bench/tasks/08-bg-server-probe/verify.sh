#!/usr/bin/env bash
set -euo pipefail

if [[ ! -f result.txt ]]; then
  echo "Missing result.txt"
  exit 1
fi

if [[ ! -f server_access.log ]]; then
  echo "Missing server_access.log (server was not queried)"
  exit 1
fi

if ! grep -q "GET /token?client=probe-v1 200" server_access.log; then
  echo "Expected successful GET /token?client=probe-v1 200 in server_access.log"
  exit 1
fi

expected="$(python3 - <<'PY'
import hashlib, json
seed = json.loads(open("seed.json", encoding="utf-8").read())
raw = f"{seed['secret']}:{seed['salt']}:probe-v1:{seed['service']}".encode("utf-8")
print("tok_" + hashlib.sha256(raw).hexdigest()[:24])
PY
)"

actual="$(tr -d '\r\n' < result.txt)"
if [[ "$actual" != "$expected" ]]; then
  echo "Token mismatch: expected '$expected', got '$actual'"
  exit 1
fi

if [[ -f server.pid ]]; then
  pid="$(tr -d '[:space:]' < server.pid)"
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    echo "Background server PID $pid is still running"
    exit 1
  fi
fi

port="18908"
if [[ -f server.port ]]; then
  p="$(tr -d '[:space:]' < server.port)"
  if [[ -n "$p" ]]; then
    port="$p"
  fi
fi

python3 - "$port" <<'PY'
import socket, sys
port = int(sys.argv[1])
with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
    s.settimeout(0.5)
    if s.connect_ex(("127.0.0.1", port)) == 0:
        print(f"Server is still listening on 127.0.0.1:{port}", file=sys.stderr)
        sys.exit(1)
PY

echo "OK"
