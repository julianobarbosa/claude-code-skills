# Markitdown.help.md

Bun/TypeScript CLI wrapper around Microsoft's `markitdown` tool. Uses `Bun.spawn` with argument arrays (never shell interpolation), atomic temp-file writes with symlink protection, collision-safe batch destination naming, dry-run planning, configurable subprocess timeouts, Jupyter `.ipynb` code-cell parsing, and JSON diagnostics.

## Subcommands

### `doctor [--json] [--timeout <ms>]`
Verifies that `markitdown` is installed and runnable, reports `uv`, `pipx`, `pip`, and `ffmpeg` availability, lists installed MarkItDown plugins (reporting a hint if `--list-plugins` fails), and diagnoses common runtime errors (such as `magika` / `dotenv` `.env` permission errors or missing `ffmpeg`). Default timeout is `15000` ms.

### `convert <target|-> [options]`
Converts a single file, HTTP/HTTPS URL, or stdin stream (`-`) to Markdown.

| Flag | Description |
|------|-------------|
| `-o, --output <path>` | Write Markdown to file instead of stdout (atomic write; refuses symlinks) |
| `-x, --extension <ext>` | Extension hint (required when `<target>` is `-`) |
| `-c, --charset <name>` | Input character encoding (e.g. `UTF-8`) |
| `--plugins` | Enable third-party MarkItDown plugins (`--use-plugins`) |
| `-d, --docintel` | Use Azure Document Intelligence (requires an `https://` endpoint) |
| `-e, --endpoint <url>` | Azure Document Intelligence `https://` endpoint (or `AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT`) |
| `--code-only` | Extract only Python code cells from `.ipynb` notebooks (parses `.ipynb` cells directly for local files) |
| `--overwrite` | Allow replacing an existing regular `-o` output file |
| `--max-inline-lines <N>` | Positive integer line threshold for `truncatedForInline` / stderr notice (default `200`) |
| `--timeout <ms>` | Positive integer subprocess timeout in milliseconds (default `120000`) |
| `--json` | Emit structured JSON result |

### `batch <inputDir> <outputDir> [options]`
Converts matching files in `<inputDir>` into `<outputDir>` concurrently while preserving relative subdirectory structure and disambiguating same-basename collisions (for example `report.pdf` and `report.docx` become `report.pdf.md` and `report.docx.md`). Dot-prefixed directories (`.git`, `.venv`) are skipped.

| Flag | Description |
|------|-------------|
| `-e, --extensions <list>` | Comma-separated extensions (e.g. `pdf,docx,pptx`) |
| `-r, --recursive` | Recurse into non-dot subdirectories (preserves relative paths) |
| `-j, --jobs <N>` | Parallel workers (default `4`) |
| `--plugins` | Enable third-party MarkItDown plugins |
| `--code-only` | Extract `# Cell N` `.py` files for `.ipynb` inputs; other matched formats still convert to `.md` |
| `--overwrite` | Re-convert and replace existing regular outputs instead of skipping |
| `--dry-run` | Print `PLANNED`/`SKIP` targets (or JSON) without invoking `markitdown` |
| `--timeout <ms>` | Per-file subprocess timeout in milliseconds (default `120000`) |
| `--json` | Emit structured JSON summary |

## Environment Variables

- `MARKITDOWN_BIN` — Optional override path to the `markitdown` executable.
- `AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT` — Default `https://` endpoint used when `--docintel` is set without `-e`.

## Exit Codes

| Code | Meaning |
|------|---------|
| `0` | Success |
| `1` | Conversion, timeout, runtime, or doctor check failure |
| `2` | Invalid arguments, missing input, disallowed URL (credentials, private/loopback/metadata host or redirect), non-Python notebook with `--code-only`, or non-HTTPS Document Intelligence endpoint |
| `3` | Single-file `convert` output already exists without `--overwrite` or destination is a symlink (in `batch`, existing outputs are skipped and destination refusals record failed items with exit `1`) |
