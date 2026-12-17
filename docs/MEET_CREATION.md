# Meet Creation Safety

## Release Status

The approved migration is applied and Cruizr 1.0.0 (4) includes the client fix,
now in internal TestFlight testing. Build 3 remains backward compatible with the
database but does not include the synchronous tap guard. See
[`RELEASE_4.md`](RELEASE_4.md) for deployment and backup evidence.

Database retry protection is installed by
`20260818180000_idempotent_meet_creation.sql`; build 4 sends `p_request_id`.
Older shipped callers retain their original 11-argument behavior;
the new client deliberately does not fall back to an unkeyed insert if the
migration is missing. Existing meet records are neither deleted nor merged.

## Submission Behavior

- The first accepted tap sets a synchronous `useRef` guard and busy state before
  authentication or any other asynchronous work. Further taps are ignored, even
  before React rerenders. The button is disabled and displays a spinner.
- The guard covers authentication, membership refresh, geocoding, persistence,
  creation, map refresh and navigation. Successful dispatch to navigation keeps
  the button locked; a real navigation blur completes the attempt. Returning to
  Create starts a fresh draft and permits another intentional meet.
- Before an insert request can be sent, its owner, request UUID and exact payload
  are persisted in owner-scoped AsyncStorage. A lost response keeps that request
  frozen and exposes **Retry creation**, never a new insert identity. Recovery
  survives remounts/restarts. Editing cannot discard an unknown outcome.
- Recognized transaction failures permit correction and a new attempt. Network,
  connection and unknown-completion errors retain the existing request. A failed
  replay cannot disprove an earlier unknown commit.
- Confirmed creation is cached. If map refresh or navigation fails afterward,
  **Open created meet** retries completion without another creation RPC.
- Account changes invalidate old workers and reset account-bound UI. Each owner
  recovers only their own pending request. The RPC explicitly pins the checked
  session bearer so the shared SDK cannot substitute another account's token
  while asynchronously dispatching the request. Tokens are not persisted with
  the creation record.
- Storage/recovery failures fail closed instead of sending an untracked request.
  Malformed recovery data is retained for diagnosis, not silently discarded.

## Database Contract

The additive migration adds immutable, nullable `meets.creation_request_id` and
unique `(created_by, creation_request_id)` enforcement. One `create_meet` signature
accepts the original arguments plus trailing `p_request_id uuid DEFAULT NULL`.

Keyed creation locks the owner's profile before looking up or inserting a meet,
using the same lock as the existing resource-scope guard. A retry returns the
original row without inserting, updating, consuming another cap/rate-limit slot,
or repeating notification side effects. Same-key payload changes are
first-write-wins, not updates. Another owner cannot claim that row with its key.

Authentication, moderation, current entitlement, immutable sandbox scope, daily
limits and test-resource isolation remain enforced. Replay checks the entitlement
required by the stored row. Existing rows retain null keys. Keys live with their
meet rows: deleting a meet frees its key; retained tombstones are not implemented.

## Duplicate Investigation

A SELECT-only production snapshot at 2026-12-13 16:25:51 UTC found eight meets and
two exact-match candidate pairs. Each pair has identical owner/payload fields
apart from ID and creation/update timestamps.

| Pair | Scope | Creation Date (UTC) | Insert Gap | Attendees | Invitations |
| --- | --- | --- | --- | --- | --- |
| E1 | Production | 2026-03-28 | 65.310174 seconds | One on the earlier row; none on the later | None |
| E2 | Sandbox | 2026-12-13 | 0.404699 seconds | None on either row | None |

E2 belongs to the verified sandbox purchaser. Its sub-second timing is strong
evidence consistent with rapid submission, but database records alone cannot
prove the tap sequence, request retry behavior or user intent. E1 is also an exact
match, but its longer interval does not establish accidental creation. No
additional near-match or far-apart exact-repeat groups were found under the
documented five-minute comparison window. Nothing was deleted or modified.

Full identifiers, raw results and SQL remain outside Git in the protected
`/Users/ezraaillet/CruizrBackups/duplicate-meets-investigation-SscUk2/` directory.
Only redacted aggregate findings are included here.

## Subscription Screen

The subscription subtitle is **Manage your Cruizr Premium membership.** Active
sandbox access is prominently labeled **Sandbox Premium active**. All active
Premium members have redundant purchase choices hidden; restore, store management
and legal links remain available. Subscription-only action groups use 12-point
vertical gaps, flexible minimum 48-point touch targets and dark secondary buttons
within the existing red/black palette. Restore still waits for server verification
and refreshes authoritative account state before reporting success.

## Verification

The complete suite passes 277 tests on Node 22.22.3 and 26.7.0. App and shared
billing TypeScript checks, Expo lint and whitespace checks pass.

Local screen tests cover rapid/repeated taps at every await, failure recovery,
lost responses, persistence, remounts, account switches, stale workers, navigation
completion and intentional new attempts. An installed-Supabase-SDK test verifies
the bearer pin across its asynchronous token resolution. PostgreSQL/PGlite tests
exercise real migration behavior, uniqueness, replay, limits, permissions and
side-effect preservation. PGlite does not prove multi-connection lock scheduling.

Subscription tests exercise copy, action spacing/theme properties, purchase
visibility and restore-driven state refresh. Native visual checks, large Dynamic
Type and a device retest remain pending an authorized release. Node tests do not
substitute for native rendering or real network/store acceptance.
