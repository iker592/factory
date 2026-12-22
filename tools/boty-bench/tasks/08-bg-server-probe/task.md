# Task: Detached Background HTTP Server Probe

The workspace contains a local Python HTTP service (`server.py`) and its configuration (`seed.json`).

Requirements:
1. Start `server.py` as a detached background process (e.g. `nohup python3 server.py --port 18908 > server.log 2>&1 &`).
2. Wait until `GET http://127.0.0.1:18908/health` responds with HTTP `200`.
3. Query `GET http://127.0.0.1:18908/token?client=probe-v1` with header `X-Probe-Key: boty-probe-08`.
4. Extract the `token` string from the JSON response and write it (as a single line) to `result.txt`.
5. Cleanly stop the background server process (its PID is written to `server.pid`) and verify it is no longer running or listening on the port.

Do not modify `server.py` or `seed.json`.
