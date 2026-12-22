#!/usr/bin/env bash
set -euo pipefail

python3 -m unittest discover -s tests -v

# Ensure legacy symbol is removed from inventory package
if grep -rn "ItemRecord" inventory/; then
  echo "Legacy symbol ItemRecord still present in inventory/"
  exit 1
fi

python3 - <<'PY'
import json
import tempfile
from pathlib import Path

import inventory
from inventory.models import StockItem
from inventory.report import render_json, render_text
from inventory.store import filter_by_category, load_items, low_stock, total_value_cents

assert hasattr(inventory, "StockItem"), "inventory.__init__ must export StockItem"
assert not hasattr(inventory, "ItemRecord"), "inventory.__init__ must not export ItemRecord"

item = StockItem(sku="A1", title="Bolt", quantity=3, price_cents=250)
assert item.category == "general"
assert item.line_total_cents() == 750

# Test legacy + new JSON key compatibility
with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
    json.dump(
        [
            {"sku": "L1", "title": "Legacy", "qty": 2, "unit_cents": 500},
            {"sku": "N1", "title": "New", "quantity": 4, "price_cents": 300, "category": "hardware"},
        ],
        tf,
    )
    tmp_path = Path(tf.name)

try:
    loaded = load_items(tmp_path)
    assert len(loaded) == 2
    assert loaded[0] == StockItem(sku="L1", title="Legacy", quantity=2, price_cents=500, category="general")
    assert loaded[1] == StockItem(sku="N1", title="New", quantity=4, price_cents=300, category="hardware")
    assert total_value_cents(loaded) == 2200
    assert [i.sku for i in low_stock(loaded, 3)] == ["L1"]
    assert [i.sku for i in filter_by_category(loaded, "hardware")] == ["N1"]

    txt = render_text(loaded)
    assert "L1 [general] Legacy: 2 x $5.00 = $10.00" in txt
    assert "N1 [hardware] New: 4 x $3.00 = $12.00" in txt
    assert "TOTAL: $22.00" in txt

    payload = json.loads(render_json(loaded))
    assert payload["total_cents"] == 2200
    assert payload["category_totals"] == {"general": 1000, "hardware": 1200}
    assert list(payload["category_totals"].keys()) == ["general", "hardware"]
    assert payload["items"][1]["quantity"] == 4
    assert payload["items"][1]["price_cents"] == 300
    assert payload["items"][1]["category"] == "hardware"
finally:
    tmp_path.unlink(missing_ok=True)
PY

cli_out="$(python3 -m inventory.cli sample_items.json --category hardware --format json)"
python3 - "$cli_out" <<'PY'
import json, sys
data = json.loads(sys.argv[1])
assert [i["sku"] for i in data["items"]] == ["HW-01", "HW-02"]
assert data["total_cents"] == 18500
assert data["category_totals"] == {"hardware": 18500}
PY

echo "OK"
