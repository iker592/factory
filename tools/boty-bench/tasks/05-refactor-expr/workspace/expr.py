"""Broken arithmetic expression evaluator."""

from __future__ import annotations


def evaluate(expression: str) -> float:
    # BUG: naive left-to-right split; ignores precedence, parens, unary ops, and validation
    tokens = expression.split()
    if not tokens:
        return 0.0
    acc = float(tokens[0])
    i = 1
    while i < len(tokens):
        op = tokens[i]
        rhs = float(tokens[i + 1])
        if op == "+":
            acc += rhs
        elif op == "-":
            acc -= rhs
        elif op == "*":
            acc *= rhs
        elif op == "/":
            acc /= rhs
        i += 2
    return acc
