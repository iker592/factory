"""Unit tests for graph_solver."""

from __future__ import annotations

import json
import unittest
from pathlib import Path

from graph_solver import CycleError, resolve_order

CASES = json.loads((Path(__file__).resolve().parent / "cases.json").read_text(encoding="utf-8"))


class GraphSolverTests(unittest.TestCase):
    def test_simple_dag(self) -> None:
        self.assertEqual(resolve_order(CASES["simple_dag"]), ["a", "b", "c", "d"])

    def test_diamond_dag(self) -> None:
        self.assertEqual(resolve_order(CASES["diamond_dag"]), ["root", "left", "right", "leaf"])

    def test_disconnected_lexicographic(self) -> None:
        self.assertEqual(resolve_order(CASES["disconnected"]), ["a", "b", "y", "z"])

    def test_cycle_raises_cycle_error(self) -> None:
        with self.assertRaises(CycleError):
            resolve_order(CASES["cycle_trap"])

    def test_self_loop_raises_cycle_error(self) -> None:
        with self.assertRaises(CycleError):
            resolve_order(CASES["self_loop"])


if __name__ == "__main__":
    unittest.main()
