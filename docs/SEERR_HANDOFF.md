# Seerr downstream handoff

## Stage 4B shared catalog foundation (local candidate)

The local candidate extracts public typed TMDB metadata and bounded page
enrichment from Watchlist, retaining the existing Watchlist routes and wrapper.
See [Watchlist](WATCHLIST.md#shared-public-catalog-enrichment) for source
precedence, locale, independent cancellation and optional selected-header logos.
Fresh integration, persisted facts and its eligibility redesign are not part of
this candidate; preserve provider error classification and last-known-good
freshness when implementing that separate stage. This note does not indicate
publication, deployment or production acceptance.

## Managed Draft waiting-proof alignment

The local resolver maintenance candidate accepts a newer hosted
`waiting_on_existing_pr` observation as proof of the exact older blocked Draft
after reauthenticating its live head, original context, ancestry and review
scope. It retains the original episode as the resolution target. The newer
episode is not integrated by that proof. PR readiness, publication and merge
remain separate approvals; see the external integration status for the current
candidate and runtime evidence.

## Current checkpoint

Phase 6C implements the authenticated media-membership foundation, based on
integrated downstream-main
`ff1c4029c523b2d3624a704fb754e0d8f768b9d2` (published as
`custom-v1.0.60`). It replaces the downstream-only `/watchlist/membership`
read with selected typed dimensions at `/media/membership`, reusing the
personal Watchlist lookup, Fresh default-feed eligibility, current/scheduled
Library predicate and known-only movie Collection observations. Ordinary
authenticated users can read the existing Collections catalogue through a
public projection without administrator diagnostics; management stays gated.
No migration, new store or background job is introduced. Seerr publication and
the actual release identity are tracked in the external Phase 6C report;
production deployment and Mosaic publication require separate authorization.
The dependent Mosaic client remains local and the accepted Phase 5
APK/checkpoint are preserved. See [the read contract](MEDIA_MEMBERSHIP.md)
and external Phase 6C reports for
validation and remaining integration limits. The complete local suite passed
2,292 tests in 358 suites; server/client typechecks, server build, lint,
formatting, i18n and a diagnostic Webpack production build passed. The normal
Turbopack build is blocked locally by the isolated dependency junction, not
certified by that Webpack run. PostgreSQL runtime and production-scale query
cost remain unverified. The published Mosaic client at this implementation
baseline still calls the removed route. The operator expressly waived old-client
compatibility: deploying Phase 6C Seerr before publishing the replacement
Mosaic client will break published Mosaic Watchlist membership reads. Coordinate
deployment and integration acceptance; Seerr publication alone does not validate
either client compatibility or NAS state. The older baseline notes below are
historical.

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

Phase 4 Watchlist media-summary was published in PR #73, integrated at
`404a85891791d035430e61f98a4f74ca0a4da767` as `custom-v1.0.59`, and is
operator-confirmed operational on the NAS. Only the existing
`includeArtwork=true` page enrichment projects optional overview, TMDb votes
and validated genre fallback from its existing details request. Stored genre
metadata is not written, and owner/paging/deadline/cache/three-worker limits
are unchanged. Mosaic Phase 4 physical-TV presentation and interaction passed
25/25 operator checks (Discover Movies and Shows 8/8, Watchlist V2 header 8/8,
interaction regression 9/9). The operator subsequently passed all five
enhanced-Seerr integration checks: Phase 4 acceptance is 30/30, with zero
observed failures. Mosaic remains unpublished.

The consolidated Phase 5A/5B/5C Watchlist filtering candidate is approved for
Seerr publication from an isolated worktree based on merged PR #73. Phase 5A
adds cross-media stored-genre 99 filtering; general Movies/Shows now exclude
genres 16 and 99 for all clients.
Seerr Web exposes the same fifth category. Older four-button clients continue
to show documentaries in All, not Movies or Shows. No new endpoint, metadata
request, or migration is involved.

Phase 5B/5C is layered on the same worktree, with a recoverable
Phase 5A snapshot at `C:\Projects\Wholphin\jellyfin\.codex-tmp\seerr-watchlist-phase5a-snapshot-20261207`.
The two existing Watchlist GET routes now optionally accept `mediaType=movie|tv`
and `genre` as up to 32 comma-separated positive TMDb IDs, with exact-ID AND
matching against stored genres before count/pagination. Omission retains the
old contract; Plex rejects unsupported new filters rather than silently
ignoring them. The Web Watchlist reuses its existing GenreSelector and only
sends a saved genre selection after an unfiltered response verifies the local
source. See external `SEERR_WATCHLIST_NATIVE_GENRE_FILTERING_PHASE_5BC.md`
for test evidence and PostgreSQL/performance limitations. The reconciled local
candidate passed 2,284 tests in 357 suites, focused Watchlist/Web tests,
server/client typechecks, server build, i18n consistency, lint (zero errors,
19 existing warnings), formatting, runtime OpenAPI validation, and
`git diff --check`. The diagnostic Webpack Web build passed previously; the
normal local Turbopack build remains blocked by this isolated worktree's
dependency junction, so the normal hosted build is a publication gate.
PostgreSQL execution and production-scale query cost remain unverified.
Mosaic's emulator displayed the native genre selector, but its filtered read
failed against the older deployed backend. Publication does not authorize NAS
deployment or Mosaic publication; live integration and physical-TV acceptance
remain outstanding.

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
