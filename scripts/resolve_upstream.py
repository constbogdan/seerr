#!/usr/bin/env python3
"""Safely prepare a managed Seerr upstream candidate for semantic resolution."""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

import seerr_validation_policy
import hosted_upstream
import operator_authorization
from seerr_repository import (
    PROTECTED_BRANCH,
    SEERR_DOWNSTREAM_REPOSITORY,
    UPSTREAM_REPOSITORY,
    authenticate_downstream_repository,
)


REPOSITORY = SEERR_DOWNSTREAM_REPOSITORY
UPSTREAM = UPSTREAM_REPOSITORY
BASE_BRANCH = PROTECTED_BRANCH
UPSTREAM_BRANCH = "develop"
UPSTREAM_WORKFLOW_PATH = ".github/workflows/upstream-sync.yml"
BRANCH_PREFIX = "chore/sync-upstream-"
EPISODE = re.compile(r"<!-- seerr-upstream-episode:([0-9a-f]{64}) -->")
TECHNICAL = re.compile(
    r"<details>\s*<summary>"
    r"(?:Technical evidence|Technical provenance and upstream history)"
    r"</summary>.*?```json\s*(\{.*?\})\s*```.*?</details>",
    re.S,
)
RUN_ID = re.compile(r"/actions/runs/(\d+)")
BRANCH_IDENTITY = re.compile(
    re.escape(BRANCH_PREFIX) + r"([0-9a-f]{40})-([0-9a-f]{40})$"
)
RESOLUTION_HANDOFF = Path(".upstream-sync/resolution-handoff.json")


class Refusal(RuntimeError):
    """A safety condition could not be proven."""


@dataclass
class Result:
    stdout: str
    stderr: str
    returncode: int


@dataclass
class Candidate:
    pr: dict
    observation: dict
    ci: dict
    state: str = "Independent"
    predecessor: int | None = None
    overlaps: tuple[str, ...] = ()
    current_observation: dict | None = None
    current_main: str | None = None
    refusal: str | None = None
    published_proof: dict | None = None


class Runner:
    def run(self, args: list[str], *, cwd: Path, check: bool = True) -> Result:
        completed = subprocess.run(
            args, cwd=cwd, text=True, encoding="utf-8", errors="replace",
            capture_output=True, check=False,
        )
        result = Result(completed.stdout, completed.stderr, completed.returncode)
        if check and result.returncode:
            detail = (result.stderr or result.stdout).strip()
            raise Refusal(f"Command failed ({result.returncode}): {' '.join(args)}\n{detail}")
        return result


def slug(remote: str) -> str | None:
    match = re.search(r"github\.com[:/]([^/]+/[^/]+?)(?:\.git)?$", remote.strip())
    return match.group(1) if match else None


def json_output(runner: Runner, args: list[str], root: Path):
    result = runner.run(args, cwd=root)
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise Refusal(f"Expected JSON from {' '.join(args)}: {error}") from error


def marker(body: str) -> str | None:
    match = EPISODE.search(body or "")
    return match.group(1) if match else None


def technical_evidence(body: str) -> dict:
    match = TECHNICAL.search(body or "")
    if not match:
        return {}
    try:
        return json.loads(match.group(1))
    except json.JSONDecodeError:
        return {}


def flatten_pages(value) -> list[dict]:
    if not isinstance(value, list):
        return []
    if value and all(isinstance(page, list) for page in value):
        return [item for page in value for item in page if isinstance(item, dict)]
    return [item for item in value if isinstance(item, dict)]


def validate_observation(observation: dict, pr: dict, episode: str, *, runner=None, root=None,
                         run_id=None, attempt=None, repository=REPOSITORY) -> None:
    repository = authenticate_downstream_repository(repository)
    if not isinstance(observation, dict):
        raise Refusal("Machine evidence must be a JSON object.")
    expected = {
        "episode_id": episode,
        "downstream_repo": repository,
        "branch": pr["head"]["ref"],
    }
    if run_id is not None:
        expected["run_id"] = str(run_id)
    if attempt is not None:
        expected["run_attempt"] = str(attempt)
    required = ("episode_id", "downstream_repo", "branch", "candidate_sha", "candidate_tree",
                "upstream_sha", "downstream_sha", "comparison_baseline",
                "ownership_policy_version", "classification_range_count", "review_paths",
                "conflict_paths")
    missing = [key for key in required if key not in observation or observation.get(key) is None]
    if missing:
        raise Refusal("Machine evidence is incomplete: " + ", ".join(missing))
    for key, wanted in expected.items():
        actual = observation.get(key)
        if str(actual) != str(wanted):
            raise Refusal(f"Machine evidence mismatch for {key}: expected {wanted}, found {actual}.")
    branch = BRANCH_IDENTITY.fullmatch(pr["head"]["ref"])
    if (not branch or observation.get("upstream_sha") != branch.group(1)
            or observation.get("downstream_sha") != branch.group(2)):
        raise Refusal("Machine evidence does not match the candidate branch SHA pair.")
    classification_count = observation.get("classification_range_count")
    automation_changes = observation.get("automation_changes")
    if automation_changes is not None:
        if (not isinstance(automation_changes, list)
                or classification_count != len(automation_changes)):
            raise Refusal("Machine evidence does not account for the complete classified upstream range.")
    else:
        ownership_counts = observation.get("ownership_counts")
        clean_path_count = observation.get("clean_path_count")
        valid_counts = (
            isinstance(ownership_counts, dict)
            and ownership_counts
            and all(isinstance(value, int) and not isinstance(value, bool) and value >= 0
                    for value in ownership_counts.values())
            and isinstance(classification_count, int)
            and not isinstance(classification_count, bool)
            and sum(ownership_counts.values()) == classification_count
            and isinstance(clean_path_count, int)
            and not isinstance(clean_path_count, bool)
            and 0 <= clean_path_count <= classification_count
        )
        if not valid_counts:
            raise Refusal("Machine evidence does not account for the complete classified upstream range.")
    anchor = observation.get("candidate_sha")
    head = pr["head"]["sha"]
    if anchor and anchor != head:
        if runner is None or root is None or not is_ancestor(runner, root, repository, anchor, head):
            raise Refusal("PR head is not a proven descendant of the machine-evidence candidate SHA.")


def load_observation(runner: Runner, root: Path, pr: dict, episode: str,
                     repository=REPOSITORY) -> tuple[dict, str | None]:
    repository = authenticate_downstream_repository(repository)
    fallback = technical_evidence(pr.get("body", ""))
    run_url = fallback.get("run_url")
    match = RUN_ID.search(run_url or "")
    if not match:
        validate_observation(fallback, pr, episode, runner=runner, root=root,
                             repository=repository)
        return fallback, run_url
    run_id = match.group(1)
    run = json_output(runner, ["gh", "api", f"repos/{repository}/actions/runs/{run_id}"], root)
    attempt = int(run.get("run_attempt") or 0)
    if not attempt:
        raise Refusal("Latest Upstream Sync run did not expose a valid attempt number.")
    with tempfile.TemporaryDirectory(prefix="seerr-upstream-evidence-") as directory:
        destination = Path(directory)
        artifact_name = f"upstream-outcome-{attempt}"
        downloaded = runner.run([
            "gh", "run", "download", run_id, "--repo", repository,
            "--name", artifact_name, "--dir", str(destination),
        ], cwd=root, check=False)
        if downloaded.returncode:
            artifact_name = f"upstream-observation-{attempt}"
            downloaded = runner.run([
                "gh", "run", "download", run_id, "--repo", repository,
                "--name", artifact_name, "--dir", str(destination),
            ], cwd=root, check=False)
        evidence_file = next(destination.rglob("*.json"), None) if downloaded.returncode == 0 else None
        if not evidence_file:
            fallback["evidence_warning"] = "Machine observation artifact was unavailable or expired."
            validate_observation(fallback, pr, episode, runner=runner, root=root,
                                 repository=repository)
            return fallback, run_url
        observation = json.loads(evidence_file.read_text(encoding="utf-8"))
    validate_observation(observation, pr, episode, runner=runner, root=root,
                         run_id=run_id, attempt=attempt, repository=repository)
    return observation, run_url


def authenticate_waiting_blocker(runner: Runner, root: Path, pr: dict, original: dict,
                                 evidence: dict, repository: str, *, actual_live_head=None,
                                 validated_published_head=None) -> None:
    """Bind a newer observation's blocker to its own original blocked episode."""
    episode = validate_pr(pr, int(pr["number"]), repository)
    validate_observation(original, pr, episode, runner=runner, root=root, repository=repository)
    expected = {
        "blocking_pr_number": int(pr["number"]),
        "blocking_pr_branch": pr["head"]["ref"],
        "blocking_pr_head_sha": pr["head"]["sha"],
        "blocking_upstream_sha": original["upstream_sha"],
        "blocking_downstream_sha": original["downstream_sha"],
    }
    if any(evidence.get(key) != value for key, value in expected.items()):
        raise Refusal("Current-main waiting evidence does not match the selected original Draft.")
    if not pr.get("draft") or not original.get("conflict_paths"):
        raise Refusal("Cross-episode waiting proof requires an original blocked Draft workspace.")
    if (not is_ancestor(runner, root, repository, original["downstream_sha"], evidence["downstream_sha"])
            or not is_ancestor(runner, root, UPSTREAM, original["upstream_sha"], evidence["upstream_sha"])):
        raise Refusal("Original blocked inputs are not ancestors of the current observation.")
    runner.run(["git", "fetch", "--quiet", "--no-tags", "origin",
                f"refs/pull/{int(pr['number'])}/head"], cwd=root)
    if git_text(runner, root, "rev-parse", "FETCH_HEAD") != (actual_live_head or pr["head"]["sha"]):
        raise Refusal("Selected Draft head changed during waiting-proof authentication.")
    authenticate_upstream_history(runner, root, evidence["upstream_sha"])
    candidate = Candidate(pr, original, {})
    context = blocked_context(runner, root, candidate)
    if context.get("mergeBase") != original["comparison_baseline"]:
        raise Refusal("Blocked candidate comparison baseline differs from original evidence.")
    if validated_published_head != pr["head"]["sha"]:
        validate_draft_extension_scope(runner, root, candidate)


def load_current_reuse_observation(runner: Runner, root: Path, pr: dict, original: dict,
                                   current_main: str, repository=REPOSITORY, *, actual_live_head=None,
                                   validated_published_head=None) -> dict:
    """Authenticate fresh hosted reuse or a newer episode's exact blocking Draft."""
    repository = authenticate_downstream_repository(repository)
    original_run = RUN_ID.search(str(original.get("run_url") or ""))
    original_run_id = int(original_run.group(1)) if original_run else 0
    response = json_output(runner, [
        "gh", "api", f"repos/{repository}/actions/workflows/upstream-sync.yml/runs"
        f"?branch={BASE_BRANCH}&status=success&per_page=100",
    ], root)
    runs = response.get("workflow_runs") if isinstance(response, dict) else None
    if not isinstance(runs, list):
        raise Refusal("Could not enumerate authenticated Upstream Synchronization outcomes.")
    matches = []
    with tempfile.TemporaryDirectory(prefix="seerr-upstream-current-") as directory:
        base = Path(directory)
        for run in runs:
            run_id = int(run.get("id") or 0)
            attempt = int(run.get("run_attempt") or 0)
            if (run_id <= original_run_id or attempt <= 0
                    or run.get("head_sha") != current_main
                    or run.get("head_branch") != BASE_BRANCH
                    or run.get("path") != UPSTREAM_WORKFLOW_PATH
                    or run.get("conclusion") != "success"
                    or run.get("event") not in {"schedule", "workflow_dispatch"}):
                continue
            destination = base / f"{run_id}-{attempt}"
            destination.mkdir()
            downloaded = runner.run([
                "gh", "run", "download", str(run_id), "--repo", repository,
                "--name", f"upstream-outcome-{attempt}", "--dir", str(destination),
            ], cwd=root, check=False)
            evidence_file = destination / "outcome.json"
            if downloaded.returncode or not evidence_file.is_file():
                continue
            try:
                evidence = json.loads(evidence_file.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as error:
                raise Refusal("A current protected-branch upstream outcome artifact is unreadable.") from error
            expected = {
                "schema_version": 2,
                "downstream_repo": repository,
                "downstream_sha": current_main,
                "ownership_policy_version": original.get("ownership_policy_version"),
                "run_id": str(run_id),
                "run_attempt": str(attempt),
            }
            waiting = evidence.get("outcome") == "waiting_on_existing_pr"
            if waiting:
                expected["blocking_pr_number"] = int(pr["number"])
            else:
                expected.update(
                    episode_id=marker(pr.get("body", "")), outcome="existing_draft_pr",
                    existing_pr_number=int(pr["number"]),
                    existing_pr_branch=pr["head"]["ref"],
                    existing_pr_head_sha=pr["head"]["sha"],
                )
            if all(str(evidence.get(key)) == str(value) for key, value in expected.items()):
                observed_candidate = {
                    "head": {
                        "ref": evidence.get("branch"),
                        "sha": evidence.get("candidate_sha"),
                    }
                }
                validate_observation(
                    evidence, observed_candidate, evidence.get("episode_id"), runner=runner, root=root,
                    run_id=run_id, attempt=attempt, repository=repository,
                )
                if waiting:
                    authenticate_waiting_blocker(runner, root, pr, original, evidence, repository,
                                                 actual_live_head=actual_live_head,
                                                 validated_published_head=validated_published_head)
                original_anchor = original.get("candidate_sha")
                live_head = pr.get("head", {}).get("sha")
                if (not original_anchor or not live_head
                        or not is_ancestor(runner, root, repository, original_anchor, live_head)):
                    raise Refusal(
                        "The selected Draft head is not a proven descendant of its original candidate."
                    )
                matches.append(evidence)
    if not matches:
        raise Refusal(
            "No fresh authenticated reuse or blocking-PR Upstream Synchronization outcome exists for "
            f"current origin/{BASE_BRANCH}. Run the normal Upstream Synchronization workflow and retry."
        )
    critical = {
        (item.get("episode_id"), item.get("downstream_sha"), item.get("upstream_sha"),
         item.get("ownership_policy_version"), item.get("existing_pr_number"),
         item.get("existing_pr_branch"), item.get("existing_pr_head_sha"),
         item.get("candidate_sha"), item.get("candidate_tree"),
         item.get("comparison_baseline"), item.get("classification_range_count"),
         tuple(item.get("review_paths") or ()), tuple(item.get("conflict_paths") or ()),
         item.get("outcome"), item.get("blocking_pr_number"), item.get("blocking_pr_branch"),
         item.get("blocking_pr_head_sha"), item.get("blocking_upstream_sha"),
         item.get("blocking_downstream_sha"))
        for item in matches
    }
    if len(critical) != 1:
        raise Refusal("Current protected-branch outcomes disagree on resolver-critical identity.")
    return max(matches, key=lambda item: int(item.get("run_id") or 0))


def checks(runner: Runner, root: Path, number: int, repository=REPOSITORY) -> dict:
    repository = authenticate_downstream_repository(repository)
    result = runner.run([
        "gh", "pr", "checks", str(number), "--repo", repository,
        "--json", "name,state,link,bucket,workflow",
    ], cwd=root, check=False)
    if result.returncode and not result.stdout.strip():
        return {"status": "UNKNOWN", "name": None, "url": None}
    try:
        rows = json.loads(result.stdout or "[]")
    except json.JSONDecodeError:
        return {"status": "UNKNOWN", "name": None, "url": None}
    preferred = next((row for row in rows if row.get("name") == "Downstream validation"), None)
    row = preferred or next((row for row in rows if row.get("bucket") in ("fail", "pending")), None)
    row = row or (rows[0] if rows else {})
    buckets = {item.get("bucket") for item in rows}
    status = ("FAILED" if buckets & {"fail", "cancel"} else
              "PENDING" if "pending" in buckets else "PASSED" if rows else "UNKNOWN")
    name = " / ".join(value for value in (row.get("workflow"), row.get("name")) if value)
    return {"status": status, "name": name or None, "url": row.get("link")}


def assert_preflight(runner: Runner, root: Path, *, allow_dirty=False,
                     allow_resolution_merge=False) -> tuple[str, str]:
    if not shutil.which("git"):
        raise Refusal("Git is required and was not found on PATH.")
    if not shutil.which("gh"):
        raise Refusal("GitHub CLI is required. Install gh, then run 'gh auth login'.")
    top = runner.run(["git", "rev-parse", "--show-toplevel"], cwd=root).stdout.strip()
    if Path(top).resolve() != root.resolve():
        raise Refusal(f"Expected repository root {root}, but Git reported {top}.")
    origin = runner.run(["git", "remote", "get-url", "origin"], cwd=root).stdout.strip()
    try:
        authenticate_downstream_repository(slug(origin))
    except ValueError as error:
        raise Refusal(
            f"Expected origin {REPOSITORY}; "
            f"found {slug(origin) or origin}."
        ) from error
    upstream = runner.run(["git", "remote", "get-url", "upstream"], cwd=root).stdout.strip()
    if slug(upstream) != UPSTREAM:
        raise Refusal(f"Expected upstream {UPSTREAM}; found {slug(upstream) or upstream}.")
    branch = runner.run(["git", "branch", "--show-current"], cwd=root).stdout.strip()
    merge_head = runner.run(["git", "rev-parse", "-q", "--verify", "MERGE_HEAD"],
                            cwd=root, check=False).stdout.strip()
    dirty = runner.run(["git", "status", "--porcelain=v1", "--untracked-files=all"], cwd=root).stdout.strip()
    if merge_head and not (allow_resolution_merge and branch.startswith(BRANCH_PREFIX)):
        raise Refusal("An active merge must be completed or aborted manually before resolution.")
    if dirty and not allow_dirty:
        raise Refusal("Working tree is not clean. Commit or preserve local work separately; nothing was stashed or discarded.")
    auth = runner.run(["gh", "auth", "status", "--hostname", "github.com"], cwd=root, check=False)
    if auth.returncode:
        raise Refusal("GitHub CLI is not authenticated. Run 'gh auth login' and retry.")
    return branch, dirty


def authenticated_origin(runner: Runner, root: Path) -> str:
    origin = runner.run(["git", "remote", "get-url", "origin"], cwd=root).stdout.strip()
    try:
        return authenticate_downstream_repository(slug(origin))
    except ValueError as error:
        raise Refusal(
            f"Expected origin {REPOSITORY}; "
            f"found {slug(origin) or origin}."
        ) from error


def validate_pr(pr: dict, number: int, repository=REPOSITORY) -> str:
    repository = authenticate_downstream_repository(repository)
    if int(pr.get("number") or 0) != number:
        raise Refusal("GitHub returned metadata for a different PR.")
    if pr.get("base", {}).get("repo", {}).get("full_name") != repository:
        raise Refusal(f"PR #{number} does not belong to {repository}.")
    if pr.get("base", {}).get("ref") != BASE_BRANCH:
        raise Refusal(f"PR #{number} does not target {BASE_BRANCH}.")
    if pr.get("state") != "open":
        raise Refusal(f"PR #{number} is {pr.get('state', 'not open')}; closed decisions are not reopened.")
    branch = pr.get("head", {}).get("ref") or ""
    if pr.get("head", {}).get("repo", {}).get("full_name") != repository:
        raise Refusal("PR head is not the maintained downstream repository.")
    episode = marker(pr.get("body", ""))
    if not episode or not branch.startswith(BRANCH_PREFIX):
        raise Refusal(f"PR #{number} is not a durable managed Upstream Sync candidate.")
    return episode


def open_candidates(runner: Runner, root: Path, repository=REPOSITORY) -> list[Candidate]:
    repository = authenticate_downstream_repository(repository)
    pulls = flatten_pages(json_output(runner, [
        "gh", "api", "--paginate", "--slurp",
        f"repos/{repository}/pulls?state=open&base={BASE_BRANCH}&per_page=100",
    ], root))
    candidates = []
    for pr in pulls:
        episode = marker(pr.get("body", ""))
        if (not episode or pr.get("head", {}).get("repo", {}).get("full_name") != repository
                or not str(pr.get("head", {}).get("ref") or "").startswith(BRANCH_PREFIX)):
            continue
        observation, _ = load_observation(runner, root, pr, episode, repository)
        candidates.append(Candidate(
            pr, observation, checks(runner, root, int(pr["number"]), repository)
        ))
    return sorted(candidates, key=lambda candidate: int(candidate.pr["number"]))


def semantic_paths(candidate: Candidate) -> set[str]:
    observation = candidate.observation
    paths = set(observation.get("review_paths") or []) | set(observation.get("conflict_paths") or [])
    for change in observation.get("automation_changes") or []:
        path = str(change.get("path") or "")
        production = (path.startswith(("server/", "src/", ".github/", "scripts/"))
                      or path in {"package.json", "pnpm-lock.yaml", "Dockerfile", "seerr-api.yml"})
        ownership = change.get("ownership") in {"REVIEW", "DOWNSTREAM-OWNED"}
        if path and (production or ownership):
            paths.add(path)
    return {path for path in paths if not path.startswith("docs/") and not path.endswith(".md")}


def compare_status(runner: Runner, root: Path, repository: str, base: str, head: str) -> str:
    if base == head:
        return "identical"
    result = json_output(runner, ["gh", "api", f"repos/{repository}/compare/{base}...{head}"], root)
    return str(result.get("status") or "unknown")


def is_ancestor(runner: Runner, root: Path, repository: str, older: str, newer: str) -> bool:
    return compare_status(runner, root, repository, older, newer) in {"ahead", "identical"}


def classify_dependencies(runner: Runner, root: Path, candidates: list[Candidate],
                          repository=REPOSITORY) -> list[Candidate]:
    repository = authenticate_downstream_repository(repository)
    main = json_output(runner, ["gh", "api", f"repos/{repository}/git/ref/heads/{BASE_BRANCH}"], root)
    main_sha = main.get("object", {}).get("sha")
    if not main_sha:
        raise Refusal(f"Could not determine authoritative downstream {BASE_BRANCH} SHA.")
    active = [candidate for candidate in candidates if candidate.state != "Superseded"]
    for candidate in active:
        if is_ancestor(runner, root, repository, candidate.pr["head"]["sha"], main_sha):
            candidate.state = "Superseded"
            continue
        proof_path = root / RESOLUTION_HANDOFF
        if proof_path.is_file():
            try:
                local_proof = json.loads(proof_path.read_text(encoding="utf-8"))
                proof_pr = local_proof.get("published", {}).get("record", {}).get("pr_number")
            except (OSError, ValueError, AttributeError, TypeError) as error:
                raise Refusal("Published-candidate authorization handoff is malformed.") from error
            if proof_pr == int(candidate.pr["number"]):
                try:
                    candidate.published_proof = authenticate_published_candidate(
                        runner, root, candidate, main_sha, repository
                    )
                    candidate.current_main = main_sha
                    candidate.state = "Ready for published correction"
                except Refusal as error:
                    candidate.state = "Dependency ambiguous"
                    candidate.refusal = str(error)
                continue
        observed_main = candidate.observation.get("downstream_sha")
        if observed_main != main_sha:
            if not observed_main or not is_ancestor(
                    runner, root, repository, observed_main, main_sha):
                candidate.state = "Dependency ambiguous"
                continue
            try:
                current = load_current_reuse_observation(
                    runner, root, candidate.pr, candidate.observation, main_sha, repository
                )
            except Refusal as error:
                try:
                    proof = authenticate_published_candidate(
                        runner, root, candidate, main_sha, repository
                    )
                except Refusal as proof_error:
                    candidate.state = "Dependency ambiguous"
                    candidate.refusal = f"{error} Published-candidate proof: {proof_error}"
                    continue
                candidate.current_main = main_sha
                candidate.published_proof = proof
                candidate.state = "Ready for published correction"
                continue
            original_upstream = candidate.observation.get("upstream_sha")
            current_upstream = current.get("upstream_sha")
            if (not original_upstream or not current_upstream
                    or not is_ancestor(runner, root, UPSTREAM, original_upstream, current_upstream)):
                candidate.state = "Dependency ambiguous"
                continue
            candidate.current_observation = current
            candidate.current_main = main_sha
            candidate.state = "Ready for protected-branch reconciliation"
    active = [candidate for candidate in active if candidate.state not in {"Superseded", "Dependency ambiguous"}]
    edges: dict[int, set[int]] = {int(candidate.pr["number"]): set() for candidate in active}
    for index, left in enumerate(active):
        for right in active[index + 1:]:
            overlap = sorted(semantic_paths(left) & semantic_paths(right))
            if not overlap:
                continue
            left_up = left.observation.get("upstream_sha")
            right_up = right.observation.get("upstream_sha")
            left_down = left.observation.get("downstream_sha")
            right_down = right.observation.get("downstream_sha")
            if not all((left_up, right_up, left_down, right_down)):
                left.state = right.state = "Dependency ambiguous"
                left.overlaps = right.overlaps = tuple(overlap)
                continue
            left_first = (is_ancestor(runner, root, UPSTREAM, left_up, right_up)
                          and is_ancestor(runner, root, repository, left_down, right_down))
            right_first = (is_ancestor(runner, root, UPSTREAM, right_up, left_up)
                           and is_ancestor(runner, root, repository, right_down, left_down))
            if left_first == right_first:
                left.state = right.state = "Dependency ambiguous"
                left.overlaps = right.overlaps = tuple(overlap)
            elif left_first:
                edges[int(right.pr["number"])].add(int(left.pr["number"]))
                right.overlaps = tuple(overlap)
            else:
                edges[int(left.pr["number"])].add(int(right.pr["number"]))
                left.overlaps = tuple(overlap)
    for candidate in active:
        number = int(candidate.pr["number"])
        if candidate.state == "Dependency ambiguous":
            continue
        predecessors = sorted(edges[number])
        if predecessors:
            candidate.state = f"Waiting on PR #{predecessors[0]}"
            candidate.predecessor = predecessors[0]
        elif candidate.state in {"Ready for protected-branch reconciliation", "Ready for published correction"}:
            continue
        elif len(active) == 1 or any(edges.values()):
            candidate.state = "Ready for resolution"
        else:
            candidate.state = "Independent"
    return candidates


def render_candidates(candidates: list[Candidate]) -> str:
    lines = ["Open upstream candidates", ""]
    for index, candidate in enumerate(candidates, 1):
        paths = sorted(set(candidate.observation.get("review_paths") or []) |
                       set(candidate.observation.get("conflict_paths") or []))
        lines += [f"[{index}] PR #{candidate.pr['number']}",
                  f"    {len(paths)} requiring attention", f"    CI: {candidate.ci['status']}",
                  f"    {candidate.state}"]
        if candidate.overlaps:
            lines.append("    Overlap: " + ", ".join(Path(path).name for path in candidate.overlaps))
        lines.append("")
    return "\n".join(lines).rstrip()


def checkout(runner: Runner, root: Path, branch: str, remote_sha: str) -> None:
    valid = runner.run(["git", "check-ref-format", "--branch", branch], cwd=root, check=False)
    if valid.returncode:
        raise Refusal("GitHub supplied an invalid candidate branch name.")
    runner.run(["git", "fetch", "--no-tags", "origin", f"refs/heads/{branch}:refs/remotes/origin/{branch}"], cwd=root)
    fetched = runner.run(["git", "rev-parse", f"refs/remotes/origin/{branch}"], cwd=root).stdout.strip()
    if fetched != remote_sha:
        raise Refusal("Fetched candidate branch does not match the current PR head SHA.")
    local = runner.run(["git", "show-ref", "--verify", "--quiet", f"refs/heads/{branch}"], cwd=root, check=False)
    if local.returncode == 0:
        local_sha = runner.run(["git", "rev-parse", f"refs/heads/{branch}"], cwd=root).stdout.strip()
        if local_sha != fetched:
            raise Refusal(f"Local branch '{branch}' differs from the PR head; refusing to overwrite or reset it.")
        tracking = runner.run(["git", "for-each-ref", "--format=%(upstream:short)", f"refs/heads/{branch}"], cwd=root).stdout.strip()
        if tracking and tracking != f"origin/{branch}":
            raise Refusal(f"Local branch '{branch}' tracks unexpected ref '{tracking}'.")
        runner.run(["git", "switch", branch], cwd=root)
        if not tracking:
            runner.run(["git", "branch", "--set-upstream-to", f"origin/{branch}", branch], cwd=root)
    else:
        runner.run(["git", "switch", "--track", "-c", branch, f"origin/{branch}"], cwd=root)


def git_text(runner: Runner, root: Path, *args: str, check=True) -> str:
    return runner.run(["git", *args], cwd=root, check=check).stdout.strip()


def blocked_context(runner: Runner, root: Path, candidate: Candidate) -> dict:
    branch = candidate.pr["head"]["ref"]
    match = BRANCH_IDENTITY.fullmatch(branch)
    if not match:
        raise Refusal("Candidate branch does not encode an exact upstream/downstream SHA pair.")
    upstream, downstream = match.groups()
    observation = candidate.observation
    original_candidate = observation.get("candidate_sha")
    expected = {
        "upstream_sha": upstream,
        "downstream_sha": downstream,
    }
    for key, value in expected.items():
        if observation.get(key) != value:
            raise Refusal(f"Incomplete or mismatched conflict evidence for {key}.")
    if not original_candidate:
        raise Refusal("Original candidate evidence does not contain a candidate anchor.")
    parents = git_text(runner, root, "show", "-s", "--format=%P", original_candidate).split()
    if parents != [downstream]:
        raise Refusal("Blocked candidate is not the exact single-parent downstream workspace.")
    candidate_tree = git_text(runner, root, "rev-parse", original_candidate + "^{tree}")
    if observation.get("candidate_tree") and observation["candidate_tree"] != candidate_tree:
        raise Refusal("Blocked candidate tree differs from machine evidence.")
    raw = git_text(
        runner,
        root,
        "show",
        original_candidate + ":.upstream-sync/blocked-context.json",
    )
    try:
        context = json.loads(raw)
    except json.JSONDecodeError as error:
        raise Refusal("Blocked candidate context is unreadable.") from error
    if (context.get("schemaVersion") != 1
            or context.get("upstream") != upstream
            or context.get("downstream") != downstream
            or context.get("policyVersion") != observation.get("ownership_policy_version")
            or sorted(context.get("conflicts") or []) != sorted(observation.get("conflict_paths") or [])
            or not context.get("conflicts")):
        raise Refusal("Blocked candidate context does not match the authenticated episode evidence.")
    return context


def authenticate_published_merge_graph(runner: Runner, root: Path, candidate: Candidate,
                                       protected_head: str, record: dict, *, actual_live_head=None) -> str:
    """Prove the published native merge retains its original managed episode.

    The comment record must also be authenticated independently against GitHub;
    this function verifies Git and hosted-observation identities only.  It does
    not by itself admit a candidate into dependency classification.
    """
    pr, observation = candidate.pr, candidate.observation
    episode = validate_pr(pr, int(pr["number"]))
    live = pr["head"]["sha"]
    upstream = observation.get("upstream_sha")
    expected = {
        "action": "authorize", "pr_number": int(pr["number"]),
        "episode_id": episode, "managed_branch": pr["head"]["ref"],
        "protected_ref": f"refs/heads/{BASE_BRANCH}", "protected_head": protected_head,
        "upstream_target": upstream, "candidate_kind": "published_merge",
        "candidate_commit": live,
    }
    if any(record.get(key) != value for key, value in expected.items()):
        raise Refusal("Published candidate authorization identity differs from managed episode.")
    parents = git_text(runner, root, "show", "-s", "--format=%P", live).split()
    if len(parents) != 2 or parents[1] != upstream or record.get("candidate_parents") != parents:
        raise Refusal("Published candidate does not retain its exact ordered native merge parents.")
    tree = git_text(runner, root, "rev-parse", live + "^{tree}")
    if record.get("candidate_tree") != tree:
        raise Refusal("Published candidate tree differs from operator authorization.")
    prior = record.get("observed_pr_head")
    if not isinstance(prior, str) or not re.fullmatch(r"[0-9a-f]{40}", prior):
        raise Refusal("Published candidate has no authenticated prior managed head.")
    first = parents[0]
    if not observation.get("conflict_paths"):
        if (live != observation.get("candidate_sha") or prior != live
                or first != observation.get("downstream_sha") or protected_head != first
                or observation.get("candidate_tree") != tree):
            raise Refusal("Published clean candidate differs from the original hosted native merge.")
        validate_observation(observation, pr, episode, runner=runner, root=root)
        authenticate_upstream_history(runner, root, upstream)
        return first
    if first == prior:
        if not is_ancestor(runner, root, REPOSITORY, protected_head, prior):
            raise Refusal("Published first parent does not contain the protected baseline.")
    else:
        reconciliation = git_text(runner, root, "show", "-s", "--format=%P", first).split()
        if reconciliation != [prior, protected_head]:
            raise Refusal("Published reconciliation does not have exact ordered parents [prior, protected].")
    historic_pr = dict(pr)
    historic_pr["head"] = dict(pr["head"], sha=prior)
    validate_observation(observation, historic_pr, episode, runner=runner, root=root)
    historic = Candidate(historic_pr, observation, candidate.ci)
    blocked_context(runner, root, historic)
    historic.current_main = protected_head
    validate_reconciliation_scope(runner, root, historic, first)
    authenticate_upstream_history(runner, root, upstream)
    return first


def authenticate_published_candidate(runner: Runner, root: Path, candidate: Candidate,
                                     protected_head: str, repository=REPOSITORY) -> dict:
    """Authenticate an explicitly authorized published merge and its exact scope."""
    observation = candidate.observation
    original_run = RUN_ID.search(str(observation.get("run_url") or ""))
    if (not original_run or observation.get("evidence_warning")
            or not isinstance(observation.get("automation_changes"), list)):
        raise Refusal("Published-candidate proof requires the complete original hosted artifact.")
    run = json_output(runner, ["gh", "api", f"repos/{repository}/actions/runs/{original_run.group(1)}"], root)
    if (str(run.get("id")) != original_run.group(1)
            or run.get("path") != UPSTREAM_WORKFLOW_PATH
            or run.get("head_branch") != BASE_BRANCH
            or run.get("head_sha") != observation.get("downstream_sha")
            or run.get("event") not in {"schedule", "workflow_dispatch"}
            or run.get("status") != "completed" or run.get("conclusion") != "success"
            or str(run.get("run_attempt")) != str(observation.get("run_attempt"))
            or run.get("repository", {}).get("full_name") != repository):
        raise Refusal("Original hosted synchronization run identity cannot be authenticated.")
    path = root / RESOLUTION_HANDOFF
    try:
        handoff = json.loads(path.read_text(encoding="utf-8"))
        published = handoff["published"]
        record, comment_id = published["record"], published["comment_id"]
        if not isinstance(record, dict) or not isinstance(comment_id, int):
            raise ValueError("Invalid published authorization handoff.")
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise Refusal("A published-candidate operator authorization handoff is required.") from error
    try:
        proof = operator_authorization.authenticate(
            runner, root, repository, int(candidate.pr["number"]), comment_id, record
        )
    except operator_authorization.AuthorizationError as error:
        raise Refusal(f"Published operator authorization refused: {error}") from error
    actual_head = candidate.pr["head"]["sha"]
    published_head = record.get("candidate_commit")
    runner.run(["git", "fetch", "--quiet", "--no-tags", "origin",
                f"refs/pull/{int(candidate.pr['number'])}/head"], cwd=root)
    if git_text(runner, root, "rev-parse", "FETCH_HEAD") != actual_head:
        raise Refusal("Managed Draft head moved during candidate authentication.")
    historical_pr = dict(candidate.pr)
    historical_pr["head"] = dict(candidate.pr["head"], sha=published_head)
    historical = Candidate(historical_pr, candidate.observation, candidate.ci)
    historic_protected = record.get("protected_head")
    if not isinstance(historic_protected, str) or not re.fullmatch(r"[0-9a-f]{40}", historic_protected):
        raise Refusal("Published authorization has no exact historical protected baseline.")
    if not is_ancestor(runner, root, repository, historic_protected, protected_head):
        raise Refusal("Published protected baseline is not an ancestor of current protected main.")
    first = authenticate_published_merge_graph(
        runner, root, historical, historic_protected, record, actual_live_head=actual_head
    )
    published_paths = ([] if not candidate.observation.get("conflict_paths") else git_text(
        runner, root, "diff", "--no-renames", "--name-only", first, published_head, "--"
    ).splitlines())
    original_anchor = candidate.observation.get("candidate_sha")
    prior_head = record.get("observed_pr_head")
    draft_paths = git_text(runner, root, "diff", "--no-renames", "--name-only",
                           original_anchor, prior_head, "--").splitlines()
    extension_paths = sorted(set(published_paths) | set(draft_paths))
    attention = sorted(set(candidate.observation.get("review_paths") or []) |
                       set(candidate.observation.get("conflict_paths") or []))
    derived = derive_tree_filters(runner, root, published_head, published_paths or attention, attention)
    validate_tree_filters(runner, root, published_head, derived)
    declared = record["required_tests"]
    if not set(derived) <= set(declared):
        raise Refusal("Published authorization would weaken the deterministic test floor.")
    validate_tree_filters(runner, root, published_head, declared)
    extensions = validate_authorized_extensions(
        runner, root, candidate, historic_protected, extension_paths, record["semantic_extensions"],
        test_tree=published_head,
    )
    validate_tree_scope(runner, root, published_head, published_paths, attention, set(extensions))
    prior_pr = dict(candidate.pr)
    prior_pr["head"] = dict(candidate.pr["head"], sha=prior_head)
    prior_candidate = Candidate(prior_pr, candidate.observation, candidate.ci)
    validate_draft_extension_scope(runner, root, prior_candidate, set(extensions))
    if candidate.observation.get("downstream_sha") != historic_protected:
        load_current_reuse_observation(runner, root, prior_pr, candidate.observation,
                                       historic_protected, repository, actual_live_head=actual_head,
                                       validated_published_head=prior_head)
    result = {"snapshot": proof, "record": record, "first_parent": first,
              "paths": published_paths, "extensions": extensions,
              "required_tests": sorted(set(declared))}
    previous_head = published_head
    corrections = handoff.get("prior_corrections", [])
    if not isinstance(corrections, list):
        raise Refusal("Prior correction chain is malformed.")
    for prior in corrections:
        if not isinstance(prior, dict) or set(prior) != {"comment_id", "record", "commit"}:
            raise Refusal("Prior correction chain entry is malformed.")
        prior_record, prior_commit = prior["record"], prior["commit"]
        if not isinstance(prior_record, dict) or not isinstance(prior_commit, str):
            raise Refusal("Prior correction identities are malformed.")
        prior_protected = prior_record.get("protected_head")
        prior_parents = prior_record.get("candidate_parents")
        if (not isinstance(prior_protected, str) or not re.fullmatch(r"[0-9a-f]{40}", prior_protected)
                or not is_ancestor(runner, root, repository, prior_protected, protected_head)
                or not isinstance(prior_parents, list) or len(prior_parents) != 1):
            raise Refusal("Prior correction protected baseline or parent is invalid.")
        prior_parent = prior_parents[0]
        if prior_parent != previous_head:
            if git_text(runner, root, "show", "-s", "--format=%P", prior_parent).split() != [previous_head, prior_protected]:
                raise Refusal("Prior correction reconciliation ancestry differs.")
            prior_pr = dict(candidate.pr)
            prior_pr["head"] = dict(candidate.pr["head"], sha=previous_head)
            prior_candidate = Candidate(prior_pr, candidate.observation, candidate.ci,
                                        current_main=prior_protected)
            validate_reconciliation_scope(runner, root, prior_candidate, prior_parent)
        elif not is_ancestor(runner, root, repository, prior_protected, previous_head):
            raise Refusal("Prior correction does not contain its protected baseline.")
        expected = {
            "action": "authorize", "pr_number": int(candidate.pr["number"]),
            "episode_id": marker(candidate.pr.get("body", "")),
            "managed_branch": candidate.pr["head"]["ref"],
            "protected_ref": f"refs/heads/{BASE_BRANCH}", "protected_head": prior_protected,
            "upstream_target": candidate.observation.get("upstream_sha"),
            "candidate_kind": "correction", "observed_pr_head": previous_head,
            "candidate_parents": [prior_parent],
            "prior_authorization_comment_id": result["snapshot"]["comment_id"],
        }
        if (any(prior_record.get(key) != value for key, value in expected.items())
                or prior_record.get("candidate_commit") not in (None, prior_commit)):
            raise Refusal("Prior correction authorization chain differs from Git ancestry.")
        try:
            snapshot = operator_authorization.authenticate(
                runner, root, repository, int(candidate.pr["number"]), prior["comment_id"], prior_record
            )
        except operator_authorization.AuthorizationError as error:
            raise Refusal(f"Prior correction operator authorization refused: {error}") from error
        if (git_text(runner, root, "show", "-s", "--format=%P", prior_commit).split() != [prior_parent]
                or git_text(runner, root, "rev-parse", prior_commit + "^{tree}") != prior_record["candidate_tree"]):
            raise Refusal("Prior correction commit, parent or reviewed tree changed.")
        prior_paths = git_text(runner, root, "diff", "--no-renames", "--name-only",
                               prior_parent, prior_commit, "--").splitlines()
        additions = validate_authorized_extensions(
            runner, root, candidate, prior_protected, prior_paths, prior_record["semantic_extensions"],
            test_tree=prior_commit,
        )
        validate_tree_scope(runner, root, prior_commit, prior_paths, attention,
                            set(result["extensions"]) | set(additions))
        floor = derive_tree_filters(runner, root, prior_commit, prior_paths, attention)
        validate_tree_filters(runner, root, prior_commit, prior_record["required_tests"])
        if not (set(floor) | set(result["required_tests"])) <= set(prior_record["required_tests"]):
            raise Refusal("Prior correction authorization weakens the deterministic test floor.")
        result = {"snapshot": snapshot, "record": prior_record, "first_parent": first,
                  "paths": prior_paths, "extensions": dict(result["extensions"], **additions),
                  "required_tests": sorted(set(prior_record["required_tests"]))}
        previous_head = prior_commit
    if previous_head != actual_head:
        raise Refusal("Authorized correction chain does not reach the live managed Draft head.")
    if historic_protected != protected_head:
        load_current_reuse_observation(runner, root, candidate.pr, candidate.observation,
                                       protected_head, repository,
                                       validated_published_head=actual_head)
    runner.run(["git", "fetch", "--quiet", "--no-tags", "origin",
                f"refs/pull/{int(candidate.pr['number'])}/head"], cwd=root)
    if git_text(runner, root, "rev-parse", "FETCH_HEAD") != actual_head:
        raise Refusal("Managed Draft head moved during correction-chain authentication.")
    return result


def validate_authorized_extensions(runner: Runner, root: Path, candidate: Candidate,
                                   protected_head: str, paths: list[str], entries: list[dict],
                                   *, require_local_policy=False, test_tree=None) -> dict:
    """Apply existing upstream/documentation ownership rules to authorized entries."""
    try:
        policy = json.loads(git_text(
            runner, root, "show", f"{protected_head}:scripts/upstream_ownership_policy.json"
        ))
        if (policy.get("schemaVersion") != 1 or policy.get("defaultAutomationOwnership") != "REVIEW"
                or not isinstance(policy.get("paths"), dict)
                or not set(policy["paths"].values()) <= hosted_upstream.OWNERSHIP):
            raise ValueError("Invalid protected ownership policy.")
        if require_local_policy and hosted_upstream.load_policy(
                root / "scripts/upstream_ownership_policy.json") != policy:
            raise ValueError("Local policy differs from protected policy.")
    except (OSError, ValueError, TypeError, hosted_upstream.IdentityError) as error:
        raise Refusal("Cannot authenticate protected ownership policy.") from error
    incoming = {
        item.get("path") for item in candidate.observation.get("automation_changes", [])
        if item.get("ownership") in ("FOLLOW", "REVIEW")
        and item.get("old_ownership") != "DOWNSTREAM-OWNED"
        and item.get("new_ownership") != "DOWNSTREAM-OWNED"
    }
    baseline = candidate.observation.get("comparison_baseline", "")
    upstream = candidate.observation.get("upstream_sha", "")
    if not all(isinstance(ref, str) and re.fullmatch(r"[0-9a-f]{40}", ref)
               for ref in (baseline, upstream)):
        raise Refusal("Published extension comparison identities are invalid.")
    incoming &= set(git_text(runner, root, "diff", "--no-renames", "--name-only",
                             baseline, upstream, "--").splitlines())
    extensions = {}
    for extension in entries:
        name, kind = extension["path"], extension["kind"]
        if name not in paths or name in extensions:
            raise Refusal("Semantic extension does not occur uniquely in the reviewed tree.")
        if kind == "upstream":
            if name not in incoming or hosted_upstream.ownership(name, policy) == "DOWNSTREAM-OWNED":
                raise Refusal("Published extension is not an authenticated incoming path.")
        elif (kind != "documentation" or name not in policy.get("resolutionDocumentationPaths", [])
              or policy["paths"].get(name) != "DOWNSTREAM-OWNED"):
            raise Refusal("Published extension is not authorized resolution documentation.")
        if test_tree:
            validate_tree_filters(runner, root, test_tree, extension["required_tests"])
        else:
            validate_filter_targets(root, extension["required_tests"], paths)
        extensions[name] = extension
    return extensions


def tree_test_exists(runner: Runner, root: Path, tree: str, path: str) -> bool:
    """Check an exact test file in an immutable commit without checking it out."""
    if (not isinstance(path, str) or not path.startswith(("server/", "src/"))
            or not path.endswith((".test.ts", ".test.tsx")) or "\\" in path
            or any(part in {"", ".", ".."} for part in path.split("/"))):
        return False
    result = runner.run(["git", "ls-tree", tree, "--", path], cwd=root, check=False)
    if result.returncode:
        raise Refusal("Cannot authenticate a focused test from the reviewed Git tree.")
    return any(line == f"100644 blob {line.split()[2]}\t{path}"
               or line == f"100755 blob {line.split()[2]}\t{path}"
               for line in result.stdout.splitlines() if len(line.split()) >= 4)


def validate_tree_filters(runner: Runner, root: Path, tree: str, filters: list[str]) -> None:
    if any(not tree_test_exists(runner, root, tree, value) for value in filters):
        raise Refusal("Focused test is absent or invalid in the reviewed Git tree.")


def derive_tree_filters(runner: Runner, root: Path, tree: str, paths: list[str], attention: list[str]) -> list[str]:
    if not paths:
        raise Refusal("No semantic-resolution changes exist; publication is not needed.")
    mapped = set()
    for path in set(paths + attention):
        if _is_focused_test(path):
            candidate = path
        elif path.startswith(("server/", "src/")) and path.endswith((".ts", ".tsx")):
            candidate = path.rsplit(".", 1)[0] + (".test.tsx" if path.endswith(".tsx") else ".test.ts")
        else:
            continue
        if tree_test_exists(runner, root, tree, candidate):
            mapped.add(candidate)
    return sorted(mapped)


def validate_tree_scope(runner: Runner, root: Path, tree: str, paths: list[str],
                        attention: list[str], extensions: set[str]) -> None:
    attention_set = set(attention)
    attention_filters = set(derive_tree_filters(runner, root, tree, attention, attention)) if attention else set()
    unrelated = []
    for path in paths:
        if path in attention_set or path in extensions or path == ".upstream-sync/blocked-context.json":
            continue
        if _is_focused_test(path) and tree_test_exists(runner, root, tree, path):
            continue
        if path.startswith(("server/", "src/")) and path.endswith((".ts", ".tsx")):
            mapped = set(derive_tree_filters(runner, root, tree, [path], []))
            if mapped and mapped & attention_filters:
                continue
        unrelated.append(path)
    if unrelated:
        raise Refusal("Published resolution contains paths outside attention/test scope: " + ", ".join(unrelated))


def authenticate_correction(runner: Runner, root: Path, candidate: Candidate,
                            *, committed=False, repository=REPOSITORY) -> dict:
    """Authenticate a separately authorized correction of the published merge."""
    if not candidate.current_main or not candidate.published_proof:
        raise Refusal("A published candidate and protected baseline must be authenticated first.")
    path = root / RESOLUTION_HANDOFF
    try:
        handoff = json.loads(path.read_text(encoding="utf-8"))
        entry = handoff["correction"]
        record, comment_id = entry["record"], entry["comment_id"]
        if not isinstance(record, dict) or not isinstance(comment_id, int):
            raise ValueError("Invalid correction authorization handoff.")
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise Refusal("A separate correction operator authorization is required.") from error
    pr = candidate.pr
    remote = pr["head"]["sha"]
    parents_in_record = record.get("candidate_parents")
    if not isinstance(parents_in_record, list) or len(parents_in_record) != 1:
        raise Refusal("Correction authorization must name exactly one first parent.")
    correction_parent = parents_in_record[0]
    if correction_parent != remote:
        parents = git_text(runner, root, "show", "-s", "--format=%P", correction_parent).split()
        if parents != [remote, candidate.current_main]:
            raise Refusal("Correction reconciliation must have exact parents [remote Draft, protected main].")
        historical_pr = dict(pr)
        historical = Candidate(historical_pr, candidate.observation, candidate.ci,
                               current_main=candidate.current_main)
        validate_reconciliation_scope(runner, root, historical, correction_parent)
    elif not is_ancestor(runner, root, repository, candidate.current_main, remote):
        raise Refusal("Correction requires authenticated protected-branch reconciliation.")
    if committed:
        commit = git_text(runner, root, "rev-parse", "HEAD")
        parents = git_text(runner, root, "show", "-s", "--format=%P", commit).split()
        tree = git_text(runner, root, "rev-parse", commit + "^{tree}")
        if parents != [correction_parent] or (record.get("candidate_commit") not in (None, commit)):
            raise Refusal("Correction commit is not the authorized single-parent descendant.")
        paths = git_text(runner, root, "diff", "--no-renames", "--name-only", correction_parent, commit, "--").splitlines()
        if git_text(runner, root, "status", "--porcelain=v1", "--untracked-files=all"):
            raise Refusal("Committed correction worktree must be clean.")
    else:
        if git_text(runner, root, "rev-parse", "HEAD") != correction_parent:
            raise Refusal("Correction must start at the exact published Draft head.")
        if (git_text(runner, root, "diff", "--no-renames", "--name-only", "--")
                or git_text(runner, root, "ls-files", "--others", "--exclude-standard")):
            raise Refusal("Correction must be completely staged with no untracked files.")
        tree = git_text(runner, root, "write-tree")
        paths = git_text(runner, root, "diff", "--cached", "--no-renames", "--name-only", correction_parent, "--").splitlines()
        if record.get("candidate_commit") is not None:
            raise Refusal("An uncommitted correction must authorize its tree, not a future commit ID.")
    expected = {
        "action": "authorize", "pr_number": int(pr["number"]),
        "episode_id": marker(pr.get("body", "")), "managed_branch": pr["head"]["ref"],
        "protected_ref": f"refs/heads/{BASE_BRANCH}", "protected_head": candidate.current_main,
        "observed_pr_head": remote, "upstream_target": candidate.observation.get("upstream_sha"),
        "candidate_kind": "correction", "candidate_tree": tree, "candidate_parents": [correction_parent],
        "prior_authorization_comment_id": candidate.published_proof["snapshot"]["comment_id"],
    }
    if any(record.get(key) != value for key, value in expected.items()):
        raise Refusal("Correction authorization differs from current candidate identity or reviewed tree.")
    try:
        snapshot = operator_authorization.authenticate(
            runner, root, repository, int(pr["number"]), comment_id, record
        )
    except operator_authorization.AuthorizationError as error:
        raise Refusal(f"Correction operator authorization refused: {error}") from error
    attention = sorted(set(candidate.observation.get("review_paths") or []) |
                       set(candidate.observation.get("conflict_paths") or []))
    added = validate_authorized_extensions(
        runner, root, candidate, candidate.current_main, paths, record["semantic_extensions"],
        require_local_policy=True,
    )
    allowed = set(candidate.published_proof["extensions"]) | set(added)
    validate_resolution_scope(root, paths, attention, allowed)
    derived = derive_filters(root, paths, attention)
    validate_filter_targets(root, derived, paths)
    filters = record["required_tests"]
    if not (set(derived) | set(candidate.published_proof["required_tests"])) <= set(filters):
        raise Refusal("Correction authorization would weaken the deterministic test floor.")
    validate_filter_targets(root, filters, paths)
    return {"snapshot": snapshot, "record": record, "tree": tree,
            "paths": paths, "filters": filters}


def validate_draft_extension_scope(runner: Runner, root: Path, candidate: Candidate,
                                   extensions: set[str] | None = None) -> list[str]:
    """Require every human commit between original A and live C to stay in reviewed scope."""
    anchor = candidate.observation.get("candidate_sha")
    live_head = candidate.pr["head"]["sha"]
    if not anchor or anchor == live_head:
        return []
    paths = sorted(set(git_text(
        runner, root, "diff", "--no-renames", "--name-only", anchor, live_head, "--",
    ).splitlines()))
    attention = set(candidate.observation.get("review_paths") or []) | set(
        candidate.observation.get("conflict_paths") or []
    )
    unexpected = sorted(set(paths) - attention - (extensions or set()))
    if unexpected:
        raise Refusal(
            "Draft descendant contains unexplained paths outside original review scope: "
            + ", ".join(unexpected)
        )
    return paths


def authenticate_upstream_history(runner: Runner, root: Path, upstream: str) -> None:
    runner.run([
        "git", "fetch", "--quiet", "--no-tags", "upstream",
        f"refs/heads/{UPSTREAM_BRANCH}:refs/remotes/upstream/{UPSTREAM_BRANCH}",
    ], cwd=root)
    exists = runner.run(["git", "cat-file", "-e", upstream + "^{commit}"], cwd=root, check=False)
    ancestry = runner.run([
        "git", "merge-base", "--is-ancestor", upstream,
        f"refs/remotes/upstream/{UPSTREAM_BRANCH}",
    ], cwd=root, check=False)
    if exists.returncode or ancestry.returncode:
        raise Refusal("Recorded upstream tip is missing or no longer belongs to current upstream history.")


def begin_native_resolution(runner: Runner, root: Path, candidate: Candidate,
                            first_parent: str | None = None) -> None:
    context = blocked_context(runner, root, candidate)
    upstream = context["upstream"]
    expected_head = first_parent or candidate.pr["head"]["sha"]
    if git_text(runner, root, "rev-parse", "HEAD") != expected_head:
        raise Refusal("Checked-out reconciliation head moved before native merge initialization.")
    authenticate_upstream_history(runner, root, upstream)
    merge = runner.run(["git", "merge", "--no-ff", "--no-commit", upstream], cwd=root, check=False)
    merge_head = git_text(runner, root, "rev-parse", "MERGE_HEAD", check=False)
    if merge.returncode not in (0, 1) or merge_head != upstream:
        raise Refusal("Git could not establish the exact native upstream merge state.")
    runner.run(["git", "rm", "-f", "--", ".upstream-sync/blocked-context.json"], cwd=root)


def assert_native_merge_identity(runner: Runner, root: Path, candidate: Candidate,
                                 first_parent: str | None = None) -> dict:
    context = blocked_context(runner, root, candidate)
    expected_first = first_parent or candidate.pr["head"]["sha"]
    expected_second = context["upstream"]
    if git_text(runner, root, "rev-parse", "HEAD") != expected_first:
        raise Refusal("Native resolution HEAD is not the exact remote Draft candidate.")
    if git_text(runner, root, "rev-parse", "MERGE_HEAD", check=False) != expected_second:
        raise Refusal("Native resolution MERGE_HEAD is not the exact recorded upstream tip.")
    return context


def assert_resolved_native_merge(runner: Runner, root: Path, candidate: Candidate,
                                 first_parent: str | None = None) -> str:
    assert_native_merge_identity(runner, root, candidate, first_parent)
    unmerged = git_text(runner, root, "diff", "--name-only", "--diff-filter=U")
    if unmerged:
        raise Refusal("Native merge still has unresolved paths: " + ", ".join(unmerged.splitlines()))
    context_tracked = runner.run([
        "git", "ls-files", "--error-unmatch", "--", ".upstream-sync/blocked-context.json"
    ], cwd=root, check=False)
    if context_tracked.returncode == 0:
        raise Refusal("Blocked-context metadata must not remain in the resolved merge tree.")
    markers = runner.run([
        "git", "grep", "--cached", "-n", "-I", "-E",
        "^(<<<<<<< |=======|>>>>>>> )", "--",
    ], cwd=root, check=False)
    if markers.returncode not in (0, 1):
        raise Refusal("Could not verify the resolved tree for conflict markers.")
    if markers.returncode == 0:
        raise Refusal("Resolved merge tree still contains conflict markers.")
    runner.run(["git", "diff", "--cached", "--check"], cwd=root)
    return git_text(runner, root, "write-tree")


def commit_native_resolution(runner: Runner, root: Path, candidate: Candidate, paths: list[str],
                             first_parent: str | None = None) -> tuple[str, str]:
    stageable = []
    for path in paths:
        tracked = runner.run(["git", "ls-files", "--error-unmatch", "--", path],
                             cwd=root, check=False)
        if (root / path).exists() or tracked.returncode == 0:
            stageable.append(path)
    if stageable:
        runner.run(["git", "add", "-A", "--", *stageable], cwd=root)
    tree = assert_resolved_native_merge(runner, root, candidate, first_parent)
    first = first_parent or candidate.pr["head"]["sha"]
    second = candidate.observation["upstream_sha"]
    runner.run([
        "git", "commit", "-m", f"Resolve official upstream {second} against Seerr downstream {first}"
    ], cwd=root)
    commit = git_text(runner, root, "rev-parse", "HEAD")
    parents = git_text(runner, root, "show", "-s", "--format=%P", commit).split()
    committed_tree = git_text(runner, root, "rev-parse", commit + "^{tree}")
    if parents != [first, second]:
        raise Refusal("Resolved commit does not have the exact expected native merge parents.")
    if committed_tree != tree:
        raise Refusal("Resolved merge commit tree differs from the reviewed index tree.")
    return commit, tree


def commit_clean_reconciled_resolution(runner: Runner, root: Path, candidate: Candidate,
                                       paths: list[str], first_parent: str) -> tuple[str, str]:
    """Create exact R=[B,U] when U is already contained and Git has no active merge."""
    if git_text(runner, root, "rev-parse", "HEAD") != first_parent:
        raise Refusal("Clean upstream review is not based on authenticated reconciliation B.")
    for path in paths:
        runner.run(["git", "add", "-A", "--", path], cwd=root)
    runner.run(["git", "diff", "--cached", "--check"], cwd=root)
    tree = git_text(runner, root, "write-tree")
    second = candidate.observation["upstream_sha"]
    commit = runner.run(
        ["git", "commit-tree", tree, "-p", first_parent, "-p", second, "-m",
         f"Resolve official upstream {second} against reconciled Seerr downstream {first_parent}"],
        cwd=root, check=True,
    )
    resolved = commit.stdout.strip()
    runner.run(["git", "update-ref", "HEAD", resolved, first_parent], cwd=root)
    parents = git_text(runner, root, "show", "-s", "--format=%P", resolved).split()
    if parents != [first_parent, second]:
        raise Refusal("Clean upstream resolution does not have exact parents [B,U].")
    if git_text(runner, root, "rev-parse", resolved + "^{tree}") != tree:
        raise Refusal("Clean upstream resolution tree differs from the reviewed index.")
    return resolved, tree


def reconciliation_commit(runner: Runner, root: Path, candidate: Candidate) -> str:
    """Finish the separately reviewed C+M merge and authenticate B=[C,M]."""
    remote_head = candidate.pr["head"]["sha"]
    current_main = candidate.current_main
    if not current_main:
        return remote_head
    merge_head = git_text(runner, root, "rev-parse", "-q", "--verify", "MERGE_HEAD", check=False)
    if merge_head != current_main:
        raise Refusal("Protected-branch reconciliation MERGE_HEAD does not match authenticated downstream head.")
    unmerged = git_text(runner, root, "diff", "--name-only", "--diff-filter=U")
    if unmerged:
        raise Refusal(
            "Protected-branch reconciliation still has unresolved paths: "
            + ", ".join(unmerged.splitlines())
        )
    runner.run(["git", "diff", "--cached", "--check"], cwd=root)
    reviewed_tree = git_text(runner, root, "write-tree")
    runner.run([
        "git", "commit", "-m", f"Reconcile Seerr {BASE_BRANCH} {current_main} into upstream Draft {remote_head}"
    ], cwd=root)
    commit = git_text(runner, root, "rev-parse", "HEAD")
    parents = git_text(runner, root, "show", "-s", "--format=%P", commit).split()
    if parents != [remote_head, current_main]:
        raise Refusal("Reconciliation commit does not have exact parents [Draft head, current protected head].")
    if git_text(runner, root, "rev-parse", commit + "^{tree}") != reviewed_tree:
        raise Refusal("Reconciliation commit tree differs from the reviewed reconciliation tree.")
    return commit


def begin_main_reconciliation(runner: Runner, root: Path, candidate: Candidate) -> str:
    """Start, but never silently complete, the authenticated C+M review stage."""
    remote_head = candidate.pr["head"]["sha"]
    current_main = candidate.current_main
    if not current_main:
        return remote_head
    runner.run([
        "git", "fetch", "--no-tags", "origin",
        f"refs/heads/{BASE_BRANCH}:refs/remotes/origin/{BASE_BRANCH}",
    ], cwd=root)
    fetched_main = git_text(runner, root, "rev-parse", f"refs/remotes/origin/{BASE_BRANCH}")
    if fetched_main != current_main:
        raise Refusal(f"Current Seerr {BASE_BRANCH} moved after hosted reuse evidence; reobserve and retry.")
    head = git_text(runner, root, "rev-parse", "HEAD")
    if head != remote_head:
        raise Refusal("Local Draft head differs from the exact authenticated remote head.")
    contains_main = runner.run(
        ["git", "merge-base", "--is-ancestor", current_main, remote_head],
        cwd=root, check=False,
    )
    if contains_main.returncode == 0:
        return remote_head
    merge = runner.run(["git", "merge", "--no-ff", "--no-commit", current_main],
                       cwd=root, check=False)
    merge_head = git_text(runner, root, "rev-parse", "-q", "--verify", "MERGE_HEAD", check=False)
    if merge.returncode not in (0, 1) or merge_head != current_main:
        raise Refusal("Git could not establish the exact protected-branch reconciliation state.")
    return ""


def reconciliation_prompt(candidate: Candidate, runner: Runner, root: Path,
                          draft_extension_paths: list[str] | None = None) -> str:
    conflicts = git_text(runner, root, "diff", "--name-only", "--diff-filter=U").splitlines()
    lines = [
        f"# Reconcile Seerr {BASE_BRANCH} for Upstream Sync PR #{candidate.pr['number']}", "",
        f"This is the Seerr {BASE_BRANCH} reconciliation stage, not upstream semantic resolution.", "",
        f"- Remote Draft head C: `{candidate.pr['head']['sha']}`",
        f"- Authenticated current {BASE_BRANCH} M: `{candidate.current_main}`", "",
    ]
    if conflicts:
        lines += ["Resolve only these C + M reconciliation conflicts:", ""]
        lines += [f"- `{path}`" for path in conflicts]
    else:
        lines += ["The C + M merge is textually clean. Review the complete staged reconciliation tree."]
    if draft_extension_paths:
        lines += ["", "Authenticated human changes already present between original A and live C:", ""]
        lines += [f"- `{path}`" for path in draft_extension_paths]
    lines += ["", "Do not begin upstream resolution manually.",
              "After review and conflict resolution, rerun `resolve-upstream.ps1` for this PR."]
    return "\n".join(lines) + "\n"


def resolution_paths(runner: Runner, root: Path, remote_sha: str) -> list[str]:
    paths = set()
    commands = (
        ["git", "diff", "--no-renames", "--name-only", remote_sha, "HEAD", "--"],
        ["git", "diff", "--no-renames", "--name-only", "HEAD", "--"],
        ["git", "diff", "--cached", "--no-renames", "--name-only", "HEAD", "--"],
        ["git", "ls-files", "--others", "--exclude-standard"],
    )
    for command in commands:
        paths.update(line.strip().replace("\\", "/") for line in runner.run(command, cwd=root).stdout.splitlines()
                     if line.strip())
    return sorted(paths)


def validate_reconciliation_scope(runner: Runner, root: Path, candidate: Candidate,
                                  reconciliation: str) -> list[str]:
    if not candidate.current_main or reconciliation == candidate.pr["head"]["sha"]:
        return []
    remote = candidate.pr["head"]["sha"]
    recorded_downstream = candidate.observation["downstream_sha"]
    main_paths = set(git_text(
        runner, root, "diff", "--no-renames", "--name-only",
        recorded_downstream, candidate.current_main, "--",
    ).splitlines())
    reconciliation_paths = set(git_text(
        runner, root, "diff", "--no-renames", "--name-only", remote, reconciliation, "--",
    ).splitlines())
    unexpected = sorted(reconciliation_paths - main_paths)
    if unexpected:
        raise Refusal(
            "Protected-branch reconciliation contains paths outside the authenticated downstream delta: "
            + ", ".join(unexpected)
        )
    return sorted(reconciliation_paths)


def _is_focused_test(path: str) -> bool:
    normalized = path.replace("\\", "/")
    return (normalized.startswith(("server/", "src/"))
            and normalized.endswith((".test.ts", ".test.tsx")))


def derive_filters(root: Path, paths: list[str], attention: list[str]) -> list[str]:
    if not paths:
        raise Refusal("No semantic-resolution changes exist; publication is not needed.")
    candidates = sorted(set(paths + attention))
    production = sorted({path for path in candidates
                         if path.startswith(("server/", "src/"))
                         and path.endswith((".ts", ".tsx"))
                         and not _is_focused_test(path)})
    mapped, _ = seerr_validation_policy.focused_tests(production, root)
    changed_tests = {
        seerr_validation_policy.authenticated_test_filter(root, path, paths)
        for path in paths if _is_focused_test(path)
    }
    return sorted(set(mapped) | changed_tests)


def validate_resolution_scope(root: Path, paths: list[str], attention: list[str],
                              extensions: set[str] | None = None) -> None:
    attention_set = set(attention)
    attention_filters, _ = seerr_validation_policy.focused_tests(attention, root)
    unrelated = []
    for path in paths:
        if path in attention_set or path in (extensions or set()) or path == ".upstream-sync/blocked-context.json":
            continue
        if _is_focused_test(path):
            try:
                seerr_validation_policy.authenticated_test_filter(root, path, paths)
            except ValueError:
                unrelated.append(path)
            continue
        if path.startswith(("server/", "src/")) and path.endswith((".ts", ".tsx")):
            mapped, fallback = seerr_validation_policy.focused_tests([path], root)
            if not fallback and set(mapped) & set(attention_filters):
                continue
        unrelated.append(path)
    if unrelated:
        raise Refusal("Resolution contains paths outside the deterministic attention/test scope: " +
                      ", ".join(unrelated))


def resolution_extensions(root: Path, runner: Runner, candidate: Candidate,
                          paths: list[str], first_parent: str) -> tuple[dict, list[str]]:
    """Authenticate explicitly reviewed scope additions, not arbitrary local files."""
    path = root / RESOLUTION_HANDOFF
    if not path.is_file():
        return {}, []
    try:
        handoff = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise Refusal(f"Semantic filter handoff is malformed: {error}") from error
    extensions = handoff.get("scope_extensions", []) if isinstance(handoff, dict) else None
    if extensions == []:
        return {}, []
    if not isinstance(extensions, list):
        raise Refusal("Scope extensions must be an array.")
    expected = {
        "schema_version": 1,
        "pr_number": int(candidate.pr["number"]),
        "episode_id": marker(candidate.pr.get("body", "")),
        "branch": candidate.pr["head"]["ref"],
        "head_sha": candidate.pr["head"]["sha"],
        "reviewed_source_sha": git_text(runner, root, "rev-parse", "HEAD"),
        "first_parent_sha": first_parent,
        "upstream_sha": candidate.observation.get("upstream_sha"),
        "protected_sha": candidate.current_main or candidate.observation.get("downstream_sha"),
    }
    if any(handoff.get(key) != value for key, value in expected.items()):
        raise Refusal("Scope extension handoff identity mismatch.")
    unstaged = git_text(runner, root, "diff", "--no-renames", "--name-only", "--")
    untracked = git_text(runner, root, "ls-files", "--others", "--exclude-standard")
    if unstaged or untracked:
        raise Refusal("Scope extension requires all reviewed files staged and no untracked files.")
    tree = git_text(runner, root, "write-tree")
    if not re.fullmatch(r"[0-9a-f]{40}", tree) or handoff.get("reviewed_tree_sha") != tree:
        raise Refusal("Scope extension reviewed tree mismatch.")
    try:
        policy = hosted_upstream.load_policy(root / "scripts/upstream_ownership_policy.json")
        protected_policy = json.loads(git_text(
            runner, root, "show", f"{expected['protected_sha']}:scripts/upstream_ownership_policy.json"
        ))
    except (OSError, ValueError, TypeError, hosted_upstream.IdentityError) as error:
        raise Refusal("Cannot authenticate protected ownership policy.") from error
    if policy != protected_policy:
        raise Refusal("Local ownership policy differs from authenticated protected policy.")
    docs = policy.get("resolutionDocumentationPaths", [])
    if not isinstance(docs, list) or any(
        not isinstance(item, str) or not item.startswith("docs/")
        or policy["paths"].get(item) != "DOWNSTREAM-OWNED" for item in docs
    ):
        raise Refusal("Invalid resolution documentation policy.")
    incoming = {
        item.get("path") for item in candidate.observation.get("automation_changes", [])
        if item.get("ownership") in ("FOLLOW", "REVIEW")
        and item.get("old_ownership") != "DOWNSTREAM-OWNED"
        and item.get("new_ownership") != "DOWNSTREAM-OWNED"
    }
    comparison = candidate.observation.get("comparison_baseline", "")
    upstream = candidate.observation.get("upstream_sha", "")
    if not all(re.fullmatch(r"[0-9a-f]{40}", ref) for ref in (comparison, upstream)):
        raise Refusal("Scope extensions require immutable upstream comparison identities.")
    incoming &= set(git_text(runner, root, "diff", "--no-renames", "--name-only",
                             comparison, upstream, "--").splitlines())
    authorized = {}
    required_tests = set()
    declared_tests = handoff.get("test_filters")
    if not isinstance(declared_tests, list):
        raise Refusal("Scope extensions require an authenticated test plan.")
    for item in extensions:
        if not isinstance(item, dict) or set(item) != {"path", "kind", "justification", "tests"}:
            raise Refusal("Malformed scope extension.")
        name, kind, reason, tests = (item[key] for key in ("path", "kind", "justification", "tests"))
        if (not isinstance(name, str) or name not in paths or name in authorized
                or not isinstance(reason, str) or not 20 <= len(reason.strip()) <= 500
                or not reason.isprintable()
                or not isinstance(tests, list) or not tests
                or any(not isinstance(test, str) or test not in declared_tests for test in tests)):
            raise Refusal("Scope extension needs a unique changed path, justification and declared tests.")
        if kind == "upstream":
            if name not in incoming or hosted_upstream.ownership(name, policy) == "DOWNSTREAM-OWNED":
                raise Refusal("Scope extension is not an authenticated incoming path.")
        elif kind == "documentation":
            if name not in docs:
                raise Refusal("Scope extension is not approved resolution documentation.")
        else:
            raise Refusal("Unknown scope extension kind.")
        validate_filter_targets(root, tests, paths)
        required_tests.update(tests)
        authorized[name] = {"kind": kind, "justification": reason.strip(), "tests": tests}
    return authorized, sorted(required_tests)


def unresolved_semantic_paths(runner: Runner, root: Path, paths: list[str],
                   reconciliation_paths: list[str], reconciliation: str) -> list[str]:
    """Do not exempt subsequent semantic edits merely because reconciliation touched a path."""
    if not reconciliation_paths:
        return paths
    staged = set(git_text(runner, root, "diff", "--cached", "--no-renames",
                          "--name-only", reconciliation, "--").splitlines())
    unstaged = set(git_text(runner, root, "diff", "--no-renames", "--name-only", "--").splitlines())
    return sorted(set(paths) - (set(reconciliation_paths) - staged - unstaged))


def validate_filter_targets(root: Path, filters: list[str], reviewed_paths=()) -> None:
    try:
        for test_filter in filters:
            seerr_validation_policy.authenticated_test_filter(
                root, test_filter, reviewed_paths
            )
    except ValueError as error:
        raise Refusal(str(error)) from error


def resolution_filters(root: Path, runner: Runner, candidate: Candidate,
                       derived: list[str], reviewed_paths=()) -> tuple[list[str], str]:
    """Use exact semantic filters only when their candidate binding is authenticated."""
    path = root / RESOLUTION_HANDOFF
    if not path.is_file():
        if not derived:
            raise Refusal(
                "No authenticated semantic test handoff or deterministic focused Seerr test exists."
            )
        return derived, "No semantic filter handoff found; using deterministic derived filters."
    try:
        handoff = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise Refusal(f"Semantic filter handoff is malformed: {error}") from error
    if not isinstance(handoff, dict) or handoff.get("schema_version") != 1:
        raise Refusal("Semantic filter handoff must be a schema-version 1 JSON object.")
    expected = {
        "pr_number": int(candidate.pr["number"]),
        "episode_id": marker(candidate.pr.get("body", "")),
        "branch": candidate.pr["head"]["ref"],
        "head_sha": candidate.pr["head"]["sha"],
        "reviewed_source_sha": git_text(runner, root, "rev-parse", "HEAD"),
    }
    mismatched = [key for key, value in expected.items() if handoff.get(key) != value]
    if mismatched:
        raise Refusal("Semantic filter handoff binding mismatch: " + ", ".join(mismatched))
    filters = handoff.get("test_filters")
    if (not isinstance(filters, list) or not filters
            or any(not isinstance(value, str) or not value.strip() for value in filters)):
        raise Refusal("Semantic filter handoff test_filters must be a non-empty string array.")
    filters = list(dict.fromkeys(value.strip() for value in filters))
    missing = sorted(set(derived) - set(filters))
    if missing:
        raise Refusal(
            "Semantic filter handoff would weaken deterministic coverage; missing: "
            + ", ".join(missing)
        )
    validate_filter_targets(root, filters, reviewed_paths)
    return filters, f"Authenticated semantic filter handoff: {RESOLUTION_HANDOFF.as_posix()}"


def verify_local_descendant(runner: Runner, root: Path, candidate: Candidate) -> None:
    branch = candidate.pr["head"]["ref"]
    remote_sha = candidate.pr["head"]["sha"]
    current = runner.run(["git", "branch", "--show-current"], cwd=root).stdout.strip()
    if current != branch:
        raise Refusal(f"Expected candidate branch '{branch}', found '{current or 'detached HEAD'}'.")
    runner.run(["git", "fetch", "--no-tags", "origin",
                f"refs/heads/{branch}:refs/remotes/origin/{branch}"], cwd=root)
    fetched = runner.run(["git", "rev-parse", f"refs/remotes/origin/{branch}"], cwd=root).stdout.strip()
    if fetched != remote_sha:
        raise Refusal("Remote candidate head moved after evidence refresh; rerun without overwriting it.")
    ancestry = runner.run(["git", "merge-base", "--is-ancestor", remote_sha, "HEAD"], cwd=root, check=False)
    if ancestry.returncode:
        raise Refusal("Local candidate branch is not a normal descendant of the remote PR head.")


def prepare_command(root: Path, filters: list[str], first=None, second=None, tree=None, *,
                    remote_head=None, original_candidate=None, current_main=None,
                    reconciliation_commit=None, published_correction_pr=None) -> list[str]:
    def quote(value):
        return "'" + str(value).replace("'", "''") + "'"
    script = quote(root / "scripts" / "prepare-pr.ps1")
    filter_array = "@(" + ",".join(quote(value) for value in filters) + ")"
    command = f"& {script} -TestFilter {filter_array}"
    if published_correction_pr is not None:
        command += (f" -PublishedCorrectionPr {int(published_correction_pr)}"
                    f" -ExpectedRemoteDraftHead {quote(remote_head)}")
    if all((first, second, tree)):
        if all((remote_head, original_candidate, current_main, reconciliation_commit)):
            command += (
                f" -PreserveReconciledUpstreamMerge -ExpectedRemoteDraftHead {quote(remote_head)} "
                f"-ExpectedOriginalCandidate {quote(original_candidate)} "
                f"-ExpectedCurrentMain {quote(current_main)} "
                f"-ExpectedReconciliationCommit {quote(reconciliation_commit)}"
            )
        else:
            command += " -PreserveMergeCommit"
        command += (
            f" -ExpectedMergeFirstParent {quote(first)} "
            f"-ExpectedMergeSecondParent {quote(second)} -ExpectedMergeTree {quote(tree)}"
        )
    return ["powershell", "-NoProfile", "-Command", command]


def publication_phase_correction(root: Path, runner: Runner, candidate: Candidate,
                                 input_fn=input, repository=REPOSITORY) -> None:
    merge_head = git_text(runner, root, "rev-parse", "-q", "--verify", "MERGE_HEAD", check=False)
    if merge_head:
        if merge_head != candidate.current_main:
            raise Refusal("Active correction reconciliation targets a different protected baseline.")
        reconciled = reconciliation_commit(runner, root, candidate)
        print(f"Protected reconciliation {reconciled} authenticated; prepare the correction and rerun.")
        return
    head = git_text(runner, root, "rev-parse", "HEAD")
    if head == candidate.pr["head"]["sha"] and not is_ancestor(
            runner, root, repository, candidate.current_main, head):
        begin_main_reconciliation(runner, root, candidate)
        print("Protected reconciliation started; review it and rerun before preparing the correction.")
        return
    verify_local_descendant(runner, root, candidate)
    try:
        handoff = json.loads((root / RESOLUTION_HANDOFF).read_text(encoding="utf-8"))
        parents = handoff["correction"]["record"]["candidate_parents"]
        if not isinstance(parents, list) or len(parents) != 1:
            raise ValueError("Invalid correction parent.")
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise Refusal("A separate correction operator authorization is required.") from error
    committed = head != parents[0]
    reviewed = authenticate_correction(runner, root, candidate, committed=committed, repository=repository)
    print("\nPublished-candidate correction plan")
    print(f"PR: #{candidate.pr['number']} (same Draft)")
    print(f"Reviewed tree: {reviewed['tree']}")
    for path in reviewed["paths"]:
        print(f"- {path}")
    for test in reviewed["filters"]:
        print(f"  test: {test}")
    try:
        approved = input_fn("\nReady to PUSH? [y/N]: ").strip().lower()
    except (EOFError, KeyboardInterrupt):
        approved = ""
    if approved != "y":
        print("Publication cancelled; nothing was committed or pushed.")
        return
    refreshed = classify_dependencies(runner, root, open_candidates(runner, root, repository), repository)
    matches = [item for item in refreshed if int(item.pr["number"]) == int(candidate.pr["number"])]
    if len(matches) != 1 or matches[0].state != "Ready for published correction":
        raise Refusal("Published candidate no longer has authenticated dependency proof.")
    current = matches[0]
    if (current.pr["head"]["sha"] != candidate.pr["head"]["sha"]
            or current.current_main != candidate.current_main
            or current.published_proof != candidate.published_proof):
        raise Refusal("Published candidate or operator authorization changed after review.")
    refreshed_review = authenticate_correction(runner, root, current, committed=committed, repository=repository)
    if refreshed_review != reviewed:
        raise Refusal("Correction authorization, scope or tree changed after review.")
    if not committed:
        runner.run(["git", "diff", "--cached", "--check"], cwd=root)
        runner.run(["git", "commit", "-m", "fix: correct managed upstream candidate"], cwd=root)
    authenticate_correction(runner, root, current, committed=True, repository=repository)
    runner.run(prepare_command(root, reviewed["filters"],
                               published_correction_pr=int(current.pr["number"]),
                               remote_head=current.pr["head"]["sha"]), cwd=root)


def select_candidate(candidates: list[Candidate], requested: int | None, input_fn=input) -> Candidate | None:
    if not candidates:
        print("No open Upstream Sync attention candidates.")
        return None
    print(render_candidates(candidates))
    selectable = [candidate for candidate in candidates
                  if candidate.state in {"Ready for resolution", "Independent",
                                         "Ready for protected-branch reconciliation",
                                         "Ready for published correction"}]
    if requested is not None:
        matches = [candidate for candidate in candidates if int(candidate.pr["number"]) == requested]
        if len(matches) != 1:
            raise Refusal(f"Open managed Upstream Sync candidate PR #{requested} was not found.")
        chosen = matches[0]
    else:
        default_index = candidates.index(selectable[0]) + 1 if len(selectable) == 1 else None
        try:
            answer = input_fn("\nSelect candidate" + (f" [{default_index}]" if default_index else "") + ": ").strip()
        except (EOFError, KeyboardInterrupt):
            print("\nSelection cancelled; no branch was changed.")
            return None
        if not answer and default_index:
            chosen = selectable[0]
        elif answer.isdigit() and 1 <= int(answer) <= len(candidates):
            chosen = candidates[int(answer) - 1]
        else:
            print("Selection cancelled; no branch was changed.")
            return None
    if chosen.state.startswith("Waiting on"):
        raise Refusal(f"PR #{chosen.pr['number']} is {chosen.state}. Resolve its predecessor first.")
    if chosen.state in {"Superseded", "Dependency ambiguous"}:
        detail = f" {chosen.refusal}" if chosen.refusal else ""
        raise Refusal(
            f"PR #{chosen.pr['number']} is {chosen.state}; refusing to guess an integration order."
            f"{detail}"
        )
    return chosen


def publication_phase(root: Path, runner: Runner, candidate: Candidate, input_fn=input,
                      repository=REPOSITORY) -> None:
    repository = authenticate_downstream_repository(repository)
    if candidate.state.startswith("Waiting on") or candidate.state in {"Superseded", "Dependency ambiguous"}:
        raise Refusal(f"Candidate is {candidate.state}; semantic publication is not currently actionable.")
    if candidate.state == "Ready for published correction":
        return publication_phase_correction(root, runner, candidate, input_fn, repository)
    resolution_first_parent = candidate.pr["head"]["sha"]
    native_conflict = bool(candidate.observation.get("conflict_paths"))
    if candidate.current_main:
        merge_head = git_text(
            runner, root, "rev-parse", "-q", "--verify", "MERGE_HEAD", check=False
        )
        head = git_text(runner, root, "rev-parse", "HEAD")
        if merge_head == candidate.current_main:
            resolution_first_parent = reconciliation_commit(runner, root, candidate)
            if native_conflict:
                begin_native_resolution(runner, root, candidate, resolution_first_parent)
                output = root / ".logs" / "upstream-resolution" / f"pr-{candidate.pr['number']}" / "codex-prompt.md"
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_text(
                    prompt(
                        int(candidate.pr["number"]), candidate.pr, candidate.observation,
                        candidate.ci, "Protected branch reconciled; upstream resolution active",
                    ),
                    encoding="utf-8", newline="\n",
                )
                print("Protected-branch reconciliation authenticated. Upstream semantic resolution is now active.")
                print(f"Review `{output.relative_to(root).as_posix()}`, resolve upstream semantics, then rerun.")
                return
        if merge_head == candidate.observation.get("upstream_sha"):
            parents = git_text(runner, root, "show", "-s", "--format=%P", head).split()
            if parents != [candidate.pr["head"]["sha"], candidate.current_main]:
                raise Refusal("Active upstream resolution is not based on exact reconciliation B=[C,M].")
            resolution_first_parent = head
        elif merge_head:
            raise Refusal("Active merge does not match protected-branch or recorded-upstream identity.")
        elif head == candidate.pr["head"]["sha"]:
            reconciled = begin_main_reconciliation(runner, root, candidate)
            if not reconciled:
                print("Protected-branch reconciliation started. Review it before upstream resolution.")
                return
            resolution_first_parent = reconciled
            if native_conflict:
                begin_native_resolution(runner, root, candidate, resolution_first_parent)
                print("Current protected branch is already contained. Upstream semantic resolution is now active.")
                return
        else:
            parents = git_text(runner, root, "show", "-s", "--format=%P", head).split()
            if parents != [candidate.pr["head"]["sha"], candidate.current_main]:
                raise Refusal("Local reconciliation commit does not have exact parents [C,M].")
            resolution_first_parent = head
            if native_conflict:
                begin_native_resolution(runner, root, candidate, resolution_first_parent)
                print("Authenticated reconciliation found. Upstream semantic resolution is now active.")
                return
    verify_local_descendant(runner, root, candidate)
    if native_conflict:
        assert_native_merge_identity(runner, root, candidate, resolution_first_parent)
    paths = resolution_paths(runner, root, candidate.pr["head"]["sha"])
    attention = sorted(set(candidate.observation.get("review_paths") or []) |
                       set(candidate.observation.get("conflict_paths") or []))
    reconciliation_paths = validate_reconciliation_scope(
        runner, root, candidate, resolution_first_parent
    )
    upstream_paths = unresolved_semantic_paths(runner, root, paths, reconciliation_paths, resolution_first_parent)
    extensions, extension_tests = resolution_extensions(
        root, runner, candidate, upstream_paths, resolution_first_parent
    )
    if extensions and not native_conflict:
        raise Refusal("Scope extensions require an active native upstream merge.")
    extension_tree = git_text(runner, root, "write-tree") if extensions else None
    validate_resolution_scope(root, upstream_paths, attention, set(extensions))
    derived_filters = derive_filters(root, paths, attention)
    validate_filter_targets(root, derived_filters, paths)
    filters, filter_source = resolution_filters(
        root, runner, candidate, derived_filters, paths
    )
    if not set(extension_tests) <= set(filters):
        raise Refusal("Scope extension tests are missing from the final test plan.")
    print("\nPublication plan")
    print(f"PR: #{candidate.pr['number']} (same Draft)")
    print("Changes:")
    for path in paths:
        print(f"- {path}")
    if extensions:
        print("Explicit scope extensions (review exact staged tree and justification):")
        for path, entry in extensions.items():
            print(f"- {path} [{entry['kind']}]: {entry['justification']}")
            print(f"  Tests: {', '.join(entry['tests'])}")
        print(f"  Reviewed tree: {git_text(runner, root, 'write-tree')}")
    print("Validation:\n  Focused tests:")
    for test_filter in filters:
        print(f"  - {test_filter}")
    print(f"  Source: {filter_source}")
    try:
        approved = input_fn("\nReady to PUSH? [y/N]: ").strip().lower()
    except (EOFError, KeyboardInterrupt):
        approved = ""
    if approved != "y":
        print("Publication cancelled; nothing was committed or pushed.")
        return

    refreshed = classify_dependencies(
        runner, root, open_candidates(runner, root, repository), repository
    )
    matches = [item for item in refreshed if int(item.pr["number"]) == int(candidate.pr["number"])]
    if len(matches) != 1 or marker(matches[0].pr.get("body", "")) != marker(candidate.pr.get("body", "")):
        raise Refusal("Candidate PR/episode changed immediately before publication.")
    current = matches[0]
    if current.state.startswith("Waiting on") or current.state in {"Superseded", "Dependency ambiguous"}:
        raise Refusal(f"Candidate is now {current.state}; prepare-pr was not invoked.")
    if current.pr["head"]["sha"] != candidate.pr["head"]["sha"]:
        raise Refusal("Remote candidate head changed immediately before publication.")
    if candidate.current_main:
        keys = (
            "episode_id", "downstream_sha", "upstream_sha", "ownership_policy_version",
            "existing_pr_number", "existing_pr_branch", "existing_pr_head_sha",
            "outcome", "blocking_pr_number", "blocking_pr_branch", "blocking_pr_head_sha",
            "blocking_upstream_sha", "blocking_downstream_sha",
            "candidate_sha", "candidate_tree", "comparison_baseline",
            "classification_range_count", "review_paths", "conflict_paths",
        )
        if (current.current_main != candidate.current_main
                or any(current.current_observation.get(key) != candidate.current_observation.get(key)
                       for key in keys)):
            raise Refusal("Fresh protected-branch reuse evidence changed after review began.")
    verify_local_descendant(runner, root, current)
    current_paths = resolution_paths(runner, root, current.pr["head"]["sha"])
    current_reconciliation_paths = validate_reconciliation_scope(
        runner, root, current, resolution_first_parent
    )
    current_upstream_paths = unresolved_semantic_paths(
        runner, root, current_paths, current_reconciliation_paths, resolution_first_parent
    )
    current_extensions, current_extension_tests = resolution_extensions(
        root, runner, current, current_upstream_paths, resolution_first_parent
    )
    validate_resolution_scope(root, current_upstream_paths, attention, set(current_extensions))
    current_derived_filters = derive_filters(root, current_paths, attention)
    validate_filter_targets(root, current_derived_filters, current_paths)
    current_filters, _ = resolution_filters(
        root, runner, current, current_derived_filters, current_paths
    )
    if (current_paths != paths or current_filters != filters or current_extensions != extensions
            or current_extension_tests != extension_tests):
        raise Refusal("Resolution scope or focused-test plan changed after approval; rerun and review it.")
    if native_conflict:
        authenticate_upstream_history(runner, root, current.observation["upstream_sha"])
        _, tree = commit_native_resolution(
            runner, root, current, current_paths, resolution_first_parent
        )
        if extension_tree and tree != extension_tree:
            raise Refusal("Resolved commit tree changed after scope-extension approval.")
        first = resolution_first_parent
        second = current.observation["upstream_sha"]
        command = prepare_command(
            root, filters, first, second, tree,
            remote_head=current.pr["head"]["sha"] if current.current_main else None,
            original_candidate=current.observation.get("candidate_sha") if current.current_main else None,
            current_main=current.current_main,
            reconciliation_commit=first if current.current_main else None,
        )
    elif current.current_main:
        _, tree = commit_clean_reconciled_resolution(
            runner, root, current, current_paths, resolution_first_parent
        )
        command = prepare_command(
            root, filters, resolution_first_parent, current.observation["upstream_sha"], tree,
            remote_head=current.pr["head"]["sha"],
            original_candidate=current.observation.get("candidate_sha"),
            current_main=current.current_main,
            reconciliation_commit=resolution_first_parent,
        )
    else:
        command = prepare_command(root, filters)
    runner.run(command, cwd=root)


def prompt(number: int, pr: dict, observation: dict, ci: dict,
           dependency="Ready for resolution") -> str:
    commits = observation.get("incoming_commits") or []
    paths = sorted(set(observation.get("review_paths") or []) | set(observation.get("conflict_paths") or []))
    commit_lines = []
    for commit in commits:
        sha = str(commit.get("sha") or "")
        subject = " ".join(str(commit.get("subject") or "Untitled upstream commit").split())
        url = commit.get("url")
        commit_lines.append(f"- {sha[:7]} - {subject}" + (f"\n  {url}" if url else ""))
    if not commit_lines:
        commit_lines = ["- Exact incoming commit details were unavailable; inspect the linked Actions run and Git history."]
    path_lines = [f"- {path}" for path in paths] or ["- No attention paths were recovered; inspect the linked run before editing."]
    ci_lines = [f"{ci['status']}" + (f" - {ci['name']}" if ci.get("name") else "")]
    if ci.get("url"):
        ci_lines.append(ci["url"])
    workspace = ("The resolver has authenticated its deterministic blocked workspace and started a real "
                 "merge of the exact recorded upstream tip. Resolve the active merge semantically; its "
                 "first parent will remain the exact remote Draft candidate, which is itself bound to the "
                 "recorded Seerr downstream baseline." if observation.get("conflict_paths") else
                 "This textually clean REVIEW candidate already has native upstream ancestry. Inspect and "
                 "adjust its semantics only where review proves that necessary.")
    return f"""# Resolve Upstream Sync PR #{number}

Resolve the currently checked-out Upstream Sync candidate for PR #{number}.

This branch was created by hosted Upstream Synchronization. {workspace}

Do not interpret the absence of Git conflict markers as proof that the semantic
integration is complete.

Candidate state: {'Draft - attention required' if pr.get('draft') else 'Normal PR - verify attention disposition'}
Dependency state: {dependency}
Episode ID: {marker(pr.get('body', ''))}
Upstream SHA: {observation.get('upstream_sha', 'unavailable')}
Downstream baseline SHA: {observation.get('downstream_sha', 'unavailable')}

## Incoming upstream changes

{chr(10).join(commit_lines)}

## Attention paths

{chr(10).join(path_lines)}

Cleanly integrated paths: {int(observation.get('clean_path_count') or 0)}

## Current CI

{chr(10).join(ci_lines)}

For every attention path:

1. Reconstruct the exact upstream intent from the recorded evidence and Git history.
2. Inspect current Seerr downstream behavior.
3. Preserve both where compatible.
4. Never blindly choose ours or theirs.
5. Preserve already-integrated clean upstream changes.
6. Preserve existing downstream behavior outside the authenticated attention scope.
7. Preserve Seerr behavior already integrated cleanly where compatible.
8. Add or update focused Seerr tests where behavior changes.

Start with compile/runtime blockers exposed by CI, then resolve the remaining
attention paths semantically. Inspect the linked run when bounded failure evidence
is unavailable. Run focused validation as you work.

Write `{RESOLUTION_HANDOFF.as_posix()}` as schema-version 1 JSON containing the
current PR number, episode ID, branch, live Draft head, reviewed source head, and
exact meaningful Seerr test paths:

```json
{{
  "schema_version": 1,
  "pr_number": {number},
  "episode_id": "{marker(pr.get('body', ''))}",
  "branch": "{pr.get('head', {}).get('ref', '')}",
  "head_sha": "{pr.get('head', {}).get('sha', '')}",
  "reviewed_source_sha": "<exact local HEAD shown by git rev-parse HEAD>",
  "test_filters": ["server/path/Behavior.test.ts"]
}}
```

Derive filters from behavior actually changed or preserved and prefer the
narrowest meaningful existing or newly added tests. The resolver authenticates
the binding and source-controlled targets, and refuses a handoff that omits its
deterministic coverage floor, before passing the exact filters to prepare-pr. If
no suitable focused Seerr test exists, add the required test before publication.

If an authorized semantic decision must extend the deterministic scope, follow
the tree-bound `scope_extensions` procedure in docs/UPSTREAM_SYNC.md. A handoff
is a review record, not publication approval.

Do not push, commit the active merge, mark the PR Ready, rewrite candidate history,
or force-update the branch. Resolve and stage the reviewed merge paths; the resolver
owns the authenticated merge commit only after explicit publication approval.

Report the semantic decisions made, tests changed, and validation needed before
this Draft can become Ready.
"""


def selected_output(number: int, root: Path, candidate: Candidate, runner: Runner) -> tuple[str, Path]:
    pr, observation = candidate.pr, candidate.observation
    run_url = observation.get("run_url")
    ci = candidate.ci
    checkout(runner, root, pr["head"]["ref"], pr["head"]["sha"])
    if candidate.state == "Ready for published correction":
        reconciliation = "No protected reconciliation is required."
        if not is_ancestor(runner, root, REPOSITORY, candidate.current_main, pr["head"]["sha"]):
            begin_main_reconciliation(runner, root, candidate)
            reconciliation = "Protected reconciliation started; review it and rerun."
        output = root / ".logs" / "upstream-resolution" / f"pr-{number}" / "codex-prompt.md"
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(
            "Authenticated published candidate. Prepare and stage the exact correction, "
            "obtain separate operator authorization, then rerun the resolver.\n",
            encoding="utf-8", newline="\n",
        )
        return (f"Authenticated published candidate checked out. {reconciliation}\n"
                f"Read `{output.relative_to(root).as_posix()}` before preparing the correction."), output
    draft_extension_paths = validate_draft_extension_scope(runner, root, candidate)
    if candidate.state == "Ready for protected-branch reconciliation":
        reconciled = begin_main_reconciliation(runner, root, candidate)
        if not reconciled:
            content = reconciliation_prompt(candidate, runner, root, draft_extension_paths)
            output = root / ".logs" / "upstream-resolution" / f"pr-{number}" / "codex-prompt.md"
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(content, encoding="utf-8", newline="\n")
            return ("\n".join([
                "Upstream resolution", "", f"PR:          #{number}",
                "Dependency:  Ready for protected-branch reconciliation", "",
                "Protected-branch reconciliation is active.",
                f"Read `{output.relative_to(root).as_posix()}` and review it exactly.",
                "Upstream semantic resolution has not begun.",
            ]), output)
    if observation.get("conflict_paths"):
        begin_native_resolution(runner, root, candidate, reconciled if candidate.current_main else None)
    content = prompt(number, pr, observation, ci, candidate.state)
    output = root / ".logs" / "upstream-resolution" / f"pr-{number}" / "codex-prompt.md"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(content, encoding="utf-8", newline="\n")
    paths = sorted(set(observation.get("review_paths") or []) | set(observation.get("conflict_paths") or []))
    clean = int(observation.get("clean_path_count") or 0)
    summary = [
        "Upstream resolution", "",
        f"PR:          #{number}",
        f"State:       {'Draft - attention required' if pr.get('draft') else 'Normal - verify attention disposition'}",
        f"Dependency:  {candidate.state}", "",
        "Branch:", pr["head"]["ref"], "",
        f"{len(paths)} requiring attention",
        *[f"- {path}" for path in paths], "",
        f"{clean} additional file{'s' if clean != 1 else ''} integrate cleanly.", "",
        f"CI: {ci['status']}",
    ]
    if ci.get("name"):
        summary.append(f"Check: {ci['name']}")
    if ci.get("url"):
        summary.append(f"Run: {ci['url']}")
    elif run_url:
        summary.append(f"Latest sync: {run_url}")
    relative_output = output.relative_to(root).as_posix()
    summary += ["", "Checked out candidate branch successfully.", "",
                f"Read `{relative_output}` and carry out the instructions exactly.", "",
                "Ready for semantic resolution."]
    return "\n".join(summary), output


def execute(number: int, root: Path, runner: Runner) -> tuple[str, Path]:
    assert_preflight(runner, root)
    repository = authenticated_origin(runner, root)
    pr = json_output(runner, ["gh", "api", f"repos/{repository}/pulls/{number}"], root)
    episode = validate_pr(pr, number, repository)
    observation, _ = load_observation(runner, root, pr, episode, repository)
    candidate = Candidate(
        pr, observation, checks(runner, root, number, repository), state="Ready for resolution"
    )
    return selected_output(number, root, candidate, runner)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pr", type=int)
    parser.add_argument("--verify-published-correction", type=int)
    parser.add_argument("--verified-test-filter", action="append", default=[])
    args = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    try:
        runner = Runner()
        branch, dirty = assert_preflight(
            runner, root, allow_dirty=True, allow_resolution_merge=True
        )
        repository = authenticated_origin(runner, root)
        candidates = classify_dependencies(
            runner, root, open_candidates(runner, root, repository), repository
        )
        if args.verify_published_correction is not None:
            if args.pr is not None or dirty:
                raise Refusal("Correction publication verification requires a clean committed tree.")
            matches = [item for item in candidates
                       if int(item.pr["number"]) == args.verify_published_correction]
            if len(matches) != 1 or matches[0].state != "Ready for published correction":
                raise Refusal("Published correction dependency authentication failed before push.")
            candidate = matches[0]
            if candidate.pr["head"]["ref"] != branch or not candidate.pr.get("draft"):
                raise Refusal("Published correction PR branch or Draft state changed.")
            verified = authenticate_correction(runner, root, candidate, committed=True, repository=repository)
            if (not args.verified_test_filter
                    or set(args.verified_test_filter) != set(verified["filters"])):
                raise Refusal("Publication validation filters do not match the authorized deterministic test plan.")
            print("Published correction authorization reauthenticated immediately before publication.")
            return 0
        current = [candidate for candidate in candidates if candidate.pr["head"]["ref"] == branch]
        if current:
            if args.pr is not None and int(current[0].pr["number"]) != args.pr:
                raise Refusal(f"Current candidate branch belongs to PR #{current[0].pr['number']}, not PR #{args.pr}.")
            publication_phase(root, runner, current[0], repository=repository)
            return 0
        if dirty:
            raise Refusal("Working tree is not clean. Preserve local work separately before selecting another candidate.")
        chosen = select_candidate(candidates, args.pr)
        if chosen is None:
            return 0
        summary, _ = selected_output(int(chosen.pr["number"]), root, chosen, runner)
        print(summary)
        return 0
    except Refusal as error:
        print(f"resolve-upstream: REFUSED\n{error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
