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
