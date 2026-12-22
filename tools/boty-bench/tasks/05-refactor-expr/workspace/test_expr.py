import unittest

from expr import evaluate


class TestExpr(unittest.TestCase):
    def test_precedence(self) -> None:
        self.assertAlmostEqual(evaluate("1 + 2 * 3"), 7.0)
        self.assertAlmostEqual(evaluate("10 - 6 / 2"), 7.0)

    def test_parentheses_and_unary(self) -> None:
        self.assertAlmostEqual(evaluate("(1 + 2) * (3 + 4)"), 21.0)
        self.assertAlmostEqual(evaluate("-(2 + 3) * -2"), 10.0)

    def test_errors(self) -> None:
        with self.assertRaises(ZeroDivisionError):
            evaluate("1 / 0")
        with self.assertRaises(ValueError):
            evaluate("(1 + 2")
        with self.assertRaises(ValueError):
            evaluate("")


if __name__ == "__main__":
    unittest.main()
