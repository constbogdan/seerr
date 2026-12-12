import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import operator_authorization as auth


class OperatorAuthorizationTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.repo = "owner/repo"
        self.record = {
            "action": "authorize", "repository_id": 1, "repository_full_name": self.repo,
            "pr_number": 2, "episode_id": "a" * 64,
            "protected_ref": "refs/heads/downstream-main", "protected_head": "b" * 40,
            "managed_branch": "chore/sync-upstream-" + "c" * 40 + "-" + "d" * 40,
            "observed_pr_head": "e" * 40, "upstream_target": "c" * 40,
            "candidate_kind": "published_merge", "candidate_commit": "f" * 40,
            "candidate_tree": "0" * 40, "candidate_parents": ["1" * 40, "c" * 40],
            "prior_authorization_comment_id": None,
            "semantic_extensions": [{"path": "server/a.ts", "kind": "upstream",
                                     "justification": "Preserve downstream data safely",
                                     "required_tests": ["server/a.test.ts"]}],
            "required_tests": ["server/a.test.ts"],
        }
        self.comment = {"id": 100, "node_id": "node100", "user": {"id": 10, "login": "owner", "type": "User"},
                        "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z",
                        "issue_url": "https://api.github.com/repos/owner/repo/issues/2",
                        "body": auth.MARKER + "\n" + json.dumps(self.record)}
        self.replies = {
            "repos/owner/repo": {"id": 1, "full_name": self.repo,
                                 "owner": {"id": 10, "type": "User"}},
            "users/owner": {"id": 10, "login": "owner", "type": "User"},
            "repos/owner/repo/issues/comments/100": self.comment,
            "repos/owner/repo/issues/2/comments?per_page=100": [[self.comment]],
        }
        self.graphql_edited = set()

    def run_auth(self):
        replies = self.replies
        graphql_edited = self.graphql_edited

        class Runner:
            def run(self, args, *, cwd, check):
                if args[:4] == ["git", "rev-parse", "--git-path", "seerr-operator-controls.json"]:
                    return SimpleNamespace(returncode=0, stdout=str(cwd / "controls.json"))
                if args[2] == "graphql":
                    node_id = args[-1].split("=", 1)[1]
                    for page in replies["repos/owner/repo/issues/2/comments?per_page=100"]:
                        if isinstance(page, list):
                            for item in page:
                                if item.get("node_id") == node_id:
                                    return SimpleNamespace(returncode=0, stdout=json.dumps({
                                        "data": {"node": {"id": node_id, "body": item["body"],
                                                         "lastEditedAt": (
                                                             "2026-01-01T00:00:00Z"
                                                             if node_id in graphql_edited else None
                                                         )}}}))
                    return SimpleNamespace(returncode=1, stdout="")
                path = args[-1]
                return SimpleNamespace(returncode=0 if path in replies else 1,
                                       stdout=json.dumps(replies.get(path)))

        return auth.authenticate(Runner(), self.root, self.repo, 2, 100, self.record)

    def test_owner_and_author_can_authorize(self):
        self.assertEqual(self.run_auth()["author_id"], 10)

    def test_mismatched_record_and_edited_record_fail_closed(self):
        self.record["candidate_tree"] = "4" * 40
        with self.assertRaises(auth.AuthorizationError):
            self.run_auth()
        self.record["candidate_tree"] = "0" * 40
        self.comment["updated_at"] = "2026-01-02T00:00:00Z"
        with self.assertRaises(auth.AuthorizationError):
            self.run_auth()

    def test_graphql_detects_same_second_edit(self):
        self.graphql_edited.add("node100")
        with self.assertRaises(auth.AuthorizationError):
            self.run_auth()

    def test_bot_and_identifiable_app_fail_closed(self):
        for field, value in (("type", "Bot"),):
            self.comment["user"][field] = value
            with self.assertRaises(auth.AuthorizationError):
                self.run_auth()
            self.comment["user"][field] = "User"
        self.comment["performed_via_github_app"] = {"id": 5}
        with self.assertRaises(auth.AuthorizationError):
            self.run_auth()

    def test_revocation_and_deleted_comment_fail_closed(self):
        revoke = {"action": "revoke", "repository_id": 1, "pr_number": 2,
                  "episode_id": "a" * 64, "target_comment_id": 100}
        later = dict(self.comment, id=101, node_id="node101", body=auth.MARKER + "\n" + json.dumps(revoke))
        self.replies["repos/owner/repo/issues/2/comments?per_page=100"] = [[self.comment, later]]
        with self.assertRaises(auth.AuthorizationError):
            self.run_auth()
        self.replies["repos/owner/repo/issues/2/comments?per_page=100"] = [[self.comment]]
        with self.assertRaises(auth.AuthorizationError):
            self.run_auth()
        self.replies["repos/owner/repo/issues/2/comments?per_page=100"] = [[]]
        with self.assertRaises(auth.AuthorizationError):
            self.run_auth()

    def test_duplicate_json_keys_and_missing_test_fail_closed(self):
        with self.assertRaises(auth.AuthorizationError):
            auth.parse_record(auth.MARKER + '\n{"action":"revoke","action":"authorize"}')
        self.record["required_tests"] = []
        with self.assertRaises(auth.AuthorizationError):
            auth.parse_record(auth.MARKER + "\n" + json.dumps(self.record))

    def test_non_owner_requires_verified_maintain_or_admin_role(self):
        self.comment["user"] = {"id": 11, "login": "other", "type": "User"}
        self.replies["users/other"] = {"id": 11, "login": "other", "type": "User"}
        permission_path = "repos/owner/repo/collaborators/other/permission"
        with self.assertRaises(auth.AuthorizationError):
            self.run_auth()
        self.replies[permission_path] = {"user": {"id": 11}, "permission": "write", "role_name": "write"}
        with self.assertRaises(auth.AuthorizationError):
            self.run_auth()
        self.replies[permission_path]["role_name"] = "maintain"
        self.assertEqual(self.run_auth()["author_id"], 11)
        self.replies[permission_path]["user"]["id"] = 12
        with self.assertRaises(auth.AuthorizationError):
            self.run_auth()

    def test_superseding_record_and_pagination_are_checked(self):
        later = dict(self.comment, id=101, node_id="node101")
        self.replies["repos/owner/repo/issues/2/comments?per_page=100"] = [[self.comment], [later]]
        with self.assertRaises(auth.AuthorizationError):
            self.run_auth()
        self.replies["repos/owner/repo/issues/2/comments?per_page=100"] = [self.comment]
        with self.assertRaises(auth.AuthorizationError):
            self.run_auth()

    def test_extension_and_prior_authorization_are_strict(self):
        self.record["semantic_extensions"][0]["required_tests"] = ["server/other.test.ts"]
        with self.assertRaises(auth.AuthorizationError):
            auth.parse_record(auth.MARKER + "\n" + json.dumps(self.record))
        self.record["semantic_extensions"][0]["required_tests"] = ["server/a.test.ts"]
        self.record["candidate_kind"] = "correction"
        self.record["candidate_parents"] = ["f" * 40]
        with self.assertRaises(auth.AuthorizationError):
            auth.parse_record(auth.MARKER + "\n" + json.dumps(self.record))
        self.record["prior_authorization_comment_id"] = 100
        self.assertEqual(auth.parse_record(auth.MARKER + "\n" + json.dumps(self.record)), self.record)

    def test_candidate_field_drift_is_never_authorized(self):
        for field in ("repository_id", "repository_full_name", "pr_number", "episode_id", "protected_head",
                      "managed_branch", "observed_pr_head", "upstream_target", "candidate_commit",
                      "candidate_tree", "candidate_parents", "semantic_extensions", "required_tests"):
            old = self.record[field]
            self.record[field] = None
            with self.subTest(field=field), self.assertRaises(auth.AuthorizationError):
                self.run_auth()
            self.record[field] = old

    def test_graphql_api_failure_and_missing_identity_refuse(self):
        del self.comment["node_id"]
        with self.assertRaises(auth.AuthorizationError):
            self.run_auth()
        self.comment["node_id"] = "node100"
        del self.replies["users/owner"]
        with self.assertRaises(auth.AuthorizationError):
            self.run_auth()


if __name__ == "__main__":
    unittest.main()
