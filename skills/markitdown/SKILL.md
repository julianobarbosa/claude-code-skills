---
name: markitdown
version: 1.0.0
description: Convert files (PDF, DOCX, PPTX, XLSX, HTML, CSV, JSON, XML, images, audio, MSG, EPUB, ZIP, ipynb) and URLs (YouTube, web) to Markdown using Microsoft MarkItDown. USE WHEN convert to markdown, markitdown, read this pdf, extract text from file, batch convert folder, convert docx or pptx or xlsx, extract notebook code cells, convert URL or stdin to markdown, install or diagnose markitdown. NOT FOR authoring or redlining Office files (Documents), typed JSON entity extraction (Parser), or Gemini folder summaries (file-intel).
argument-hint: <file-path-or-url> [options]
metadata:
  short-description: "Convert documents, media, notebooks, archives, and URLs to Markdown using Microsoft MarkItDown."
evals:
  deterministic:
    - command: "bun test ./skills/markitdown"
      falsifier: "exits nonzero if any Markitdown CLI conversion, batch, overwrite, or doctor contract check fails"
---

# markitdown

Converts documents, spreadsheets, presentations, web pages, images, audio, email (`.msg`), ebooks (`.epub`), archives (`.zip`), Jupyter notebooks (`.ipynb`), and URLs (including YouTube transcripts and Wikipedia) into LLM-ready Markdown through Microsoft's `markitdown` CLI/API and the TypeScript wrapper `Tools/Markitdown.ts`.

`Tools/Markitdown.ts` uses `Bun.spawn` with argument arrays, refuses accidental output overwrites and symlink escapes without `--overwrite`, confines batch writes to `<outputDir>`, blocks SSRF/metadata URLs and redirects, preserves relative subdirectory structure in recursive batch runs, supports `--dry-run` planning and `--json` output, and extracts Python cells from `.ipynb` notebooks via `--code-only`.

## Ideal State

- Every requested file, URL, stdin stream, or directory converts to structure-preserving Markdown (headings, lists, tables, links) without clobbering existing outputs or leaking credentials.
- Single outputs of 200 lines or fewer print inline when no `-o` path is specified; larger or saved outputs report their target path, line count, and any extraction warnings, while empty PDFs exit 1 before writing.
- Environment issues (missing `markitdown`, missing `ffmpeg` for audio, or `magika`/`dotenv` `.env` permission traps) are diagnosed upfront via `Tools/Markitdown.ts doctor`.

## Intent Routing

| Intent | Trigger | File |
|--------|---------|------|
| **Convert** | "convert to markdown", "markitdown", "read this pdf", "extract text", "convert docx/pptx/xlsx/url" | `Intents/Convert.md` |
| **BatchConvert** | "batch convert", "convert all files in folder", "convert directory to markdown" | `Intents/BatchConvert.md` |
| **Setup** | "install markitdown", "check markitdown", "markitdown not found", "markitdown error" | `Intents/Setup.md` |

| File or Directory | Read when |
|-------------------|-----------|
| `Tools/Markitdown.help.md` | checking exact CLI subcommands, flags, env vars, and exit codes for `Tools/Markitdown.ts` |
| `references/` | looking up upstream `markitdown` CLI flags (`cli-reference.md`), Python `MarkItDown` API (`api-reference.md`), custom converters/URIs/plugins/MCP (`advanced-features.md`), or extended recipes (`examples.md`) |
| `samples/` | trying self-contained HTML, CSV, JSON, and Jupyter notebook sample inputs and expected outputs |

## Gotchas

- **2026-12-07 — `magika` / `python-dotenv` `.env` PermissionError:** `markitdown` imports `magika`, which calls `dotenv.load_dotenv(dotenv.find_dotenv())` at import time. If an unreadable `.env` exists in an ancestor directory above the `markitdown` environment or working directory, `markitdown --version` fails before parsing CLI flags with `PermissionError: [Errno 13] Permission denied: '.../.env'`.
- **DOCX embedded images extract to separate files with local paths** — moving the generated `.md` file alone breaks image references.
- **PDF OCR confidence is not surfaced** — low-confidence OCR text looks identical to clean digital text; flag dubious extractions or suggest `--docintel`.
- **XLSX merged cells extract with empty values in non-anchor cells** — pivoted tables can silently lose column group headers.
- **HTML CSS grid/flex layouts collapse to linear text** — multi-column visual layouts become sequential lines.
- **2026-12-07 — Upstream `--use-llm` vs `Tools/Markitdown.ts`:** `Tools/Markitdown.ts` does not wrap `--use-llm`; LLM image descriptions use upstream `markitdown --use-llm` or Python `MarkItDown(llm_client=...)` (`references/api-reference.md`), which silently falls back to returning the filename when `OPENAI_API_KEY` is unset — verify an actual description was produced before trusting the output.

## Examples

**Example 1: Convert a single document inline**
```
User: "Convert samples/sample-report.html to markdown"
→ Convert intent runs `bun skills/markitdown/Tools/Markitdown.ts convert skills/markitdown/samples/sample-report.html`
→ Returns Markdown headings, bullet list, table, and link inline
```

**Example 2: Preview and run a recursive batch conversion**
```
User: "Convert all HTML and CSV files under ./docs into ./md-docs keeping subfolder structure"
→ BatchConvert intent previews with `--dry-run --json`, then runs `bun skills/markitdown/Tools/Markitdown.ts batch ./docs ./md-docs -e html,csv -r --json`
→ Preserves subfolder paths and reports converted/skipped/failed counts
```

**Example 3: Diagnose a broken or missing markitdown install**
```
User: "Check if markitdown is ready for audio and PDF conversion"
→ Setup intent runs `bun skills/markitdown/Tools/Markitdown.ts doctor --json`
→ Reports binary path/version, `uv`/`pipx`/`ffmpeg` availability, and any remediation needed
```
