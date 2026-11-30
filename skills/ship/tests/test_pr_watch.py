"""Exercise the installed ship layout and the observe/repair/land handoff offline."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SKILL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SKILL / "scripts"))
import pr_watch


class ShipCompletionTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="ship completion ")
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name)
        self.cursor = self.repo / "state" / "cursor.json"
        self.fixture = self.repo / "pr.json"
        self.raw = json.loads((SKILL / "tests/fixtures/ready-to-merge.json").read_text())
        self.target = self.raw["targets"][0]

    def observe(self, *args):
        self.fixture.write_text(json.dumps(self.raw), encoding="utf-8")
        result = subprocess.run(
            [sys.executable, "-B", str(SKILL / "scripts/pr_watch.py"), "--mode", "once",
             "--fixture", str(self.fixture), "--cursor", str(self.cursor), *args],
            cwd=self.repo, capture_output=True, text=True, timeout=15, check=True,
        )
        return json.loads(result.stdout)

    def test_config_uses_target_repo_but_fingerprints_only_ship(self):
        (self.repo / ".pr-completion.json").write_text('{"requireApproval":true}')
        config = self.observe("--print-config")
        self.assertTrue(config["requireApproval"])
        self.assertEqual(config["pluginVersion"], "0.4.0")
        self.assertEqual({Path(p).relative_to(SKILL).as_posix() for p in config["runtime"]}, {
            "SKILL.md", "Workflows/CompletePullRequest.md", "scripts/pr_watch.py", "scripts/pr_land.py",
        })

    def test_edited_feedback_reopens_after_acknowledgement_and_restart(self):
        comment = {"id": "C_1", "body": "Validate cleanup on failure."}
        self.target["pr"]["comments"] = [comment]
        pending = self.observe()
        self.assertEqual(pending["state"], "actionable")
        token = pending["targets"][0]["reviews"]["feedback"][0]["token"]
        ack = self.observe("--ack-feedback", token, "--verdict", "addressed",
                           "--evidence", "Fix pushed; cleanup regression passes.")
        self.assertEqual(ack["state"], "feedback_recorded")
        self.assertEqual(self.observe()["state"], "ready")
        comment["body"] += " Also check cancellation."
        self.assertEqual(self.observe()["state"], "actionable")

    def test_enrollment_preserves_failures_until_github_confirms_merge(self):
        self.target["pr"]["autoMergeRequest"] = {}
        self.assertEqual(self.observe()["state"], "awaiting_merge")
        self.target["checks"][0].update(bucket="fail", state="FAILURE")
        failed = self.observe()
        self.assertEqual(failed["state"], "actionable")
        self.assertIn("ci_failure", [action["type"] for action in failed["actions"]])
        self.target["pr"].update(state="MERGED", mergeCommit={"oid": "merge-result"})
        merged = self.observe()
        self.assertEqual(merged["state"], "merged")
        self.assertEqual(merged["targets"][0]["pr"]["mergeCommit"]["oid"], "merge-result")

    def test_pr_in_another_repo_cannot_use_checkout_policy(self):
        repository = {"url": "https://github.com/example/other", "nameWithOwner": "example/other"}
        pr = self.target["pr"]
        settings = pr_watch.build_settings(pr_watch.argument_parser().parse_args(["--no-config"]), self.repo)
        runner = pr_watch.Runner()
        with patch.object(runner, "json", side_effect=[repository, pr]), self.assertRaisesRegex(
            pr_watch.WatchError, "outside the target repository"
        ):
            pr_watch.collect_target(pr_watch.Target(self.repo, pr["url"], "explicit"), settings, runner)


if __name__ == "__main__":
    unittest.main()
