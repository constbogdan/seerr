# Repository and upstream synchronization policy

This document is the operating contract for observing, classifying, publishing,
and resolving upstream Seerr changes. It uses a strict authority model without
granting new automation authority.

## Repository topology

- maintained fork: `constbogdan/seerr`;
- protected product branch: `downstream-main`;
- official upstream: `seerr-team/seerr`;
- official upstream branch: `develop`.

`downstream-main` receives changes through reviewed pull requests. Upstream
contribution branches remain based directly on `upstream/develop`; downstream
product work and sync candidates target `downstream-main`.

No repository alias, redirect, owner-only match, fork, casing variant, or
operator-supplied arbitrary target is trusted.

## Hosted Observe and Publish authority

Hosted synchronization is split into two jobs with separate authority.

The checked-in schedule is `0 6,15,21 * * *` (UTC), with manual dispatch also
available. GitHub scheduling is not a punctuality guarantee. On November 5, 2026,
the workflow was externally active; future operators must recheck its live state.

### Observe

Observe has read-only repository and pull-request access. In a disposable,
isolated Git repository it:

1. authenticates the exact downstream repository and protected ref;
2. fetches exact `origin/downstream-main` and `upstream/develop` tips;
3. proves upstream ancestry has not been rewritten relative to retained
   observations;
4. classifies the complete incoming range;
5. constructs and authenticates the deterministic candidate without pushing;
6. inspects existing managed branches and PR decisions; and
7. emits a complete, versioned observation artifact and bounded job summary.

Observe cannot push, create or update a PR, mint a publication credential, or
publish an image.

### Publish

Publish begins with read-only authority. It consumes Observe's exact handoff,
then independently repeats observation and refuses if repository, upstream,
downstream, branch, candidate, existing PR, or blocking PR state drifted.

A repository-scoped GitHub App token may be minted only for outcomes that need
candidate branch or PR publication. It is limited to the authenticated
`constbogdan/seerr` repository and the minimum Contents and pull-request write
permissions. Waiting, no-delta, excluded, malformed, ambiguous, and failure
states cannot acquire publication authority.

Publish owns the final operator-facing result. It never merges a PR, marks a
Draft Ready, enables auto-merge for a managed attention Draft, bypasses branch
protection, publishes an image, or mutates unrelated GitHub state.

## Classification and candidate construction

Every path in the complete upstream range has one effective ownership class:

- `FOLLOW`: include the upstream change in native merge construction;
- `REVIEW`: require semantic review before accepting the result;
- `DOWNSTREAM-OWNED`: preserve the downstream bytes or approved absence.

The checked-in ownership policy is the machine contract. Unknown automation and
workflow paths default to `REVIEW`. A normally followed path that has also been
changed downstream does **not** automatically change ownership class: Git
conflicts add attention paths independently of the policy label. A clean
`FOLLOW` merge is not proof of semantic compatibility with downstream behavior.
Rename boundaries and path additions/deletions are classified as complete Git
changes rather than as filename-only guesses.

Seerr-sensitive downstream policy includes the downstream-owned maintenance,
validation, image-publication, and workflow-inventory surface. Inherited
upstream workflows remain source-identical under the established Strategy C
model; an upstream workflow change is therefore review-sensitive and also
requires external enable/disable-state review.

Textually clean candidates are native two-parent Git merges with exact parents:

```text
[current downstream-main, recorded upstream/develop]
```

If Git reports textual conflicts, automation publishes only a deterministic
single-parent review workspace based on the downstream commit. It records the
exact upstream/downstream/baseline/policy/conflict identity but does not claim
upstream ancestry. Only the resolver may complete the reviewed native merge.

## Managed PR outcomes

- A clean `FOLLOW` candidate may be a normal managed PR, subject to required CI
  and human repository policy. Hosted sync itself does not merge it.
- `REVIEW` or textual conflict creates or reuses a human-controlled Draft.
- The same deterministic SHA pair is reused rather than duplicated.
- A newer observation with the same semantic episode reuses the same proven
  Draft and preserves human descendant commits.
- A distinct unresolved episode waits on exactly one authenticated older
  managed open PR.

`waiting_on_existing_pr` is successful expected waiting only when the blocker's
PR number, repository, base, managed branch, exact live head, candidate history,
and episode identity are authenticated. Observe retains the complete newer
observation. Publish reauthenticates the blocker, mints no App token, and performs
no branch or PR mutation.

Multiple candidates, malformed evidence, a foreign PR, head drift, missing
ancestry, rewrite uncertainty, unexpected merge failure, or GitHub/API
infrastructure failure remains red.

### Observed attention example: PR #55

On November 5, 2026, [PR #55](https://github.com/constbogdan/seerr/pull/55) was an
open Draft with no auto-merge request. The observation bound downstream
`c25e3eb82be9b8710ac1d38e52e83c09cfb5cf9b`, comparison anchor
`b185621e8e48743bb38adaa0d15b334626b7b100`, and upstream
`886adac27597b45cd901099cd02a0b46d9d3cb7f`. Its three incoming commits concern
advanced request permissions (#3674), Helm zero replicas (#3629), and Slack
links (#3679).

All ten changed paths were policy `FOLLOW`, but `server/routes/request.ts`
conflicted. Candidate `60dc90528868c1ab08fe669122105e9066e4be34` has only the
downstream parent: it is a review workspace, not an accepted upstream merge.
The [Observe/Publish run](https://github.com/constbogdan/seerr/actions/runs/41979903606)
and live Draft are evidence of the attention workflow, not proof that these
changes are integrated in v1.0.42. Reauthenticate the Draft before resolution;
this example does not authorize resolving or publishing it.

## Publication and recovery

Candidate branches use deterministic identities derived from the exact upstream
and downstream SHA pair. Publication is fast-forward-only. Existing different
work is preserved and refused; force push is never offered.

The lifecycle is safely rerunnable:

- repeated observation of the same state produces the same candidate identity;
- an existing matching branch or PR is authenticated and reused;
- if a run pushed the deterministic branch but failed before PR creation, a
  later run authenticates that exact branch and completes PR creation;
- partial or interrupted publication never authorizes overwriting divergent
  remote state; and
- closed PR decisions are not silently reopened or duplicated.

## Local/manual synchronization

`scripts/sync-upstream.ps1` is a distinct local review helper. It coexists with
the hosted managed-Draft lifecycle; it does not invoke the resolver or replace
hosted synchronization.

Run it only from the repository root with a clean working tree on local
`downstream-main`. The helper fetches `origin/downstream-main` and
`upstream/develop`, refuses a locally divergent protected branch, and advances a
behind local `downstream-main` only through `git merge --ff-only`.

It then creates the date-named local review branch
`chore/sync-upstream-YYYY-MM-DD`. A conflicting local branch or
`origin/<branch>` identity is refused rather than overwritten. On that local
branch the helper performs the native merge of `upstream/develop`. Textual
conflicts remain in the working tree with the affected paths and semantic-review
guidance so the operator can deliberately resolve them.

The helper stops at a local, reviewable workspace. It cannot push, create or
update a PR, delegate to `resolve-upstream.ps1`, acquire publication authority,
or mutate GitHub state.

An operator may separately approve a bounded manual native integration, as for
PRs #51, #52 and #54. Record the exact current downstream base, approved upstream
target/range, ordered native parents, semantic decisions, reviewed tree and
validation. Do not invent managed episode provenance or squash/cherry-pick the
range to simulate ancestry. Manual review-only publication needs an explicit
exception: ordinary prepare-pr enables auto-merge, while managed-Draft
preservation does not bootstrap an arbitrary manual branch. See
[publication limitations](PREPARE_PR.md#review-only-manual-publication).

## Semantic resolution

`scripts/resolve-upstream.ps1` is the only supported local entry point for an
attention Draft. It authenticates the live PR, complete retained observation,
episode, branch, exact head, candidate ancestry, upstream/downstream SHA pair,
classification range, attention paths, and current CI state before preparing a
resolution workspace.

Human changes already present on the Draft are preserved only when the live head
is a proven descendant of the original candidate and its extension remains
inside the authenticated review scope.

If `downstream-main` moved, the resolver requires a later successful hosted
outcome that explicitly binds the exact existing Draft to current main. A
distinct newer episode may supply `waiting_on_existing_pr` evidence only after
the resolver authenticates the original blocked Draft, its exact live head,
recorded blocker identities, native ancestry and current upstream history. That
newer observation proves the blocker; it never replaces the original episode's
source-change evidence or expands its upstream target. Missing, stale, changed
or ambiguous evidence is refused. It then
reviews reconciliation separately:

```text
B = [live Draft head, current downstream-main]
R = [B, recorded upstream]
```

If current main is already contained by the Draft, the redundant reconciliation
commit is not invented. In every case, final upstream ancestry, parent order,
tree, Draft identity, and fast-forward relationship are reauthenticated before
publication.

The resolver never guesses conflict semantics. It prepares a bounded handoff,
requires meaningful focused tests for behavior changed or preserved, and invokes
prepare-pr only after explicit publication approval. See
[upstream resolution decisions](UPSTREAM_RESOLUTION_DECISIONS.md).

The generated `.logs/upstream-resolution/pr-<number>/codex-prompt.md` and
`.upstream-sync/resolution-handoff.json` are ephemeral, ignored review artifacts;
the handoff remains authenticated to the selected Draft, episode, head and test
scope. Other untracked files remain subject to scope validation. Neither artifact
belongs in the committed resolution tree, and ignoring them does not authorize a
force-add or relax review, ancestry or publication checks.

When a native upstream merge requires a separately approved semantic extension
beyond the deterministic attention/test scope, the same handoff may include
`scope_extensions`. Every entry declares `path`, `kind`, a substantive
`justification`, and nonempty `tests` also present in `test_filters`. An
`upstream` path must be in both the authenticated classified incoming range and
the exact upstream Git diff, and must not be downstream-owned. A `documentation`
path must be designated as resolution documentation in the protected ownership
policy. Other files are rejected; this is not general permission to edit an
unrelated downstream path or a substitute for human semantic review.

For an extension, all candidate changes must be staged, with no ordinary
untracked files. In addition to the normal handoff identity and test fields,
record `first_parent_sha`, `upstream_sha`, `protected_sha`, and the exact
`reviewed_tree_sha` from `git write-tree`. The resolver checks those identities,
the protected policy and tree before showing each justification and test at the
default-no publication prompt, then rechecks them before publication. A changed
tree requires a new review. The handoff asserts what was reviewed; it does not
itself convey operator approval. Existing parent, ancestry, deterministic test
floor, prepare-pr, hosted validation and independent merge gates still apply.
Resolution changes made after protected-branch reconciliation are assessed as
semantic changes even if the same path appeared in the reconciliation.

For example, add these fields to the existing schema-version 1 handoff (use
the exact authenticated identities and repository test paths for the episode):

```json
{
  "first_parent_sha": "<exact native merge HEAD>",
  "upstream_sha": "<recorded upstream target>",
  "protected_sha": "<authenticated current downstream-main>",
  "reviewed_tree_sha": "<exact staged tree>",
  "scope_extensions": [
    {
      "path": "server/path/IncomingChange.ts",
      "kind": "upstream",
      "justification": "Explain why the incoming change needs this adaptation",
      "tests": ["server/path/IncomingChange.test.ts"]
    }
  ]
}
```

## Validation and image boundary

Every sync PR targets `downstream-main` and receives authoritative
`Downstream validation` as described in [validation architecture](VALIDATION.md).
Passing CI does not replace semantic review or Draft readiness authority.

Upstream synchronization never publishes a Docker image. The downstream image
workflow may run only after reviewed state lands on protected
`downstream-main`; its repository/ref guards and digest reporting remain a
separate delivery authority.

## Required external configuration

Before hosted mutation is enabled, operators must verify:

- the GitHub App is installed only for the intended repository;
- its permissions are limited to repository metadata plus Contents and pull
  requests needed for publication;
- App client ID and private key are stored in the expected variable/secret;
- Actions default token permissions remain read-only;
- `downstream-main` protection requires `Downstream validation`;
- unsafe inherited workflows remain disabled externally; and
- the workflow inventory matches the reviewed checked-in list.

External configuration is not inferred from source. Drift is an operator-visible
failure, not a reason to weaken source authentication.

The publication App is not granted Workflows write. Before publishing changes
to inherited workflow files, verify that the actual publishing credential can
write those files and recheck unsafe-workflow disablement. A workflow-sensitive
push can fail even when Contents/PR publication is otherwise authorized. Stop
for an approved operator-credential/manual procedure when necessary; do not
silently expand App permissions, enable inherited workflows or change Actions
defaults. A scheduled workflow-file update is not automatically publishable just
because its ownership class is `FOLLOW`.

## Failure policy

Expected authenticated human-review waiting is green. Authentication,
integrity, ambiguity, ancestry, publication, or infrastructure failure is red.
Diagnostics must remain bounded and sanitized: no token, credential-bearing URL,
control sequence, or unbounded command output may enter retained evidence.

No failure path permits force push, direct merge, silent conflict choice, Draft
readiness mutation, image publication, or replacement of human-reviewed work.
# Published managed-candidate corrections

When a managed Draft already contains its native upstream merge, do not restart
the upstream episode or rewrite its ancestry. The resolver can authenticate the
exact published merge using the versioned operator-authorization comment and
the previously authenticated hosted evidence, and can prepare an independently
authorized correction. See [the authorization record and threat model](PUBLISHED_CANDIDATE_PROOF_PROPOSAL.md).

Store the explicitly selected comment IDs and exact records in the ignored
`.upstream-sync/resolution-handoff.json`: add `published` and `correction`
objects, each containing `comment_id` and `record`. For each previously
published correction, add a `prior_corrections` array entry containing
`comment_id`, `record`, and its exact `commit`. These local entries are not
authority: the resolver rereads GitHub, validates the immutable ancestry and
rechecks the records and current permissions. Do not have automation create
the comments. Review and stage the exact correction tree before authorization.

If the protected branch advanced, the resolver first starts its ordinary
native protected-branch reconciliation. Review that merge and rerun the
resolver before preparing the single-parent correction. The published merge
record names its historical protected baseline; the correction record names
the currently authenticated protected baseline and its actual parent. The
resolver reauthenticates the authorization before handoff and prepare-PR
repeats it immediately before push. Existing CI, branch protection, focused
test floor, native ancestry and default-no-publication gates remain unchanged.
