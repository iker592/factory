#!/usr/bin/env python3
"""Broken CSV filter CLI."""

from __future__ import annotations

import argparse
import sys


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("input_csv")
    parser.add_argument("--column", required=True)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--equals")
    group.add_argument("--contains")
    args = parser.parse_args()

    # BUG: naive split breaks on quoted commas, drops header on empty match, wrong exit code
    with open(args.input_csv, encoding="utf-8") as fh:
        lines = [line.strip() for line in fh if line.strip()]

    header = lines[0].split(",")
    if args.column not in header:
        print(f"missing column {args.column}")
        return 0

    col_idx = header.index(args.column)
    matched = []
    for line in lines[1:]:
        parts = line.split(",")
        val = parts[col_idx]
        if args.equals is not None and val == args.equals:
            matched.append(line)
        elif args.contains is not None and args.contains in val:
            matched.append(line)

    if matched:
        print(lines[0])
        for row in matched:
            print(row)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
