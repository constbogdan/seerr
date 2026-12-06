# Seerr downstream handoff

## Current checkpoint

The product baseline is the published v1.0.42 release after PRs #51–#54, not an
unpublished R13 candidate. See the [package reference](SEERR_DOWNSTREAM_PACKAGE.md)
for source/digest and deployment evidence boundaries, and the
[decision ledger](UPSTREAM_RESOLUTION_DECISIONS.md) for native ancestry and the
approved #3578/#3579 lifecycle overrides. SQLite/single-process remains the
claimed deployment topology.

- Repository: `constbogdan/seerr`; upstream remains `seerr-team/seerr:develop`.
- The intended production path is immutable GHCR digest → Dockhand → one Seerr
  container on the UGREEN NAS with persistent `/app/config`.
- The first deployment upgrades the existing production SQLite database and
  preserves users, requests, settings, and Watchlist data while adding the
  Foundation schema through migrations.
- The approved October 4 `wholphin-history-v1` artifact is the default one-time
  historical input. Jellystat is not a continuing synchronization source.
- Removal Scan and Processing are disabled by default. Actual deployment settings
  require operator evidence; first-time commissioning keeps all four removal
  controls off. Do not infer a live setting from the source default.
- PostgreSQL runtime/concurrency acceptance and multi-replica support remain
  outside the claimed deployment topology.
- Startup synchronization is controlled by the strict process-start
  `SEERR_SYNCHRONIZATION_MODE` contract. Contained mode blocks automatic and
  manual synchronization; commissioning mode enforces Library, Jellyfin
  Activity, Watchlist, then optional Fresh ordering. See the
  [first-production deployment runbook](FIRST_PRODUCTION_DEPLOYMENT.md).
- Normal operation uses `normal` mode, with standard jobs, startup recovery and
  catch-ups; containment is not the permanent runtime model.

## Decisions that must survive

- Strategy C is the permanent workflow architecture: upstream workflow sources
  remain identical, unsafe workflows are disabled externally, and only downstream
  validation and image publication form the delivery surface. `upstream-sync.yml`
  is separately policy-protected as downstream-owned.
- `downstream-main` is the product branch. Clean upstream contributions remain
  based directly on `upstream/develop`.
- Do not mix Fresh, queue contribution work, or direct refresh into workflow
  bootstrap changes.
- Do not publish images until validation, branch protection, default-branch state,
  and workflow disable state are authenticated.

See [maintenance](SEERR_DOWNSTREAM_MAINTENANCE.md) for the operating model and
the [roadmap](SEERR_DOWNSTREAM_ROADMAP.md) for sequencing.

## Active workstreams

### Queue sync

[Upstream PR #3535](https://github.com/seerr-team/seerr/pull/3535) is open and
non-Draft as observed on November 5, 2026; its head had advanced to
`a7731f65e25e551bf91998881e97931ca3138c36`. Reauthenticate before continuing this
contribution. Keep this an upstream
contribution; do not merge it into the downstream product merely to establish the
maintenance branch.

### Fresh

An uncommitted isolated candidate adds native persisted Animation (TMDB 16) and
Documentary (99) categories on Fresh title anchors. It uses the existing verified
details response, nullable flags, additive migration `1790000000051`, native
pre-pagination SQL and an explicit bounded offline maintenance command. See
[Fresh discovery](FRESH.md#persisted-animation-and-documentary-categories).
This note does not establish merge, deployment or historical backfill completion.

Fresh is merged into `downstream-main` and maintained in this repository. The
earlier isolated prototype checkout has been retired. Fresh V2 replaces the
matching administration system with one automatic sync and three runtime
entities. It rebuilds from all currently available approved autobrr history;
legacy Fresh tables remain untouched for rollback, not imported into V2.
There are no manual matching, override, dismissal or diagnostic queues.
See [Fresh discovery](FRESH.md) for source clocks, bounded continuation/recovery,
the additive SQLite/PostgreSQL schema and database/settings rollback requirements.

### Watchlist

The downstream Watchlist remains explicit viewing intent and is enriched with
the same user's current Jellyfin completion. Completion is owned by a reusable
per-user typed-media current-state projection, so removing and re-adding
Watchlist intent does not erase known state. The explicit
`includeInUserMetrics` flag is independent of authentication or permissions;
people-oriented selectors exclude opted-out accounts without username
inference. It is managed individually or through the existing Bulk Edit flow,
whose single checkbox directly sets the boolean for every selected account.
Bulk Edit deliberately has no third unchanged state. Ordinary cards show only the
positive Watched signal while retaining not-watched and unknown as distinct
operational states. Exact typed identity remains mandatory: same-title Jellyfin
items with a different TMDB identity must remain unknown.
The durable identity, privacy, Movie/TV semantics, failure behavior,
reconciliation jobs, and Activity boundary are documented in
[Watchlist intent and Jellyfin completion](WATCHLIST.md). Requests, playback,
availability, and completion never create or remove membership. Cross-user
enriched views require administrator authority or the purpose-built
`WATCHLIST_VIEW` permission; `MANAGE_REQUESTS` alone is insufficient.

Phase 4 Watchlist media-summary publication is authorized from the isolated
`feat/watchlist-media-summary-phase4` worktree. Only the existing
`includeArtwork=true` page enrichment projects optional overview, TMDb votes
and validated genre fallback from its existing details request. Stored genre
metadata is not written, and owner/paging/deadline/cache/three-worker limits
are unchanged. Mosaic Phase 4 physical-TV presentation and interaction passed
25/25 operator checks (Discover Movies and Shows 8/8, Watchlist V2 header 8/8,
interaction regression 9/9). Enhanced Seerr integration remains untested until
the published backend is deployed; publication does not authorize NAS deployment
or Mosaic publication.

### Subtitle issue reporting

The existing Jellyfin Web endpoint and Injector retain their separate Jellyfin
Bearer authentication and transport contract; see
[Subtitle issue reporting](SUBTITLE_REPORTING.md). The native Seerr client
extension uses the ordinary authenticated `POST /api/v1/issue` route with an
explicit `idempotentSubtitle: true` opt-in. It shares the existing transactional
open-issue duplicate prevention and issue notification lifecycle without a new
entity, migration or endpoint. The existing public-settings response advertises
`nativeSubtitleIssueIdempotency: true`; older servers omit this capability.
The exact native contract and known reopened-issue limitation are in
[Native subtitle issue submission](NATIVE_SUBTITLE_ISSUES.md).

The Mosaic native-client candidate remains separate and unpublished pending
physical-TV acceptance. No live subtitle issue submission or NAS deployment is
part of this Seerr publication. Hosted validation and image publication must be
verified independently; neither establishes runtime acceptance.

### Local harness

The `seerr-harness` workspace is a separate repository for running queue or the
primary Seerr checkout against isolated local configuration and real services.
Keep it outside the Seerr source repository and outside hosted CI.

## Immediate next actions

1. Preserve the [November 5 acceptance observations](SEERR_DOWNSTREAM_PACKAGE.md#v1042-reference-and-evidence-boundary)
   and verify backup integrity/restore separately; do not repeat a one-time history
   import without a demonstrated need and its existing validation gates.
2. Reauthenticate [PR #55's attention state](UPSTREAM_SYNC.md#observed-attention-example-pr-55)
   before a separately approved resolver session. Its changes are not in v1.0.42.
3. Preserve user-scoped Watchlist, factual Library/viewing, request authorization
   and acquisition ownership boundaries for subsequent Mosaic work. Do not infer
   a new product feature from documentation reconciliation.

## Deferred

- Direct/on-demand Download Sync refresh.
- Stable downstream image channel.
- Richer release provenance/changelog.
- Automated canary and rollback.

Do not infer completion from roadmap intent. Reauthenticate repository settings,
workflow state, branch protection, image digests, and deployment state at each
boundary.
