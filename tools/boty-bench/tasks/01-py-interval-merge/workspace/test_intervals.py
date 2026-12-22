import unittest

from intervals import merge_intervals, subtract_interval


class TestIntervals(unittest.TestCase):
    def test_merge_unsorted_overlapping_and_nested(self) -> None:
        raw = [(5, 10), (1, 4), (2, 3), (6, 8)]
        copy = list(raw)
        self.assertEqual(merge_intervals(raw), [(1, 4), (5, 10)])
        self.assertEqual(raw, copy)

    def test_merge_touching(self) -> None:
        self.assertEqual(merge_intervals([(1, 3), (3, 5), (5, 6)]), [(1, 6)])

    def test_subtract_split_middle(self) -> None:
        self.assertEqual(subtract_interval([(0, 10)], (2, 8)), [(0, 2), (8, 10)])

    def test_subtract_across_multiple(self) -> None:
        self.assertEqual(
            subtract_interval([(1, 5), (4, 9), (12, 15)], (3, 13)),
            [(1, 3), (13, 15)],
        )


if __name__ == "__main__":
    unittest.main()
