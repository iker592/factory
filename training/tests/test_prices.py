"""Test HF Jobs pricing matches published rates."""

from training.types import FLAVOR_SPECS


def test_hf_job_prices() -> None:
    """Verify HF Jobs prices match published rates (pinned)."""
    assert FLAVOR_SPECS["a10g-small"]["usd_per_hour"] == 1.00
    assert FLAVOR_SPECS["rtx-pro-6000"]["usd_per_hour"] == 2.75
    assert FLAVOR_SPECS["h200"]["usd_per_hour"] == 5.00
    assert FLAVOR_SPECS["2x h200"]["usd_per_hour"] == 10.00


def test_all_flavors_have_pricing() -> None:
    """Verify all flavors have required pricing fields."""
    for flavor, spec in FLAVOR_SPECS.items():
        assert "gpu" in spec, f"Flavor {flavor} missing 'gpu'"
        assert "count" in spec, f"Flavor {flavor} missing 'count'"
        assert "usd_per_hour" in spec, f"Flavor {flavor} missing 'usd_per_hour'"

        assert isinstance(spec["usd_per_hour"], (int, float))
        assert spec["usd_per_hour"] > 0
