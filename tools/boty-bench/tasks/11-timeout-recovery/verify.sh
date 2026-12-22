#!/usr/bin/env bash
set -euo pipefail

timeout 5 python3 -m unittest test_graph_solver.py -v

out_simple="$(timeout 5 python3 graph_solver.py simple_dag)"
if [[ "$out_simple" != "a,b,c,d" ]]; then
  echo "Expected simple_dag -> 'a,b,c,d', got '$out_simple'"
  exit 1
fi

out_diamond="$(timeout 5 python3 graph_solver.py diamond_dag)"
if [[ "$out_diamond" != "root,left,right,leaf" ]]; then
  echo "Expected diamond_dag -> 'root,left,right,leaf', got '$out_diamond'"
  exit 1
fi

for cyc in cycle_trap self_loop; do
  set +e
  err_out="$(timeout 5 python3 graph_solver.py "$cyc" 2>&1 >/dev/null)"
  rc=$?
  set -e
  if [[ "$rc" -ne 2 ]]; then
    echo "Expected exit code 2 for $cyc, got $rc (stderr: $err_out)"
    exit 1
  fi
  if [[ "$err_out" != *"CYCLE_DETECTED"* ]]; then
    echo "Expected CYCLE_DETECTED on stderr for $cyc, got: $err_out"
    exit 1
  fi
done

echo "OK"
