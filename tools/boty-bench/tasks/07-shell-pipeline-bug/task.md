# Task: Debug Broken Shell Line-Count Summarizer

Fix `summarize.sh` so running:

```
bash summarize.sh <directory>
```

scans all `*.txt` files directly inside `<directory>` (non-recursive) and prints one line per file in the format:

```
<line_count>\t<filename>
```

Requirements:
1. Handle filenames containing spaces (e.g. `my notes.txt`).
2. Count lines accurately even when the last line does **not** end with a trailing newline (`\n`) (an empty 0-byte file has `0` lines; a non-empty file with no `\n` has `1` line).
3. Sort output by `line_count` descending (numeric sort), breaking ties by `filename` ascending (lexicographic).
4. Print `<filename>` as the basename only (not the full path).
5. Exit `0` with empty stdout if `<directory>` has no `*.txt` files.
