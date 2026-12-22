"""Config deep-merge utility (buggy starter)."""

from __future__ import annotations

from typing import Any


def deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    # BUG: mutates base in place, shallow merge, keeps None values, shares references
    base.update(override)
    return base
