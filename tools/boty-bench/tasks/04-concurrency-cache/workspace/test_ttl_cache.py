import threading
import time
import unittest

from ttl_cache import TTLCache


class TestTTLCache(unittest.TestCase):
    def test_expiry_and_size(self) -> None:
        t = [0.0]
        c = TTLCache(max_size=5, clock=lambda: t[0])
        c.set("k1", "v1", ttl_s=2.0)
        c.set("k2", "v2", ttl_s=5.0)
        self.assertEqual(c.size(), 2)
        t[0] = 3.0
        self.assertEqual(c.size(), 1)
        self.assertIsNone(c.get("k1"))
        self.assertEqual(c.get("k2"), "v2")

    def test_lru_eviction_respects_get(self) -> None:
        t = [0.0]
        c = TTLCache(max_size=2, clock=lambda: t[0])
        c.set("a", 1, ttl_s=10.0)
        c.set("b", 2, ttl_s=10.0)
        self.assertEqual(c.get("a"), 1)
        c.set("c", 3, ttl_s=10.0)
        self.assertIsNone(c.get("b"))
        self.assertEqual(c.get("a"), 1)

    def test_concurrent_get_or_set_single_call(self) -> None:
        c = TTLCache(max_size=10)
        count = 0
        lock = threading.Lock()
        barrier = threading.Barrier(8)

        def make() -> int:
            nonlocal count
            time.sleep(0.01)
            with lock:
                count += 1
            return 42

        def run() -> None:
            barrier.wait()
            self.assertEqual(c.get_or_set("x", make, ttl_s=5.0), 42)

        threads = [threading.Thread(target=run) for _ in range(8)]
        for th in threads:
            th.start()
        for th in threads:
            th.join()
        self.assertEqual(count, 1)


if __name__ == "__main__":
    unittest.main()
