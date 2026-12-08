#!/usr/bin/env python3
"""Idempotent, paced NotebookLM persona configurator and full Studio generator."""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import re
import subprocess
import sys
import tempfile
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlparse

DEFAULT_PERSONA = (
    "Atue como analista técnico sênior. Responda SEMPRE em português brasileiro (pt-BR). "
    "Use terminologia técnica em português; deixe siglas/protocolos/comandos em inglês "
    "quando o termo técnico for o original. Citações inline [1], [2] permanecem como estão. "
    "Não traduza nomes próprios, nomes de produto, nem trechos de código/CLI/JSON/YAML. "
    "Quando uma afirmação não tiver suporte explícito nas fontes do notebook, marque com "
    "[NÃO VERIFICADO] e explique o que faltaria para verificar."
)
DEFAULT_RESPONSE_LENGTH = "longer"

SUPPORTED_KEYS: tuple[str, ...] = (
    "audio",
    "video",
    "infographic",
    "slide-deck",
    "briefing-doc",
    "study-guide",
    "blog-post",
    "flashcards",
    "quiz",
    "mind-map",
    "table-report",
)

USABLE_STATUSES: frozenset[str] = frozenset({"completed", "in_progress", "pending"})

UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
URL_PATH_RE = re.compile(
    r"^/notebook/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/?$"
)
NOTEBOOKLM_HOSTS: frozenset[str] = frozenset({"notebooklm.google.com", "notebook.google.com"})
DEFAULT_PERSONA_CONFIG = "persona_config.json"

# Supported notebooklm CLI v0.8.6 error codes emitted before CREATE_ARTIFACT RPC dispatch
# (when `unconfirmed` is False and `commit_state` is absent or "not_sent").
PRE_SUBMISSION_ERROR_CODES: frozenset[str] = frozenset(
    {"VALIDATION_ERROR", "CONFIG_ERROR", "AUTH_ERROR", "NOT_FOUND"}
)


def extract_notebook_id(raw: str) -> str:
    """Validate and return the canonical lowercase UUID from a documented URL or UUID."""
    candidate = raw.strip()
    if not candidate:
        raise ValueError("Notebook identifier cannot be empty.")
    if UUID_RE.fullmatch(candidate):
        return candidate.lower()
    parsed = urlparse(candidate)
    if parsed.scheme == "https" and parsed.netloc.lower() in NOTEBOOKLM_HOSTS:
        match = URL_PATH_RE.fullmatch(parsed.path)
        if match:
            return match.group(1).lower()
    raise ValueError(
        f"Invalid notebook identifier {raw!r}: expected a UUID or "
        "https://notebooklm.google.com/notebook/<uuid> (or https://notebook.google.com/notebook/<uuid>)."
    )


def load_persona_config(cfg_path: Path, is_explicit: bool) -> tuple[str, str]:
    """Load and validate persona config JSON, preserving built-in defaults when default file is absent."""
    if not cfg_path.exists():
        if is_explicit:
            raise ValueError(f"Persona config file not found: {cfg_path}")
        return DEFAULT_PERSONA, DEFAULT_RESPONSE_LENGTH
    if not cfg_path.is_file():
        raise ValueError(f"Persona config path is not a file: {cfg_path}")
    try:
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"Invalid persona config {cfg_path}: {exc}") from exc
    if not isinstance(cfg, dict):
        raise TypeError(
            f"Invalid persona config {cfg_path}: expected JSON object, got {type(cfg).__name__}"
        )

    persona = DEFAULT_PERSONA
    resp_len = DEFAULT_RESPONSE_LENGTH
    if "persona" in cfg:
        if not isinstance(cfg["persona"], str):
            raise TypeError(f"Invalid persona config {cfg_path}: 'persona' must be a string")
        if cfg["persona"].strip():
            persona = cfg["persona"]
    if "response_length" in cfg:
        if not isinstance(cfg["response_length"], str):
            raise TypeError(
                f"Invalid persona config {cfg_path}: 'response_length' must be a string"
            )
        if cfg["response_length"].strip():
            resp_len = cfg["response_length"]
    return persona, resp_len


@contextmanager
def notebook_lock(notebook_id: str) -> Iterator[Path]:
    """Serialize runs targeting the same notebook to prevent concurrent duplicate dispatches."""
    state_dir = Path(tempfile.gettempdir()) / "notebooklm-studio"
    state_dir.mkdir(parents=True, exist_ok=True)
    lock_path = state_dir / f"{notebook_id}.lock"
    with lock_path.open("w", encoding="utf-8") as fh:
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(
                f"==> Waiting for active notebooklm-studio lock on {notebook_id} ({lock_path})...",
                file=sys.stderr,
            )
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            yield state_dir
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


class PacedCLI:
    """Executes notebooklm CLI invocations with a guaranteed minimum delay between calls."""

    def __init__(self, delay: float, dry_run: bool = False) -> None:
        self.delay = max(0.0, delay)
        self.dry_run = dry_run
        self._last_call_ts: float | None = None

    def run(self, args: list[str]) -> tuple[int, dict | str]:
        cmd = ["notebooklm", *args]
        if self.dry_run:
            print(f"[DRY-RUN] {' '.join(cmd)}")
            return 0, {"dry_run": True, "artifacts": [], "sources": []}
        if self._last_call_ts is not None and self.delay > 0:
            elapsed = time.monotonic() - self._last_call_ts
            if elapsed < self.delay:
                time.sleep(self.delay - elapsed)
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        self._last_call_ts = time.monotonic()
        out = proc.stdout.strip()
        err = proc.stderr.strip()
        if not out:
            return proc.returncode, err
        try:
            return proc.returncode, json.loads(out)
        except json.JSONDecodeError:
            return proc.returncode, out


def fetch_artifacts(cli: PacedCLI, nb: str) -> tuple[bool, list[dict]]:
    """Fetch and validate the artifact list; return (ok, artifacts)."""
    rc, out = cli.run(["artifact", "list", "-n", nb, "--json"])
    artifacts = out.get("artifacts") if isinstance(out, dict) else None
    if (
        rc != 0
        or not isinstance(out, dict)
        or not isinstance(artifacts, list)
        or any(
            not isinstance(art, dict)
            or not isinstance(art.get("id"), str)
            or not art["id"]
            or not isinstance(art.get("status"), str)
            or not isinstance(art.get("type_id"), str)
            or not art["type_id"]
            or not isinstance(art.get("title"), str)
            or (art.get("type") is not None and not isinstance(art.get("type"), str))
            for art in artifacts
        )
    ):
        print(
            f"ERROR: 'notebooklm artifact list' failed (rc={rc}): {out}",
            file=sys.stderr,
        )
        return False, []
    return True, artifacts


def fetch_sources_fingerprint(
    cli: PacedCLI,
    nb: str,
    focus: str,
    lang: str,
    persona: str,
    response_length: str,
) -> tuple[bool, str]:
    """Fingerprint source metadata and all configured output-affecting inputs."""
    rc, out = cli.run(["source", "list", "-n", nb, "--json"])
    if rc != 0 or not isinstance(out, dict) or not isinstance(out.get("sources"), list):
        print(
            f"ERROR: 'notebooklm source list' failed (rc={rc}): {out}",
            file=sys.stderr,
        )
        return False, ""
    sources = out["sources"]
    if any(not isinstance(source, dict) or not source.get("id") for source in sources):
        print(
            f"ERROR: 'notebooklm source list' returned an unexpected source row: {out}",
            file=sys.stderr,
        )
        return False, ""
    source_fields = (
        "id",
        "title",
        "type",
        "url",
        "status",
        "status_id",
        "created_at",
        "drive_document_id",
        "drive_status",
        "is_drive_degraded",
    )
    source_state = sorted(
        ({field: source.get(field) for field in source_fields} for source in sources),
        key=lambda source: str(source["id"]),
    )
    payload = json.dumps(
        {
            "sources": source_state,
            "focus": focus,
            "lang": lang,
            "persona": persona,
            "response_length": response_length,
        },
        sort_keys=True,
        ensure_ascii=False,
    )
    return True, hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def artifact_input_fingerprint(
    base_fingerprint: str,
    key: str,
    command: list[str],
    native_table_command: list[str] | None = None,
) -> str:
    """Include each artifact's actual generation recipe in its input fingerprint."""
    payload = json.dumps(
        {
            "base": base_fingerprint,
            "key": key,
            "command": command,
            "native_table_command": native_table_command,
        },
        sort_keys=True,
        ensure_ascii=False,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def wait_for_audio_completion(
    cli: PacedCLI,
    notebook_id: str,
    audio_id: str | None,
    timeout: int,
    next_action: str,
) -> bool:
    """Block a subsequent media generation until in-flight audio is terminal."""
    if not audio_id:
        print(
            f"  [ERR] Cannot verify audio completion before {next_action}: "
            "no audio artifact ID is available.",
            file=sys.stderr,
        )
        return False
    print(
        f"  [WAIT] Waiting for audio ({audio_id}) before {next_action} "
        "to avoid concurrent media rate limits..."
    )
    rc, out = cli.run(
        [
            "artifact",
            "wait",
            audio_id,
            "-n",
            notebook_id,
            "--timeout",
            str(timeout),
            "--json",
        ]
    )
    if rc != 0:
        print(
            f"  [ERR] audio wait returned rc={rc} ({out}); {next_action} was not dispatched.",
            file=sys.stderr,
        )
        return False
    return True


def load_manifest(state_dir: Path, nb: str) -> dict:
    path = state_dir / f"{nb}.manifest.json"
    if path.is_file():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        except (OSError, json.JSONDecodeError):
            pass
    return {}


def save_manifest(state_dir: Path, nb: str, manifest: dict) -> None:
    path = state_dir / f"{nb}.manifest.json"
    path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")


def lookup_recorded_fingerprint(
    key: str,
    art_id: str,
    recorded_ids: dict[str, str],
    recorded_fingerprints: dict[str, str],
    recorded_fingerprints_by_id: dict[str, str],
) -> str | None:
    """Resolve the recorded fingerprint bound to `art_id` (falling back to legacy key map only if IDs match)."""
    if art_id and art_id in recorded_fingerprints_by_id:
        return recorded_fingerprints_by_id[art_id]
    if art_id and recorded_ids.get(key) == art_id:
        return recorded_fingerprints.get(key)
    return None


def compute_manifest_fingerprint(
    current_fp: str,
    recorded_fp: str,
    recorded_ids: dict[str, str],
    recorded_fingerprints_by_id: dict[str, str],
    recorded_fingerprints: dict[str, str],
    current_artifact_fingerprints: dict[str, str],
    only_set: set[str],
    ignore_fingerprint: bool,
    failures: list[str],
) -> str:
    """Persist current_fp only when every kept artifact matches current inputs (no subset/skip/failure)."""
    if failures or only_set or ignore_fingerprint or not recorded_ids:
        return recorded_fp
    for key, art_id in recorded_ids.items():
        if key not in current_artifact_fingerprints:
            continue
        fp = lookup_recorded_fingerprint(
            key,
            art_id,
            recorded_ids,
            recorded_fingerprints,
            recorded_fingerprints_by_id,
        )
        if fp != current_artifact_fingerprints[key]:
            return recorded_fp
    return current_fp


def _select_artifact(found: dict[str, dict], key: str, candidate: dict) -> None:
    """Record `candidate` for `key`, ensuring completed/active records take precedence over failed ones."""
    existing = found.get(key)
    if existing is None:
        found[key] = candidate
        return
    existing_status = (existing.get("status") or "").lower()
    candidate_status = (candidate.get("status") or "").lower()
    if existing_status not in USABLE_STATUSES and candidate_status in USABLE_STATUSES:
        found[key] = candidate


def _classify_report_key(t_label: str, title: str) -> str | None:
    """Classify a `report` artifact by explicit subtype labels and title prefixes before keywords."""
    if t_label == "briefing doc":
        return "briefing-doc"
    if t_label == "study guide":
        return "study-guide"
    if t_label == "blog post":
        return "blog-post"

    if title.startswith(("comparativo técnico:", "comparison table:")):
        return "table-report"
    if title.startswith(("blog:", "na prática:")):
        return "blog-post"

    if "briefing" in title:
        return "briefing-doc"
    if "guia de estudo" in title or "study guide" in title:
        return "study-guide"
    if (
        "comparativo técnico" in title
        or "tabela" in title
        or "comparison table" in title
    ):
        return "table-report"
    if "blog" in title or "na prática:" in title or "artigo" in title:
        return "blog-post"
    return None


def classify_existing(
    artifacts: list[dict],
    recorded_ids: dict[str, str] | None = None,
) -> dict[str, dict]:
    """Map canonical studio keys to existing artifact records.

    Handles NotebookLM's post-generation classification quirks:
    - Completed or active (`in_progress`/`pending`) records take precedence over `failed` records
      regardless of input order; a failed record is retained only when no usable record exists.
    - Artifacts reported with `type_id == 'flashcards'` are mapped to `quiz` only via a recorded
      quiz ID or positive subtype evidence (`type == 'Quiz'` or subtype `'quiz'`), never by title
      alone or unassigned slot fallback.
    - Reports share `type_id == 'report'` (disambiguated by explicit subtype labels and title
      prefixes before generic keywords, or recorded ID; unrecognized custom reports are NOT
      blindly mapped to `blog-post`).
    """
    found: dict[str, dict] = {}
    id_to_key = {art_id: k for k, art_id in (recorded_ids or {}).items() if art_id}

    for art in artifacts:
        art_id = str(art.get("id") or "")
        t_id = (art.get("type_id") or "").lower()
        t_label = (art.get("type") or "").lower()
        title = (art.get("title") or "").lower()

        if art_id and art_id in id_to_key:
            _select_artifact(found, id_to_key[art_id], art)
            continue

        if t_id == "audio":
            _select_artifact(found, "audio", art)
        elif t_id == "video":
            _select_artifact(found, "video", art)
        elif t_id == "infographic":
            _select_artifact(found, "infographic", art)
        elif t_id == "slide_deck":
            _select_artifact(found, "slide-deck", art)
        elif t_id == "mind_map":
            _select_artifact(found, "mind-map", art)
        elif t_id == "quiz":
            _select_artifact(found, "quiz", art)
        elif t_id == "flashcards":
            subtype = str(art.get("subtype") or art.get("report_subtype") or "").lower()
            if t_label == "quiz" or subtype == "quiz":
                _select_artifact(found, "quiz", art)
            else:
                _select_artifact(found, "flashcards", art)
        elif t_id == "data_table":
            _select_artifact(found, "table-report", art)
        elif t_id == "report":
            report_key = _classify_report_key(t_label, title)
            if report_key:
                _select_artifact(found, report_key, art)
    for key, art_id in (recorded_ids or {}).items():
        preferred = next(
            (art for art in artifacts if str(art.get("id") or "") == str(art_id)),
            None,
        )
        if preferred and str(preferred.get("status") or "").lower() in USABLE_STATUSES:
            found[key] = preferred
    return found


def find_generated_artifacts(
    artifacts: list[dict], generated_ids: dict[str, str]
) -> dict[str, dict]:
    """Resolve this run's generated task IDs to their listed artifact rows."""
    artifacts_by_id = {str(art.get("id") or ""): art for art in artifacts}
    return {
        key: artifacts_by_id[art_id]
        for key, art_id in generated_ids.items()
        if art_id in artifacts_by_id
    }


def is_unsupported_data_table_error(out: dict | str) -> bool:
    """Return True only when data-table failed due to server rejecting type=9 as invalid argument."""
    if isinstance(out, dict):
        code = str(out.get("code") or "")
        msg = str(out.get("message") or "").lower()
        return code == "UNCONFIRMED_WRITE" and "invalid argument" in msg
    text = str(out).lower()
    return "unconfirmed_write" in text and "invalid argument" in text


def is_confirmed_pre_submission_failure(out: dict | str) -> bool:
    """Return True only when notebooklm CLI v0.8.6 JSON confirms failure occurred before submission.

    In notebooklm-py v0.8.6, unconfirmed generation outcomes emit ``code == "UNCONFIRMED_WRITE"``,
    ``unconfirmed == True``, ``commit_state == "unknown"`` (or ``"confirmed"``), or
    ``recovery_action in {"inspect_and_reconcile", "wait"}``. Non-dict outputs and other
    post-dispatch / timeout errors are treated as unknown and never retried blindly.
    """
    if not isinstance(out, dict):
        return False
    code = str(out.get("code") or "")
    commit_state = str(out.get("commit_state") or "").lower()
    recovery_action = str(out.get("recovery_action") or "").lower()
    if (
        out.get("unconfirmed") is True
        or code == "UNCONFIRMED_WRITE"
        or commit_state in {"unknown", "confirmed", "rejected"}
        or recovery_action in {"inspect_and_reconcile", "wait"}
    ):
        return False
    if commit_state == "not_sent":
        return True
    return not commit_state and code in PRE_SUBMISSION_ERROR_CODES


def extract_created_id(out: dict | str) -> str:
    if isinstance(out, dict):
        return str(out.get("task_id") or out.get("id") or out.get("note_id") or "")
    return ""


def _is_pt_br(lang: str) -> bool:
    return lang.strip().replace("-", "_").lower() == "pt_br"


def build_specs(nb: str, focus: str, lang: str) -> list[tuple[str, list[str]]]:
    pt_br = _is_pt_br(lang)
    audio_prompt = f"Foque em: {focus}" if pt_br else f"Focus on: {focus}"
    video_prompt = f"Explique visualmente: {focus}" if pt_br else f"Explain visually: {focus}"
    infographic_prompt = (
        f"Visão geral comparativa e arquitetural sobre: {focus}"
        if pt_br
        else f"Comparative and architectural overview of: {focus}"
    )
    slide_prompt = (
        f"Apresentação técnica completa sobre: {focus}"
        if pt_br
        else f"Complete technical presentation on: {focus}"
    )
    briefing_prompt = (
        f"Responda em português brasileiro (pt-BR). Foque em: {focus}"
        if pt_br
        else f"Respond in {lang}. Focus on: {focus}"
    )
    study_prompt = (
        f"Responda em português brasileiro (pt-BR). Foque nos conceitos-chave, arquitetura e prática: {focus}"
        if pt_br
        else f"Respond in {lang}. Focus on key concepts, architecture, and practice: {focus}"
    )
    blog_prompt = (
        f"Responda em português brasileiro (pt-BR). Inicie o título com 'Blog:' ou 'Na Prática:'. Artigo técnico sobre: {focus}"
        if pt_br
        else f"Respond in {lang}. Start the title with 'Blog:'. Technical article about: {focus}"
    )
    flashcards_prompt = (
        f"Em português brasileiro (pt-BR): conceitos-chave e arquitetura sobre {focus}."
        if pt_br
        else f"In {lang}: key concepts and architecture on {focus}."
    )
    quiz_prompt = (
        f"Em português brasileiro (pt-BR): perguntas técnicas e práticas sobre {focus}."
        if pt_br
        else f"In {lang}: technical and practical questions about {focus}."
    )
    mind_map_prompt = (
        f"Mapa mental em português brasileiro (pt-BR) cobrindo: {focus}."
        if pt_br
        else f"Mind map in {lang} covering: {focus}."
    )
    table_report_prompt = (
        f"Crie uma Tabela de Dados comparativa completa em português brasileiro (pt-BR) estruturada em formato tabular Markdown (inicie o título com 'Comparativo Técnico:') sobre {focus}, incluindo colunas para Componente/Critério, Funcionalidades, Performance/Latência, UX, Vantagens e Limitações."
        if pt_br
        else f"Create a complete comparative Data Table in {lang} structured in Markdown table format (start the title with 'Comparativo Técnico:') about {focus}, including columns for Component/Criterion, Features, Performance/Latency, UX, Pros, and Cons."
    )

    return [
        (
            "audio",
            [
                "generate",
                "audio",
                "-n",
                nb,
                "--format",
                "deep-dive",
                "--length",
                "default",
                "--language",
                lang,
                audio_prompt,
                "--json",
            ],
        ),
        (
            "video",
            [
                "generate",
                "video",
                "-n",
                nb,
                "--format",
                "explainer",
                "--style",
                "auto",
                "--language",
                lang,
                video_prompt,
                "--json",
            ],
        ),
        (
            "infographic",
            [
                "generate",
                "infographic",
                "-n",
                nb,
                "--orientation",
                "landscape",
                "--detail",
                "detailed",
                "--language",
                lang,
                infographic_prompt,
                "--json",
            ],
        ),
        (
            "slide-deck",
            [
                "generate",
                "slide-deck",
                "-n",
                nb,
                "--format",
                "detailed",
                "--length",
                "default",
                "--language",
                lang,
                slide_prompt,
                "--json",
            ],
        ),
        (
            "briefing-doc",
            [
                "generate",
                "report",
                "-n",
                nb,
                "--format",
                "briefing-doc",
                "--language",
                lang,
                "--append",
                briefing_prompt,
                "--json",
            ],
        ),
        (
            "study-guide",
            [
                "generate",
                "report",
                "-n",
                nb,
                "--format",
                "study-guide",
                "--language",
                lang,
                "--append",
                study_prompt,
                "--json",
            ],
        ),
        (
            "blog-post",
            [
                "generate",
                "report",
                "-n",
                nb,
                "--format",
                "blog-post",
                "--language",
                lang,
                "--append",
                blog_prompt,
                "--json",
            ],
        ),
        (
            "flashcards",
            [
                "generate",
                "flashcards",
                "-n",
                nb,
                "--difficulty",
                "medium",
                "--quantity",
                "standard",
                flashcards_prompt,
                "--json",
            ],
        ),
        (
            "quiz",
            [
                "generate",
                "quiz",
                "-n",
                nb,
                "--difficulty",
                "medium",
                "--quantity",
                "more",
                quiz_prompt,
                "--json",
            ],
        ),
        (
            "mind-map",
            [
                "generate",
                "mind-map",
                "-n",
                nb,
                "--language",
                lang,
                "--instructions",
                mind_map_prompt,
                "--json",
            ],
        ),
        (
            "table-report",
            [
                "generate",
                "report",
                "-n",
                nb,
                "--format",
                "custom",
                "--language",
                lang,
                table_report_prompt,
                "--json",
            ],
        ),
    ]


def build_native_table_spec(nb: str, focus: str, lang: str) -> list[str]:
    prompt = (
        f"Tabela comparativa sobre {focus}"
        if _is_pt_br(lang)
        else f"Comparison table about {focus}"
    )
    return [
        "generate",
        "data-table",
        "-n",
        nb,
        "--language",
        lang,
        prompt,
        "--json",
    ]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("-n", "--notebook", required=True, help="Notebook URL or UUID")
    parser.add_argument("-f", "--focus", required=True, help="1-2 sentence topic focus (in pt-BR)")
    parser.add_argument(
        "--persona-config",
        default=None,
        help=f"Path to persona_config.json (default: ./{DEFAULT_PERSONA_CONFIG} if present)",
    )
    parser.add_argument("--lang", default="pt_BR", help="Output language code (default: pt_BR)")
    parser.add_argument(
        "--delay",
        type=float,
        default=1.5,
        help="Seconds between CLI calls (default: 1.5)",
    )
    parser.add_argument(
        "--only",
        default="",
        help=f"Comma-separated subset of artifact keys ({','.join(SUPPORTED_KEYS)})",
    )
    parser.add_argument(
        "--try-native-table",
        action="store_true",
        help="Try native data-table before custom report",
    )
    parser.add_argument(
        "--no-wait-audio",
        action="store_true",
        help="Do not wait for audio overview to finish before dispatching video",
    )
    parser.add_argument(
        "--audio-wait-timeout",
        type=int,
        default=600,
        help="Max seconds to wait for audio before dispatching video (default: 600)",
    )
    parser.add_argument(
        "--ignore-fingerprint",
        action="store_true",
        help="Reuse existing artifacts even if recorded inputs changed",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Regenerate requested artifacts even if they already exist",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print commands without executing",
    )
    args = parser.parse_args()

    try:
        nb = extract_notebook_id(args.notebook)
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    focus = args.focus.strip()
    lang = args.lang

    # Comment 12: Validate --only keys up front
    only_set = {k.strip() for k in args.only.split(",") if k.strip()}
    unknown_keys = sorted(only_set - set(SUPPORTED_KEYS))
    if unknown_keys:
        print(
            f"ERROR: Unknown --only key(s): {', '.join(unknown_keys)}. "
            f"Supported keys: {', '.join(SUPPORTED_KEYS)}",
            file=sys.stderr,
        )
        return 2

    # 1. Load and validate persona configuration before touching lock/manifest or CLI
    is_explicit_cfg = args.persona_config is not None
    cfg_path = Path(args.persona_config if is_explicit_cfg else DEFAULT_PERSONA_CONFIG)
    try:
        persona, resp_len = load_persona_config(cfg_path, is_explicit=is_explicit_cfg)
    except (ValueError, TypeError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    specs = build_specs(nb, focus, lang)
    target_keys = [k for k, _ in specs if not only_set or k in only_set]

    cli = PacedCLI(delay=args.delay, dry_run=args.dry_run)
    failures: list[str] = []

    # Comment 2: Serialize concurrent runs targeting the same notebook
    with notebook_lock(nb) as state_dir:
        print(f"==> [1/4] Setting active context & configuring persona on {nb}...")
        rc_use, use_out = cli.run(["use", nb])
        if rc_use != 0:
            print(f"ERROR: 'notebooklm use' failed (rc={rc_use}): {use_out}", file=sys.stderr)
            return 1

        # Comment 4: Stop and fail if configure fails
        rc_cfg, cfg_out = cli.run(
            ["configure", "-n", nb, "--response-length", resp_len, "--persona", persona, "--json"]
        )
        if rc_cfg != 0:
            print(
                f"ERROR: 'notebooklm configure' failed (rc={rc_cfg}): {cfg_out}",
                file=sys.stderr,
            )
            return 1

        # Comment 11: Compute source/persona/focus inputs and compare per artifact.
        ok_fp, current_fp = fetch_sources_fingerprint(
            cli, nb, focus, lang, persona, resp_len
        )
        if not ok_fp:
            return 1
        native_table_command = (
            build_native_table_spec(nb, focus, lang) if args.try_native_table else None
        )
        current_artifact_fingerprints = {
            key: artifact_input_fingerprint(
                current_fp,
                key,
                cmd_args,
                native_table_command if key == "table-report" else None,
            )
            for key, cmd_args in specs
        }

        manifest = load_manifest(state_dir, nb)
        recorded_fp = manifest.get("fingerprint")
        if not isinstance(recorded_fp, str):
            recorded_fp = ""
        raw_recorded_ids = manifest.get("artifacts", {})
        recorded_ids: dict[str, str] = (
            {
                key: value
                for key, value in raw_recorded_ids.items()
                if isinstance(key, str) and isinstance(value, str) and value
            }
            if isinstance(raw_recorded_ids, dict)
            else {}
        )
        raw_artifact_fingerprints = manifest.get("artifact_fingerprints", {})
        recorded_fingerprints: dict[str, str] = (
            {
                key: value
                for key, value in raw_artifact_fingerprints.items()
                if isinstance(key, str) and isinstance(value, str)
            }
            if isinstance(raw_artifact_fingerprints, dict)
            else {}
        )
        raw_fingerprints_by_id = manifest.get("artifact_fingerprints_by_id", {})
        recorded_fingerprints_by_id: dict[str, str] = (
            {
                art_id: value
                for art_id, value in raw_fingerprints_by_id.items()
                if isinstance(art_id, str) and isinstance(value, str)
            }
            if isinstance(raw_fingerprints_by_id, dict)
            else {}
        )
        for key, art_id in recorded_ids.items():
            if art_id not in recorded_fingerprints_by_id and key in recorded_fingerprints:
                recorded_fingerprints_by_id[art_id] = recorded_fingerprints[key]

        def persist_manifest(final_failures: list[str] | None = None) -> None:
            if args.dry_run:
                return
            manifest_fp = compute_manifest_fingerprint(
                current_fp=current_fp,
                recorded_fp=recorded_fp,
                recorded_ids=recorded_ids,
                recorded_fingerprints_by_id=recorded_fingerprints_by_id,
                recorded_fingerprints=recorded_fingerprints,
                current_artifact_fingerprints=current_artifact_fingerprints,
                only_set=only_set,
                ignore_fingerprint=args.ignore_fingerprint,
                failures=failures if final_failures is None else final_failures,
            )
            save_manifest(
                state_dir,
                nb,
                {
                    "notebook_id": nb,
                    "fingerprint": manifest_fp,
                    "focus": focus,
                    "lang": lang,
                    "artifacts": recorded_ids,
                    "artifact_fingerprints": recorded_fingerprints,
                    "artifact_fingerprints_by_id": recorded_fingerprints_by_id,
                },
            )

        fingerprint_changed = bool(
            recorded_fp and recorded_fp != current_fp and not args.ignore_fingerprint
        )
        if fingerprint_changed:
            print(
                f"==> Notebook inputs or persona settings changed "
                f"(fingerprint {recorded_fp} -> {current_fp}); "
                "checking each requested artifact's recorded inputs..."
            )

        # Comment 1: Check artifact list return code and response shape
        print("==> [2/4] Inspecting existing Studio artifacts...")
        ok_list, existing_list = fetch_artifacts(cli, nb)
        if not ok_list:
            return 1
        existing_map = classify_existing(existing_list, recorded_ids=recorded_ids)

        print(f"==> [3/4] Dispatching Studio artifacts (pacing={args.delay}s)...")
        dispatched_audio_id: str | None = None
        audio_wait_required = False
        wants_video = "video" in target_keys
        existing_audio = existing_map.get("audio")
        if existing_audio and str(existing_audio.get("status") or "").lower() in (
            "in_progress",
            "pending",
        ):
            dispatched_audio_id = str(existing_audio.get("id") or "") or None
            audio_wait_required = True
        fingerprint_candidates: dict[str, str] = {}
        generated_keys: set[str] = set()
        generated_ids_by_key: dict[str, str] = {}
        retried_ids_by_key: dict[str, str] = {}

        def sync_audio_wait_from_inventory() -> None:
            nonlocal dispatched_audio_id, audio_wait_required
            if not wants_video:
                return
            current_audio = existing_map.get("audio")
            if current_audio and str(current_audio.get("status") or "").lower() in (
                "in_progress",
                "pending",
            ):
                dispatched_audio_id = str(current_audio.get("id") or "") or None
                audio_wait_required = True
            else:
                dispatched_audio_id = None
                audio_wait_required = False

        def record_accepted_generation(key: str, art_id: str) -> None:
            generated_keys.add(key)
            if art_id:
                generated_ids_by_key[key] = art_id
                recorded_ids[key] = art_id
                art_fp = current_artifact_fingerprints[key]
                recorded_fingerprints[key] = art_fp
                recorded_fingerprints_by_id[art_id] = art_fp
                persist_manifest()

        def check_listing_after_unconfirmed(
            key: str,
            out: dict | str,
            pre_dispatch_ids: set[str],
        ) -> tuple[bool, dict | None]:
            nonlocal existing_list, existing_map, dispatched_audio_id, audio_wait_required
            ok_check, refreshed_list = fetch_artifacts(cli, nb)
            if not ok_check:
                return False, None
            existing_list = refreshed_list
            existing_map = classify_existing(existing_list, recorded_ids=recorded_ids)
            task_id = extract_created_id(out)
            recovered: dict | None = None
            if task_id:
                recovered = next(
                    (
                        art
                        for art in refreshed_list
                        if str(art.get("id") or "") == task_id
                    ),
                    None,
                )
            if recovered is None:
                new_rows = [
                    art
                    for art in refreshed_list
                    if str(art.get("id") or "") not in pre_dispatch_ids
                ]
                recovered = classify_existing(new_rows, recorded_ids=recorded_ids).get(key)
            if recovered is not None:
                rec_id = str(recovered.get("id") or "")
                record_accepted_generation(key, rec_id)
                if key == "audio" and wants_video:
                    rec_status = str(recovered.get("status") or "").lower()
                    if rec_status in ("in_progress", "pending"):
                        dispatched_audio_id = rec_id or None
                        audio_wait_required = True
                    else:
                        sync_audio_wait_from_inventory()
                return True, recovered
            if key == "audio" and wants_video:
                sync_audio_wait_from_inventory()
            return True, None

        for key, cmd_args in specs:
            if only_set and key not in only_set:
                continue

            prev = existing_map.get(key)
            current_artifact_fp = current_artifact_fingerprints[key]
            prev_id = str(prev.get("id") or "") if prev else ""
            prev_fingerprint = lookup_recorded_fingerprint(
                key,
                prev_id,
                recorded_ids,
                recorded_fingerprints,
                recorded_fingerprints_by_id,
            )
            expected_id = recorded_ids.get(key)
            artifact_stale = bool(
                prev
                and not args.ignore_fingerprint
                and (
                    (prev_fingerprint and prev_fingerprint != current_artifact_fp)
                    or (prev_fingerprint is None and recorded_fp and recorded_fp != current_fp)
                    or (
                        expected_id
                        and prev_id != expected_id
                        and prev_fingerprint != current_artifact_fp
                    )
                )
            )
            if artifact_stale:
                print(f"  [STALE] {key}: recorded inputs differ; regenerating...")
            if prev and not args.force and not artifact_stale:
                status = (prev.get("status") or "").lower()
                art_id = str(prev.get("id") or "")
                if status in USABLE_STATUSES:
                    print(f"  [SKIP] {key}: already {status} (id={art_id})")
                    if art_id:
                        recorded_ids[key] = art_id
                        if prev_fingerprint is not None:
                            recorded_fingerprints[key] = prev_fingerprint
                            recorded_fingerprints_by_id[art_id] = prev_fingerprint
                        else:
                            recorded_fingerprints.pop(key, None)
                    if key == "audio" and status in ("in_progress", "pending") and wants_video:
                        dispatched_audio_id = art_id or None
                        audio_wait_required = True
                    continue
                if status == "failed" and art_id:
                    if (
                        key == "video"
                        and audio_wait_required
                        and not args.no_wait_audio
                    ):
                        if not wait_for_audio_completion(
                            cli,
                            nb,
                            dispatched_audio_id,
                            args.audio_wait_timeout,
                            "retrying video",
                        ):
                            failures.append("audio-wait-before-video")
                            continue
                        audio_wait_required = False
                    # Comment 8: Check retry result and fall back to fresh generation if retry fails
                    print(f"  [RETRY] {key}: retrying failed artifact {art_id}")
                    rc_retry, retry_out = cli.run(["artifact", "retry", art_id, "-n", nb, "--json"])
                    if rc_retry == 0:
                        recorded_ids[key] = art_id
                        retried_ids_by_key[key] = art_id
                        if (
                            prev_fingerprint == current_artifact_fp
                            and not args.ignore_fingerprint
                        ):
                            fingerprint_candidates[key] = art_id
                        persist_manifest()
                        if key == "audio" and wants_video:
                            dispatched_audio_id = art_id
                            audio_wait_required = True
                        continue
                    print(
                        f"  [WARN] retry failed for {key} (rc={rc_retry}: {retry_out}); "
                        "falling back to fresh generation...",
                        file=sys.stderr,
                    )

            if key == "audio" and audio_wait_required:
                if not wait_for_audio_completion(
                    cli,
                    nb,
                    dispatched_audio_id,
                    args.audio_wait_timeout,
                    "starting replacement audio",
                ):
                    failures.append("audio-wait-before-audio")
                    continue
                audio_wait_required = False
                dispatched_audio_id = None

            if (
                key == "video"
                and audio_wait_required
                and not args.no_wait_audio
            ):
                if not wait_for_audio_completion(
                    cli,
                    nb,
                    dispatched_audio_id,
                    args.audio_wait_timeout,
                    "dispatching video",
                ):
                    failures.append("audio-wait-before-video")
                    continue
                audio_wait_required = False

            if key == "table-report" and args.try_native_table:
                # Comment 10: Only fall back to custom report on the unsupported-operation error
                assert native_table_command is not None
                pre_dt_ids = {str(art.get("id") or "") for art in existing_list if art.get("id")}
                rc_dt, dt_out = cli.run(native_table_command)
                if rc_dt == 0:
                    created_id = extract_created_id(dt_out)
                    record_accepted_generation(key, created_id)
                    print("  [OK] table-report (native data-table)")
                    continue
                if not is_unsupported_data_table_error(dt_out):
                    if not args.dry_run and not is_confirmed_pre_submission_failure(dt_out):
                        ok_check, recovered = check_listing_after_unconfirmed(
                            key, dt_out, pre_dt_ids
                        )
                        if not ok_check:
                            return 1
                        if recovered is not None:
                            rec_status = str(recovered.get("status") or "").lower()
                            rec_id = str(recovered.get("id") or "")
                            if rec_status in USABLE_STATUSES:
                                print(f"  [OK] {key}: recovered from listing (id={rec_id})")
                            continue
                    print(
                        f"  [ERR({rc_dt})] table-report (native data-table): {dt_out}",
                        file=sys.stderr,
                    )
                    failures.append(key)
                    continue
                print(
                    "  [FALLBACK] native data-table rejected (UNCONFIRMED_WRITE / invalid argument); "
                    "generating custom tabular report..."
                )

            if key == "audio" and wants_video:
                # Do not let a previous audio ID mask an accepted generation whose ID is missing.
                dispatched_audio_id = None
                audio_wait_required = True
            wait_inline = (
                key == "audio"
                and wants_video
                and not args.no_wait_audio
            )
            dispatch_args = cmd_args
            if wait_inline:
                # The CLI's --wait blocks on the generation task ID; artifact wait accepts artifact IDs.
                dispatch_args = [
                    *cmd_args,
                    "--wait",
                    "--timeout",
                    str(args.audio_wait_timeout),
                ]
            pre_dispatch_ids = {
                str(art.get("id") or "") for art in existing_list if art.get("id")
            }
            rc, out = cli.run(dispatch_args)
            recovered_from_listing: dict | None = None
            if rc != 0 and not args.dry_run:
                if wait_inline:
                    # A timed-out --wait or failed call may leave a live server task; inspect listing.
                    print(
                        f"  [WARN] {key} generation/wait failed (rc={rc}: {out}); "
                        "not dispatching a second audio task; checking artifact listing...",
                        file=sys.stderr,
                    )
                    ok_check, recovered_from_listing = check_listing_after_unconfirmed(
                        key, out, pre_dispatch_ids
                    )
                    if not ok_check:
                        return 1
                elif is_confirmed_pre_submission_failure(out):
                    # Comment 9: Bounded retry only when confirmed before submission (paced by PacedCLI)
                    print(
                        f"  [WARN] {key} confirmed pre-submission failure (rc={rc}: {out}); "
                        "retrying once...",
                        file=sys.stderr,
                    )
                    rc, out = cli.run(dispatch_args)
                    if rc != 0 and not is_confirmed_pre_submission_failure(out):
                        print(
                            f"  [WARN] {key} retry returned unconfirmed/unknown outcome "
                            f"(rc={rc}: {out}); checking artifact listing...",
                            file=sys.stderr,
                        )
                        ok_check, recovered_from_listing = check_listing_after_unconfirmed(
                            key, out, pre_dispatch_ids
                        )
                        if not ok_check:
                            return 1
                else:
                    print(
                        f"  [WARN] {key} generation outcome unconfirmed/unknown "
                        f"(rc={rc}: {out}); not resending; checking artifact listing...",
                        file=sys.stderr,
                    )
                    ok_check, recovered_from_listing = check_listing_after_unconfirmed(
                        key, out, pre_dispatch_ids
                    )
                    if not ok_check:
                        return 1

            if rc == 0:
                created_id = extract_created_id(out)
                record_accepted_generation(key, created_id)
                if key == "audio" and wants_video:
                    dispatched_audio_id = created_id or None
                    audio_wait_required = not wait_inline
                print(f"  [OK] {key}: {out if isinstance(out, dict) else str(out)[:120]}")
            elif recovered_from_listing is not None:
                rec_id = str(recovered_from_listing.get("id") or "")
                rec_status = str(recovered_from_listing.get("status") or "").lower()
                if rec_status in USABLE_STATUSES:
                    print(f"  [OK] {key}: recovered from listing (id={rec_id})")
                else:
                    print(
                        f"  [WARN] {key}: listing shows {rec_status or 'non-usable'} "
                        f"artifact {rec_id}; deferring to final retry...",
                        file=sys.stderr,
                    )
            else:
                if key == "audio" and wants_video:
                    sync_audio_wait_from_inventory()
                print(
                    f"  [ERR({rc})] {key}: {out if isinstance(out, dict) else str(out)[:120]}",
                    file=sys.stderr,
                )
                failures.append(key)

        # Comment 9: Inspect final listing and retry any newly failed artifacts once
        print("==> [4/4] Fetching final Studio status...")
        ok_final, final_artifacts = fetch_artifacts(cli, nb)
        if not ok_final:
            return 1

        final_map = classify_existing(final_artifacts, recorded_ids=recorded_ids)
        generated_artifacts = find_generated_artifacts(final_artifacts, generated_ids_by_key)
        retried_artifacts = find_generated_artifacts(final_artifacts, retried_ids_by_key)
        retried_in_final = False
        for key in target_keys:
            if key in generated_keys:
                art = generated_artifacts.get(key)
            elif key in retried_ids_by_key:
                art = retried_artifacts.get(key)
            else:
                art = final_map.get(key)
            if art and (art.get("status") or "").lower() == "failed" and art.get("id"):
                art_id = str(art["id"])
                print(f"  [FINAL-RETRY] {key}: retrying newly failed artifact {art_id}...")
                rc_fr, fr_out = cli.run(["artifact", "retry", art_id, "-n", nb, "--json"])
                retried_in_final = True
                if rc_fr != 0:
                    print(
                        f"  [ERR({rc_fr})] final retry failed for {key}: {fr_out}",
                        file=sys.stderr,
                    )
                    if key not in failures:
                        failures.append(key)
                elif (
                    not args.ignore_fingerprint
                    and art_id
                    and lookup_recorded_fingerprint(
                        key,
                        art_id,
                        recorded_ids,
                        recorded_fingerprints,
                        recorded_fingerprints_by_id,
                    )
                    == current_artifact_fingerprints[key]
                ):
                    fingerprint_candidates[key] = art_id

        if retried_in_final:
            ok_final, final_artifacts = fetch_artifacts(cli, nb)
            if not ok_final:
                return 1
            final_map = classify_existing(final_artifacts, recorded_ids=recorded_ids)
            generated_artifacts = find_generated_artifacts(final_artifacts, generated_ids_by_key)
            retried_artifacts = find_generated_artifacts(final_artifacts, retried_ids_by_key)

        for key in target_keys:
            if key in generated_keys:
                art = generated_artifacts.get(key)
            elif key in retried_ids_by_key:
                art = retried_artifacts.get(key)
            else:
                art = final_map.get(key)
            status = str(art.get("status") or "").lower() if art else ""
            art_id = str(art.get("id") or "") if art else ""
            if art and art_id and status in USABLE_STATUSES:
                recorded_ids[key] = art_id
                if key in generated_keys or fingerprint_candidates.get(key) == art_id:
                    recorded_fingerprints[key] = current_artifact_fingerprints[key]
                    recorded_fingerprints_by_id[art_id] = current_artifact_fingerprints[key]
                    failures = [failure for failure in failures if failure != key]
                elif art_id in recorded_fingerprints_by_id:
                    recorded_fingerprints[key] = recorded_fingerprints_by_id[art_id]
                else:
                    recorded_fingerprints.pop(key, None)
            if (
                not args.dry_run
                and (not art or status not in USABLE_STATUSES)
                and key not in failures
            ):
                failures.append(key)

        persist_manifest(final_failures=failures)

        manifest_fp = compute_manifest_fingerprint(
            current_fp=current_fp,
            recorded_fp=recorded_fp,
            recorded_ids=recorded_ids,
            recorded_fingerprints_by_id=recorded_fingerprints_by_id,
            recorded_fingerprints=recorded_fingerprints,
            current_artifact_fingerprints=current_artifact_fingerprints,
            only_set=only_set,
            ignore_fingerprint=args.ignore_fingerprint,
            failures=failures,
        )
        summary_payload = {
            "notebook_id": nb,
            "persona_status": "planned" if args.dry_run else "applied",
            "response_length": resp_len,
            "persona": persona,
            "fingerprint": manifest_fp,
            "count": len(final_artifacts),
            "failures": failures,
            "artifacts": final_artifacts,
        }
        print(json.dumps(summary_payload, indent=2, ensure_ascii=False))

        # Comment 3: Return non-zero if any required command or artifact failed
        if failures:
            print(
                f"ERROR: Studio run completed with failed/unverified step(s): {', '.join(failures)}",
                file=sys.stderr,
            )
            return 1
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
