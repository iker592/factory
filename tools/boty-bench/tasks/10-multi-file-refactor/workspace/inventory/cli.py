"""CLI entrypoint for inventory reports."""

from __future__ import annotations

import argparse
from pathlib import Path

from inventory.report import render_json, render_text
from inventory.store import load_items, low_stock


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="inventory")
    parser.add_argument("input_file", type=Path)
    parser.add_argument("--low-stock", type=int, default=None)
    parser.add_argument("--format", choices=("text", "json"), default="text")
    args = parser.parse_args(argv)

    items = load_items(args.input_file)
    if args.low_stock is not None:
        items = low_stock(items, args.low_stock)

    if args.format == "json":
        print(render_json(items))
    else:
        print(render_text(items))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
