# Native subtitle issue submission

Existing Seerr clients continue to use `POST /api/v1/issue` with their ordinary
authenticated Seerr session and `CREATE_ISSUES` or `MANAGE_ISSUES` permission.
The legacy request/`201 Issue` response and duplicate behavior are unchanged
unless the request explicitly includes `idempotentSubtitle: true`.
Clients must first observe `nativeSubtitleIssueIdempotency: true` from the
existing `GET /api/v1/settings/public` response. Older servers lack this flag
and silently ignore unknown request fields, so posting the opt-in shape to an
older server could otherwise create a non-idempotent issue.

For a one-click subtitle report, submit JSON such as:

```json
{
  "mediaId": 123,
  "issueType": 3,
  "message": "Subtitle issue reported from Mosaic.",
  "problemSeason": 0,
  "problemEpisode": 0,
  "idempotentSubtitle": true
}
```

`mediaId` is Seerr's `Media.id`, **not** a TMDb or Jellyfin ID. Coordinates
default to zero. A movie uses `0/0`; a series uses `0/0` for series-wide,
`N/0` for a regular season, `N/E` for an episode, and `0/E` for an individual
special. Coordinates must be non-negative safe integers at most 2,147,483,647;
movie coordinates must be `0/0`. `message` must be nonblank. The opt-in mode
rejects `userId`: the reporter is the authenticated Seerr user.

- `201 {"status":"created"}`: a new ordinary Issue and initial IssueComment
  were persisted and the existing notification subscribers run.
- `200 {"status":"already-reported"}`: an OPEN subtitle Issue already exists
  for the same `mediaId`, season and episode. No comment or notification is
  added, and no existing issue details or reporter identity are disclosed.
- `400`: invalid opt-in type, scope, message, flag or impersonation field.
- `403`: missing Seerr session or issue permission, as for ordinary issue POST.
- `404`: unknown Seerr `mediaId`.

The check and creation are serialized on the Media row using the same
PostgreSQL/SQLite transaction logic as the existing Jellyfin Web subtitle
endpoint. Resolved issues do not block a new report. Reopening an older issue
can still create multiple open issues: this mode guarantees idempotent
**submissions through this path**, not database-wide uniqueness. The existing
Jellyfin Web endpoint remains backward-compatible and shares the transaction
helper; its separate authentication and transport contract is unchanged.

Clients must not automatically retry an ambiguous submission. A subsequent
intentional submission can safely receive `already-reported` if the first one
was committed. Client-side checks are not a substitute for this server-side
atomic decision.

## Read-only subtitle issue status (capability v1)

Clients must observe `nativeSubtitleIssueStatus: true` in
`GET /api/v1/settings/public` before using the status contract. This is a
**separate** capability from `nativeSubtitleIssueIdempotency`; a server with
only the latter cannot reliably preflight reports. If the capability is absent,
the request fails, or the response is invalid, the client must treat status as
unknown, never as `none`.

`POST /api/v1/issue/subtitle-status` is a read-only operation using the ordinary
authenticated Seerr session and `CREATE_ISSUES` or `MANAGE_ISSUES` permission.
Because it is a POST, normal Seerr CSRF protection applies. It never creates or
modifies an Issue. It reads committed issue state directly; the server does not
cache the result. The request body is:

```json
{
  "scopes": [
    { "mediaId": 123, "problemSeason": 0, "problemEpisode": 0 },
    { "mediaId": 456, "problemSeason": 2, "problemEpisode": 0 }
  ]
}
```

`scopes` must contain 1–50 entries. All three integer fields are required for
each entry. `mediaId` is the positive Seerr `Media.id`; coordinates are 0 to
2,147,483,647. Movies accept only `0/0`. For TV, `0/0` is series-wide,
`N/0` is regular season N, `N/E` is an episode, and `0/E` is an individual
special. A season-zero-wide report is not representable. The server validates
the entire batch before issue lookup. Repeated scope keys are evaluated and
returned once, in first-occurrence order; the 50-entry input limit applies
before deduplication.

Example response:

```json
{
  "results": [
    { "mediaId": 123, "problemSeason": 0, "problemEpisode": 0,
      "exactStatus": "open", "aggregateStatus": "open" },
    { "mediaId": 456, "problemSeason": 2, "problemEpisode": 0,
      "exactStatus": "none", "aggregateStatus": "resolved" }
  ]
}
```

Only `SUBTITLES` issues count. `none` means no issue at that evaluated scope;
`open` means at least one `IssueStatus.OPEN`; `resolved` means one or more
`IssueStatus.RESOLVED` and no open issue. Open takes precedence when both
exist. Exact status matches the requested media/season/episode tuple and is
the **only** preflight signal for a new report. Aggregate status is for
presentation: a movie or episode is its own aggregate; a season includes its
own issue and issues on its episodes; a whole series includes all descendant
issues. Parent issues never propagate into a child's status. Resolution is a
Seerr workflow state, not independent proof that subtitles are fixed.

The status response intentionally includes **only** the requested identity
and two status values. It includes other reporters' issues for a user with
`CREATE_ISSUES`, but never exposes issue IDs, reporter/user details, messages,
comments, timestamps, counts or other issue types. Ordinary paginated issue
listing and issue-detail permissions are unchanged. Existing media Details do
not impose a separate per-media access rule; this operation requires issue
creation or management permission, validates all media IDs, caps each batch at
50 and rate-limits reads to 60 requests per minute per client IP. No
administrator API key is required. The server uses one bounded Media lookup
and one grouped subtitle-Issue query for the entire batch, returning at most
50 result objects rather than loading Issue entities into application memory.

- `200`: all scopes valid and status established, including `none`.
- `400`: malformed/empty/oversized batch or invalid scope (all-or-nothing).
- `403`: unauthenticated or missing `CREATE_ISSUES`/`MANAGE_ISSUES`.
- `404`: one or more unknown Seerr Media IDs (no partial results).
- `429`: status-read rate limit exceeded.
- `500`: unexpected database/read failure; never treat it as `none`.

There is an unavoidable read-then-submit race. If another user reports the
same scope after status returns `none`, the existing transactional
`POST /api/v1/issue` with `idempotentSubtitle: true` still returns
`200 {"status":"already-reported"}`. Clients must retain that response path.
