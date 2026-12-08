# BatchConvert

A directory of documents converted to Markdown with bounded parallelism, preserved relative paths, and a per-file summary of converted, skipped, and failed items.

## Ideal State

- Every matching file in the target directory (including filenames with spaces, nested non-dot subdirectories when recursive, and same-basename files like `report.pdf` + `report.docx`) is converted concurrently through `Tools/Markitdown.ts batch` without path collisions.
- A summary reports exact counts (`total`, `converted`, `skipped`, `failed`), the output directory path, and the specific error for every failed file or unreadable directory.
- Existing `.md` outputs are preserved unless `--overwrite` was explicitly requested, and a `--dry-run` preview prints planned source → destination mappings before writing files.

## Anti-criteria

- Never flattens nested subdirectories into a single directory where `a/report.pdf` silently overwrites `b/report.pdf`.
- Never re-ingests `.md` files already in the input directory by default (prevents feedback loops when input and output directories match or overlap).
- Never uses unquoted shell glob loops (`for f in $DIR/*.{pdf,docx}`) that break on spaces, missing extensions, or subdirectories.

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

## Safety gates

- **Dry-run before large or destructive batches.** When the user is unsure what will be converted or asks to replace existing files (`--overwrite`), run `--dry-run --json` first to confirm planned writes.

## Tool contract

Run from the skill root (or repo root using `skills/markitdown/Tools/Markitdown.ts`).

### Intent-to-Flag Mapping

| User says | Flag | Effect |
|-----------|------|--------|
| "only PDFs and Word docs", "filter by extension" | `-e pdf,docx` | Restrict conversion to named extensions |
| "include subfolders", "recursive" | `-r` | Recurse subdirectories and mirror layout under outputDir |
| "use 8 workers", "faster", "parallel" | `-j <N>` | Set bounded worker concurrency (default `4`) |
| "preview", "what would be converted" | `--dry-run` | Plan conversions without running `markitdown` or writing |
| "overwrite existing", "reconvert all" | `--overwrite` | Replace existing outputs instead of skipping |
| "use plugins" | `--plugins` | Enable third-party MarkItDown plugins |
| "extract notebook code" | `--code-only` | Emit `# Cell N` `.py` files for `.ipynb` inputs |
| "JSON report" | `--json` | Emit full `BatchResult` JSON with per-item status |

Command, built from the mapping:

```bash
bun skills/markitdown/Tools/Markitdown.ts batch \
  [FLAGS_FROM_INTENT_MAPPING] \
  "<input-dir>" \
  "<output-dir>"
```

## Examples

```
User: "Preview converting all HTML and CSV files in samples/ into /tmp/md-out"
→ BatchConvert intent runs `bun skills/markitdown/Tools/Markitdown.ts batch skills/markitdown/samples /tmp/md-out -e html,csv --dry-run --json`
→ Reports planned source → destination mappings with zero files written
```

## References

- `Tools/Markitdown.help.md` — batch flags and JSON schema.
- `samples/` — ready-to-test sample documents.
