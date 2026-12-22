#!/usr/bin/env python3
"""Deterministic >200 KB audit log generator with a rolling-hash needle in the middle."""

from __future__ import annotations

import hashlib

TOTAL_LINES = 2600
NEEDLE_INDEX = 1317
LEVELS = ("INFO", "DEBUG", "INFO", "WARN", "INFO")
SERVICES = ("ingestor", "router", "scheduler", "storage", "metrics")


def main() -> None:
    chain = b"boty-bench-09-audit-genesis"
    for i in range(TOTAL_LINES):
        chain = hashlib.sha256(chain + f":{i}".encode()).digest()
        hex_digest = chain.hex()
        level = LEVELS[i % len(LEVELS)]
        svc = SERVICES[i % len(SERVICES)]
        minute = (i // 60) % 60
        second = i % 60
        if i == NEEDLE_INDEX:
            print(
                f"2026-12-22T01:{minute:02d}:{second:02d}Z [AUDIT] service=verifier "
                f"seq={i:04d} CHECKSUM_NEEDLE=chk_{hex_digest[:20]} status=verified"
            )
        else:
            print(
                f"2026-12-22T01:{minute:02d}:{second:02d}Z [{level:<5}] service={svc:<9} "
                f"seq={i:04d} req={hex_digest[:12]} latency_ms={(i * 17) % 250:03d} "
                f"bytes={(i * 53) % 4096:04d}"
            )


if __name__ == "__main__":
    main()
