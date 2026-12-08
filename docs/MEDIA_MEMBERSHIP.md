# Media membership read contract

`GET /api/v1/media/membership?items=movie:123,tv:456&types=watchlist,fresh,leavingSoon,collections` is authenticated and read-only. `items` contains 1–100 supplied typed positive safe-integer TMDb IDs **before** deduplication; first occurrence wins, and movie/TV IDs are separate domains. `types` is required and contains 1–4 unique values from the listed dimensions. Repeated query parameters, unknown dimensions, owner overrides, malformed identities, leading zeroes, whitespace and oversized batches return 400. A failed database evaluation remains an HTTP error, not a successful negative.

Only requested dimensions are returned, with exactly one result per distinct requested identity:

```json
{
  "results": [
    {
      "mediaType": "movie",
      "tmdbId": 123,
      "membership": {
        "watchlist": "member",
        "fresh": "absent",
        "leavingSoon": "unknown",
        "collections": { "state": "member", "collectionIds": [42] }
      }
    }
  ]
}
```

Each state is `member`, `absent` or `unknown`. Watchlist is the authenticated user's local rows, independent of optional `Media` links and administrator delegated views. Fresh is the default global feed's enabled source, visibility window, blocklist and configured content-filter eligibility, evaluated only for requested identities. Transient metadata gaps are `unknown`; a verified permanent provider absence is `absent`. Leaving Soon uses current Library presence and active/deferred removal schedules under typed canonical TMDb identities. Collections reads existing canonical/movie observation timestamps without provider fallback or write reconciliation: positive ID is `member` with its collection ID, explicit null is `absent`, missing/malformed evidence is `unknown`, and TV is `absent`. Valid stale last-known observations remain usable until ordinary observation paths update them.

Fresh and Collection observation TMDb columns use PostgreSQL 32-bit integers. A syntactically valid larger safe-integer identity is still accepted; those two dimensions remain `unknown` rather than attempting an overflowing query or claiming absence. Watchlist and Leaving Soon retain their own storage/identity rules.

This contract does not state media availability, current-user Jellyfin playability, acquisition, quality or request status. It exposes no internal media or schedule IDs. The old `/api/v1/watchlist/membership` route has been removed; older Mosaic compatibility is not retained by product decision.

The separate `GET /api/v1/library/collections` catalogue is readable by authenticated users but still includes only collections anchored by current physical Library movies. Ordinary users receive page data, hydration state, stale flag and library-derived availability counts; administrator-only discovery diagnostics are omitted. Library management and Jellyfin playback permissions remain separate.
