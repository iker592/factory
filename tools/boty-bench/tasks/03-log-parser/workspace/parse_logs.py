#!/usr/bin/env python3
"""Access log parser (stub)."""

from __future__ import annotations

import json
import sys


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: parse_logs.py <logfile>", file=sys.stderr)
        return 2
    # TODO: implement structured log parsing
    print(json.dumps({}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
