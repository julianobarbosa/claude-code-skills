"""Unit tests for skills/notebooklm-studio/scripts/run_studio.py."""

from __future__ import annotations

import importlib.util
import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

SCRIPT_PATH = Path(__file__).resolve().parents[1] / "scripts" / "run_studio.py"
SPEC = importlib.util.spec_from_file_location("run_studio", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
run_studio = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(run_studio)

VALID_UUID = "550e8400-e29b-41d4-a716-446655440000"
UPPER_UUID = "550E8400-E29B-41D4-A716-446655440000"


def _make_artifact(
    art_id: str,
    type_id: str,
    status: str = "completed",
    title: str = "Artifact",
    art_type: str | None = None,
) -> dict:
    row: dict = {
        "id": art_id,
        "type_id": type_id,
        "status": status,
        "title": title,
    }
    if art_type is not None:
        row["type"] = art_type
    return row


class ExtractNotebookIdTests(unittest.TestCase):
    def test_accepts_canonical_and_uppercase_uuid(self) -> None:
        self.assertEqual(run_studio.extract_notebook_id(VALID_UUID), VALID_UUID)
        self.assertEqual(run_studio.extract_notebook_id(f"  {UPPER_UUID}  "), VALID_UUID)

    def test_accepts_documented_urls(self) -> None:
        self.assertEqual(
            run_studio.extract_notebook_id(
                f"https://notebooklm.google.com/notebook/{UPPER_UUID}?authuser=0#section"
            ),
            VALID_UUID,
        )
        self.assertEqual(
            run_studio.extract_notebook_id(
                f"https://notebook.google.com/notebook/{VALID_UUID}/"
            ),
            VALID_UUID,
        )

    def test_rejects_invalid_and_traversal_inputs(self) -> None:
        invalid_inputs = [
            "",
            "   ",
            "../../etc/passwd",
            f"http://notebooklm.google.com/notebook/{VALID_UUID}",
            f"https://evil.example/notebook/{VALID_UUID}",
            f"https://notebooklm.google.com/notebook/{VALID_UUID}/extra",
            f"prefix-{VALID_UUID}",
            "not-a-uuid",
        ]
        for raw in invalid_inputs:
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                run_studio.extract_notebook_id(raw)

    def test_main_rejects_invalid_notebook_before_opening_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bad_cfg = Path(tmp) / "bad.json"
            bad_cfg.write_text("{not-json", encoding="utf-8")
            stderr = io.StringIO()
            with (
                mock.patch.object(
                    sys,
                    "argv",
                    [
                        "run_studio.py",
                        "-n",
                        "../../escape",
                        "-f",
                        "topic",
                        "--persona-config",
                        str(bad_cfg),
                    ],
                ),
                mock.patch("pathlib.Path.open") as mocked_open,
                redirect_stderr(stderr),
            ):
                rc = run_studio.main()
            self.assertEqual(rc, 2)
            mocked_open.assert_not_called()
            self.assertIn("Invalid notebook identifier", stderr.getvalue())


class PersonaConfigTests(unittest.TestCase):
    def test_default_missing_preserves_builtin_defaults(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            persona, resp_len = run_studio.load_persona_config(
                Path(tmp) / "persona_config.json", is_explicit=False
            )
            self.assertEqual(persona, run_studio.DEFAULT_PERSONA)
            self.assertEqual(resp_len, run_studio.DEFAULT_RESPONSE_LENGTH)

    def test_explicit_missing_raises(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "missing.json"
            with self.assertRaises(ValueError) as ctx:
                run_studio.load_persona_config(missing, is_explicit=True)
            self.assertIn(str(missing), str(ctx.exception))

    def test_invalid_json_non_object_and_non_string_fields_fail_cleanly(self) -> None:
        cases = [
            ("{bad json", "Invalid persona config"),
            ("[]", "expected JSON object"),
            ('{"persona": 123}', "'persona' must be a string"),
            ('{"response_length": null}', "'response_length' must be a string"),
            ('{"persona": "Custom", "response_length": ["longer"]}', "'response_length' must be a string"),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            for idx, (content, expected_msg) in enumerate(cases):
                cfg_path = Path(tmp) / f"cfg_{idx}.json"
                cfg_path.write_text(content, encoding="utf-8")
                with self.subTest(content=content):
                    with mock.patch.object(
                        sys,
                        "argv",
                        [
                            "run_studio.py",
                            "-n",
                            VALID_UUID,
                            "-f",
                            "topic",
                            "--persona-config",
                            str(cfg_path),
                        ],
                    ):
                        stderr = io.StringIO()
                        with redirect_stderr(stderr):
                            rc = run_studio.main()
                    self.assertEqual(rc, 2)
                    self.assertIn(str(cfg_path), stderr.getvalue())
                    self.assertIn(expected_msg, stderr.getvalue())


class ClassifyExistingTests(unittest.TestCase):
    def test_second_flashcard_deck_never_fills_quiz_slot(self) -> None:
        artifacts = [
            _make_artifact("fc-1", "flashcards", "completed", "Flashcards: Arquitetura"),
            _make_artifact("fc-2", "flashcards", "completed", "Teste de Conceitos"),
            _make_artifact("fc-3", "flashcards", "completed", "Quiz de Revisão"),
            _make_artifact("fc-4", "flashcards", "completed", "Deck Extra"),
        ]
        mapped = run_studio.classify_existing(artifacts)
        self.assertEqual(mapped["flashcards"]["id"], "fc-1")
        self.assertNotIn("quiz", mapped)

    def test_quiz_reported_as_flashcards_accepted_with_recorded_id_or_subtype(self) -> None:
        by_id = run_studio.classify_existing(
            [
                _make_artifact("fc-1", "flashcards", "completed", "Deck 1"),
                _make_artifact("qz-1", "flashcards", "completed", "Deck 2"),
            ],
            recorded_ids={"quiz": "qz-1"},
        )
        self.assertEqual(by_id["flashcards"]["id"], "fc-1")
        self.assertEqual(by_id["quiz"]["id"], "qz-1")

        by_subtype = run_studio.classify_existing(
            [
                _make_artifact("fc-1", "flashcards", "completed", "Deck 1", art_type="Flashcards"),
                _make_artifact("qz-2", "flashcards", "completed", "Deck 2", art_type="Quiz"),
            ]
        )
        self.assertEqual(by_subtype["flashcards"]["id"], "fc-1")
        self.assertEqual(by_subtype["quiz"]["id"], "qz-2")

    def test_report_subtype_precedence_and_markers(self) -> None:
        artifacts = [
            _make_artifact(
                "blog-1",
                "report",
                "completed",
                "Tabela de Trade-offs em Produção",
                art_type="Blog Post",
            ),
            _make_artifact(
                "tbl-1",
                "report",
                "completed",
                "Comparativo Técnico: Blog vs Docs",
                art_type="Report",
            ),
        ]
        mapped = run_studio.classify_existing(artifacts)
        self.assertEqual(mapped["blog-post"]["id"], "blog-1")
        self.assertEqual(mapped["table-report"]["id"], "tbl-1")

        prefix_mapped = run_studio.classify_existing(
            [
                _make_artifact(
                    "blog-2",
                    "report",
                    "completed",
                    "Blog: Comparando Tabela X e Y",
                    art_type="Report",
                ),
                _make_artifact(
                    "tbl-2",
                    "report",
                    "completed",
                    "Tabela comparativa de Latência",
                    art_type="Report",
                ),
            ]
        )
        self.assertEqual(prefix_mapped["blog-post"]["id"], "blog-2")
        self.assertEqual(prefix_mapped["table-report"]["id"], "tbl-2")


class BuildSpecsLanguageTests(unittest.TestCase):
    def test_default_pt_br_preserves_portuguese_instructions(self) -> None:
        specs = dict(run_studio.build_specs(VALID_UUID, "Observabilidade", "pt_BR"))
        self.assertIn("pt-BR", " ".join(specs["quiz"]))
        self.assertIn("pt-BR", " ".join(specs["flashcards"]))
        self.assertIn("pt-BR", " ".join(specs["briefing-doc"]))
        self.assertIn("pt-BR", " ".join(specs["mind-map"]))
        self.assertIn("--language", specs["briefing-doc"])
        self.assertIn("--language", specs["mind-map"])
        self.assertNotIn("--language", specs["quiz"])
        self.assertNotIn("--language", specs["flashcards"])

    def test_non_pt_br_uses_selected_lang_and_no_hardcoded_pt_br(self) -> None:
        specs = dict(run_studio.build_specs(VALID_UUID, "Observability", "en"))
        for key in ("briefing-doc", "study-guide", "blog-post", "flashcards", "quiz", "mind-map", "table-report"):
            joined = " ".join(specs[key])
            self.assertNotIn("pt-BR", joined, f"{key} still hardcodes pt-BR")
            self.assertNotIn("português", joined, f"{key} still hardcodes português")
            self.assertIn("en", joined)
        for key in ("audio", "video", "infographic", "slide-deck", "briefing-doc", "study-guide", "blog-post", "mind-map", "table-report"):
            idx = specs[key].index("--language")
            self.assertEqual(specs[key][idx + 1], "en")
        self.assertNotIn("--language", specs["quiz"])
        self.assertNotIn("--language", specs["flashcards"])


class RetryPredicateTests(unittest.TestCase):
    def test_pre_submission_predicate(self) -> None:
        self.assertTrue(
            run_studio.is_confirmed_pre_submission_failure(
                {"error": True, "code": "NETWORK_ERROR", "commit_state": "not_sent"}
            )
        )
        self.assertTrue(
            run_studio.is_confirmed_pre_submission_failure(
                {"error": True, "code": "AUTH_ERROR", "message": "expired"}
            )
        )
        self.assertFalse(
            run_studio.is_confirmed_pre_submission_failure(
                {
                    "error": True,
                    "code": "UNCONFIRMED_WRITE",
                    "unconfirmed": True,
                    "commit_state": "unknown",
                    "recovery_action": "inspect_and_reconcile",
                }
            )
        )
        self.assertFalse(
            run_studio.is_confirmed_pre_submission_failure(
                {"error": True, "code": "ARTIFACT_TIMEOUT", "task_id": "a1"}
            )
        )
        self.assertFalse(
            run_studio.is_confirmed_pre_submission_failure(
                {"error": True, "code": "RATE_LIMITED", "commit_state": "rejected"}
            )
        )
        self.assertFalse(run_studio.is_confirmed_pre_submission_failure("raw stderr crash"))


class RunnerFlowTests(unittest.TestCase):
    def _run_main_with_fake_cli(
        self,
        argv: list[str],
        fake_run,
        state_dir: Path,
    ) -> tuple[int, str, str]:
        stdout = io.StringIO()
        stderr = io.StringIO()
        with (
            mock.patch.object(sys, "argv", ["run_studio.py", *argv]),
            mock.patch.object(run_studio.tempfile, "gettempdir", return_value=str(state_dir)),
            mock.patch.object(run_studio.PacedCLI, "run", autospec=True, side_effect=fake_run),
            redirect_stdout(stdout),
            redirect_stderr(stderr),
        ):
            rc = run_studio.main()
        return rc, stdout.getvalue(), stderr.getvalue()

    def test_persists_accepted_id_before_final_listing_failure_and_reuses_on_rerun(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp)
            calls_run1: list[list[str]] = []
            list_count = 0

            def fake_run1(_self, args: list[str]) -> tuple[int, dict | str]:
                nonlocal list_count
                calls_run1.append(args)
                if args[:1] == ["use"] or args[:1] == ["configure"]:
                    return 0, {}
                if args[:2] == ["source", "list"]:
                    return 0, {"sources": [{"id": "s1", "title": "S1"}]}
                if args[:2] == ["artifact", "list"]:
                    list_count += 1
                    if list_count == 1:
                        return 0, {"artifacts": []}
                    return 1, {"error": True, "message": "listing outage"}
                if args[:2] == ["generate", "quiz"]:
                    return 0, {"task_id": "qz-created-1"}
                raise AssertionError(f"Unexpected call: {args}")

            rc1, _, _ = self._run_main_with_fake_cli(
                ["-n", VALID_UUID, "-f", "focus", "--only", "quiz", "--delay", "0"],
                fake_run1,
                state_dir,
            )
            self.assertEqual(rc1, 1)

            manifest_path = state_dir / "notebooklm-studio" / f"{VALID_UUID}.manifest.json"
            self.assertTrue(manifest_path.is_file())
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(manifest["artifacts"]["quiz"], "qz-created-1")
            self.assertIn("qz-created-1", manifest["artifact_fingerprints_by_id"])

            # Rerun: saved ID is present and completed -> must reuse without calling generate quiz again.
            calls_run2: list[list[str]] = []

            def fake_run2(_self, args: list[str]) -> tuple[int, dict | str]:
                calls_run2.append(args)
                if args[:1] == ["use"] or args[:1] == ["configure"]:
                    return 0, {}
                if args[:2] == ["source", "list"]:
                    return 0, {"sources": [{"id": "s1", "title": "S1"}]}
                if args[:2] == ["artifact", "list"]:
                    return 0, {
                        "artifacts": [
                            _make_artifact("qz-created-1", "flashcards", "completed", "Custom Title")
                        ]
                    }
                raise AssertionError(f"Should not generate/retry when saved ID is valid: {args}")

            rc2, out2, _ = self._run_main_with_fake_cli(
                ["-n", VALID_UUID, "-f", "focus", "--only", "quiz", "--delay", "0"],
                fake_run2,
                state_dir,
            )
            self.assertEqual(rc2, 0)
            self.assertFalse(any(c[:2] == ["generate", "quiz"] for c in calls_run2))
            payload = json.loads(out2.split("{\n", 1)[1].rsplit("}", 1)[0].join(["{\n", "}"]))
            self.assertEqual(payload["failures"], [])

    def test_unconfirmed_generate_absent_never_resends_and_checks_listing_before_video(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp)
            calls: list[list[str]] = []
            list_calls = 0

            def fake_run(_self, args: list[str]) -> tuple[int, dict | str]:
                nonlocal list_calls
                calls.append(args)
                if args[:1] == ["use"] or args[:1] == ["configure"]:
                    return 0, {}
                if args[:2] == ["source", "list"]:
                    return 0, {"sources": [{"id": "s1", "title": "S1"}]}
                if args[:2] == ["artifact", "list"]:
                    list_calls += 1
                    if list_calls == 1:
                        return 0, {"artifacts": []}
                    if list_calls == 2:
                        return 0, {
                            "artifacts": [
                                _make_artifact("aud-1", "audio", "in_progress", "Audio Overview")
                            ]
                        }
                    return 0, {
                        "artifacts": [
                            _make_artifact("aud-1", "audio", "completed", "Audio Overview"),
                            _make_artifact("vid-1", "video", "completed", "Video Overview"),
                        ]
                    }
                if args[:2] == ["generate", "audio"]:
                    return 1, {
                        "error": True,
                        "code": "UNCONFIRMED_WRITE",
                        "unconfirmed": True,
                        "commit_state": "unknown",
                        "recovery_action": "inspect_and_reconcile",
                    }
                if args[:2] == ["artifact", "wait"]:
                    return 0, {"status": "completed"}
                if args[:2] == ["generate", "video"]:
                    return 0, {"task_id": "vid-1"}
                raise AssertionError(f"Unexpected call: {args}")

            rc, out, err = self._run_main_with_fake_cli(
                ["-n", VALID_UUID, "-f", "focus", "--only", "audio,video", "--delay", "0"],
                fake_run,
                state_dir,
            )
            self.assertEqual(rc, 0, f"stdout={out}\nstderr={err}")
            gen_audio = [i for i, c in enumerate(calls) if c[:2] == ["generate", "audio"]]
            art_list = [i for i, c in enumerate(calls) if c[:2] == ["artifact", "list"]]
            wait_aud = [i for i, c in enumerate(calls) if c[:3] == ["artifact", "wait", "aud-1"]]
            gen_video = [i for i, c in enumerate(calls) if c[:2] == ["generate", "video"]]
            self.assertEqual(len(gen_audio), 1)
            self.assertTrue(any(gen_audio[0] < i < wait_aud[0] for i in art_list))
            self.assertLess(wait_aud[0], gen_video[0])

    def test_confirmed_pre_submission_failure_retries_once_and_unconfirmed_absent_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp)
            calls: list[list[str]] = []
            quiz_attempts = 0

            def fake_run(_self, args: list[str]) -> tuple[int, dict | str]:
                nonlocal quiz_attempts
                calls.append(args)
                if args[:1] == ["use"] or args[:1] == ["configure"]:
                    return 0, {}
                if args[:2] == ["source", "list"]:
                    return 0, {"sources": [{"id": "s1", "title": "S1"}]}
                if args[:2] == ["artifact", "list"]:
                    return 0, {
                        "artifacts": [
                            _make_artifact("qz-1", "quiz", "completed", "Quiz")
                        ]
                        if quiz_attempts >= 2
                        else []
                    }
                if args[:2] == ["generate", "quiz"]:
                    quiz_attempts += 1
                    if quiz_attempts == 1:
                        return 1, {"error": True, "code": "NETWORK_ERROR", "commit_state": "not_sent"}
                    return 0, {"task_id": "qz-1"}
                if args[:2] == ["generate", "mind-map"]:
                    return 1, {
                        "error": True,
                        "code": "UNCONFIRMED_WRITE",
                        "unconfirmed": True,
                        "commit_state": "unknown",
                    }
                raise AssertionError(f"Unexpected call: {args}")

            rc, out, _ = self._run_main_with_fake_cli(
                ["-n", VALID_UUID, "-f", "focus", "--only", "quiz,mind-map", "--delay", "0"],
                fake_run,
                state_dir,
            )
            self.assertEqual(rc, 1)
            self.assertEqual(sum(1 for c in calls if c[:2] == ["generate", "quiz"]), 2)
            self.assertEqual(sum(1 for c in calls if c[:2] == ["generate", "mind-map"]), 1)
            payload = json.loads(out.split("{\n", 1)[1].rsplit("}", 1)[0].join(["{\n", "}"]))
            self.assertEqual(payload["failures"], ["mind-map"])

    def test_absent_saved_id_does_not_skip_old_artifact_and_dry_run_reports_planned(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp)
            nb_dir = state_dir / "notebooklm-studio"
            nb_dir.mkdir(parents=True, exist_ok=True)
            manifest_path = nb_dir / f"{VALID_UUID}.manifest.json"
            manifest_path.write_text(
                json.dumps(
                    {
                        "notebook_id": VALID_UUID,
                        "fingerprint": "oldfp00000000000",
                        "artifacts": {"quiz": "qz-missing"},
                        "artifact_fingerprints": {"quiz": "any"},
                        "artifact_fingerprints_by_id": {"qz-missing": "any"},
                    }
                ),
                encoding="utf-8",
            )
            calls: list[list[str]] = []

            def fake_run(_self, args: list[str]) -> tuple[int, dict | str]:
                calls.append(args)
                if args[:1] == ["use"] or args[:1] == ["configure"]:
                    return 0, {}
                if args[:2] == ["source", "list"]:
                    return 0, {"sources": [{"id": "s1", "title": "S1"}]}
                if args[:2] == ["artifact", "list"]:
                    return 0, {
                        "artifacts": [
                            _make_artifact("qz-old", "quiz", "completed", "Old Quiz"),
                            _make_artifact("qz-new", "quiz", "completed", "New Quiz"),
                        ]
                        if any(c[:2] == ["generate", "quiz"] for c in calls)
                        else [_make_artifact("qz-old", "quiz", "completed", "Old Quiz")]
                    }
                if args[:2] == ["generate", "quiz"]:
                    return 0, {"task_id": "qz-new"}
                raise AssertionError(f"Unexpected call: {args}")

            rc, out, _ = self._run_main_with_fake_cli(
                ["-n", VALID_UUID, "-f", "focus", "--only", "quiz", "--delay", "0"],
                fake_run,
                state_dir,
            )
            self.assertEqual(rc, 0)
            self.assertTrue(any(c[:2] == ["generate", "quiz"] for c in calls))
            payload = json.loads(out.split("{\n", 1)[1].rsplit("}", 1)[0].join(["{\n", "}"]))
            self.assertEqual(payload["persona_status"], "applied")

            cfg_path = Path(tmp) / "custom_persona.json"
            cfg_path.write_text(
                json.dumps({"persona": "Custom EN Analyst", "response_length": "shorter"}),
                encoding="utf-8",
            )
            dry_stdout = io.StringIO()
            with (
                mock.patch.object(
                    sys,
                    "argv",
                    [
                        "run_studio.py",
                        "-n",
                        VALID_UUID,
                        "-f",
                        "focus",
                        "--only",
                        "quiz",
                        "--persona-config",
                        str(cfg_path),
                        "--dry-run",
                    ],
                ),
                mock.patch.object(run_studio.tempfile, "gettempdir", return_value=str(state_dir)),
                redirect_stdout(dry_stdout),
            ):
                rc_dry = run_studio.main()
            self.assertEqual(rc_dry, 0)
            dry_payload = json.loads(
                dry_stdout.getvalue().split("{\n", 1)[1].rsplit("}", 1)[0].join(["{\n", "}"])
            )
            self.assertEqual(dry_payload["persona_status"], "planned")
            self.assertEqual(dry_payload["persona"], "Custom EN Analyst")
            self.assertEqual(dry_payload["response_length"], "shorter")

    def test_unconfirmed_non_wait_generate_does_not_resend_and_checks_listing_before_infographic(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp)
            calls: list[list[str]] = []
            list_calls = 0

            def fake_run(_self, args: list[str]) -> tuple[int, dict | str]:
                nonlocal list_calls
                calls.append(args)
                if args[:1] == ["use"] or args[:1] == ["configure"]:
                    return 0, {}
                if args[:2] == ["source", "list"]:
                    return 0, {"sources": [{"id": "s1", "title": "S1"}]}
                if args[:2] == ["artifact", "list"]:
                    list_calls += 1
                    if list_calls == 1:
                        return 0, {"artifacts": []}
                    if list_calls == 2:
                        return 0, {
                            "artifacts": [
                                _make_artifact("aud-1", "audio", "completed", "Audio Overview"),
                            ]
                        }
                    return 0, {
                        "artifacts": [
                            _make_artifact("aud-1", "audio", "completed", "Audio Overview"),
                            _make_artifact("inf-1", "infographic", "completed", "Infographic"),
                        ]
                    }
                if args[:2] == ["generate", "audio"]:
                    return 1, {
                        "error": True,
                        "code": "UNCONFIRMED_WRITE",
                        "unconfirmed": True,
                        "commit_state": "unknown",
                        "recovery_action": "inspect_and_reconcile",
                    }
                if args[:2] == ["generate", "infographic"]:
                    return 0, {"task_id": "inf-1"}
                raise AssertionError(f"Unexpected call: {args}")

            rc, _, _ = self._run_main_with_fake_cli(
                ["-n", VALID_UUID, "-f", "focus", "--only", "audio,infographic", "--delay", "0"],
                fake_run,
                state_dir,
            )
            self.assertEqual(rc, 0)
            gen_audio_indices = [i for i, c in enumerate(calls) if c[:2] == ["generate", "audio"]]
            gen_info_indices = [i for i, c in enumerate(calls) if c[:2] == ["generate", "infographic"]]
            art_list_indices = [i for i, c in enumerate(calls) if c[:2] == ["artifact", "list"]]
            self.assertEqual(len(gen_audio_indices), 1)
            self.assertTrue(
                any(gen_audio_indices[0] < idx < gen_info_indices[0] for idx in art_list_indices),
                f"Expected artifact list between unconfirmed audio and infographic: {calls}",
            )

    def test_subset_and_ignore_fingerprint_preserve_old_manifest_fingerprint(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp)
            nb_dir = state_dir / "notebooklm-studio"
            nb_dir.mkdir(parents=True, exist_ok=True)
            manifest_path = nb_dir / f"{VALID_UUID}.manifest.json"
            manifest_path.write_text(
                json.dumps(
                    {
                        "notebook_id": VALID_UUID,
                        "fingerprint": "oldfp00000000000",
                        "artifacts": {"audio": "aud-1", "quiz": "qz-1"},
                        "artifact_fingerprints": {
                            "audio": "old-audio-fp",
                            "quiz": "old-quiz-fp",
                        },
                        "artifact_fingerprints_by_id": {
                            "aud-1": "old-audio-fp",
                            "qz-1": "old-quiz-fp",
                        },
                    }
                ),
                encoding="utf-8",
            )

            def fake_run(_self, args: list[str]) -> tuple[int, dict | str]:
                if args[:1] == ["use"] or args[:1] == ["configure"]:
                    return 0, {}
                if args[:2] == ["source", "list"]:
                    return 0, {"sources": [{"id": "s1", "title": "S1"}]}
                if args[:2] == ["artifact", "list"]:
                    return 0, {
                        "artifacts": [
                            _make_artifact("aud-1", "audio", "completed", "Audio"),
                            _make_artifact("qz-2", "quiz", "completed", "Quiz 2"),
                        ]
                    }
                if args[:2] == ["generate", "quiz"]:
                    return 0, {"task_id": "qz-2"}
                raise AssertionError(f"Unexpected call: {args}")

            rc, _, _ = self._run_main_with_fake_cli(
                ["-n", VALID_UUID, "-f", "new-focus", "--only", "quiz", "--delay", "0"],
                fake_run,
                state_dir,
            )
            self.assertEqual(rc, 0)
            saved = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(saved["fingerprint"], "oldfp00000000000")
            self.assertEqual(saved["artifact_fingerprints"]["audio"], "old-audio-fp")
            self.assertNotEqual(saved["artifact_fingerprints"]["quiz"], "old-quiz-fp")

            # Subsequent full run without --ignore-fingerprint must see audio as stale and regenerate it.
            calls_full: list[list[str]] = []

            def fake_run_full(_self, args: list[str]) -> tuple[int, dict | str]:
                calls_full.append(args)
                if args[:1] == ["use"] or args[:1] == ["configure"]:
                    return 0, {}
                if args[:2] == ["source", "list"]:
                    return 0, {"sources": [{"id": "s1", "title": "S1"}]}
                if args[:2] == ["artifact", "list"]:
                    return 0, {
                        "artifacts": [
                            _make_artifact("aud-2", "audio", "completed", "Audio 2"),
                            _make_artifact("qz-2", "quiz", "completed", "Quiz 2"),
                        ]
                    }
                if args[:2] == ["generate", "audio"]:
                    return 0, {"task_id": "aud-2"}
                raise AssertionError(f"Unexpected call: {args}")

            rc2, _, _ = self._run_main_with_fake_cli(
                ["-n", VALID_UUID, "-f", "new-focus", "--only", "audio,quiz", "--delay", "0"],
                fake_run_full,
                state_dir,
            )
            self.assertEqual(rc2, 0)
            self.assertTrue(any(c[:2] == ["generate", "audio"] for c in calls_full))
            self.assertFalse(any(c[:2] == ["generate", "quiz"] for c in calls_full))

    def test_only_video_waits_for_existing_in_progress_audio(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp)
            calls: list[list[str]] = []

            def fake_run(_self, args: list[str]) -> tuple[int, dict | str]:
                calls.append(args)
                if args[:1] == ["use"] or args[:1] == ["configure"]:
                    return 0, {}
                if args[:2] == ["source", "list"]:
                    return 0, {"sources": [{"id": "s1", "title": "S1"}]}
                if args[:2] == ["artifact", "list"]:
                    if any(c[:2] == ["generate", "video"] for c in calls):
                        return 0, {
                            "artifacts": [
                                _make_artifact("aud-active", "audio", "completed", "Audio"),
                                _make_artifact("vid-1", "video", "completed", "Video"),
                            ]
                        }
                    return 0, {
                        "artifacts": [
                            _make_artifact("aud-active", "audio", "in_progress", "Audio"),
                        ]
                    }
                if args[:2] == ["artifact", "wait"]:
                    return 0, {"status": "completed"}
                if args[:2] == ["generate", "video"]:
                    return 0, {"task_id": "vid-1"}
                raise AssertionError(f"Unexpected call: {args}")

            rc, _, _ = self._run_main_with_fake_cli(
                ["-n", VALID_UUID, "-f", "focus", "--only", "video", "--delay", "0"],
                fake_run,
                state_dir,
            )
            self.assertEqual(rc, 0)
            wait_idx = next(i for i, c in enumerate(calls) if c[:3] == ["artifact", "wait", "aud-active"])
            vid_idx = next(i for i, c in enumerate(calls) if c[:2] == ["generate", "video"])
            self.assertLess(wait_idx, vid_idx)

    def test_video_only_waits_for_pending_audio_even_when_completed_audio_first(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp)
            calls: list[list[str]] = []

            def fake_run(_self, args: list[str]) -> tuple[int, dict | str]:
                calls.append(args)
                if args[:1] == ["use"] or args[:1] == ["configure"]:
                    return 0, {}
                if args[:2] == ["source", "list"]:
                    return 0, {"sources": [{"id": "s1", "title": "S1"}]}
                if args[:2] == ["artifact", "list"]:
                    if any(c[:2] == ["generate", "video"] for c in calls):
                        return 0, {
                            "artifacts": [
                                _make_artifact("aud-done", "audio", "completed", "Done Audio"),
                                _make_artifact("aud-pend", "audio", "pending", "Pending Audio"),
                                _make_artifact("vid-1", "video", "completed", "Video"),
                            ]
                        }
                    return 0, {
                        "artifacts": [
                            _make_artifact("aud-done", "audio", "completed", "Done Audio"),
                            _make_artifact("aud-pend", "audio", "pending", "Pending Audio"),
                        ]
                    }
                if args[:2] == ["artifact", "wait"]:
                    return 0, {"status": "completed"}
                if args[:2] == ["generate", "video"]:
                    return 0, {"task_id": "vid-1"}
                raise AssertionError(f"Unexpected call: {args}")

            rc, _, _ = self._run_main_with_fake_cli(
                ["-n", VALID_UUID, "-f", "focus", "--only", "video", "--delay", "0"],
                fake_run,
                state_dir,
            )
            self.assertEqual(rc, 0)
            wait_idx = next(i for i, c in enumerate(calls) if c[:3] == ["artifact", "wait", "aud-pend"])
            vid_idx = next(i for i, c in enumerate(calls) if c[:2] == ["generate", "video"])
            self.assertLess(wait_idx, vid_idx)

    def test_final_pass_skips_video_retry_after_audio_wait_timeout(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp)
            calls: list[list[str]] = []

            def fake_run(_self, args: list[str]) -> tuple[int, dict | str]:
                calls.append(args)
                if args[:1] == ["use"] or args[:1] == ["configure"]:
                    return 0, {}
                if args[:2] == ["source", "list"]:
                    return 0, {"sources": [{"id": "s1", "title": "S1"}]}
                if args[:2] == ["artifact", "list"]:
                    return 0, {
                        "artifacts": [
                            _make_artifact("aud-pend", "audio", "in_progress", "Audio"),
                            _make_artifact("vid-failed", "video", "failed", "Failed Video"),
                        ]
                    }
                if args[:2] == ["artifact", "wait"]:
                    return 1, {"error": True, "code": "ARTIFACT_TIMEOUT"}
                raise AssertionError(f"Unexpected call (should not retry video): {args}")

            rc, out, _ = self._run_main_with_fake_cli(
                ["-n", VALID_UUID, "-f", "focus", "--only", "video", "--delay", "0"],
                fake_run,
                state_dir,
            )
            self.assertEqual(rc, 1)
            self.assertFalse(any(c[:2] == ["artifact", "retry"] for c in calls))
            payload = json.loads(out.split("{\n", 1)[1].rsplit("}", 1)[0].join(["{\n", "}"]))
            self.assertIn("audio-wait-before-video", payload["failures"])


if __name__ == "__main__":
    unittest.main()
