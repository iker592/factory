"""Tests for HF Jobs launcher and cost estimation."""

from __future__ import annotations

import pytest

from training.launcher import estimate_cost


def test_estimate_cost_a10g() -> None:
    """Test cost estimation for a10g-small."""
    cost = estimate_cost("a10g-small", 90)

    assert cost["flavor"] == "a10g-small"
    assert cost["gpu"] == "A10G"
    assert cost["gpu_count"] == 1
    assert cost["usd_per_hour"] == 1.00
    assert cost["timeout_minutes"] == 90
    assert cost["billable_minutes"] == 90
    # 90 minutes / 60 * $1.00 = $1.50
    assert cost["estimated_cost_usd"] == pytest.approx(1.5, abs=0.01)


def test_estimate_cost_h200() -> None:
    """Test cost estimation for h200."""
    cost = estimate_cost("h200", 60)

    assert cost["flavor"] == "h200"
    assert cost["gpu"] == "H200"
    assert cost["gpu_count"] == 1
    assert cost["usd_per_hour"] == 5.00
    # 60 minutes / 60 * $5.00 = $5.00
    assert cost["estimated_cost_usd"] == pytest.approx(5.0, abs=0.01)


def test_estimate_cost_2x_h200() -> None:
    """Test cost estimation for 2x h200."""
    cost = estimate_cost("2x h200", 30)

    assert cost["flavor"] == "2x h200"
    assert cost["gpu"] == "H200"
    assert cost["gpu_count"] == 2
    assert cost["usd_per_hour"] == 10.00
    # 30 minutes / 60 * $10.00 = $5.00
    assert cost["estimated_cost_usd"] == pytest.approx(5.0, abs=0.01)


def test_estimate_cost_invalid_flavor() -> None:
    """Test that invalid flavor raises error."""
    with pytest.raises(ValueError, match="Unknown flavor"):
        estimate_cost("invalid-flavor", 60)


def test_estimate_cost_various_timeouts() -> None:
    """Test cost estimation with various timeouts."""
    # 30 minutes
    cost = estimate_cost("a10g-small", 30)
    assert cost["estimated_cost_usd"] == pytest.approx(0.5, abs=0.01)

    # 120 minutes
    cost = estimate_cost("a10g-small", 120)
    assert cost["estimated_cost_usd"] == pytest.approx(2.0, abs=0.01)

    # 5 minutes (minimum)
    cost = estimate_cost("a10g-small", 5)
    assert cost["estimated_cost_usd"] == pytest.approx(0.0833, abs=0.001)
