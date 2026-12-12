# Managed-candidate operator authorization: proposal for review

Status: local implementation candidate, not published or authorized for use. This supersedes the
proposed independent formal PR review. A structured PR comment would be an
authenticated **operator authorization**, not a GitHub approving review. It
does not satisfy or override branch protection, required reviews, required CI,
the deterministic test floor, or the existing default-no publication gate.
The operator may be the PR author. No PR #78 record has been created.

## Scope and trust boundary

Extend the supported managed resolver lifecycle, not only PR #78: native initial
resolution, protected-branch reconciliation, an already-published managed
merge, and separately prepared post-publication corrections. Existing hosted
episode/PR authentication, branch ownership, upstream range, native ancestry,
scope policy and final exact-tree checks remain mandatory. A comment supplies
an operator's explicit authorization of a specific candidate and extension
plan; it cannot substitute for missing hosted evidence or turn a foreign commit
into a managed candidate. An existing published native merge needs a narrowly
specified proof path recognizing its authenticated original episode and ordered
ancestry; merely relaxing the live-head comparison is insufficient.

Use the existing GitHub REST API and existing credentials; no new service,
signing system, GitHub App permissions, or automated comment author is needed.
The operator creates the comment manually using an authorized human GitHub
account. Resolver execution reads but never creates or edits authorization or
revocation comments.

## Version 1 record

An authorization is **one entire issue comment on the managed PR** consisting
of the exact marker line `SEERR-MANAGED-CANDIDATE-AUTHORIZATION-V1`, followed
by exactly one JSON object. No Markdown fences, duplicate JSON keys, trailing
content, unknown fields, null fields (except the explicitly nullable fields
below), duplicate paths or duplicate tests are accepted. Strings and paths are
case-sensitive. Git object IDs are full lowercase 40-hex IDs; the episode ID
is the full lowercase 64-hex digest used by the existing resolver. The example
is a schema illustration, not an actual authorization:

```text
SEERR-MANAGED-CANDIDATE-AUTHORIZATION-V1
{
  "action": "authorize",
  "repository_id": 123456,
  "repository_full_name": "owner/repository",
  "pr_number": 78,
  "episode_id": "<64 lowercase hex characters>",
  "protected_ref": "refs/heads/downstream-main",
  "protected_head": "<40 lowercase hex characters>",
  "managed_branch": "<exact branch name>",
  "observed_pr_head": "<40 lowercase hex characters>",
  "upstream_target": "<40 lowercase hex characters>",
  "candidate_kind": "published_merge",
  "candidate_commit": "<40 lowercase hex characters>",
  "candidate_tree": "<40 lowercase hex characters>",
  "candidate_parents": ["<40 lowercase hex characters>", "<40 lowercase hex characters>"],
  "prior_authorization_comment_id": null,
  "semantic_extensions": [
    {"path": "path/from/repository/root", "kind": "upstream",
     "justification": "Specific semantic reason", "required_tests": ["exact-existing-test-filter"]}
  ],
  "required_tests": ["exact-existing-test-filter"]
}
```

`candidate_kind` is exactly `native_merge`, `published_merge`, or
`correction`. A published merge or existing native merge has its actual commit,
tree and ordered parents checked against Git objects. For a not-yet-committed
native merge or correction, `candidate_commit` is null, `candidate_tree` is
the exact reviewed staged tree, and `candidate_parents` is the exact ordered
parent list expected for the resulting commit. A correction has exactly one
parent: the published managed head or an authenticated reconciliation with
current protected main. It references the comment ID of the
still-valid authorization for that published candidate. A native merge has
the existing resolver's required two ordered parents. A correction cannot
rewrite the published merge; its new commit must be verified to have the
authorized tree and parent before any push. The precise comment may authorize
an already-existing correction commit instead, but then the commit and its
parent must match exactly. A new candidate tree, commit, scope, plan, parent,
protected head, episode or managed head requires a new authorization for the
new correction. Previously published historical records remain bound to their
own protected baseline and must still authenticate.
An initial record's `observed_pr_head` is the authenticated pre-publication
head; after the authorized fast-forward, validate that historical binding and
the exact resulting candidate commit against the live head rather than
incorrectly requiring the old head to remain live. A correction record binds
the then-current published head separately. Each correction in a sequence
requires its own authorization linked to its immediate predecessor; validate
the whole immutable ancestry and available authorization chain, not an
unbounded permission to modify a previously authorized tree.

Extensions must enumerate every actual extra path admitted under the existing
policy, with its exact `upstream` or `documentation` kind,
nonblank specific justification and nonempty applicable test filters. Tests
and extensions must match the validated handoff, current Git diff and computed
resolver policy exactly; extra declarations do not grant unrelated files.
The union of declared and independently derived tests must run: neither an
empty extension list nor a hand-written test list lowers the normal floor.
The record binds the complete tree, not just listed paths; ordinary permitted
changes remain subject to normal ownership and review rules.

The repo numeric ID is checked against GitHub and the authenticated Git remote;
the name must match the live repo identity and endpoint, not merely a string
inside the comment. The protected head, branch, PR head, episode and upstream
target must match live GitHub and retained authenticated hosted evidence, and
the object/tree/ordered-parent identities must match the local Git graph and
pull ref. Fail closed if any evidence is unavailable or ambiguous. Renames,
branch advancement or changed permissions require explicit reauthentication
and, where a bound value changes, a new record.

## Identity, precedence, revocation and reauthentication

Read the comment using GitHub's PR issue-comments API. Trust only GitHub's
server-returned numeric user ID and `type: User`, not a login, author
association, JSON field or display name supplied in the body. Resolve the
current login and recheck that its returned numeric ID is unchanged. Check the
current live repository permission for that user and accept only a verified
repository owner, admin or maintain role. In particular, do not interpret
legacy `permission: write` as maintain: GitHub maps maintain to write there;
use `role_name` or verified effective permission booleans. Unknown/custom
roles, inaccessible permission responses and ambiguous identities fail closed.
Reject bot accounts and app-origin comments (`performed_via_github_app` when
exposed); reject any record from the synchronization bot. No self-review
restriction applies to a human PR author.

Choose a record by explicit numeric comment ID supplied to the resolver, not
by searching for the first plausible authorization. Fetch it individually and
also paginate all comments on that exact PR, without `since`, to detect later
control records. Verify `issue_url`, ID, repository and PR association; reject
an edited authorization (`updated_at != created_at` or GraphQL `lastEditedAt`
is non-null) even if text looks valid. GraphQL edit state is required because
REST timestamps alone may have insufficient precision.
Store and recheck the comment ID, author ID, GitHub timestamps and SHA-256 of
the raw UTF-8 body, as well as all bound identities, in the local handoff.
The handoff is a cache, not an independent authorization. Exact timestamp and
hash checks also reject edits observed after initial authentication. A
git-private observation journal remembers control comment IDs and body hashes;
its exclusive lock fails closed on concurrent use. If a previously observed
later control disappears or changes, an older selected authorization is
rejected. A newer operator authorization may supersede that old selection.

An authorized human can post a separate unedited control comment using the
same marker followed by the strict object `{"action":"revoke",
"repository_id":123456,"pr_number":78,"episode_id":"<64 lowercase hex characters>",
"target_comment_id":123}`. The target must belong to this same PR and
episode. An eligible later authorization with the same `candidate_kind` and
`observed_pr_head` supersedes earlier authorization(s) for that candidate
slot. A correction authorization occupies a distinct slot from its published
merge and does not supersede its required ancestor. A later eligible revocation of the
selected ID revokes it. Process controls in GitHub creation order with comment
ID as deterministic tie-breaker, verify each control author's current
authority, and fail closed on ambiguous or malformed later control records.
An edited selected authorization or control is invalid, not silently repaired;
create a new comment instead. A deleted selected comment is invalid (404 or
missing from the full listing). Reauthentication of a correction also checks
its prior-authorization chain, and a revoked, missing, edited, superseded or
unauthorized ancestor invalidates it.

Immediately before handing off and again immediately before publication,
repeat GitHub reads, full pagination, effective permission, PR/base/head,
hosted episode proof, local cleanliness, tree, parents, scope and test plan.
Refuse on API/rate-limit/permission failures or any drift. This narrows but
cannot eliminate a time-of-check/time-of-use race: GitHub provides no atomic
transaction tying a mutable comment and permission state to a Git push. Existing
fast-forward, protected branch, exact-head and publication approval safeguards
remain mandatory. Do not claim a comment is a signature or formal approval.

### Important limitations requiring operator acceptance

GitHub's ordinary comment API does not provide an immutable complete audit
log. Once a later revocation or superseding comment is deleted, a fresh client
cannot prove it ever existed. A local handoff can detect deletion of IDs it
previously observed, but cannot prove absence of previously deleted records.
Do not silently resurrect an authorization known locally to be revoked; require
a new authorization. Across lost state, require a fresh operator authorization
and explicit comment ID, but recognize that this is an operational convention,
not an append-only revocation guarantee. No external append-only store or new
signing infrastructure is proposed. If durable deletion-proof revocation is a
hard requirement, this design cannot meet it using only these APIs.

Similarly, GitHub user-authored comments may be produced via a user's own token;
the API cannot generally prove a human manually pressed Submit. A `User` type
check and app-origin/bot exclusion prevent ordinary GitHub App or bot account
self-authorization, not automation using an eligible human's credentials.
Separate credential custody and a policy prohibiting automated use of operator
credentials are required. If a cryptographic guarantee of human intent or
automation exclusion is mandatory, stop rather than overstate this mechanism.

## API feasibility and permissions

GitHub documents [listing and reading issue/PR comments](https://docs.github.com/en/rest/issues/comments)
with comment IDs, body, author identity and timestamps; fine-grained read
access needs Issues read **or** Pull requests read. The documented
[repository permission endpoint](https://docs.github.com/en/rest/collaborators/collaborators#get-repository-permissions-for-a-user)
uses Metadata read for fine-grained tokens, subject to endpoint access and
repository policy. Verify the actual credential can retrieve the current
effective permission; a 403/404 or incomplete role data is a blocker, not
permission to assume authority. GitHub documents the legacy maintain-to-write
mapping, so the legacy `permission` field alone is insufficient. Existing
Seerr App policy grants Pull requests read/write and Metadata read, but its
actual access to the required role information and comment-origin metadata has
not been runtime-verified here. On 2026-12-11, the existing resolver `gh`
operator credential read the repository identity, owner identity, owner
effective `admin` role and PR #78 comments successfully. The operator
credential already used by the resolver may be needed; do not broaden App permissions. Private repositories,
organization roles and custom roles require particular care. All access
remains read-only during authentication.

## Adversarial regression plan

Exercise the actual resolver and publication-handoff flows with disposable Git
graphs and mocked paginated GitHub API responses, not just a JSON parser:

1. Valid initial native resolution, protected-base reconciliation, previously
   published merge and later correction; owner/admin/maintain and human PR
   author accepted, independently authenticated episode and ancestry retained.
2. Wrong repository ID/name, PR, branch, base, head, episode, upstream range,
   tree, commit or ordered parents; changed head or base between checks;
   foreign or subsequent upstream episode; unrelated path; stale prior record.
3. Missing, malformed, duplicate-key, unknown-field or duplicate-path/test
   records; unauthorized semantic path, missing justification or missing test;
   attempted reduction of the derived floor; correction with rewritten history.
4. Bot/app comment, fake login/body identity, changed user ID, write-only or
   revoked maintainer, unsupported custom role, permission/API failure; a
   legitimate human author of the PR remains eligible.
5. Edited or deleted selected record, changed raw body, later revocation,
   supersession, malformed later control, revocation of an ancestor, complete
   pagination, deleted already-observed control and stale local handoff.
   Explicitly document that a never-observed deleted control cannot be detected.
6. Exact proof and test-floor rechecks before handoff and publication, changed
   authority or record after test execution, API timeout, final commit mismatch,
   concurrent ref movement, and no push after any refusal. Mock a user-token
   automated comment to demonstrate the human-intent limitation, not claim
   it is distinguishable by the API.

The maintained application candidate is frozen. Exact operator-record creation
and publication remain separate operator decisions.
