# MarkItDown Sample Fixtures

Self-contained sample inputs and expected Markdown outputs for trying and smoke-testing `skills/markitdown/Tools/Markitdown.ts` without network access.

## Files

| File | Type | Purpose |
|------|------|---------|
| `sample-report.html` | HTML | Headings, bullets, link, and data table |
| `sample-report.expected.md` | Markdown | Expected structure for `sample-report.html` |
| `sample-data.csv` | CSV | Tabular metrics converted to a Markdown table |
| `sample-data.expected.md` | Markdown | Expected Markdown table for `sample-data.csv` |
| `sample-notebook.ipynb` | Jupyter | Markdown + Python code cells (test full vs `--code-only`) |
| `sample-config.json` | JSON | Structured configuration document |

## Quick Commands

```bash
# Convert a single HTML sample to stdout
bun skills/markitdown/Tools/Markitdown.ts convert skills/markitdown/samples/sample-report.html

# Extract only Python cells from the Jupyter notebook sample
bun skills/markitdown/Tools/Markitdown.ts convert skills/markitdown/samples/sample-notebook.ipynb --code-only

# Preview a batch conversion of all sample files without writing
bun skills/markitdown/Tools/Markitdown.ts batch skills/markitdown/samples /tmp/markitdown-samples-out --dry-run --json
```
