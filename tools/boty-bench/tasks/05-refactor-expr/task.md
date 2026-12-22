# Task: Refactor Arithmetic Expression Evaluator

Refactor `expr.py` to implement `evaluate(expression: str) -> float` safely **without using `eval()` or `exec()`**.

Requirements:
- Support integers and decimal floats (e.g. `42`, `3.5`).
- Support binary operators `+`, `-`, `*`, `/` with standard precedence (`*`, `/` bind tighter than `+`, `-`, left-associative).
- Support unary `+` and `-` (e.g. `-5`, `-(2 + 3)`, `2 * -3`).
- Support arbitrarily nested parentheses `(...)` and arbitrary whitespace.
- Raise `ZeroDivisionError` on division by zero.
- Raise `ValueError` on empty input, invalid characters, or malformed syntax (e.g. `2 +`, `(1 + 2`, `1 2`).

Run `python3 -m unittest discover -v` to check the tests.
