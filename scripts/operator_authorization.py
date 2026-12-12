"""Read and validate operator-authored managed-candidate authorization records.

This module provides no permission to publish: callers must independently
authenticate repository, episode, Git ancestry, scope and test floor, and must
revalidate the resulting snapshot at the publication boundary.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
from pathlib import Path


MARKER = "SEERR-MANAGED-CANDIDATE-AUTHORIZATION-V1"
SHA = re.compile(r"[0-9a-f]{40}\Z")
EPISODE = re.compile(r"[0-9a-f]{64}\Z")
AUTHORIZE_FIELDS = {
    "action", "repository_id", "repository_full_name", "pr_number", "episode_id",
    "protected_ref", "protected_head", "managed_branch", "observed_pr_head",
    "upstream_target", "candidate_kind", "candidate_commit", "candidate_tree",
    "candidate_parents", "prior_authorization_comment_id", "semantic_extensions",
    "required_tests",
}
REVOKE_FIELDS = {"action", "repository_id", "pr_number", "episode_id", "target_comment_id"}


class AuthorizationError(ValueError):
    """The operator record cannot be authenticated."""


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise AuthorizationError("Duplicate authorization JSON field.")
        result[key] = value
    return result


def _positive(value):
    return type(value) is int and value > 0


def _strings(value):
    return (isinstance(value, list) and all(isinstance(item, str) and item.strip() == item
            and bool(item) for item in value) and len(set(value)) == len(value))


def parse_record(body):
    if not isinstance(body, str) or not body.startswith(MARKER + "\n"):
        raise AuthorizationError("Not a version 1 operator authorization.")
    try:
        record = json.loads(body[len(MARKER) + 1:], object_pairs_hook=_unique_object,
                            parse_constant=lambda _: (_ for _ in ()).throw(
                                AuthorizationError("Invalid JSON constant.")))
    except (ValueError, TypeError) as error:
        raise AuthorizationError("Invalid authorization JSON.") from error
    if not isinstance(record, dict):
        raise AuthorizationError("Authorization record must be an object.")
    action = record.get("action")
    if action not in {"authorize", "revoke"} or set(record) != (
            AUTHORIZE_FIELDS if action == "authorize" else REVOKE_FIELDS):
        raise AuthorizationError("Invalid authorization record fields.")
    if (not _positive(record["repository_id"]) or not _positive(record["pr_number"])
            or not isinstance(record["episode_id"], str)
            or not EPISODE.fullmatch(record["episode_id"])):
        raise AuthorizationError("Invalid repository, PR or episode identity.")
    if action == "revoke":
        if not _positive(record["target_comment_id"]):
            raise AuthorizationError("Invalid revocation target.")
        return record
    for field in ("protected_head", "observed_pr_head", "upstream_target", "candidate_tree"):
        if not isinstance(record[field], str) or not SHA.fullmatch(record[field]):
            raise AuthorizationError(f"Invalid {field}.")
    if (not isinstance(record["repository_full_name"], str)
            or not re.fullmatch(r"[^/\s]+/[^/\s]+", record["repository_full_name"])
            or record["protected_ref"] != "refs/heads/downstream-main"
            or not isinstance(record["managed_branch"], str)
            or not record["managed_branch"].startswith("chore/sync-upstream-")):
        raise AuthorizationError("Invalid repository or branch identity.")
    kind, commit, parents = (record[key] for key in
                             ("candidate_kind", "candidate_commit", "candidate_parents"))
    if (kind not in {"native_merge", "published_merge", "correction"}
            or (commit is not None and (not isinstance(commit, str) or not SHA.fullmatch(commit)))
            or (kind == "published_merge" and commit is None)
            or not isinstance(parents, list)
            or len(parents) != (1 if kind == "correction" else 2)
            or any(not isinstance(parent, str) or not SHA.fullmatch(parent) for parent in parents)):
        raise AuthorizationError("Invalid candidate commit, kind or ordered parents.")
    prior = record["prior_authorization_comment_id"]
    if ((kind == "correction" and not _positive(prior))
            or (kind != "correction" and prior is not None)):
        raise AuthorizationError("Invalid prior authorization binding.")
    tests = record["required_tests"]
    if not _strings(tests) or not tests:
        raise AuthorizationError("An explicit nonempty test plan is required.")
    extensions = record["semantic_extensions"]
    if not isinstance(extensions, list):
        raise AuthorizationError("Invalid semantic extensions.")
    paths = set()
    for item in extensions:
        if not isinstance(item, dict) or set(item) != {"path", "kind", "justification", "required_tests"}:
            raise AuthorizationError("Invalid semantic extension fields.")
        path, reason, filters = item["path"], item["justification"], item["required_tests"]
        if (not isinstance(path, str) or not path or path in paths or path.startswith("/")
                or "\\" in path or any(part in {"", ".", ".."} for part in path.split("/"))
                or item["kind"] not in {"upstream", "documentation"}
                or not isinstance(reason, str) or not 20 <= len(reason.strip()) <= 500
                or not reason.isprintable() or not _strings(filters) or not filters
                or not set(filters) <= set(tests)):
            raise AuthorizationError("Invalid semantic extension or test plan.")
        paths.add(path)
    return record


def verify_record(comment, expected, repository, authority):
    """Validate API-supplied identity and bind *all* fields to independent evidence.

    ``authority`` checks a numeric user ID and current login through GitHub.
    The expected record must be assembled from authenticated Git/API state,
    not by copying fields out of the selected comment.
    """
    if not isinstance(comment, dict) or not _positive(comment.get("id")):
        raise AuthorizationError("Missing GitHub comment identity.")
    user = comment.get("user")
    if (not isinstance(user, dict) or user.get("type") != "User"
            or not _positive(user.get("id")) or not isinstance(user.get("login"), str)
            or not user["login"] or comment.get("performed_via_github_app") is not None):
        raise AuthorizationError("Authorization author is not an eligible user account.")
    created, updated = comment.get("created_at"), comment.get("updated_at")
    if not isinstance(created, str) or not created or created != updated:
        raise AuthorizationError("Authorization comment is edited or lacks timestamps.")
    if not authority(user["id"], user["login"], repository):
        raise AuthorizationError("Authorization author lacks verified current authority.")
    record = parse_record(comment.get("body"))
    if record != expected:
        raise AuthorizationError("Operator authorization does not match independently reviewed candidate.")
    return {"comment_id": comment["id"], "author_id": user["id"],
            "created_at": created, "updated_at": updated,
            "body_sha256": hashlib.sha256(comment["body"].encode("utf-8")).hexdigest(),
            "record": record}


def authenticate(runner, root, repository, pr_number, comment_id, expected):
    """Fetch GitHub state and authenticate one exact comment and its controls.

    ``runner`` returns the same Result as the resolver. GitHub API errors,
    incomplete pagination and malformed metadata always refuse. The caller is
    responsible for independently computing ``expected`` from the authenticated
    candidate, not from the record it is trying to authenticate.
    """
    def api(path, *, paginate=False):
        args = ["gh", "api"]
        if paginate:
            args += ["--paginate", "--slurp"]
        args += [path]
        result = runner.run(args, cwd=root, check=False)
        if result.returncode:
            raise AuthorizationError("GitHub identity or authorization lookup failed.")
        try:
            return json.loads(result.stdout, object_pairs_hook=_unique_object)
        except (ValueError, TypeError) as error:
            raise AuthorizationError("Invalid GitHub API response.") from error

    if not _positive(comment_id) or not _positive(pr_number):
        raise AuthorizationError("Invalid PR or authorization comment ID.")
    repo = api(f"repos/{repository}")
    if (not isinstance(repo, dict) or repo.get("full_name") != repository
            or not _positive(repo.get("id")) or not isinstance(repo.get("owner"), dict)):
        raise AuthorizationError("GitHub repository identity is unavailable.")
    owner = repo["owner"]
    if not _positive(owner.get("id")) or owner.get("type") not in {"User", "Organization"}:
        raise AuthorizationError("GitHub repository owner identity is unavailable.")
    if (expected.get("repository_id") != repo["id"]
            or expected.get("repository_full_name") != repository
            or expected.get("pr_number") != pr_number):
        raise AuthorizationError("Repository or PR does not match the candidate.")

    def authority(user_id, login, _repository):
        # A numeric ID from the comment is bound to the current user lookup;
        # repository ownership is verified directly, without collaborator API.
        user = api(f"users/{login}")
        if (not isinstance(user, dict) or user.get("id") != user_id
                or user.get("login") != login or user.get("type") != "User"):
            raise AuthorizationError("Comment author identity could not be verified.")
        if owner["type"] == "User" and owner["id"] == user_id:
            return True
        permission = api(f"repos/{repository}/collaborators/{login}/permission")
        if (not isinstance(permission, dict) or not isinstance(permission.get("user"), dict)
                or permission["user"].get("id") != user_id):
            raise AuthorizationError("Effective repository authority is unavailable.")
        return permission.get("role_name") in {"admin", "maintain"}

    def unedited(comment):
        # REST timestamps have second precision. A same-second edit could have
        # equal created_at and updated_at; require the explicit GraphQL signal.
        node_id = comment.get("node_id")
        if not isinstance(node_id, str) or not node_id:
            raise AuthorizationError("Comment GraphQL identity is unavailable.")
        query = ("query($id:ID!){node(id:$id){... on IssueComment{"
                 "id body lastEditedAt}}}")
        result = runner.run(["gh", "api", "graphql", "-f", f"query={query}",
                             "-f", f"id={node_id}"], cwd=root, check=False)
        if result.returncode:
            raise AuthorizationError("Comment edit history could not be verified.")
        try:
            data = json.loads(result.stdout, object_pairs_hook=_unique_object)
            node = data["data"]["node"]
            if (data.get("errors") or not isinstance(node, dict)
                    or node.get("id") != node_id or node.get("body") != comment.get("body")
                    or "lastEditedAt" not in node or node["lastEditedAt"] is not None):
                raise AuthorizationError("Authorization comment is edited or changed.")
        except (ValueError, KeyError, TypeError) as error:
            raise AuthorizationError("Invalid comment edit-history response.") from error

    selected = api(f"repos/{repository}/issues/comments/{comment_id}")
    if not isinstance(selected, dict) or selected.get("id") != comment_id:
        raise AuthorizationError("Selected GitHub comment identity differs.")
    issue_url = f"https://api.github.com/repos/{repository}/issues/{pr_number}"
    if selected.get("issue_url") != issue_url:
        raise AuthorizationError("Selected comment does not belong to the managed PR.")
    unedited(selected)
    snapshot = verify_record(selected, expected, repository, authority)
    pages = api(f"repos/{repository}/issues/{pr_number}/comments?per_page=100", paginate=True)
    if not isinstance(pages, list) or not all(isinstance(page, list) for page in pages):
        raise AuthorizationError("Incomplete PR comment listing.")
    comments = [item for page in pages for item in page]
    if (not all(isinstance(item, dict) and _positive(item.get("id")) for item in comments)
            or len({item["id"] for item in comments}) != len(comments)):
        raise AuthorizationError("Malformed or duplicated PR comment listing.")
    matches = [item for item in comments if item["id"] == comment_id]
    keys = ("id", "node_id", "body", "user", "created_at", "updated_at", "issue_url",
            "performed_via_github_app")
    if len(matches) != 1 or any(matches[0].get(key) != selected.get(key) for key in keys):
        raise AuthorizationError("Selected comment changed or was deleted during authentication.")
    # A local, fail-closed observation journal prevents a previously observed
    # revocation from silently disappearing. It is not proof of authorization
    # and cannot reveal records deleted before any observation or lost state.
    location = runner.run(["git", "rev-parse", "--git-path", "seerr-operator-controls.json"],
                          cwd=root, check=False)
    if location.returncode or not location.stdout.strip():
        raise AuthorizationError("Operator-control observation journal is unavailable.")
    journal_path = Path(location.stdout.strip())
    if not journal_path.is_absolute():
        journal_path = root / journal_path
    lock_path = journal_path.with_name(journal_path.name + ".lock")
    lock_fd = None
    try:
        journal_path.parent.mkdir(parents=True, exist_ok=True)
        lock_fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        journal = json.loads(journal_path.read_text(encoding="utf-8"), object_pairs_hook=_unique_object) \
            if journal_path.exists() else {}
        if not isinstance(journal, dict):
            raise AuthorizationError("Operator-control observation journal is malformed.")
        key = f"{repo['id']}:{pr_number}"
        prior = journal.get(key, {})
        if not isinstance(prior, dict):
            raise AuthorizationError("Operator-control observation journal is malformed.")
        current = {str(item["id"]): hashlib.sha256(item["body"].encode("utf-8")).hexdigest()
                   for item in comments if isinstance(item.get("body"), str)
                   and item["body"].startswith(MARKER)}
        for observed_id, digest in prior.items():
            if (not isinstance(observed_id, str) or not observed_id.isdecimal() or not isinstance(digest, str)
                    or (int(observed_id) > comment_id and current.get(observed_id) != digest)):
                raise AuthorizationError("Previously observed authorization control was deleted or changed.")
        journal[key] = dict(prior, **current)
        journal_path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=journal_path.parent,
                                         prefix=".seerr-controls-", delete=False) as temporary:
            temporary_name = temporary.name
            json.dump(journal, temporary, sort_keys=True)
        try:
            os.replace(temporary_name, journal_path)
        finally:
            if os.path.exists(temporary_name):
                os.unlink(temporary_name)
    except (OSError, ValueError, TypeError) as error:
        raise AuthorizationError("Cannot authenticate operator-control observation journal.") from error
    finally:
        if lock_fd is not None:
            os.close(lock_fd)
            lock_path.unlink(missing_ok=True)
    for item in comments:
        if item["id"] <= comment_id:
            continue
        body = item.get("body")
        if not isinstance(body, str) or not body.startswith(MARKER):
            continue
        # Any later control marker must be structurally valid and authenticated;
        # otherwise it must not be used to silently revive an old approval.
        control = parse_record(body)
        unedited(item)
        verify_record(item, control, repository, authority)
        if item.get("issue_url") != issue_url:
            raise AuthorizationError("Later control does not belong to this PR.")
        if (control["repository_id"] != repo["id"] or control["pr_number"] != pr_number
                or control["episode_id"] != expected["episode_id"]):
            raise AuthorizationError("Later authorization control identity differs.")
        if (control["action"] == "revoke" and control["target_comment_id"] == comment_id):
            raise AuthorizationError("Operator authorization was revoked.")
        if (control["action"] == "authorize"
                and control["candidate_kind"] == expected["candidate_kind"]
                and control["observed_pr_head"] == expected["observed_pr_head"]):
            raise AuthorizationError("Operator authorization was superseded.")
    return snapshot
