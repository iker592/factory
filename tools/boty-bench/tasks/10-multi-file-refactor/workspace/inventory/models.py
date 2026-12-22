"""Data models for inventory items."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class ItemRecord:
    sku: str
    title: str
    qty: int
    unit_cents: int

    def line_total_cents(self) -> int:
        return self.qty * self.unit_cents
