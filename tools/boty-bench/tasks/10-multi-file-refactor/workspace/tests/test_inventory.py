"""Unit tests for the inventory package."""

from __future__ import annotations

import json
import unittest
from pathlib import Path

from inventory.models import ItemRecord
from inventory.report import render_json, render_text
from inventory.store import load_items, low_stock, total_value_cents

SAMPLE_FILE = Path(__file__).resolve().parent.parent / "sample_items.json"


class InventoryTests(unittest.TestCase):
    def test_load_and_totals(self) -> None:
        items = load_items(SAMPLE_FILE)
        self.assertEqual(len(items), 4)
        self.assertEqual(total_value_cents(items), 26500)

    def test_low_stock(self) -> None:
        items = load_items(SAMPLE_FILE)
        low = low_stock(items, 4)
        self.assertEqual([i.sku for i in low], ["HW-01", "HW-02"])

    def test_render_text_and_json(self) -> None:
        items = [ItemRecord(sku="X1", title="Widget", qty=2, unit_cents=150)]
        self.assertIn("TOTAL: $3.00", render_text(items))
        data = json.loads(render_json(items))
        self.assertEqual(data["total_cents"], 300)


if __name__ == "__main__":
    unittest.main()
