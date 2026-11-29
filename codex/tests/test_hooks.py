"""Real Codex event payloads against the shared checker in throwaway repos."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

PLUGIN = Path(__file__).resolve().parents[2]
HOOK = PLUGIN / "codex/scripts/ontology_hook.py"
sys.path.insert(0, str(PLUGIN / "skills/ontology-driven-dev/scripts/tests"))
from test_ontology_check import ONTOLOGY, TYPES_TS

STATE = ".local/ontology/ontology-state.jsonl"
LEGACY_STATE = ".codex/ontology-state.jsonl"


class CodexHooks(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="codex ontology ")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.git("init", "-q")
        self.git("config", "user.name", "Test")
        self.git("config", "user.email", "test@example.invalid")
        self.write("ontology/orders.md", ONTOLOGY.replace('  - "src/types.ts <-> mcp/schema.py"', ''))
        self.write("src/types.ts", TYPES_TS)
        self.git("add", ".")
        self.git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "Fixture")

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.root, text=True,
                              capture_output=True, check=True).stdout

    def write(self, path, text):
        dest = self.root / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(text)

    def invoke(self, event="Stop", hook=HOOK, state=None, **fields):
        payload = {"cwd": str(self.root), "hook_event_name": event,
                   "session_id": "test-session", "turn_id": "test-turn", **fields}
        env = {k: v for k, v in os.environ.items()
               if k not in {"ONTOLOGY_SKIP", "ONTOLOGY_STATE"}}
        if state:
            env["ONTOLOGY_STATE"] = str(state)
        result = subprocess.run([sys.executable, str(hook)], input=json.dumps(payload),
                                cwd=PLUGIN, env=env, text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def change_entity(self):
        self.write("src/types.ts", TYPES_TS.replace("price: number", "price: string"))

    def test_session_loads_target_ontology_not_plugin_directory(self):
        result = self.invoke("SessionStart")
        context = result["hookSpecificOutput"]["additionalContext"]
        self.assertIn("Item", context)
        self.assertIn("Order", context)
        self.assertFalse((self.root / ".claude").exists())

    def test_stop_blocks_governed_change_and_records_codex_state(self):
        self.change_entity()
        result = self.invoke()
        self.assertEqual(result["decision"], "block")
        self.assertIn("Item", result["reason"])
        state = self.root / STATE
        records = [json.loads(line) for line in state.read_text().splitlines()]
        self.assertEqual(records[-1]["exit"], 2)
        self.assertFalse((self.root / ".claude").exists())

    def test_repeat_stop_reports_unresolved_issue_without_loop(self):
        self.change_entity()
        result = self.invoke(stop_hook_active=True)
        self.assertNotIn("decision", result)
        self.assertIn("Item", result["systemMessage"])

    def test_repair_releases_stop(self):
        self.change_entity()
        self.assertEqual(self.invoke()["decision"], "block")
        self.write("ontology/orders.md", (self.root / "ontology/orders.md").read_text()
                   + "\n- Item price representation changed; domain meaning reviewed.\n")
        self.assertNotIn("decision", self.invoke())

    def test_post_tool_returns_context_without_rejecting_completed_tool(self):
        self.change_entity()
        result = self.invoke("PostToolUse", tool_name="apply_patch",
                             tool_input={"command": "*** Begin Patch\n*** End Patch"})
        self.assertNotIn("decision", result)
        self.assertIn("Item", result["hookSpecificOutput"]["additionalContext"])

    def test_clean_workspace_has_no_issue(self):
        self.assertEqual(self.invoke(), {})
        self.assertEqual(self.invoke("PostToolUse", tool_name="Bash"), {})

    def test_missing_ontology_is_quiet_without_creating_state(self):
        shutil.rmtree(self.root / "ontology")
        for event in ("SessionStart", "PostToolUse", "Stop"):
            self.assertEqual(self.invoke(event), {})
        self.assertFalse((self.root / ".codex").exists())
        self.assertFalse((self.root / ".local").exists())

    def test_malformed_ontology_blocks_once_and_stays_visible(self):
        self.write("ontology/orders.md", "# Incomplete ontology\n")
        self.assertEqual(self.invoke()["decision"], "block")
        repeat = self.invoke(stop_hook_active=True)
        self.assertNotIn("decision", repeat)
        self.assertIn("systemMessage", repeat)

    def test_target_subdirectory_finds_repo_root(self):
        self.change_entity()
        self.assertEqual(self.invoke(cwd=str(self.root / "src"))["decision"], "block")

    def test_plugin_survives_relocation_without_claude_runtime(self):
        bundle = self.root / "installed plugin"
        shutil.copytree(PLUGIN / "codex", bundle / "codex",
                        ignore=shutil.ignore_patterns("__pycache__"))
        shutil.copytree(PLUGIN / "skills", bundle / "skills",
                        ignore=shutil.ignore_patterns("__pycache__"))
        self.change_entity()
        result = self.invoke(hook=bundle / "codex/scripts/ontology_hook.py")
        self.assertEqual(result["decision"], "block")

    def test_invalid_payload_fails_visibly(self):
        result = subprocess.run([sys.executable, str(HOOK)], input="{}",
                                capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("cwd", result.stderr)

    def test_unborn_repository_does_not_report_clean_changes(self):
        self.git("update-ref", "-d", "HEAD")
        result = self.invoke()
        self.assertEqual(result["decision"], "block")
        self.assertIn("initial commit", result["reason"])

    def test_validation_warnings_remain_visible_without_blocking(self):
        path = self.root / "ontology/orders.md"
        path.write_text(path.read_text().replace(" [gate: `itemPlacement.test.ts`]", ""))
        result = self.invoke()
        self.assertNotIn("decision", result)
        self.assertIn("without a gate", result.get("systemMessage", ""))
        post = self.invoke("PostToolUse", tool_name="Bash")
        self.assertIn("without a gate", post.get("hookSpecificOutput", {}).get("additionalContext", ""))

    def test_nested_ontology_cannot_silently_pass_root_relative_globs(self):
        (self.root / "app").mkdir()
        shutil.move(self.root / "ontology", self.root / "app/ontology")
        shutil.move(self.root / "src", self.root / "app/src")
        self.git("add", "-A")
        self.git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "Nested project")
        self.write("app/src/types.ts", TYPES_TS.replace("price: number", "price: string"))
        result = self.invoke(cwd=str(self.root / "app"))
        self.assertEqual(result.get("decision"), "block")
        self.assertIn("Git root", result["reason"])

    def test_broken_git_index_does_not_record_a_clean_diff(self):
        self.change_entity()
        (self.root / ".git/index").write_bytes(b"broken-index")
        result = self.invoke()
        self.assertEqual(result.get("decision"), "block")
        self.assertIn("Git", result["reason"])
        records = [json.loads(line) for line in (self.root / STATE).read_text().splitlines()]
        self.assertFalse(any(record["mode"] == "changed" and record["exit"] == 0 for record in records))

    def test_manifest_hook_command_handles_plugin_path_with_spaces(self):
        bundle = self.root / "plugin with spaces"
        shutil.copytree(PLUGIN / "codex", bundle / "codex",
                        ignore=shutil.ignore_patterns("__pycache__"))
        shutil.copytree(PLUGIN / "skills", bundle / "skills",
                        ignore=shutil.ignore_patterns("__pycache__"))
        hook_config = json.loads((PLUGIN / "codex/hooks.json").read_text())
        command = hook_config["hooks"]["Stop"][0]["hooks"][0]["command"]
        self.change_entity()
        env = {k: v for k, v in os.environ.items()
               if k not in {"ONTOLOGY_SKIP", "ONTOLOGY_STATE"}}
        env["PLUGIN_ROOT"] = str(bundle)
        result = subprocess.run(["bash", "-c", command], cwd=PLUGIN, env=env,
                                input=json.dumps({"cwd": str(self.root), "hook_event_name": "Stop"}),
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["decision"], "block")


    def test_post_tool_findings_are_visible_without_agent_narration(self):
        self.change_entity()
        result = self.invoke('PostToolUse', tool_name='Bash')
        self.assertIn('Item', result.get('systemMessage', ''))

    def test_failed_evidence_warns_even_when_diff_is_clean(self):
        # Test itself is outside the target tree; a failing acceptance command
        # produces evidence without creating an affecting source change.
        env = dict(os.environ, ONTOLOGY_STATE=str(self.root / STATE))
        run = subprocess.run([sys.executable, str(PLUGIN / 'skills/ontology-driven-dev/scripts/ontology_verify.py'),
                              '--rule', 'An Order is larger', '--', sys.executable, '-c', 'raise AssertionError("bad order")'],
                             cwd=self.root, env=env, capture_output=True, text=True)
        self.assertNotEqual(run.returncode, 0)
        result = self.invoke('PostToolUse', tool_name='Bash')
        self.assertIn('failed', result.get('systemMessage', '').lower())
        self.assertIn('An Order is larger', result.get('systemMessage', ''))

    # A .codex folder in a linked worktree makes Codex load the main checkout's
    # .codex/hooks.json, so the plugin must never be the thing that creates one.
    def test_no_event_creates_dot_codex(self):
        for event in ("SessionStart", "PostToolUse", "Stop"):
            self.invoke(event, tool_name="Bash")
        self.assertFalse((self.root / ".codex").exists())
        self.assertTrue((self.root / STATE).is_file())

    def test_state_does_not_appear_in_git_status(self):
        for event in ("SessionStart", "PostToolUse", "Stop"):
            self.invoke(event, tool_name="Bash")
        self.assertEqual(self.git("status", "--porcelain", "--untracked-files=all"), "")

    def test_linked_worktree_keeps_its_own_state_and_no_dot_codex(self):
        with tempfile.TemporaryDirectory(prefix="codex ontology worktree ") as parent:
            worktree = Path(parent).resolve() / "wt"
            self.git("worktree", "add", "-q", str(worktree), "-b", "wt")
            self.addCleanup(self.git, "worktree", "prune")
            for event in ("SessionStart", "Stop"):
                self.invoke(event, cwd=str(worktree))
            self.assertFalse((worktree / ".codex").exists())
            self.assertTrue((worktree / STATE).is_file())
            self.assertFalse((self.root / STATE).exists())
            self.assertEqual(subprocess.run(["git", "status", "--porcelain", "--untracked-files=all"],
                                            cwd=worktree, text=True, capture_output=True, check=True).stdout, "")

    def test_earlier_state_moves_out_and_empty_dot_codex_is_removed(self):
        self.write(LEGACY_STATE, '{"mode": "earlier"}\n')
        self.write(".codex/ontology-state.evidence/rule.json", "{}")
        self.invoke("SessionStart")
        self.assertFalse((self.root / ".codex").exists())
        self.assertIn('"earlier"', (self.root / STATE).read_text())
        self.assertTrue((self.root / ".local/ontology/ontology-state.evidence/rule.json").is_file())

    def verify(self, code, state):
        env = dict(os.environ, ONTOLOGY_STATE=str(self.root / state))
        subprocess.run([sys.executable, str(PLUGIN / 'skills/ontology-driven-dev/scripts/ontology_verify.py'),
                        '--rule', 'An Order is larger', '--', sys.executable, '-c', f'raise SystemExit({code})'],
                       cwd=self.root, env=env, capture_output=True, text=True)

    def earlier_evidence(self, code):
        self.verify(code, LEGACY_STATE)
        self.invoke("SessionStart")
        self.assertFalse((self.root / ".codex").exists())
        return self.rule_status()

    def rule_status(self):
        evidence = self.root / ".local/ontology/ontology-state.evidence"
        script = ("import sys; sys.path.insert(0, sys.argv[1]); from pathlib import Path; "
                  "from ontology_lib import load_all; from ontology_evidence import statuses; "
                  "import json; root = Path(sys.argv[2]); print(json.dumps(statuses(root, load_all(root))))")
        out = subprocess.run([sys.executable, '-c', script, str(PLUGIN / 'skills/ontology-driven-dev/scripts'), str(self.root)],
                             env=dict(os.environ, ONTOLOGY_STATE=str(self.root / STATE)),
                             capture_output=True, text=True, check=True).stdout
        [rule] = [r for r in json.loads(out) if r['rule'].startswith('An Order is larger')]
        self.assertEqual(Path(rule['output']).parent.resolve(), evidence.resolve())
        self.assertTrue(Path(rule['output']).is_file())
        return rule['status']

    def test_moved_passing_evidence_still_passes(self):
        self.assertEqual(self.earlier_evidence(0), 'passed')

    def test_moved_failing_evidence_keeps_its_log(self):
        self.assertEqual(self.earlier_evidence(1), 'failed')

    def test_move_interrupted_before_repointing_is_repaired_later(self):
        self.verify(0, LEGACY_STATE)
        (self.root / ".local/ontology").mkdir(parents=True)
        (self.root / ".codex/ontology-state.evidence").rename(self.root / ".local/ontology/ontology-state.evidence")
        (self.root / ".codex").rmdir()
        self.invoke("SessionStart")
        self.assertEqual(self.rule_status(), 'passed')

    def test_empty_dot_codex_left_by_an_interrupted_move_is_removed(self):
        (self.root / ".codex").mkdir()
        self.invoke("SessionStart")
        self.assertFalse((self.root / ".codex").exists())

    def test_newer_earlier_failure_wins_over_older_current_success(self):
        # The observer can record evidence at the new path before any hook moves the old folder.
        self.invoke("SessionStart")
        self.verify(0, STATE)
        self.assertEqual(self.earlier_evidence(1), 'failed')
        self.assertEqual(list((self.root / ".local/ontology").glob("*.earlier-*")), [])

    def test_moving_earlier_state_keeps_other_dot_codex_files(self):
        self.write(LEGACY_STATE, '{"mode": "earlier"}\n')
        self.write(".codex/hooks.json", '{"hooks": {}}')
        self.invoke("SessionStart")
        self.assertFalse((self.root / LEGACY_STATE).exists())
        self.assertEqual((self.root / ".codex/hooks.json").read_text(), '{"hooks": {}}')

    def test_moving_earlier_state_overwrites_nothing(self):
        self.write(STATE, '{"mode": "current"}\n')
        self.write(LEGACY_STATE, '{"mode": "earlier"}\n')
        self.invoke("SessionStart")
        self.assertFalse((self.root / ".codex").exists())
        self.assertIn('"current"', (self.root / STATE).read_text())
        kept = [p.read_text() for p in (self.root / ".local/ontology").glob("ontology-state.jsonl.earlier*")]
        self.assertEqual(kept, ['{"mode": "earlier"}\n'])

    def test_explicit_state_override_is_honored_without_moving_anything(self):
        self.write(LEGACY_STATE, '{"mode": "earlier"}\n')
        with tempfile.TemporaryDirectory(prefix="codex ontology state ") as parent:
            custom = Path(parent) / "custom.jsonl"
            self.invoke("SessionStart", state=custom)
            self.assertTrue(custom.is_file())
        self.assertTrue((self.root / LEGACY_STATE).is_file())
        self.assertFalse((self.root / ".local").exists())

    def test_shipped_instructions_do_not_point_state_into_dot_codex(self):
        docs = [PLUGIN / "codex/README.md", PLUGIN / "codex/skills/ontology-driven-dev/SKILL.md",
                PLUGIN / "skills/ontology-driven-dev/references/review-and-verification.md"]
        for doc in docs:
            self.assertIn("ONTOLOGY_STATE", doc.read_text(), doc)
            self.assertNotIn(LEGACY_STATE, doc.read_text(), doc)

    def test_unfingerprintable_evidence_is_a_warning_not_a_hook_failure(self):
        env = dict(os.environ, ONTOLOGY_STATE=str(self.root / STATE))
        run = subprocess.run([sys.executable, str(PLUGIN / 'skills/ontology-driven-dev/scripts/ontology_verify.py'),
                              '--rule', 'An Order is larger', '--', sys.executable, '-c', 'print(1)'],
                             cwd=self.root, env=env, capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stderr)
        (self.root / 'docs-link').symlink_to('README.md')  # unrelated, untracked
        result = self.invoke('PostToolUse', tool_name='Bash')  # asserts the hook exited 0
        self.assertNotIn('decision', result)
        self.assertIn('unavailable', result.get('systemMessage', '').lower())
        self.assertIn('An Order is larger', result.get('systemMessage', ''))


if __name__ == "__main__":
    unittest.main()
