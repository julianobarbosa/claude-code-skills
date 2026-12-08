# Setup

A working `markitdown` environment verified end-to-end by `Tools/Markitdown.ts doctor`, with clear remediation for missing dependencies, `ffmpeg`, or runtime traps.

## Ideal State

- `Tools/Markitdown.ts doctor` confirms `markitdown --version` exits 0 and reports the active binary path, available Python package managers (`uv`, `pipx`, `pip`), `ffmpeg` status, and installed plugins.
- When `markitdown` is missing or broken, the install/repair guidance prefers isolated tool installation (`uv tool install 'markitdown[all]'`, then `pipx`, then `pip --user`) and names any missing optional extra (`ffmpeg` for audio, `[pdf]`/`[docx]`/`[all]`).

## Anti-criteria

- Never installs system-wide Python packages with bare `sudo pip install` or mutates unrelated project virtual environments without confirmation.
- Never reports setup as healthy when `markitdown --version` exits non-zero (for example, on `magika`/`dotenv` `.env` permission errors).

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

## Tool contract

Run `doctor` first to inspect what is already installed before proposing any install command:

```bash
bun skills/markitdown/Tools/Markitdown.ts doctor [--json]
```

### Intent-to-Flag Mapping

| User says | Flag | Effect |
|-----------|------|--------|
| "check markitdown", "is markitdown installed", "diagnose" | `doctor` | Report binary path, version, package managers, `ffmpeg`, plugins |
| "JSON diagnostics" | `doctor --json` | Emit structured `DoctorReport` JSON |

Preferred install and upgrade commands (only run with user consent when missing):

```bash
# Preferred (isolated tool environment, fastest)
uv tool install 'markitdown[all]'

# Upgrade existing uv tool install
uv tool upgrade 'markitdown[all]'

# Alternatives when uv is unavailable
pipx install 'markitdown[all]'
pip install --user 'markitdown[all]'
```

## Gotchas

- **2026-12-07 — `magika` / `python-dotenv` `.env` PermissionError:** `markitdown` imports `magika`, whose `__init__.py` executes `dotenv.load_dotenv(dotenv.find_dotenv())`. If any ancestor directory above the `markitdown` virtualenv or working directory holds an unreadable `.env` (for example `0600` or sandbox-restricted), `markitdown --version` crashes before parsing arguments with `PermissionError: [Errno 13] Permission denied: '.../.env'`. `Tools/Markitdown.ts doctor` detects this exact failure and reports it cleanly.
- **Audio transcription requires `ffmpeg`:** `markitdown[all]` installs Python bindings, but `.mp3`/`.wav` transcription still fails unless the `ffmpeg` binary is on `PATH`.

## References

- `Tools/Markitdown.help.md` — `doctor` report fields and exit codes.
- `references/cli-reference.md` — optional extras (`[pdf]`, `[docx]`, `[audio-transcription]`, `[youtube-transcription]`, `[az-doc-intel]`).
