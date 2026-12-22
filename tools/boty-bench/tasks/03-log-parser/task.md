# Task: Implement Structured Access Log Parser

Complete `parse_logs.py` so running:

```
python3 parse_logs.py <logfile>
```

parses space-separated key=value log lines (see `access.log`) where valid lines contain `method=...`, `path=...`, `status=<int>`, and `latency_ms=<int>`. Lines missing any of those four fields or with non-integer `status`/`latency_ms` count as malformed.

Print a single JSON object to stdout with exact keys:
- `total_requests` (int): count of valid log lines
- `malformed_lines` (int): count of non-empty malformed lines
- `status_counts` (dict): counts for `"2xx"`, `"3xx"`, `"4xx"`, `"5xx"` (always include all four keys, defaulting to `0`)
- `p95_latency_ms` (int): nearest-rank 95th percentile of `latency_ms` across valid requests (`math.ceil(0.95 * N) - 1` index in sorted latencies, or `0` if `N == 0`)
- `top_error_endpoints` (list of `{"path": str, "errors": int}`): up to top 3 paths by 5xx count, sorted by `(-errors, path)` (only include paths with `errors > 0`)
