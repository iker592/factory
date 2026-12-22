#!/usr/bin/env bash
# BUG: unquoted variables break on spaces, wc -l misses last line without newline,
# alpha sort instead of numeric sort, fails on empty dir.
dir=$1
for f in $(ls $dir/*.txt); do
  count=$(wc -l < $f)
  echo -e "$count\t$f"
done | sort -r
