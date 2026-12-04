# Explicit Home notification read actions

This optional feature adds **one local action: mark one Observatory notification read**. It never marks GitHub's native inbox read, changes repository watches, collects data, or marks all items read. Opening the Home popup stays read-only.

## Enablement and transport

Set `OBSERVATORY_HOME_ACTION_ORIGIN` to the exact canonical HTTPS origin of the authenticated Home page, for example `https://home.example.test` (no trailing slash). The existing strong, distinct `OBSERVATORY_HOME_TOKEN_FILE` and secured Observatory public origin must also be configured. Invalid configuration fails before creating runtime state. Omitting the action origin leaves the old integration read-only.

Homepage's installed native Custom API proxy **forces GET and discards incoming bodies**. Do not attempt to use it for writes or turn a GET into a mark-read action. Preserve the existing read proxy configuration and credential. Instead configure one exact, authenticated same-origin reverse-proxy location on Home:

- Browser: `POST /api/observatory/notifications/read`.
- Upstream: exact `POST /api/home-notifications/read` on the existing private Observatory service.
- Forward the request body, original `Origin`, `Content-Type`, and `Sec-Fetch-Site`. Set upstream `Host` to the configured Observatory public host.
- Preserve Home's existing authentication/access-list enforcement on this location. Nginx location inheritance must be verified from the effective generated config; a sibling location does not automatically inherit another sibling's auth.
- Do not add a general-purpose proxy, new public port, CORS allowance, proxy-admission key or integration bearer in browser assets. No additional permanent secret is required.
- Production enablement, the exact proxy location and service restart are separate approval/deployment steps; source code alone does not install the action.

## Capability contract

The existing exact `GET /api/home-preview` bearer route remains the only route authorized by the integration bearer. When actions are enabled, its unread notification items additionally include `readToken`, a ten-minute HMAC capability bound to the exact notification ID, Home origin and action version. The permanent signing credential stays server-side. Treat short-lived capabilities as sensitive: keep them out of logs, URLs, storage and analytics. They are returned only over the existing authenticated no-store preview.

Enabling this feature intentionally makes authenticated preview access a source of write capabilities. The permanent bearer is GET-only as a route credential, **not effectively read-only authority**: its holder can obtain or sign one-item capabilities. This is not cryptographic separation from bearer compromise. Protect the read proxy as carefully as the write route. Capabilities remain replayable until expiry, are not revoked by Home logout alone, and use the inbox's last verified identity/watch scope rather than immediate GitHub provider revocation. Remove the action origin or rotate the integration key to disable outstanding capabilities.

The action takes exactly `{ "id": "…", "readToken": "…" }` as JSON. It requires the exact raw POST target, configured upstream Host, exact Home Origin, and `Sec-Fetch-Site: same-origin` when that header is present. The short-lived capability is required even if a bearer is supplied. A foreign page cannot read capabilities via the same-origin policy; a forged, missing, expired, wrong-ID or wrong-origin capability cannot mutate. No CORS response is issued. Read capabilities grant no sessions, other API access or bulk action.

On success the server performs the existing scope-checked, idempotent local write and reads back the exact row under the current viewer/watch scope, returning `{ok:true,id,readAt}`. Replays retain the original timestamp. Pausing a repository or changing viewers restricts existing capabilities through the store's current scope checks. Read items no longer receive a capability. Invalid payloads return 400/415, denied/expired capabilities 403, and removed scope 404. Body-size and standard privacy/error protections remain active.

The UI must show a distinct button outside the item link, prevent duplicate pending writes, never automatically retry an uncertain POST, and refresh the preview after the exact write readback to reconcile badge/list state. Failed readback is not success; keep a visible retry/refresh state. Late asynchronous effects must not alter a replacement dialog. The button marks local Observatory read state only.

## Verification

`test/home-actions.test.mjs` exercises real HTTP and SQLite: opt-in configuration, read-only GETs, exact one-row write/readback, persistence after reopen, replay timestamp preservation, expired/forged/substituted capabilities, CSRF and Host rejection, exact method/path restrictions, unchanged bearer scope and paused-watch rejection. Existing browser session, CSRF and notification suites remain required. A mocked frontend proves UI behavior only; live acceptance must additionally verify effective proxy auth, approved origin, installed backend identity and real round-trip state without marking unrelated notifications.
