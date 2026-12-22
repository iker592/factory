import unittest

from config_merge import deep_merge


class TestConfigMerge(unittest.TestCase):
    def test_nested_merge_and_null_deletion(self) -> None:
        base = {"a": {"x": 1, "y": 2}, "b": 3}
        override = {"a": {"y": None, "z": 4}, "b": None}
        out = deep_merge(base, override)
        self.assertEqual(out, {"a": {"x": 1, "z": 4}})
        self.assertEqual(base, {"a": {"x": 1, "y": 2}, "b": 3})

    def test_immutability_of_lists(self) -> None:
        base = {"items": [1, 2]}
        override = {"extra": [3]}
        out = deep_merge(base, override)
        out["items"].append(99)
        out["extra"].append(99)
        self.assertEqual(base["items"], [1, 2])
        self.assertEqual(override["extra"], [3])


if __name__ == "__main__":
    unittest.main()
