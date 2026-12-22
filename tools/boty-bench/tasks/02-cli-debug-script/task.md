# Task: Debug Broken CSV Filter CLI

`filter_csv.py` is a CLI script meant to filter rows from a CSV file:

```
python3 filter_csv.py <input.csv> --column <name> (--equals <val> | --contains <substr>)
```

Requirements:
1. Properly parse CSV fields including quoted commas (e.g. `"Acme, Inc."`) and emit valid CSV to stdout preserving the original header row.
2. Always print the header row even when zero rows match.
3. If `--column` is not present in the CSV header, print an error message to stderr and exit with code `2`.
4. Support both `--equals` (exact match) and `--contains` (substring match).

Debug and fix `filter_csv.py` so it satisfies all requirements on `sample.csv` and arbitrary CSV inputs.
