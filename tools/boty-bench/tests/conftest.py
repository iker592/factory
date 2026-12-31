"""Test configuration: make ``boty_bench`` importable without an editable install.

The package is normally installed via ``pip install -e .`` in CI, but some
environments run the suite straight from a checkout. Adding ``src`` to both
``sys.path`` and ``PYTHONPATH`` covers in-process imports and the subprocess
harness invocations exercised by the benchmark tests.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

_SRC = str(Path(__file__).resolve().parents[1] / "src")
if _SRC not in sys.path:
    sys.path.insert(0, _SRC)

_existing = os.environ.get("PYTHONPATH")
if _existing is None:
    os.environ["PYTHONPATH"] = _SRC
elif _SRC not in _existing.split(os.pathsep):
    os.environ["PYTHONPATH"] = f"{_SRC}{os.pathsep}{_existing}"
