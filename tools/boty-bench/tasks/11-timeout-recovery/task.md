# Task: Timeout Recovery and Cycle-Detection Fix

`graph_solver.py` resolves dependency graphs from `cases.json` into a deterministic topological order (dependencies before dependents, breaking ties lexicographically by node name).

However, `graph_solver.py` currently enters an infinite loop on cyclic graphs (`cycle_trap` and `self_loop`).

Requirements:
1. Reproduce the hang on `cycle_trap` using `bash` with a short `timeout_s` (e.g., `timeout_s=3`) so the stuck process is cleanly terminated.
2. Fix `graph_solver.py` so:
   - Acyclic graphs return the deterministic lexicographically-smallest topological order (dependencies before dependents).
   - Cyclic graphs (including self-loops) do **not** hang: `resolve_order()` must raise `CycleError` (a subclass of `ValueError`).
   - Running `python3 graph_solver.py <case_name>` prints the comma-separated order to stdout and exits `0` on valid DAGs, or prints `CYCLE_DETECTED` to stderr and exits with code `2` on cyclic graphs.
3. Verify all test cases pass quickly with `python3 -m unittest test_graph_solver.py -v`.
