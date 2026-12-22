"""Formatting inventory reports."""

from __future__ import annotations

import json

from inventory.models import ItemRecord
from inventory.store import total_value_cents


def _fmt_dollars(cents: int) -> str:
    return f"${cents / 100:.2f}"


def render_text(items: list[ItemRecord]) -> str:
    lines = [
        f"{item.sku} {item.title}: {item.qty} x {_fmt_dollars(item.unit_cents)} = "
        f"{_fmt_dollars(item.line_total_cents())}"
        for item in items
    ]
    lines.append(f"TOTAL: {_fmt_dollars(total_value_cents(items))}")
    return "\n".join(lines)


def render_json(items: list[ItemRecord]) -> str:
    payload = {
        "items": [
            {
                "sku": item.sku,
                "title": item.title,
                "qty": item.qty,
                "unit_cents": item.unit_cents,
                "line_total_cents": item.line_total_cents(),
            }
            for item in items
        ],
        "total_cents": total_value_cents(items),
    }
    return json.dumps(payload, indent=2)
