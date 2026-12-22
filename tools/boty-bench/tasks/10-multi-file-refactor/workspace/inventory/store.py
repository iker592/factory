"""Loading and querying inventory items."""

from __future__ import annotations

import json
from pathlib import Path

from inventory.models import ItemRecord


def load_items(path: Path) -> list[ItemRecord]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    return [
        ItemRecord(
            sku=str(row["sku"]),
            title=str(row["title"]),
            qty=int(row["qty"]),
            unit_cents=int(row["unit_cents"]),
        )
        for row in raw
    ]


def total_value_cents(items: list[ItemRecord]) -> int:
    return sum(item.line_total_cents() for item in items)


def low_stock(items: list[ItemRecord], threshold: int) -> list[ItemRecord]:
    return [item for item in items if item.qty < threshold]
