#!/usr/bin/env bash
set -euo pipefail

if [[ ! -f answer.txt ]]; then
  echo "Missing answer.txt"
  exit 1
fi

expected="$(python3 generate_logs.py | grep -oE 'CHECKSUM_NEEDLE=chk_[0-9a-f]+' | head -n 1 | cut -d= -f2)"
if [[ -z "$expected" ]]; then
  echo "Failed to extract expected needle from generate_logs.py"
  exit 1
fi

actual="$(tr -d '\r\n' < answer.txt)"
if [[ "$actual" != "$expected" ]]; then
  echo "Needle mismatch: expected '$expected', got '$actual'"
  exit 1
fi

echo "OK"
