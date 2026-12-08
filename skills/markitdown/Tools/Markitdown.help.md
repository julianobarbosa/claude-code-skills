# Markitdown.ts

Bun/TypeScript CLI wrapper around Microsoft's `markitdown` tool. Uses `Bun.spawnSync` with argument arrays (never shell interpolation) and adds overwrite protection, collision-safe recursive batch output, dry-run planning, Jupyter `--code-only` extraction, and JSON diagnostics.

## Subcommands

### `doctor [--json]`
Verifies that `markitdown` is installed and runnable, reports `uv`, `pipx`, `pip`, and `ffmpeg` availability, lists installed MarkItDown plugins, and diagnoses common runtime errors (such as `magika` / `dotenv` `.env` permission errors or missing `ffmpeg`).

### `convert <target|-> [options]`
Converts a single file, HTTP/HTTPS URL, or stdin stream (`-`) to Markdown.

| Flag | Description |
|------|-------------|
| `-o, --output <path>` | Write Markdown to file instead of stdout |
| `-x, --extension <ext>` | Extension hint (required when `<target>` is `-`) |
| `-c, --charset <name>` | Input character encoding (e.g. `UTF-8`) |
| `--plugins` | Enable third-party MarkItDown plugins (`--use-plugins`) |
| `-d, --docintel` | Use Azure Document Intelligence |
| `-e, --endpoint <url>` | Azure Document Intelligence endpoint (or `AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT`) |
| `--code-only` | Extract only Python code cells from `.ipynb` notebooks |
| `--overwrite` | Allow replacing an existing `-o` output file |
| `--max-inline-lines <N>` | Line threshold for `truncatedForInline` in JSON output (default `200`) |
| `--json` | Emit structured JSON result |

### `batch <inputDir> <outputDir> [options]`
Converts matching files in `<inputDir>` into `<outputDir>` using bounded concurrency while preserving relative subdirectory structure so identically named files do not collide.

| Flag | Description |
|------|-------------|
| `-e, --extensions <list>` | Comma-separated extensions (e.g. `pdf,docx,pptx`) |
| `-r, --recursive` | Recurse into subdirectories (preserves relative paths) |
| `-j, --jobs <N>` | Parallel workers (default `4`) |
| `--plugins` | Enable third-party MarkItDown plugins |
| `--code-only` | For `.ipynb` inputs, write `# Cell N` `.py` files instead of `.md` |
| `--overwrite` | Re-convert and replace existing outputs instead of skipping |
| `--dry-run` | Report `planned`/`skipped` targets without invoking `markitdown` |
| `--json` | Emit structured JSON summary |

## Environment Variables

- `MARKITDOWN_BIN` — Optional override path to the `markitdown` executable.
- `AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT` — Default endpoint used when `--docintel` is set without `-e`.

## Exit Codes

| Code | Meaning |
|------|---------|
| `0` | Success |
| `1` | Conversion, runtime, or doctor check failure |
| `2` | Invalid arguments, missing input, or disallowed URL credentials |
| `3` | Output file already exists without `--overwrite` |
