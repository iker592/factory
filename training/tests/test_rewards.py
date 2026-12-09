"""Tests for check-based reward function."""

from __future__ import annotations

from pathlib import Path

import pytest

from training.rewards import SandboxExecutor, compute_shaped_reward


def test_compute_shaped_reward() -> None:
    """Test shaped reward computation."""
    # Perfect score
    reward = compute_shaped_reward(
        typecheck_passed=True,
        lint_passed=True,
        _tests_passed=True,
        test_pass_fraction=1.0,
        code_length=100,
    )
    # 1.0 (typecheck) + 0.5 (lint) + 2.0 (tests) - 0.01 (length penalty) = 3.49
    assert reward == pytest.approx(3.49, abs=0.01)

    # Only typecheck passes
    reward = compute_shaped_reward(
        typecheck_passed=True,
        lint_passed=False,
        _tests_passed=False,
        test_pass_fraction=0.0,
        code_length=100,
    )
    # 1.0 - 0.01 = 0.99
    assert reward == pytest.approx(0.99, abs=0.01)

    # Partial tests (50% pass)
    reward = compute_shaped_reward(
        typecheck_passed=True,
        lint_passed=True,
        _tests_passed=False,
        test_pass_fraction=0.5,
        code_length=100,
    )
    # 1.0 + 0.5 + 1.0 - 0.01 = 2.49
    assert reward == pytest.approx(2.49, abs=0.01)

    # Length penalty for long code
    reward = compute_shaped_reward(
        typecheck_passed=True,
        lint_passed=True,
        _tests_passed=True,
        test_pass_fraction=1.0,
        code_length=10000,
    )
    # 3.5 - 1.0 = 2.5
    assert reward == pytest.approx(2.5, abs=0.01)


def test_sandbox_executor_run_command(mock_repo: Path) -> None:
    """Test running commands in sandbox."""
    executor = SandboxExecutor(mock_repo)

    # Test successful command
    exit_code, stdout, _stderr = executor.run_command("echo 'hello'")
    assert exit_code == 0
    assert "hello" in stdout

    # Test failed command
    exit_code, stdout, _stderr = executor.run_command("false")
    assert exit_code != 0

    # Test timeout (should return 124)
    exit_code, stdout, _stderr = executor.run_command("sleep 10", timeout=1)
    assert exit_code == 124


def test_sandbox_executor_no_config(tmp_dir: Path) -> None:
    """Test executor when no checks are configured."""
    empty_repo = tmp_dir / "empty"
    empty_repo.mkdir()

    executor = SandboxExecutor(empty_repo)

    # No typecheck configured
    passed, output = executor.check_typecheck()
    assert passed is True
    assert "No typecheck configured" in output

    # No lint configured
    passed, output = executor.check_lint()
    assert passed is True
    assert "No lint configured" in output

    # No tests configured
    passed, fraction, output = executor.check_tests()
    assert passed is True
    assert fraction == 1.0
    assert "No tests configured" in output


def test_extract_test_fraction() -> None:
    """Test extracting test pass fraction from output."""
    executor = SandboxExecutor(Path())

    # Pytest-style output
    output1 = "5 passed, 2 failed in 1.23s"
    fraction = executor._extract_pytest_fraction(output1)
    assert fraction == pytest.approx(5 / 7, abs=0.01)

    # All passed
    output2 = "10 passed in 0.5s"
    fraction = executor._extract_pytest_fraction(output2)
    assert fraction == 1.0

    # No match
    output3 = "Some random output"
    fraction = executor._extract_pytest_fraction(output3)
    assert fraction == 0.0
