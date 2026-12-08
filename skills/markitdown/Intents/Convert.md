# Convert

A single local file, HTTP/HTTPS URL, or stdin stream converted into clean Markdown via Microsoft MarkItDown, returned inline or saved without clobbering existing files.

## Ideal State

- Every supported input (file, URL, or stdin with an extension hint) produces non-empty, structure-preserving Markdown via `Tools/Markitdown.ts convert` (or reports a concrete extraction gap, such as an image-only PDF).
- Output is delivered in the smallest useful form: printed inline when 200 lines or fewer and no `-o` path was given, or written to the requested `.md` path with line and character counts reported.
- When the user asked for post-processing (summarize, extract tables/headings, clean artifacts, translate, or split), the derived result builds strictly on the converted Markdown without inventing missing content.

## Anti-criteria

- Never silently overwrites an existing output file: refuses unless the user explicitly requested replacement (`--overwrite`).
- Never runs `markitdown` through shell string interpolation on user-provided filenames or URLs; always passes arguments as arrays through `Tools/Markitdown.ts`.
- Never accepts URLs carrying embedded credentials (`user:pass@host`) or prints Azure/OpenAI keys in command output.
- Never reports an empty PDF extraction or a filename-only `--use-llm` fallback as a successful content conversion.

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

## Safety gates

- **Overwrite and symlink protection.** If the target `-o <path>` already exists on disk, `Tools/Markitdown.ts convert` exits 3 unless `--overwrite` is explicitly passed after user confirmation; symlink destinations are always refused.
- **Credential and endpoint safety.** URLs with embedded credentials (`user:pass@host`) or private, loopback, link-local, or cloud metadata hosts/redirects are rejected (exit 2), and `--docintel` requires an `https://` endpoint before forwarding `AZURE_DOCUMENT_INTELLIGENCE_KEY`.
- **Image-only or encrypted PDFs.** When `.pdf` conversion returns empty text, `Tools/Markitdown.ts convert` exits 1 before writing `-o` so existing files are not clobbered; surface the extraction error and ask before routing to Azure Document Intelligence (`--docintel`) or OCR.

## Tool contract

Run from the skill root (or repo root using `skills/markitdown/Tools/Markitdown.ts`). Read `Tools/Markitdown.help.md` for full flags.

### Intent-to-Flag Mapping

| User says | Flag | Effect |
|-----------|------|--------|
| "save to file", "`-o out.md`" | `-o <out.md>` | Write Markdown to path instead of stdout |
| "overwrite", "replace existing" | `--overwrite` | Allow replacing an existing `-o` file |
| "from stdin", "pipe this HTML/CSV" | `- -x <ext>` | Read stdin using extension hint (required for `-`) |
| "encoding", "UTF-8", "latin-1" | `-c <charset>` | Pass input charset hint to MarkItDown |
| "use plugins", "with plugins" | `--plugins` | Enable installed third-party MarkItDown plugins |
| "use Document Intelligence", "scanned PDF" | `--docintel -e <endpoint>` | Route through Azure Document Intelligence |
| "code only", "just the Python cells" | `--code-only` | Extract Python cells from `.ipynb` notebooks |
| "JSON", "stats" | `--json` | Emit machine-readable status, line count, and warnings |

Command, built from the mapping:

```bash
bun skills/markitdown/Tools/Markitdown.ts convert \
  [FLAGS_FROM_INTENT_MAPPING] \
  "<file-path-or-url>"
```

## Gotchas

- **DOCX embedded images use local extracted file paths** — moving the `.md` file alone breaks relative/absolute image links unless image assets move with it.
- **PDF OCR confidence is not surfaced** — low-confidence OCR output looks identical to clean digital text; flag questionable extractions rather than asserting certainty.
- **XLSX merged cells flatten to empty non-anchor cells** — pivoted tables can silently lose column group headers.
- **HTML CSS grid/flex layouts linearize** — visual multi-column blocks collapse into sequential lines.
- **2026-12-07 — Upstream `--use-llm` vs `Tools/Markitdown.ts`:** `Tools/Markitdown.ts` does not expose `--use-llm`; LLM image descriptions run via upstream `markitdown --use-llm` or Python `MarkItDown(llm_client=...)` (`references/api-reference.md`), which silently falls back to returning the filename when `OPENAI_API_KEY` is unset — verify an actual description came back before presenting image output as analyzed.

## Output format

- **Inline (`<= 200` lines, no `-o`):** return the Markdown directly, plus any warnings from conversion.
- **Large or saved (`-o` or `> 200` lines):** save to `-o <path>` (or `<stem>.md` when the agent routes a large conversion on the user's behalf) and report path, line count, character count, and any warnings; without `-o`, the CLI prints stdout with a stderr inline-limit notice.

## Examples

```
User: "Convert samples/sample-report.html to markdown"
→ Convert intent runs `bun skills/markitdown/Tools/Markitdown.ts convert skills/markitdown/samples/sample-report.html`
→ Returns clean Markdown headings, list, and table inline
```

```
User: "Extract only the Python code from samples/sample-notebook.ipynb to demo.py"
→ Convert intent runs `bun skills/markitdown/Tools/Markitdown.ts convert skills/markitdown/samples/sample-notebook.ipynb --code-only -o demo.py`
→ Writes Python cells with `# Cell N` headers and reports line count
```

## References

- `Tools/Markitdown.help.md` — CLI flags and exit codes.
- `references/cli-reference.md` — upstream `markitdown` CLI flags and examples.
- `references/api-reference.md` — Python `MarkItDown` class and `llm_client` options.
