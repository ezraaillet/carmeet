# Map and Garage Follow-up

## Status

These changes are local only, after TestFlight build 1.0.0 (4). No new build,
deployment, migration, credential change or production data write was performed.
The investigation used one SELECT-only production query with redacted output.

## Car Management

Car editing was retained but unreachable after the earlier profile-card UI
simplification. Settings now contains **My cars**, also reachable through
**Profile > Cars > Manage cars** or `/edit-profile?section=cars`.

The manager supports adding/editing year, make, model, trim, color, notes, photos
and primary-car selection, plus confirmed deletion. The profile Cars tab remains
a display surface and refreshes when returning from Settings. Unreachable legacy
car-editing code has been removed from Profile.

The first production car remains free. Verified Premium permits additional cars;
sandbox additions are server-stamped test cars with the existing five-total-car
limit. The client never selects or changes resource scope. Test cars are labelled
and never promoted to production. Existing production cars remain editable under
the existing owner policy even after Premium expires. Expired test cars can be
deleted by their owner but cannot be edited without sandbox access.

Mutations use synchronous guards, owner predicates and the checked session bearer.
Account changes invalidate pending work and clear forms/lists. Zero-row writes
are failures, not success. A committed insert ID is retained through a failed
primary-car follow-up so that retry updates rather than inserting again. Primary
changes remain two-step under the existing schema, not a transaction. Deleting a
car does not delete potentially shared legacy Storage objects.

## Map Findings

The strongest code-level explanation for repeated loading was a feedback path:
an already-mounted Profile or Settings screen saw a missing self profile, ensured
it, and called full map refresh. Each refresh published a new profile-cache object
even when pruning changed nothing, retriggering the consumer while older requests
were still pending. This could starve the self-profile load after switching users.

Other defects compounded the problem: meet loads published without ownership
guards; realtime callbacks retained the first account's friends and discovery
closure; data loading waited for GPS; and own-marker readiness/location survived
identity transitions. Same-user auth events could also restart the root splash
without restarting its bootstrap dependency.

The provider now owns the authenticated session and epoch. Account/session changes
clear its caches and dispose channels; stale requests cannot publish results,
errors or loading state. Pending refreshes coalesce with trailing invalidations.
Realtime uses current friends/blocks. Profile/settings hydration depends only on
the self-profile row and does not initiate full-map refresh on a cache miss.
Discovery cannot overwrite newer self/friend positions with stale server rows.

GPS no longer gates data bootstrap. The screen starts its watch independently of
one-shot fixes and uploads, removes late-created subscriptions, pins uploads to
the checked owner, and exposes actionable permission/GPS/data errors. Location,
selection and marker readiness reset for both account changes and new sessions
for the same account; ordinary same-session token renewal does not reset them.
The blanket startup splash is bounded and no longer waits for native marker
layout. Account-owned notification overlays are cleared and hidden on transitions.

## Numbered Pins

An individual pin previously fell back to initials derived from the first part of
a UUID. A missing profile could therefore show a digit. Other-user native markers
also began with tracking disabled, before profile/image readiness.

Missing names now use a neutral `?`, never UUID initials. Image loading, failure
and timeout drive bounded marker tracking and fallback rendering. Visual-content
changes refresh native marker content; GPS timestamps do not repeatedly remount
the own pin. Accepted friends remain individual markers. Actual nearby nonfriend
groups intentionally retain their count badges.

iOS uses Apple Maps; its fix relies on the account/content lifecycle, not an
assumption that Google-only `tracksViewChanges` behavior applies there. Native
rendering and visual stability still require a device retest.

## Reported Meet Visibility

The read-only production check found eight meets. The latest meet was public but
**sandbox-scoped**, created at 2026-12-13 15:17:36 UTC, and its owner matched the
latest sandbox initial purchaser. The existing manual-Premium account had no
active sandbox grant and did not pass that meet's scope boundary.

A public sandbox meet is not an ordinary production-public meet. Its host can
read it; other viewers must satisfy sandbox scope and the normal meet privacy
rules. Production/manual Premium alone does not override that boundary. Thus the
reported cross-account missing test meet is consistent with intentional isolation,
not evidence of deletion. The client now invalidates meet caches when verified
access changes, but SQL/RLS visibility was not weakened.

The query printed no account identifiers, names, locations or credentials, and
changed no records. Matching an existing manual membership does not independently
prove which login the user calls their main account.

## Verification

`npm test` includes the new map and cars suites. All 354 tests pass on Node
22.22.3 and 26.7.0, including
deferred account-switch queries, same-user session changes, realtime invalidation,
GPS/watch cleanup, native-marker readiness logic, Settings navigation and car
ownership/CRUD behavior. App/shared TypeScript and Expo lint pass.

The component tests use mocked native interfaces, not a running simulator. A
future authorized client release needs iPhone account-switch, avatar-loading,
garage and sandbox visibility acceptance checks. Build 4 does not contain these
local follow-up fixes.
