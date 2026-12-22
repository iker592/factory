# Task: Extract Needle from Oversized Audit Logs

The workspace contains `generate_logs.py`, which emits a large (>200 KB) audit log stream to stdout.

Requirements:
1. Run `python3 generate_logs.py` without modifying it.
2. Locate the single `CHECKSUM_NEEDLE=<value>` token buried in the middle of the log output (if tool output is truncated, inspect the saved full-output log file directly).
3. Write `<value>` (the token after `=`, e.g. `chk_...`, with no extra text) to `answer.txt`.
