"""Disposable-repository coverage for the local prepare-pr integrity boundary."""

import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

from tooling_test_support import normalized_native_output


ROOT = Path(__file__).resolve().parents[1]
POWERSHELL = shutil.which("pwsh") or shutil.which("powershell")
GIT = shutil.which("git")
SCOPE_SEPARATOR_PATTERN = r"[\u00b7\ufffd\u2556]"


def isolated_git_environment(source, global_config):
    """Return a deterministic fixture environment without inherited Git shaping."""
    environment = {
        key: value
        for key, value in source.items()
        if not key.upper().startswith("GIT_")
    }
    environment.update(
        {
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": str(global_config),
            "GIT_TERMINAL_PROMPT": "0",
        }
    )
    return environment


def assert_semantic_scope(test_case, result, path_count, release_relevance, risk):
    """Assert scope fields while treating the rendered separator as presentation."""
    path_label = "path" if path_count == 1 else "paths"
    pattern = (
        rf"Scope: {path_count} {path_label} {SCOPE_SEPARATOR_PATTERN} "
        rf"{release_relevance} {SCOPE_SEPARATOR_PATTERN} {risk} risk"
    )
    test_case.assertRegex(normalized_native_output(result), pattern)


class PreparePrFixtureTest(unittest.TestCase):
    def test_fixture_git_transport_is_private_and_configuration_isolated(self):
        hostile = isolated_git_environment(
            {
                "PATH": "fixture-path",
                "GIT_DIR": "foreign.git",
                "GIT_WORK_TREE": "foreign-worktree",
                "GIT_CONFIG_COUNT": "1",
            },
            Path("fixture-global.gitconfig"),
        )
        self.assertEqual("fixture-path", hostile["PATH"])
        self.assertNotIn("GIT_DIR", hostile)
        self.assertNotIn("GIT_WORK_TREE", hostile)
        self.assertNotIn("GIT_CONFIG_COUNT", hostile)
        self.assertEqual("1", hostile["GIT_CONFIG_NOSYSTEM"])
        self.assertEqual("fixture-global.gitconfig", hostile["GIT_CONFIG_GLOBAL"])

        self.assertEqual(
            "true",
            self.origin_git("rev-parse", "--is-bare-repository").stdout.strip(),
        )
        self.assertEqual(
            self.origin.as_posix(),
            self.git("remote", "get-url", "origin").stdout.strip(),
        )
        self.assertIn(
            "/github.com/constbogdan/seerr.git",
            self.origin.as_posix(),
        )
        self.assertEqual(
            self.remote_head("downstream-main"),
            self.git("rev-parse", "refs/remotes/origin/downstream-main").stdout.strip(),
        )

    def test_native_diagnostic_normalization_handles_ansi_wrapping_and_columns(self):
        cases = {
            (
                "\x1b[31;1mThe produced commit tree does |\x1b[0m\n",
                "\x1b[31;1mnot match the reviewed staged tree |\x1b[0m\n"
                "\x1b[31;1mpublication is refused.\x1b[0m\n",
            ): (
                "The produced commit tree does not match the reviewed staged tree "
                "publication is refused."
            ),
            ("publication would require a force | push\n", ""): (
                "publication would require a force push"
            ),
            ("branch-only committed paths |\n", "were found\n"): (
                "branch-only committed paths were found"
            ),
            ("existing preserved | native-merge identity arguments\n", ""): (
                "existing preserved native-merge identity arguments"
            ),
            (
                "\x1b]8;;file:///tmp/stage.log\x1b\\[log]\x1b]8;;\x1b\\\n",
                "\x1b]8;;https://example.invalid/pr/63\x1b\\[open]\x1b]8;;\x1b\\\n",
            ): "[log] [open]",
        }
        for (stdout, stderr), expected in cases.items():
            with self.subTest(expected=expected):
                result = subprocess.CompletedProcess(
                    args=[],
                    returncode=1,
                    stdout=stdout,
                    stderr=stderr,
                )
                self.assertEqual(expected, normalized_native_output(result))
        for separator in ("\u00b7", "\ufffd", "\u2556"):
            with self.subTest(scope_separator=separator):
                result = subprocess.CompletedProcess(
                    args=[],
                    returncode=0,
                    stdout=f"Scope: 2 paths {separator} tooling-only {separator} high risk\n",
                    stderr="",
                )
                assert_semantic_scope(self, result, 2, "tooling-only", "high")

    def test_publication_source_has_no_bypass_or_direct_merge_path(self):
        source = (ROOT / "scripts/prepare-pr.ps1").read_text(encoding="utf-8")
        self.assertNotIn("--force", source)
        self.assertNotIn("--admin", source)
        self.assertNotIn("'pr', 'ready'", source)
        self.assertIn("'--auto', '--merge', '--match-head-commit', $ExpectedHead", source)

    def setUp(self):
        if not POWERSHELL or not GIT:
            self.skipTest("PowerShell or Git is unavailable")
        self.temporary = tempfile.TemporaryDirectory()
        self.fixture_root = Path(self.temporary.name)
        self.root = self.fixture_root / "work"
        self.origin = (
            self.fixture_root / "github.com" / "constbogdan" / "seerr.git"
        )
        self.global_git_config = self.fixture_root / "global.gitconfig"
        self.global_git_config.write_text("", encoding="utf-8")
        self.git_environment = isolated_git_environment(
            os.environ,
            self.global_git_config,
        )
        self.root.mkdir()
        self.origin.parent.mkdir(parents=True)
        self.run_git(
            self.fixture_root,
            "init",
            "--bare",
            "--quiet",
            "--initial-branch=downstream-main",
            str(self.origin),
        )
        (self.root / "scripts").mkdir()
        (self.root / ".github").mkdir()
        shutil.copy2(ROOT / "scripts/prepare-pr.ps1", self.root / "scripts/prepare-pr.ps1")
        shutil.copy2(
            ROOT / "scripts/prepare-pr.config.psd1",
            self.root / "scripts/prepare-pr.config.psd1",
        )
        for name in (
            "seerr_output.ps1",
            "seerr_validation_policy.py",
            "seerr_change_classification.py",
        ):
            shutil.copy2(ROOT / "scripts" / name, self.root / "scripts" / name)
        (self.root / ".github/pull_request_template.md").write_text("fixture\n", encoding="utf-8")
        (self.root / ".gitignore").write_text(".logs/\n*.log\n", encoding="utf-8")
        (self.root / "file.txt").write_text("base\n", encoding="utf-8")
        test_path = self.root / "server/lib/upstream.test.ts"
        test_path.parent.mkdir(parents=True)
        test_path.write_text("test('upstream fixture', () => {});\n", encoding="utf-8")
        (self.root / "scripts/validate-local.ps1").write_text(
            """[CmdletBinding()]
param(
    [string]$Level,
    [string[]]$TestFilter = @(),
    [string[]]$ChangedPath = @()
)
$repoRoot = Split-Path -Parent $PSScriptRoot
$null = New-Item -ItemType Directory -Path (Join-Path $repoRoot '.logs') -Force
$capture = Join-Path $repoRoot '.logs/fixture-validation.json'
[pscustomobject]@{
    level = $Level
    testFilter = @($TestFilter)
    changedPath = @($ChangedPath)
} | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $capture -Encoding UTF8
if ($env:PREPARE_PR_FIXTURE_MUTATE) {
    Add-Content -LiteralPath (Join-Path $repoRoot $env:PREPARE_PR_FIXTURE_MUTATE) -Value 'validator mutation'
}
Set-Content -LiteralPath (Join-Path $repoRoot 'validation.log') -Value "fixture $Level checks"
$global:LASTEXITCODE = 0
""",
            encoding="utf-8",
        )
        self.git("init", "--quiet", "--initial-branch=downstream-main")
        self.git("config", "user.name", "Fixture User")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("config", "core.autocrlf", "true")
        self.git("remote", "add", "origin", self.origin.as_posix())
        self.git("remote", "add", "upstream", "https://github.com/seerr-team/seerr.git")
        self.git("add", ".")
        self.git("commit", "--quiet", "-m", "fixture baseline")
        self.git("push", "--quiet", "origin", "HEAD:refs/heads/downstream-main")
        self.git("fetch", "--quiet", "origin", "downstream-main")
        self.git("switch", "--quiet", "-c", "chore/prepare-fixture")
        (self.root / "file.txt").write_text("reviewed\n", encoding="utf-8")

    def tearDown(self):
        self.temporary.cleanup()

    def run_git(self, cwd, *args, check=True):
        return subprocess.run(
            [GIT, *args],
            cwd=cwd,
            check=check,
            capture_output=True,
            text=True,
            env=self.git_environment,
        )

    def git(self, *args, check=True):
        return self.run_git(self.root, *args, check=check)

    def origin_git(self, *args, check=True):
        return self.run_git(
            self.fixture_root,
            "--git-dir",
            str(self.origin),
            *args,
            check=check,
        )

    def prepare(self, phase, *extra, env=None, check=True):
        command = [
            POWERSHELL,
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(self.root / "scripts/prepare-pr.ps1"),
            "-Phase",
            phase,
            "-NoFetch",
            "-NonInteractive",
            *extra,
        ]
        return subprocess.run(
            command,
            cwd=self.root,
            check=check,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            env={**self.git_environment, **(env or {})},
        )

    def state(self):
        state_path = self.git("rev-parse", "--git-path", "seerr-prepare-pr-state.json").stdout.strip()
        return json.loads((self.root / state_path).read_text(encoding="utf-8-sig"))

    def commit_current_worktree(self, message="docs: committed-only fixture"):
        self.git("add", "-A")
        self.git("commit", "--quiet", "-m", message)
        return self.git("rev-parse", "HEAD").stdout.strip()

    def branch_name(self):
        return self.git("branch", "--show-current").stdout.strip()

    def use_downstream_repository(self, repository):
        owner, name = repository.split("/", 1)
        destination = self.fixture_root / "github.com" / owner / f"{name}.git"
        self.origin.rename(destination)
        self.origin = destination
        self.git("remote", "set-url", "origin", self.origin.as_posix())

    def remote_head(self, branch=None):
        branch = branch or self.branch_name()
        result = self.origin_git(
            "rev-parse",
            "--verify",
            f"refs/heads/{branch}",
            check=False,
        )
        return result.stdout.strip() if result.returncode == 0 else None

    def configure_remote_branch(self, expected):
        branch = self.branch_name()
        actual = self.remote_head(branch)
        if not expected:
            if actual:
                self.origin_git("update-ref", "-d", f"refs/heads/{branch}")
            return
        if actual == expected:
            return
        if actual:
            raise AssertionError(
                f"fixture remote {branch} is already {actual}, not {expected}"
            )
        self.git(
            "push",
            "--quiet",
            "origin",
            f"{expected}:refs/heads/{branch}",
        )
        self.assertEqual(expected, self.remote_head(branch))

    def fake_publish_env(
        self,
        remote_sha="",
        pr_mode="create",
        scenario="default",
        list_head_before="",
        list_head_sequence=(),
    ):
        self.configure_remote_branch(remote_sha)
        fixture_root = self.root / ".logs" / f"fake-publish-{scenario}"
        tool_dir = fixture_root / "tools"
        tool_dir.mkdir(parents=True, exist_ok=True)
        gh_trace = fixture_root / "gh.jsonl"
        gh_proxy = tool_dir / "gh_proxy.py"
        gh_proxy.write_text(
            """import json
import os
from pathlib import Path
import subprocess
import sys

args = sys.argv[1:]
with open(os.environ[\"FAKE_GH_TRACE\"], \"a\", encoding=\"utf-8\") as stream:
    stream.write(json.dumps(args) + \"\\n\")
state_dir = Path(os.environ[\"FAKE_GH_STATE\"])
created = state_dir / \"created\"
armed = state_dir / \"armed\"
list_count_path = state_dir / \"list-count\"
view_count_path = state_dir / \"view-count\"
mode = os.environ.get(\"FAKE_PR_MODE\", \"create\")
repository = os.environ[\"FAKE_REPOSITORY\"]


def bump(path):
    value = int(path.read_text() if path.exists() else \"0\") + 1
    path.write_text(str(value))
    return value


def remote_head():
    result = subprocess.run(
        [
            os.environ[\"REAL_GIT\"],
            \"--git-dir\",
            os.environ[\"FAKE_ORIGIN\"],
            \"rev-parse\",
            \"--verify\",
            f\"refs/heads/{os.environ['FAKE_BRANCH']}\",
        ],
        capture_output=True,
        text=True,
    )
    return result.stdout.strip() if result.returncode == 0 else os.environ[\"FAKE_HEAD\"]


def summary(number=63):
    list_count = bump(list_count_path)
    head = remote_head()
    sequence = [value for value in os.environ.get(\"FAKE_LIST_HEAD_SEQUENCE\", \"\").split(\",\") if value]
    before = os.environ.get(\"FAKE_LIST_HEAD_BEFORE\", \"\")
    if list_count <= len(sequence):
        head = sequence[list_count - 1]
    elif before and list_count == 1:
        head = before
    return {
        \"number\": number,
        \"url\": f\"https://example.invalid/pr/{number}\",
        \"isDraft\": mode in {\"draft\", \"upstream_draft\"},
        \"headRefOid\": head,
    }


def view():
    view_count = bump(view_count_path)
    head = remote_head()
    if mode == \"wrong_head_sha\":
        head = \"f\" * 40
    if mode == \"head_drift\" and view_count > 1:
        head = \"e\" * 40
    state = \"OPEN\"
    merged_at = None
    if mode == \"closed\":
        state = \"CLOSED\"
    if mode == \"merged\":
        state = \"MERGED\"
        merged_at = \"2026-09-14T00:00:00Z\"
    head_repository = repository
    if mode == \"wrong_repo\":
        head_repository = \"someone/seerr\"
    if mode == \"wrong_repo_case\":
        head_repository = \"constbogdan/Seerr\"
    return {
        \"number\": 63,
        \"url\": \"https://example.invalid/pr/63\",
        \"state\": state,
        \"isDraft\": mode in {\"draft\", \"upstream_draft\"},
        \"baseRefName\": \"develop\" if mode == \"wrong_base\" else \"downstream-main\",
        \"headRefName\": \"other-branch\" if mode == \"wrong_head_branch\" else os.environ[\"FAKE_BRANCH\"],
        \"headRefOid\": head,
        \"headRepository\": {\"nameWithOwner\": head_repository},
        \"headRepositoryOwner\": {\"login\": head_repository.split(\"/\", 1)[0]},
        \"autoMergeRequest\": (
            {\"mergeMethod\": \"SQUASH\" if mode == \"wrong_auto_method\" else \"MERGE\"}
            if mode in {\"already_enabled\", \"wrong_auto_method\"} or armed.exists()
            else None
        ),
        \"mergedAt\": merged_at,
    }


if args[:2] == [\"auth\", \"status\"]:
    raise SystemExit(0)
if args[:2] == [\"pr\", \"list\"]:
    if mode == \"create\" and not created.exists():
        print(\"[]\")
    elif mode == \"ambiguous\":
        print(json.dumps([summary(), summary(64)]))
    else:
        print(json.dumps([summary()]))
    raise SystemExit(0)
if args[:2] == [\"pr\", \"create\"]:
    body_file = Path(args[args.index(\"--body-file\") + 1])
    (state_dir / \"pr-body.md\").write_text(
        body_file.read_text(encoding=\"utf-8-sig\"), encoding=\"utf-8\"
    )
    created.touch()
    print(\"https://example.invalid/pr/63\")
    raise SystemExit(0)
if args[:2] == [\"pr\", \"view\"]:
    print(json.dumps(view()))
    raise SystemExit(0)
if args and args[0] == \"api\":
    print(json.dumps({
        \"full_name\": repository,
        \"allow_auto_merge\": mode != \"settings_disabled\",
        \"allow_merge_commit\": mode != \"merge_disabled\",
        \"allow_squash_merge\": True,
        \"allow_rebase_merge\": True,
    }))
    raise SystemExit(0)
if args[:2] == [\"pr\", \"merge\"]:
    if mode in {\"merge_failure\", \"head_drift_at_mutation\"}:
        message = \"head commit does not match\" if mode == \"head_drift_at_mutation\" else \"auto-merge unavailable\"
        print(message, file=sys.stderr)
        raise SystemExit(1)
    armed.touch()
    print(\"auto-merge enabled\")
    raise SystemExit(0)
print(\"unexpected fake gh command\", file=sys.stderr)
raise SystemExit(2)
""",
            encoding="utf-8",
        )
        if os.name == "nt":
            (tool_dir / "gh.cmd").write_text(
                f'@"{sys.executable}" "{gh_proxy}" %*\n',
                encoding="utf-8",
            )
        else:
            wrapper = tool_dir / "gh"
            wrapper.write_text(
                f'#!/bin/sh\nexec "{sys.executable}" "{gh_proxy}" "$@"\n',
                encoding="utf-8",
            )
            wrapper.chmod(wrapper.stat().st_mode | stat.S_IXUSR)
        return {
            "PATH": str(tool_dir) + os.pathsep + self.git_environment["PATH"],
            "REAL_GIT": GIT,
            "FAKE_GH_TRACE": str(gh_trace),
            "FAKE_GH_STATE": str(fixture_root),
            "FAKE_ORIGIN": str(self.origin),
            "FAKE_PR_MODE": pr_mode,
            "FAKE_HEAD": self.git("rev-parse", "HEAD").stdout.strip(),
            "FAKE_BRANCH": self.branch_name(),
            "FAKE_LIST_HEAD_BEFORE": list_head_before,
            "FAKE_LIST_HEAD_SEQUENCE": ",".join(list_head_sequence),
            "FAKE_REPOSITORY": "/".join(self.origin.parts[-2:]).removesuffix(".git"),
        }

    def fake_trace(self, name, scenario="default"):
        path = self.root / ".logs" / f"fake-publish-{scenario}" / f"{name}.jsonl"
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]

    def auto_merge_commands(self, scenario="default"):
        return [
            args
            for args in self.fake_trace("gh", scenario)
            if args[:2] == ["pr", "merge"]
        ]

    def create_native_upstream_merge(self):
        first = self.commit_current_worktree("fix: downstream baseline")
        base = self.git("rev-parse", "origin/downstream-main").stdout.strip()
        base_tree = self.git("rev-parse", "origin/downstream-main^{tree}").stdout.strip()
        upstream = subprocess.run(
            [shutil.which("git"), "commit-tree", base_tree, "-p", base],
            cwd=self.root,
            input="upstream fixture\n",
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()
        resolved_tree = self.git("rev-parse", "HEAD^{tree}").stdout.strip()
        merge = subprocess.run(
            [shutil.which("git"), "commit-tree", resolved_tree, "-p", first, "-p", upstream],
            cwd=self.root,
            input="merge: resolved upstream fixture\n",
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()
        self.git("update-ref", "HEAD", merge)
        self.git("branch", "-m", "chore/sync-upstream-fixture")
        return first, upstream, merge, resolved_tree

    def create_reconciled_upstream_merge(self):
        remote_head = self.commit_current_worktree("fix: reviewed Draft head")
        base = self.git("rev-parse", "origin/downstream-main").stdout.strip()
        base_tree = self.git("rev-parse", "origin/downstream-main^{tree}").stdout.strip()
        current_main = subprocess.run(
            [GIT, "commit-tree", base_tree, "-p", base], cwd=self.root,
            input="current downstream-main fixture\n", check=True, capture_output=True, text=True,
            env=self.git_environment,
        ).stdout.strip()
        self.git("push", "origin", f"{current_main}:refs/heads/downstream-main")
        reconciliation_tree = self.git("rev-parse", remote_head + "^{tree}").stdout.strip()
        reconciliation = subprocess.run(
            [GIT, "commit-tree", reconciliation_tree, "-p", remote_head, "-p", current_main],
            cwd=self.root, input="reconcile fixture\n", check=True, capture_output=True, text=True,
            env=self.git_environment,
        ).stdout.strip()
        upstream = subprocess.run(
            [GIT, "commit-tree", base_tree, "-p", base], cwd=self.root,
            input="upstream fixture\n", check=True, capture_output=True, text=True,
            env=self.git_environment,
        ).stdout.strip()
        final = subprocess.run(
            [GIT, "commit-tree", reconciliation_tree, "-p", reconciliation, "-p", upstream],
            cwd=self.root, input="resolved upstream fixture\n", check=True,
            capture_output=True, text=True, env=self.git_environment,
        ).stdout.strip()
        self.git("update-ref", "HEAD", final)
        self.git("branch", "-m", "chore/sync-upstream-reconciled-fixture")
        return remote_head, current_main, reconciliation, upstream, final, reconciliation_tree

    def test_guided_success_is_concise_with_readable_link_fallbacks(self):
        env = {
            **self.fake_publish_env(),
            "MAINTENANCE_TERMINAL_HYPERLINKS": "never",
        }
        result = self.prepare("Guided", env=env, check=False)
        diagnostic = normalized_native_output(result)
        self.assertEqual(0, result.returncode, diagnostic)
        for number, name in (
            (1, "PREFLIGHT"),
            (2, "AUDIT CHANGES"),
            (3, "LOCAL CHECKS"),
            (4, "STAGE CONFIRMED SCOPE"),
            (5, "COMMIT"),
            (6, "PUBLISH"),
        ):
            run_line = next(
                line for line in result.stdout.splitlines()
                if f"[{number}/6] {name} [RUN]" in line
            )
            pass_line = next(
                line for line in result.stdout.splitlines()
                if f"[{number}/6] {name} [PASS]" in line
            )
            self.assertIn("[log:", run_line)
            self.assertNotIn("[log", pass_line)
        self.assertIn("[log: 01-preflight.log]", result.stdout)
        self.assertIn("[log: 06-publish.log]", result.stdout)
        assert_semantic_scope(self, result, 1, "unknown", "high")
        self.assertIn(
            "PR #63 created  [open: https://example.invalid/pr/63]",
            result.stdout,
        )
        self.assertIn("Auto-merge: ENABLED", result.stdout)
        self.assertIn("Required Downstream validation: PENDING", result.stdout)
        self.assertIn(
            "Expected path: Full local feedback; authoritative Downstream validation",
            result.stdout,
        )
        self.assertIn("SUCCESS: prepare-pr completed in", result.stdout)
        self.assertIn(str(self.root / ".git/seerr-prepare-pr-logs"), result.stdout)
        for noise in (
            "origin ->",
            "HEAD:",
            "Base:",
            "Tracking:",
            "Known remote branch:",
            "Intended snapshot:",
            "Staged tree:",
        ):
            self.assertNotIn(noise, result.stdout)
        log_root = Path(
            self.git("rev-parse", "--git-path", "seerr-prepare-pr-logs").stdout.strip()
        )
        if not log_root.is_absolute():
            log_root = self.root / log_root
        run_dirs = list(log_root.iterdir())
        latest = max(run_dirs, key=lambda path: path.stat().st_mtime_ns)
        self.assertEqual(6, len(list(latest.glob("[0-9][0-9]-*.log"))))
        forensic = (latest / "prepare-pr.log").read_text(encoding="utf-8")
        self.assertIn("Preflight passed. Branch=", forensic)
        self.assertIn("Confirmed publication path: file.txt", forensic)
        self.assertIn("Publication completed.", forensic)
        repo_arguments = [
            args[args.index("--repo") + 1]
            for args in self.fake_trace("gh")
            if "--repo" in args
        ]
        self.assertTrue(repo_arguments)
        self.assertEqual(
            ["constbogdan/seerr"] * len(repo_arguments),
            repo_arguments,
        )

    def test_guided_hyperlinks_use_osc8_and_normalize_to_semantic_labels(self):
        env = {
            **self.fake_publish_env(),
            "MAINTENANCE_TERMINAL_HYPERLINKS": "always",
        }
        result = self.prepare("Guided", env=env, check=False)
        self.assertEqual(0, result.returncode, normalized_native_output(result))
        self.assertIn("\x1b]8;;file:", result.stdout)
        self.assertIn("\x1b]8;;https://example.invalid/pr/63", result.stdout)
        normalized = normalized_native_output(result)
        self.assertIn("[log]", normalized)
        self.assertIn("PR #63 created [open]", normalized)
        self.assertNotIn("\x1b]8;;", normalized)
        stage_lines = [
            line for line in result.stdout.splitlines()
            if "[1/6] PREFLIGHT" in line
        ]
        self.assertIn("[RUN]", stage_lines[0])
        self.assertIn("[log]", stage_lines[0])
        self.assertNotIn("[log]", stage_lines[1])

    def test_expected_hosted_path_uses_existing_policy_for_scoped_scope(self):
        self.git("restore", "--", "file.txt")
        path = self.root / "scripts/test_terminal_fixture.py"
        path.write_text("# tooling fixture\n", encoding="utf-8")
        env = {
            **self.fake_publish_env(scenario="scoped"),
            "MAINTENANCE_TERMINAL_HYPERLINKS": "never",
        }
        result = self.prepare("Guided", env=env, check=False)
        self.assertEqual(0, result.returncode, normalized_native_output(result))
        assert_semantic_scope(self, result, 1, "tooling-only", "normal")
        self.assertIn(
            "Expected path: Scoped local feedback; authoritative Downstream validation",
            result.stdout,
        )
        body = (Path(env["FAKE_GH_STATE"]) / "pr-body.md").read_text(encoding="utf-8")
        self.assertIn("## What changed", body)
        self.assertIn("Scope: 1 file", body)
        self.assertIn("tooling-only", body)
        self.assertIn("<summary>Confirmed paths (1)</summary>", body)
        self.assertNotIn("Confirmed paths:\n\n-", body)
        self.assertIn("## Review-sensitive areas", body)
        self.assertLess(body.index("## Review-sensitive areas"),
                        body.index("<summary>Confirmed paths (1)</summary>"))
        self.assertIn("Expected hosted path: Scoped local feedback; authoritative Downstream validation.", body)
        self.assertIn("Required Downstream validation: pending.", body)
        self.assertNotIn("release", body.lower())

    def test_expected_hosted_path_uses_existing_policy_for_full_scope(self):
        self.git("restore", "--", "file.txt")
        path = self.root / "server/entity/Fixture.ts"
        path.parent.mkdir(parents=True)
        path.write_text("export class Fixture {}\n", encoding="utf-8")
        env = {
            **self.fake_publish_env(scenario="full"),
            "MAINTENANCE_TERMINAL_HYPERLINKS": "never",
        }
        result = self.prepare("Guided", env=env, check=False)
        self.assertEqual(0, result.returncode, normalized_native_output(result))
        assert_semantic_scope(self, result, 1, "product-relevant", "high")
        self.assertIn(
            "Expected path: Full local feedback; authoritative Downstream validation",
            result.stdout,
        )
        body = (Path(env["FAKE_GH_STATE"]) / "pr-body.md").read_text(encoding="utf-8")
        self.assertIn("Expected hosted path: Full local feedback; authoritative Downstream validation.", body)
        self.assertIn("Required Downstream validation: pending.", body)

    def test_default_local_checks_are_fast_and_preserve_explicit_filter(self):
        self.prepare("Audit")
        self.prepare("Validate", "-TestFilter", "server/lib/upstream.test.ts")
        capture = json.loads(
            (self.root / ".logs/fixture-validation.json").read_text(encoding="utf-8-sig")
        )
        self.assertEqual("Fast", capture["level"])
        self.assertEqual(["server/lib/upstream.test.ts"], capture["testFilter"])
        self.assertIn("file.txt", capture["changedPath"])
        state = self.state()
        self.assertEqual(2, state["version"])
        self.assertEqual("Checked", state["completedPhase"])
        self.assertEqual("Fast", state["localCheckLevel"])
        self.assertNotIn("validationResults", state)

    def test_prepare_logs_are_repository_private_and_do_not_enter_scope(self):
        result = self.prepare("Audit")
        self.assertEqual(0, result.returncode, normalized_native_output(result))
        log_root = Path(
            self.git("rev-parse", "--git-path", "seerr-prepare-pr-logs").stdout.strip()
        )
        if not log_root.is_absolute():
            log_root = self.root / log_root
        self.assertTrue(log_root.is_dir())
        self.assertTrue(any(log_root.iterdir()))
        self.assertFalse((self.root / ".logs/prepare-pr").exists())
        self.assertEqual(
            ["file.txt"],
            [entry[3:] for entry in self.git("status", "--short").stdout.splitlines()],
        )

    def test_committed_only_clean_branch_can_publish_without_new_commit(self):
        reviewed_head = self.commit_current_worktree()
        reviewed_tree = self.git("rev-parse", "HEAD^{tree}").stdout.strip()
        self.prepare("Audit")
        state = self.state()
        self.assertTrue(state["committedOnly"])
        self.assertEqual("Committed", state["completedPhase"])
        self.assertEqual(reviewed_head, state["commit"])
        self.assertEqual(reviewed_tree, state["stagedTree"])
        for phase in ("Validate", "Stage", "Commit"):
            result = self.prepare(phase)
            self.assertIn("[SKIP]", result.stdout)
            self.assertEqual(reviewed_head, self.git("rev-parse", "HEAD").stdout.strip())
        result = self.prepare("Publish", env=self.fake_publish_env(), check=False)
        self.assertEqual(0, result.returncode, normalized_native_output(result))
        self.assertIn("PR #63 created", result.stdout)
        self.assertIn("Auto-merge: ENABLED", result.stdout)
        self.assertEqual(reviewed_head, self.git("rev-parse", "HEAD").stdout.strip())
        self.assertEqual(reviewed_head, self.remote_head())
        self.assertEqual(
            reviewed_head,
            self.git("rev-parse", "refs/remotes/origin/chore/prepare-fixture").stdout.strip(),
        )
        merge_commands = self.auto_merge_commands()
        self.assertEqual(1, len(merge_commands))
        self.assertIn("--auto", merge_commands[0])
        self.assertIn("--merge", merge_commands[0])
        self.assertNotIn("--admin", merge_commands[0])
        self.assertEqual(
            reviewed_head,
            merge_commands[0][merge_commands[0].index("--match-head-commit") + 1],
        )

    def test_committed_only_multiple_commits_retain_complete_scope(self):
        self.commit_current_worktree("docs: first committed change")
        (self.root / "second.txt").write_text("second\n", encoding="utf-8")
        self.commit_current_worktree("docs: second committed change")
        self.prepare("Audit")
        state = self.state()
        self.assertTrue(state["committedOnly"])
        self.assertEqual(2, len(state["branchCommits"]))
        self.assertEqual(["file.txt", "second.txt"], state["publicationPaths"])

    def test_clean_branch_equal_to_protected_base_still_refuses(self):
        self.git("restore", "--", "file.txt")
        result = self.prepare("Audit", check=False)
        self.assertNotEqual(0, result.returncode)
        self.assertIn(
            "No modified, deleted, staged, untracked, or branch-only committed paths were found",
            normalized_native_output(result),
        )

    def test_protected_branch_and_detached_head_refuse(self):
        self.git("restore", "--", "file.txt")
        self.git("switch", "--quiet", "downstream-main")
        protected = self.prepare("Audit", check=False)
        self.assertNotEqual(0, protected.returncode)
        self.assertIn(
            "Refusing to prepare or publish protected 'downstream-main'",
            normalized_native_output(protected),
        )

        self.git("switch", "--quiet", "--detach")
        detached = self.prepare("Audit", check=False)
        self.assertNotEqual(0, detached.returncode)
        self.assertIn("Detached HEAD is not supported", normalized_native_output(detached))

    def test_stale_protected_base_refuses(self):
        base = self.git("rev-parse", "origin/downstream-main").stdout.strip()
        tree = self.git("rev-parse", "origin/downstream-main^{tree}").stdout.strip()
        advanced = subprocess.run(
            [GIT, "commit-tree", tree, "-p", base],
            cwd=self.root,
            input="advance protected base\n",
            check=True,
            capture_output=True,
            text=True,
            env=self.git_environment,
        ).stdout.strip()
        self.git("push", "--quiet", "origin", f"{advanced}:refs/heads/downstream-main")
        self.git("fetch", "--quiet", "origin", "downstream-main")
        result = self.prepare("Audit", check=False)
        self.assertNotEqual(0, result.returncode)
        self.assertIn(
            "does not descend from validated origin/downstream-main",
            normalized_native_output(result),
        )

    def test_protected_base_movement_after_validation_refuses_before_push(self):
        self.prepare("Audit")
        self.prepare("Validate")
        self.prepare("Stage")
        self.prepare("Commit", "-Title", "docs: validate base drift refusal")

        base = self.git("rev-parse", "origin/downstream-main").stdout.strip()
        tree = self.git("rev-parse", "origin/downstream-main^{tree}").stdout.strip()
        advanced = subprocess.run(
            [GIT, "commit-tree", tree, "-p", base],
            cwd=self.root,
            input="advance protected base after validation\n",
            check=True,
            capture_output=True,
            text=True,
            env=self.git_environment,
        ).stdout.strip()
        self.git("push", "--quiet", "origin", f"{advanced}:refs/heads/downstream-main")
        self.git("update-ref", "refs/remotes/origin/downstream-main", base)

        result = self.prepare(
            "Publish",
            env=self.fake_publish_env(scenario="base-drift-after-validation"),
            check=False,
        )
        self.assertNotEqual(0, result.returncode)
        self.assertIn(
            "Protected 'downstream-main' moved after validation",
            normalized_native_output(result),
        )
        self.assertIsNone(self.remote_head(self.branch_name()))
        self.assertEqual([], self.auto_merge_commands("base-drift-after-validation"))

    def test_out_of_scope_dirty_work_refuses(self):
        (self.root / "unrelated.txt").write_text("unrelated\n", encoding="utf-8")
        result = self.prepare("Audit", "-Files", "file.txt", check=False)
        self.assertNotEqual(0, result.returncode)
        self.assertIn("Out-of-scope dirty paths", normalized_native_output(result))

    def test_committed_and_uncommitted_work_uses_normal_commit_path(self):
        first = self.commit_current_worktree("docs: existing branch work")
        (self.root / "second.txt").write_text("candidate\n", encoding="utf-8")
        self.prepare("Audit")
        state = self.state()
        self.assertFalse(state["committedOnly"])
        self.assertEqual("ScopeConfirmed", state["completedPhase"])
        self.assertEqual(["file.txt", "second.txt"], state["publicationPaths"])
        self.prepare("Validate")
        self.prepare("Stage")
        self.prepare("Commit", "-Title", "docs: add candidate work")
        self.assertNotEqual(first, self.git("rev-parse", "HEAD").stdout.strip())
        self.assertEqual("Committed", self.state()["completedPhase"])
        reviewed_head = self.git("rev-parse", "HEAD").stdout.strip()
        result = self.prepare("Publish", env=self.fake_publish_env())
        self.assertIn("Auto-merge: ENABLED", result.stdout)
        self.assertEqual(reviewed_head, self.git("rev-parse", "HEAD").stdout.strip())

    def test_committed_only_remote_divergence_refuses_without_push(self):
        self.commit_current_worktree()
        self.prepare("Audit")
        base = self.git("rev-parse", "origin/downstream-main").stdout.strip()
        tree = self.git("rev-parse", "origin/downstream-main^{tree}").stdout.strip()
        divergent = subprocess.run(
            [shutil.which("git"), "commit-tree", tree, "-p", base],
            cwd=self.root,
            input="divergent remote\n",
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()
        result = self.prepare(
            "Publish",
            env=self.fake_publish_env(remote_sha=divergent),
            check=False,
        )
        self.assertNotEqual(0, result.returncode)
        diagnostic = normalized_native_output(result)
        self.assertIn("publication would require a force push", diagnostic)
        self.assertIn("[log: 02-publish.log]", diagnostic)
        self.assertEqual(divergent, self.remote_head())
        native_push = self.git(
            "push",
            "origin",
            self.branch_name(),
            check=False,
        )
        self.assertNotEqual(0, native_push.returncode)
        self.assertEqual(divergent, self.remote_head())

    def test_committed_only_existing_pr_is_reused_without_duplicate(self):
        reviewed_head = self.commit_current_worktree()
        self.prepare("Audit")
        result = self.prepare(
            "Publish",
            env=self.fake_publish_env(remote_sha=reviewed_head, pr_mode="existing"),
            check=False,
        )
        self.assertEqual(0, result.returncode, normalized_native_output(result))
        self.assertIn("PR #63 reused  [open: https://example.invalid/pr/63]", result.stdout)
        self.assertIn("Auto-merge: ENABLED", result.stdout)
        gh_commands = self.fake_trace("gh")
        self.assertTrue(any(args[:2] == ["pr", "list"] for args in gh_commands))
        self.assertFalse(any(args[:2] == ["pr", "create"] for args in gh_commands))
        self.assertEqual(1, len(self.auto_merge_commands()))
        self.assertEqual(reviewed_head, self.remote_head())

    def test_existing_remote_branch_fast_forwards_and_reuses_exact_pr(self):
        remote_head = self.commit_current_worktree("fix: first reviewed commit")
        self.configure_remote_branch(remote_head)
        (self.root / "second.txt").write_text("second\n", encoding="utf-8")
        reviewed_head = self.commit_current_worktree("fix: second reviewed commit")
        self.prepare("Audit")
        result = self.prepare(
            "Publish",
            env=self.fake_publish_env(remote_sha=remote_head, pr_mode="existing"),
            check=False,
        )
        self.assertEqual(0, result.returncode, normalized_native_output(result))
        self.assertEqual(reviewed_head, self.remote_head())
        self.assertIn("PR #63 reused", result.stdout)
        merge = self.auto_merge_commands()
        self.assertEqual(1, len(merge))
        self.assertEqual(
            reviewed_head,
            merge[0][merge[0].index("--match-head-commit") + 1],
        )

    def test_new_pr_is_authenticated_before_head_bound_native_auto_merge(self):
        reviewed_head = self.commit_current_worktree()
        self.prepare("Audit")
        result = self.prepare("Publish", env=self.fake_publish_env())
        self.assertEqual(0, result.returncode, normalized_native_output(result))
        commands = self.fake_trace("gh")
        create_index = next(i for i, args in enumerate(commands) if args[:2] == ["pr", "create"])
        view_indexes = [i for i, args in enumerate(commands) if args[:2] == ["pr", "view"]]
        merge_index = next(i for i, args in enumerate(commands) if args[:2] == ["pr", "merge"])
        self.assertEqual(2, len(view_indexes))
        self.assertLess(create_index, view_indexes[0])
        self.assertLess(view_indexes[1], merge_index)
        merge = commands[merge_index]
        self.assertEqual(
            reviewed_head,
            merge[merge.index("--match-head-commit") + 1],
        )
        self.assertIn("--auto", merge)
        self.assertIn("--merge", merge)
        self.assertNotIn("--admin", merge)

    def test_already_enabled_exact_auto_merge_is_idempotent(self):
        reviewed_head = self.commit_current_worktree()
        self.prepare("Audit")
        result = self.prepare(
            "Publish",
            env=self.fake_publish_env(
                remote_sha=reviewed_head,
                pr_mode="already_enabled",
            ),
        )
        self.assertIn("already enabled for the exact reviewed head", result.stdout)
        self.assertEqual([], self.auto_merge_commands())
        self.assertFalse(any(args and args[0] == "api" for args in self.fake_trace("gh")))

    def test_draft_pr_is_never_armed(self):
        reviewed_head = self.commit_current_worktree()
        self.prepare("Audit")
        result = self.prepare(
            "Publish",
            env=self.fake_publish_env(
                remote_sha=reviewed_head,
                pr_mode="draft",
            ),
            check=False,
        )
        self.assertNotEqual(0, result.returncode)
        self.assertIn("PR is Draft", normalized_native_output(result))
        self.assertEqual([], self.auto_merge_commands())

    def test_upstream_resolution_draft_remains_human_controlled(self):
        first, upstream, _, tree = self.create_native_upstream_merge()
        identity = (
            "-PreserveMergeCommit",
            "-ExpectedMergeFirstParent",
            first,
            "-ExpectedMergeSecondParent",
            upstream,
            "-ExpectedMergeTree",
            tree,
        )
        env = self.fake_publish_env(
            remote_sha=first,
            pr_mode="upstream_draft",
            list_head_before=first,
        )
        result = self.prepare(
            "Guided",
            *identity,
            "-TestFilter",
            "server/lib/upstream.test.ts",
            env=env,
            check=False,
        )
        self.assertEqual(0, result.returncode, normalized_native_output(result))
        self.assertIn("Auto-merge: EXCLUDED", result.stdout)
        gh_commands = self.fake_trace("gh")
        self.assertTrue(any(args[:2] == ["pr", "list"] for args in gh_commands))
        self.assertFalse(any(args[:2] == ["pr", "create"] for args in gh_commands))
        self.assertFalse(any(args[:2] == ["pr", "ready"] for args in gh_commands))
        self.assertEqual([], self.auto_merge_commands())
        self.assertFalse(any(args and args[0] == "api" for args in gh_commands))
        published_head = self.git("rev-parse", "HEAD").stdout.strip()
        self.assertEqual(published_head, self.remote_head())
        self.assertEqual(
            0,
            self.git("merge-base", "--is-ancestor", first, published_head).returncode,
        )
        managed_lists = [args for args in gh_commands if args[:2] == ["pr", "list"]]
        self.assertTrue(managed_lists)
        for command in managed_lists:
            self.assertEqual("constbogdan/seerr", command[command.index("--repo") + 1])
            self.assertEqual("downstream-main", command[command.index("--base") + 1])
            self.assertEqual(self.branch_name(), command[command.index("--head") + 1])

    def test_managed_native_merge_refuses_wrong_upstream_or_tree(self):
        first, upstream, _, tree = self.create_native_upstream_merge()
        cases = {
            "upstream": ("-ExpectedMergeSecondParent", "9" * 40),
            "tree": ("-ExpectedMergeTree", "8" * 40),
        }
        for name, (field, wrong_value) in cases.items():
            with self.subTest(name=name):
                identity = [
                    "-PreserveMergeCommit",
                    "-ExpectedMergeFirstParent", first,
                    "-ExpectedMergeSecondParent", upstream,
                    "-ExpectedMergeTree", tree,
                    "-TestFilter", "server/lib/upstream.test.ts",
                ]
                identity[identity.index(field) + 1] = wrong_value
                result = self.prepare(
                    "Guided", *identity,
                    env=self.fake_publish_env(
                        remote_sha=first,
                        pr_mode="upstream_draft",
                        scenario=f"wrong-managed-{name}",
                        list_head_before=first,
                    ),
                    check=False,
                )
                self.assertNotEqual(0, result.returncode)
                diagnostic = normalized_native_output(result)
                self.assertTrue(
                    "exact reviewed native upstream-resolution" in diagnostic
                    or "differs from the reviewed native upstream-resolution tree" in diagnostic
                )

    def test_reconciled_publication_refuses_wrong_candidate_or_protected_base(self):
        remote, current_main, reconciliation, upstream, _, tree = (
            self.create_reconciled_upstream_merge()
        )
        cases = {
            "candidate": ("-ExpectedOriginalCandidate", "9" * 40),
            "protected-base": ("-ExpectedCurrentMain", "8" * 40),
        }
        for name, (field, wrong_value) in cases.items():
            with self.subTest(name=name):
                identity = [
                    "-PreserveReconciledUpstreamMerge",
                    "-ExpectedRemoteDraftHead", remote,
                    "-ExpectedOriginalCandidate", remote,
                    "-ExpectedCurrentMain", current_main,
                    "-ExpectedReconciliationCommit", reconciliation,
                    "-ExpectedMergeFirstParent", reconciliation,
                    "-ExpectedMergeSecondParent", upstream,
                    "-ExpectedMergeTree", tree,
                    "-TestFilter", "server/lib/upstream.test.ts",
                ]
                identity[identity.index(field) + 1] = wrong_value
                result = self.prepare(
                    "Guided", *identity,
                    env=self.fake_publish_env(
                        remote_sha=remote,
                        pr_mode="upstream_draft",
                        scenario=f"wrong-reconciled-{name}",
                        list_head_before=remote,
                    ),
                    check=False,
                )
                self.assertNotEqual(0, result.returncode)
                diagnostic = normalized_native_output(result)
                self.assertTrue(
                    "does not descend from the original candidate" in diagnostic
                    or "current downstream-main" in diagnostic
                )

    def test_managed_publication_refuses_ambiguous_draft_identity(self):
        first, upstream, _, tree = self.create_native_upstream_merge()
        result = self.prepare(
            "Guided",
            "-PreserveMergeCommit",
            "-ExpectedMergeFirstParent", first,
            "-ExpectedMergeSecondParent", upstream,
            "-ExpectedMergeTree", tree,
            "-TestFilter", "server/lib/upstream.test.ts",
            env=self.fake_publish_env(
                remote_sha=first,
                pr_mode="ambiguous",
                scenario="ambiguous-managed-draft",
            ),
            check=False,
        )
        self.assertNotEqual(0, result.returncode)
        self.assertIn("exactly one existing Draft PR", normalized_native_output(result))
        self.assertEqual([], self.auto_merge_commands("ambiguous-managed-draft"))

    def test_reconciled_upstream_publication_authenticates_both_merge_layers(self):
        remote, current_main, reconciliation, upstream, final, tree = (
            self.create_reconciled_upstream_merge()
        )
        identity = (
            "-PreserveReconciledUpstreamMerge",
            "-ExpectedRemoteDraftHead", remote,
            "-ExpectedOriginalCandidate", remote,
            "-ExpectedCurrentMain", current_main,
            "-ExpectedReconciliationCommit", reconciliation,
            "-ExpectedMergeFirstParent", reconciliation,
            "-ExpectedMergeSecondParent", upstream,
            "-ExpectedMergeTree", tree,
        )
        result = self.prepare(
            "Guided", *identity, "-TestFilter", "server/lib/upstream.test.ts",
            env=self.fake_publish_env(
                remote_sha=remote, pr_mode="upstream_draft", list_head_before=remote,
            ), check=False,
        )
        self.assertEqual(0, result.returncode, normalized_native_output(result))
        self.assertEqual(final, self.remote_head())
        self.assertIn("Auto-merge: EXCLUDED", result.stdout)
        self.assertFalse(any("--force" in args for args in self.fake_trace("git")))

    def test_published_correction_refuses_when_publication_guard_cannot_authenticate(self):
        _, _, merge, _ = self.create_native_upstream_merge()
        (self.root / "file.txt").write_text("correction\n", encoding="utf-8")
        self.commit_current_worktree("fix: published candidate correction")
        result = self.prepare(
            "Guided", "-PublishedCorrectionPr", "63", "-ExpectedRemoteDraftHead", merge,
            "-TestFilter", "server/lib/upstream.test.ts",
            env=self.fake_publish_env(remote_sha=merge, pr_mode="upstream_draft", list_head_before=merge),
            check=False,
        )
        self.assertNotEqual(0, result.returncode)
        self.assertIn("authorization reauthentication failed", normalized_native_output(result))
        self.assertEqual(merge, self.remote_head())
        self.assertEqual([], self.auto_merge_commands())

    @unittest.skipUnless(os.name == "nt", "Windows command wrapper fixture")
    def test_published_correction_runs_guard_before_publishing_existing_draft(self):
        _, _, merge, _ = self.create_native_upstream_merge()
        (self.root / "file.txt").write_text("correction\n", encoding="utf-8")
        correction = self.commit_current_worktree("fix: published candidate correction")
        env = self.fake_publish_env(remote_sha=merge, pr_mode="upstream_draft", list_head_before=merge,
                                    scenario="published-correction-guard")
        tool_dir = self.root / ".logs/fake-publish-published-correction-guard/tools"
        trace = self.root / ".logs/published-guard.txt"
        (tool_dir / "python.cmd").write_text(
            '@echo off\r\n'
            f'echo %* > "{trace}"\r\n'
            'if "%~3"=="--verify-published-correction" exit /b 0\r\n'
            'exit /b 1\r\n', encoding="utf-8",
        )
        result = self.prepare(
            "Guided", "-PublishedCorrectionPr", "63", "-ExpectedRemoteDraftHead", merge,
            "-TestFilter", "server/lib/upstream.test.ts", env=env, check=False,
        )
        self.assertEqual(0, result.returncode, normalized_native_output(result))
        self.assertIn("--verify-published-correction 63", trace.read_text(encoding="utf-8"))
        self.assertEqual(correction, self.remote_head())
        self.assertEqual([], self.auto_merge_commands("published-correction-guard"))

    def test_preserved_draft_head_accepts_immediate_expected_commit(self):
        remote, current_main, reconciliation, upstream, final, tree = (
            self.create_reconciled_upstream_merge()
        )
        result = self.prepare(
            "Guided", "-PreserveReconciledUpstreamMerge",
            "-ExpectedRemoteDraftHead", remote,
            "-ExpectedOriginalCandidate", remote,
            "-ExpectedCurrentMain", current_main,
            "-ExpectedReconciliationCommit", reconciliation,
            "-ExpectedMergeFirstParent", reconciliation,
            "-ExpectedMergeSecondParent", upstream,
            "-ExpectedMergeTree", tree,
            "-TestFilter", "server/lib/upstream.test.ts",
            env=self.fake_publish_env(
                remote_sha=remote, pr_mode="upstream_draft", scenario="head-immediate",
                list_head_sequence=(remote, final),
            ), check=False,
        )
        self.assertEqual(0, result.returncode, normalized_native_output(result))

    def test_preserved_draft_head_retries_only_authenticated_stale_head(self):
        remote, current_main, reconciliation, upstream, final, tree = (
            self.create_reconciled_upstream_merge()
        )
        result = self.prepare(
            "Guided", "-PreserveReconciledUpstreamMerge",
            "-ExpectedRemoteDraftHead", remote,
            "-ExpectedOriginalCandidate", remote,
            "-ExpectedCurrentMain", current_main,
            "-ExpectedReconciliationCommit", reconciliation,
            "-ExpectedMergeFirstParent", reconciliation,
            "-ExpectedMergeSecondParent", upstream,
            "-ExpectedMergeTree", tree,
            "-TestFilter", "server/lib/upstream.test.ts",
            env=self.fake_publish_env(
                remote_sha=remote, pr_mode="upstream_draft", scenario="head-stale-once",
                list_head_sequence=(remote, remote, final),
            ), check=False,
        )
        self.assertEqual(0, result.returncode, normalized_native_output(result))
        lists = [args for args in self.fake_trace("gh", "head-stale-once") if args[:2] == ["pr", "list"]]
        self.assertEqual(3, len(lists))

    def test_preserved_draft_head_stale_until_timeout_refuses(self):
        remote, current_main, reconciliation, upstream, _, tree = (
            self.create_reconciled_upstream_merge()
        )
        result = self.prepare(
            "Guided", "-PreserveReconciledUpstreamMerge",
            "-ExpectedRemoteDraftHead", remote,
            "-ExpectedOriginalCandidate", remote,
            "-ExpectedCurrentMain", current_main,
            "-ExpectedReconciliationCommit", reconciliation,
            "-ExpectedMergeFirstParent", reconciliation,
            "-ExpectedMergeSecondParent", upstream,
            "-ExpectedMergeTree", tree,
            "-TestFilter", "server/lib/upstream.test.ts",
            env=self.fake_publish_env(
                remote_sha=remote, pr_mode="upstream_draft", scenario="head-timeout",
                list_head_sequence=(remote, remote, remote, remote, remote),
            ), check=False,
        )
        self.assertNotEqual(0, result.returncode)
        self.assertIn("bounded retry window", normalized_native_output(result))

    def test_preserved_draft_head_unexpected_third_sha_refuses_immediately(self):
        remote, current_main, reconciliation, upstream, _, tree = (
            self.create_reconciled_upstream_merge()
        )
        result = self.prepare(
            "Guided", "-PreserveReconciledUpstreamMerge",
            "-ExpectedRemoteDraftHead", remote,
            "-ExpectedOriginalCandidate", remote,
            "-ExpectedCurrentMain", current_main,
            "-ExpectedReconciliationCommit", reconciliation,
            "-ExpectedMergeFirstParent", reconciliation,
            "-ExpectedMergeSecondParent", upstream,
            "-ExpectedMergeTree", tree,
            "-TestFilter", "server/lib/upstream.test.ts",
            env=self.fake_publish_env(
                remote_sha=remote, pr_mode="upstream_draft", scenario="head-third",
                list_head_sequence=(remote, "9" * 40),
            ), check=False,
        )
        self.assertNotEqual(0, result.returncode)
        self.assertIn("unexpected commit", normalized_native_output(result))
        lists = [args for args in self.fake_trace("gh", "head-third") if args[:2] == ["pr", "list"]]
        self.assertEqual(2, len(lists))

    def test_reconciled_upstream_publication_refuses_base_or_remote_drift(self):
        remote, current_main, reconciliation, upstream, _, tree = (
            self.create_reconciled_upstream_merge()
        )
        common = (
            "-PreserveReconciledUpstreamMerge",
            "-ExpectedRemoteDraftHead", remote,
            "-ExpectedOriginalCandidate", remote,
            "-ExpectedCurrentMain", current_main,
            "-ExpectedReconciliationCommit", reconciliation,
            "-ExpectedMergeFirstParent", reconciliation,
            "-ExpectedMergeSecondParent", upstream,
            "-ExpectedMergeTree", tree,
            "-TestFilter", "server/lib/upstream.test.ts",
        )
        drifted = list(common)
        drifted[drifted.index("-ExpectedRemoteDraftHead") + 1] = "9" * 40
        result = self.prepare(
            "Guided", *drifted,
            env=self.fake_publish_env(
                remote_sha=remote, pr_mode="upstream_draft", list_head_before="9" * 40,
            ), check=False,
        )
        self.assertNotEqual(0, result.returncode)
        self.assertIn("Draft branch moved", normalized_native_output(result))

    def test_wrong_repository_base_or_head_identity_refuses(self):
        reviewed_head = self.commit_current_worktree()
        self.prepare("Audit")
        cases = {
            "wrong_repo": "does not match expected repository",
            "wrong_repo_case": "does not match expected repository",
            "wrong_base": "does not match expected 'downstream-main'",
            "wrong_head_branch": "does not match expected 'chore/prepare-fixture'",
            "wrong_head_sha": "does not match reviewed published HEAD",
        }
        for mode, expected in cases.items():
            with self.subTest(mode=mode):
                result = self.prepare(
                    "Publish",
                    env=self.fake_publish_env(
                        remote_sha=reviewed_head,
                        pr_mode=mode,
                        scenario=mode,
                    ),
                    check=False,
                )
                self.assertNotEqual(0, result.returncode)
                self.assertIn(expected, normalized_native_output(result))
                self.assertEqual([], self.auto_merge_commands(mode))

    def test_seerr_repository_is_authenticated_and_used_for_github_targets(self):
        self.use_downstream_repository("constbogdan/seerr")
        (self.root / "file.txt").write_text("seerr transition\n", encoding="utf-8")
        result = self.prepare("Guided", env=self.fake_publish_env(), check=False)
        self.assertEqual(0, result.returncode, normalized_native_output(result))
        commands = self.fake_trace("gh")
        targeted = [
            args[index + 1]
            for args in commands
            for index, value in enumerate(args[:-1])
            if value == "--repo"
        ]
        self.assertTrue(targeted)
        self.assertEqual({"constbogdan/seerr"}, set(targeted))
        self.assertFalse(any("seerr-team/seerr" in " ".join(args) for args in commands))

    def test_repository_allowlist_is_seerr_only_case_sensitive_and_closed(self):
        for repository in ("constbogdan/seerr2", "other/seerr",
                           "seerr-team/seerr", "constbogdan/Seerr"):
            with self.subTest(repository=repository):
                self.git(
                    "remote",
                    "set-url",
                    "origin",
                    f"https://github.com/{repository}.git",
                )
                result = self.prepare("Audit", check=False)
                self.assertNotEqual(0, result.returncode)
                self.assertIn("unexpected repository", normalized_native_output(result))

    def test_closed_merged_or_ambiguous_pr_refuses(self):
        reviewed_head = self.commit_current_worktree()
        self.prepare("Audit")
        for mode in ("closed", "merged", "ambiguous"):
            with self.subTest(mode=mode):
                result = self.prepare(
                    "Publish",
                    env=self.fake_publish_env(
                        remote_sha=reviewed_head,
                        pr_mode=mode,
                        scenario=mode,
                    ),
                    check=False,
                )
                self.assertNotEqual(0, result.returncode)
                diagnostic = normalized_native_output(result)
                self.assertTrue(
                    "open unmerged candidate" in diagnostic
                    or "ambiguous PR identity" in diagnostic
                )
                self.assertEqual([], self.auto_merge_commands(mode))

    def test_head_drift_before_or_at_mutation_refuses(self):
        reviewed_head = self.commit_current_worktree()
        self.prepare("Audit")
        for mode in ("head_drift", "head_drift_at_mutation"):
            with self.subTest(mode=mode):
                result = self.prepare(
                    "Publish",
                    env=self.fake_publish_env(
                        remote_sha=reviewed_head,
                        pr_mode=mode,
                        scenario=mode,
                    ),
                    check=False,
                )
                self.assertNotEqual(0, result.returncode)
                diagnostic = normalized_native_output(result)
                self.assertTrue(
                    "does not match reviewed published HEAD" in diagnostic
                    or "could not enable native auto-merge" in diagnostic
                )

    def test_disabled_repository_setting_and_merge_failure_are_actionable(self):
        reviewed_head = self.commit_current_worktree()
        self.prepare("Audit")
        cases = {
            "settings_disabled": "Allow auto-merge' is disabled",
            "merge_disabled": "merge commits are disabled",
            "merge_failure": "could not enable native auto-merge",
            "wrong_auto_method": "unexpected method 'SQUASH'",
        }
        for mode, expected in cases.items():
            with self.subTest(mode=mode):
                result = self.prepare(
                    "Publish",
                    env=self.fake_publish_env(
                        remote_sha=reviewed_head,
                        pr_mode=mode,
                        scenario=mode,
                    ),
                    check=False,
                )
                self.assertNotEqual(0, result.returncode)
                self.assertIn(expected, normalized_native_output(result))
                commands = self.auto_merge_commands(mode)
                if mode == "merge_failure":
                    self.assertEqual(1, len(commands))
                else:
                    self.assertEqual([], commands)

    def test_committed_only_upstream_branch_requires_preserved_merge_identity(self):
        self.commit_current_worktree()
        self.git("branch", "-m", "chore/sync-upstream-fixture")
        result = self.prepare("Audit", check=False)
        self.assertNotEqual(0, result.returncode)
        self.assertIn(
            "requires the existing preserved native-merge identity arguments",
            normalized_native_output(result),
        )

    def test_local_check_mutation_refuses_before_staging(self):
        self.prepare("Audit")
        result = self.prepare(
            "Validate",
            env={"PREPARE_PR_FIXTURE_MUTATE": "file.txt"},
            check=False,
        )
        self.assertNotEqual(0, result.returncode)
        self.assertIn("Nothing was staged", normalized_native_output(result))
        self.assertEqual(0, self.git("diff", "--cached", "--quiet", check=False).returncode)
        self.assertEqual("ScopeConfirmed", self.state()["completedPhase"])

    def test_reviewed_stage_and_commit_tree_match_exactly(self):
        self.prepare("Audit")
        self.prepare("Validate")
        self.prepare("Stage")
        staged = self.state()
        self.assertEqual("Staged", staged["completedPhase"])
        self.assertEqual(staged["stagedTree"], self.git("write-tree").stdout.strip())
        self.prepare("Commit", "-Title", "chore: verify prepare fixture")
        committed = self.state()
        self.assertEqual("Committed", committed["completedPhase"])
        self.assertEqual(staged["stagedTree"], self.git("rev-parse", "HEAD^{tree}").stdout.strip())

    def test_commit_hook_tree_mutation_refuses_publication_state(self):
        self.prepare("Audit")
        self.prepare("Validate")
        self.prepare("Stage")
        reviewed_tree = self.state()["stagedTree"]
        hooks = self.root / ".git/hooks"
        hooks.mkdir(parents=True, exist_ok=True)
        hook = hooks / "pre-commit"
        hook.write_text(
            "#!/bin/sh\nprintf '\\nhook mutation\\n' >> file.txt\ngit add -- file.txt\n",
            encoding="utf-8",
        )
        hook.chmod(hook.stat().st_mode | stat.S_IXUSR)
        result = self.prepare(
            "Commit",
            "-Title",
            "chore: trigger hook mutation",
            check=False,
        )
        self.assertNotEqual(0, result.returncode)
        diagnostic = normalized_native_output(result)
        self.assertIn("COMMIT [FAIL]", diagnostic)
        self.assertIn("produced commit tree", diagnostic)
        self.assertIn("reviewed staged tree", diagnostic)
        self.assertIn("publication is refused", diagnostic)
        self.assertNotEqual(reviewed_tree, self.git("rev-parse", "HEAD^{tree}").stdout.strip())
        self.assertEqual("Staged", self.state()["completedPhase"])


if __name__ == "__main__":
    unittest.main()
