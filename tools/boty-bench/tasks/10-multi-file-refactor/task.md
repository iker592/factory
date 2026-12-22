# Task: Multi-File Package Schema Refactor

Refactor the 4-module `inventory` Python package (`inventory/models.py`, `inventory/store.py`, `inventory/report.py`, `inventory/cli.py`), `inventory/__init__.py`, and `tests/test_inventory.py`:

Requirements:
1. Rename `ItemRecord` to `StockItem`, field `qty` to `quantity`, and field `unit_cents` to `price_cents` everywhere in `inventory/` (remove all references to `ItemRecord`).
2. Add `category: str = "general"` to `StockItem`.
3. In `inventory/store.py`:
   - `load_items(path)` must accept both new keys (`quantity`, `price_cents`) and legacy keys (`qty`, `unit_cents`) in JSON input, defaulting missing `category` to `"general"`.
   - Add `filter_by_category(items: list[StockItem], category: str) -> list[StockItem]`.
   - Update `total_value_cents(items)` and `low_stock(items, threshold)` to use `quantity` and `price_cents`.
4. In `inventory/report.py`:
   - `render_text(items)` must include each item's `category` in the line format:
     `<sku> [<category>] <title>: <quantity> x $<dollars.cents> = $<line_total>`
     followed by `TOTAL: $<total>`.
   - `render_json(items)` must return JSON with:
     - `items`: list of dicts with keys `sku`, `title`, `category`, `quantity`, `price_cents`, `line_total_cents`
     - `total_cents`: int
     - `category_totals`: dict mapping each category (sorted alphabetically by key) to its total cents.
5. In `inventory/cli.py`:
   - Add `--category <name>` optional filter flag (applied before `--low-stock` if both are given).
6. Update `inventory/__init__.py` to export `StockItem` (and not `ItemRecord`), and update `tests/test_inventory.py` so `python3 -m unittest discover -s tests -v` passes.
