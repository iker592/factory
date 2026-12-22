# Task: Fix JSON Config Deep Merge Utility

Fix `deep_merge(base: dict, override: dict) -> dict` in `config_merge.py` so it implements RFC-7396-style JSON Merge Patch semantics:
1. Never mutate `base` or `override` (and do not share mutable nested dicts/lists between inputs and output).
2. If a key exists in both `base` and `override` and both values are `dict`, merge them recursively.
3. If a key in `override` has value `None`, delete that key from the merged result (do not include it with `None`).
4. For all other values (including `list`s or mismatched types), the `override` value replaces the `base` value (deep-copied).

Run `python3 -m unittest discover -v` to see failing tests and fix `config_merge.py`.
