#!/usr/bin/env bash
set -euo pipefail

out="$(bash summarize.sh data)"
expected="$(printf '10\tbig file.txt\n3\talpha.txt\n3\tbeta.txt\n1\tno newline.txt\n0\tempty.txt')"

if [[ "$out" != "$expected" ]]; then
  echo "Output mismatch!"
  echo "--- expected ---"
  printf '%s\n' "$expected"
  echo "--- actual ---"
  printf '%s\n' "$out"
  exit 1
fi

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
empty_out="$(bash summarize.sh "$tmpdir")"
if [[ -n "$empty_out" ]]; then
  echo "Expected empty output for directory with no .txt files, got: $empty_out"
  exit 1
fi

echo "OK"
