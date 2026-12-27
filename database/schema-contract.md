# Supabase Schema Contract

This document describes the database objects the Cruizr app expects. It is not a full schema dump. Keep it updated when app-facing database behavior changes.

## Tables Used By App Code

### `profiles`

Used for public profile display, profile editing, map/profile visibility, social handles, and onboarding/profile readiness.

Observed app-facing fields:

- `id`
- `username`
- `display_name`
- `photo_url`
- `profile_visibility`
- `location_visibility`
- `bio`
- `city`
- `state`
- `instagram_handle`
- `tiktok_handle`
- `twitter_handle`
- `snapchat_handle`
- `onboarded`

### `locations`

Used for live/self/friend/nearby map markers and realtime location updates.

Observed app-facing fields:

- `user_id`
- `lat`
- `lng`
- `heading`
- `speed`
- `updated_at`

### `user_home_privacy`

Owner-only home privacy configuration. These fields are intentionally kept out of
`profiles` so public profile reads cannot expose the home pin.

Observed app-facing fields:

- `user_id`
- `lat`
- `lng`
- `radius_m`

### `friend_requests`

Used for pending friend request notifications and request lifecycle.

Observed app-facing fields:

- `id`
- `from_user_id`
- `to_user_id`
- `status`
- `created_at`

### `friendships`

Used to fetch accepted friend relationships.

Observed app-facing fields:

- `user_id`
- `friend_id`
- `status`

### `meets`

Used for public/created meet pins, meet detail sheets, and create-meet flow.

Observed app-facing fields:

- `id`
- `title`
- `description`
- `cover_image_url`
- `location_name`
- `address`
- `latitude`
- `longitude`
- `start_time`
- `end_time`
- `created_by`
- `is_public`
- `max_attendees`
- `status`
- `created_at`
- `updated_at`
- `creation_request_id` (nullable UUID, immutable after insert)

`create_meet` returns a `public.meets` row and accepts the original 11 required
arguments plus trailing `p_request_id uuid DEFAULT NULL`. There is one signature,
not an overload; shipped callers omitting the key and explicit null-key calls
continue to create a new meet each time. Execution remains authenticated-only.

A non-null key is unique per `created_by`. Creation locks the authenticated
owner's profile row before lookup/insert, matching the resource-scope trigger's
lock. The same owner/key returns the existing row without updates, another insert,
repeated notifications, or re-running insert caps/rate limits. Different payloads
are first-write-wins; a different key intentionally creates a new meet, subject to
all normal limits. Another owner using the same UUID cannot retrieve or claim the
first owner's meet. Replay still requires authentication, an unrestricted account,
and current entitlement for the stored row's scope: sandbox access for a test meet,
production premium for a real meet. It never promotes or reclassifies test data.

Clients should keep one request UUID per creation attempt and retain the exact
payload after failure for retries. Failed inserts roll back without consuming a
key. Keys live only as long as their meet row: deleting a meet frees its key, so a
later retry can create a new meet. This row-lifetime limitation is intentional.

### `meet_attendees`

Used for Going/Interested state and meet attendee summaries.

Observed app-facing fields:

- `id`
- `meet_id`
- `user_id`
- `status`
- `created_at`
- `updated_at`

### `user_memberships`

Used for premium gating and premium profile styling.

Observed app-facing fields:

- `id`
- `user_id`
- `plan`
- `status`

Billing fields include `provider`, `provider_customer_id`, `provider_product_id`,
`provider_subscription_id`, `billing_provider`, `billing_environment`,
`billing_entitlement_id`, `current_period_end`, `last_billing_event_id`, and
`billing_updated_at`. Only server-side reconciliation may update memberships.
`current_period_end` is a verified access deadline, including finite grace
verification leases; it is null for verified lifetime access. SQL gates use
`has_active_premium(uuid)`, not plan/status alone. This helper never accepts
sandbox access as production paid authorization.

### Billing Internal State

`billing_events.processed_at` is committed in the same transaction as the full
membership reconciliation batch. Existing rows without this marker are retryable.
`billing_reconciliation_state` reserves per-user generations before provider
requests; stale generations cannot apply. `billing_configuration` independently
pins the database to `PRODUCTION` or, on a separate test project, `SANDBOX`.
Clients cannot access or mutate these internal tables. Only service-role RPCs
`reserve_billing_reconciliation` and `apply_billing_reconciliation` process batches.

`sandbox_billing_access` separately stores verified Apple sandbox access with a
maximum renewable 15-minute lease. Clients can read only their own grant and
cannot write or extend it. `get_my_billing_access()` returns current own-session
access with `accessScope` (`production`, `sandbox`, `none`), while purchase/restore
reconciliation confirms RevenueCat purchases only, not preserved manual grants.
`billing_configuration.sandbox_enabled` and `sandbox_lease_seconds` are server
controls, not client flags. `meets`, `cars`, and `profile_customizations` have
immutable `is_sandbox` markers. Restricted resource predicates and triggers, not
the UI's effective access flag, authorize paid operations and prevent promotion
or exposure of test resources to ordinary users.

### `profile_customizations`

Used for premium accent/profile outline color.

Observed app-facing fields:

- `user_id`
- `accent_color`

### `push_tokens`

Stores one or more Expo push tokens per user/device for remote notifications.

### `notification_events`

Server-managed queue of friend and meet events waiting for Expo push delivery.

### `billing_events`

Idempotency log for RevenueCat webhook events. Service-role access only.

### `user_blocks`

Stores directed user blocks. A block hides the blocked account from discovery,
profiles, locations, meets, attendees, and friend interactions.

Observed app-facing fields:

- `blocker_id`
- `blocked_id`
- `created_at`

### `content_reports`

Stores user and meet reports for moderator review.

- `id`
- `reporter_id`
- `reported_user_id` or `reported_meet_id`
- `reason`
- `details`
- `status`
- `created_at`

### `meet_invitations`

Stores direct private-meet invitations and response state.

- `id`
- `meet_id`
- `invitee_id`
- `invited_by`
- `status`
- `created_at`
- `updated_at`

Invitation statuses are `pending`, `accepted`, `declined`, and `revoked`.

### `meet_invite_links`

Stores hashed private-meet share tokens. Raw tokens are returned only when a host creates a link.

- `id`
- `meet_id`
- `token_hash`
- `created_by`
- `expires_at`
- `revoked_at`
- `created_at`

### Moderation tables

- `moderation_admins`: explicit moderator allowlist.
- `account_moderation`: current account status and expiration.
- `moderation_actions`: moderator action audit records.
- `moderation_appeals`: user appeals and moderator decisions.

Account moderation statuses are `active`, `warned`, `suspended`, and `banned`.

### Account management RPCs

- `export_my_account_data()` returns the authenticated user's export bundle.
- `delete_my_account()` is the legacy authenticated SQL entry point. After migration
  1820 it refuses deletion while owned Storage objects remain; clients with media
  must use the authenticated `delete-account` Edge workflow described below.

## RPCs Used By App Code

- `accept_friend_request(p_request_id)`
- `reject_friend_request(p_request_id)`
- `get_nearby_public_locations(p_lat, p_lng, p_radius_m)`
- `set_meet_attendance(p_meet_id, p_status)`
- `can_access_meet(p_meet_id)`
- `can_view_friend_location(p_user_id)`
- `enqueue_notification(...)` (trigger-only)
- `block_user(p_blocked_id)`
- `unblock_user(p_blocked_id)`
- `is_user_blocked(p_user_id)`
- `create_meet(...)`
- `create_meet_invitation(p_meet_id, p_invitee_id)`
- `create_meet_invite_link(p_meet_id)`
- `redeem_meet_invite_link(p_token)`
- `respond_meet_invitation(p_meet_id, p_status)`
- `approve_meet_attendee(p_meet_id, p_user_id, p_status)`
- `remove_meet_attendee(p_meet_id, p_user_id)`
- `is_moderator()`
- `is_account_restricted(p_user_id)`
- `submit_content_report(...)`
- `moderate_report(p_report_id, p_action, p_notes)`
- `submit_moderation_appeal(p_reason, p_details)`
- `review_moderation_appeal(p_appeal_id, p_status, p_decision_notes)`

## Storage Buckets Used By App Code

### `avatars`

Used for:

- profile photos
- banner photos
- car photos
- meet cover images

Known upload paths include:

- `{userId}/...`
- `{userId}/cars/...`
- `{userId}/meets/...`

## Realtime Subscriptions Used By App Code

- `locations`
- `meets`
- `meet_attendees`
- `friend_requests`

The app receives nearby public locations through
`get_nearby_public_locations`; direct location reads are limited to the signed-in
user and accepted friends. Friend locations may be stale and are rendered as offline.

## Baseline

The authoritative baseline schema is committed under `supabase/migrations/20260726000000_baseline_current_remote_schema.sql`.

## Release Safety Follow-up (1820 and 1821)

This section describes the combined source contract of
`20260818200000_release_safety.sql` and `20260818210000_push_delivery.sql`, not a
claim that either has been deployed. Apply prerequisites, including home privacy
migration 1819, and both migrations before the matching Edge/client
release. See [`../docs/APP_STORE_RELEASE.md`](../docs/APP_STORE_RELEASE.md) for
migration-first rollout, old-worker quiescence and acceptance requirements.

### Social, Meet and Moderation Authorization

- `is_active_account_session()` requires an existing authenticated Auth user who
  is neither restricted nor marked for deletion. Moderator checks, safe profile
  reads, public discovery and guarded meet/social writes use this gate. The
  internal `billing_private.account_deletion_started(uuid)` honors both 1820's
  requests and 1821's locks, including cleanup begun before 1821. These follow-ups
  do not rewrite manual/production memberships or promote sandbox grants/resources.
- `friendships` insert/update/truncate and `friend_requests` update/truncate are
  revoked from client roles. Request inserts require a non-null authenticated
  sender, a different recipient, pending status and the block/restriction gates.
  Recipient-only `accept_friend_request` / `reject_friend_request` lock pending
  requests and reject forged/null/blocked requests. Acceptance also checks both
  accounts' restriction state. Clients cannot directly manufacture friendships.
- `meets.moderation_removed boolean NOT NULL DEFAULT false` is moderator-owned.
  Historical `remove_meet` audit evidence is backfilled without reclassifying
  ordinary cancellations. Restrictive meet/attendee policies and the existing
  sandbox-aware wrappers hide removed/restricted-host/blocked-host resources;
  an ordinary host cannot undo a moderator removal.
- Private invitations require the actual private-meet parent host. Retained
  forged invitations no longer confer access; a genuine host invite or valid link
  redemption can repair their inviter. Meet child parent/owner/token identities
  cannot be reparented. `meet_invitations.approved_at timestamptz` records host
  approval, is backfilled for genuine previously approved guests, and is cleared
  on pending/declined/revoked status. Private RSVP requires accepted host approval;
  capacity checks serialize on the parent meet row.
- Restricted accounts cannot mutate profiles/cars via the new guards and are
  hidden from other users' profile/car/customization/location reads. The nearby
  public location RPC also excludes restricted users. Owners retain permitted
  self reads. Existing paid/sandbox gates remain authoritative.
- Report uniqueness now applies to **pending** reports per reporter/target, so a
  resolved report does not permanently prevent another report. Report reporter
  and target references may become null on deletion. `moderation_actions.admin_id`
  and `moderation_appeals.user_id` may also become null; evidence is retained.
  Reviewing an archived appeal cannot notify or reinstate a deleted user.

### Safe Profile Presentation

- `profiles.social_handles_sandbox text[] NOT NULL DEFAULT '{}'` is a server-owned
  list of sandbox-scoped handle field names, not a single flag for the profile.
  Adding/changing nonempty social handles requires verified production or sandbox
  Premium. Unchanged legacy handles and clearing handles remain allowed after
  expiry. Scope is tracked independently for Instagram, TikTok, YouTube, Twitter
  and Snapchat; editing one does not reclassify unchanged handles. Sandbox edits
  do not become production paid content.
- Authenticated `get_profile_presentations(p_user_ids uuid[])` is security-invoker
  and returns only `user_id`, `is_active_premium`, `accent_color`, subject to
  profile/customization RLS, current entitlement, restriction and sandbox cohort
  rules. It does not expose membership rows or billing metadata.
- Authenticated `get_readable_profiles(p_user_ids uuid[])` is security-invoker and
  returns RLS-readable profiles with social handles nulled when the corresponding
  production/sandbox access is not valid. These RPCs do not broaden direct profile
  read policies; callers should not mistake UI presentation for authorization.

### Account Deletion and Storage Bytes

`delete-account` is a POST Edge endpoint with gateway `verify_jwt=false` and
mandatory handler-side `auth.getUser(bearer)` verification. Identity comes only
from that verified session. No body is required and a body user ID is ignored.

The service-only RPC sequence is:

1. `begin_account_deletion(p_user_id uuid)` locks the Auth row and installs the
   durable upload guard. Migration 1820 introduced `account_deletion_requests`;
   migration 1821 replaces this RPC to write `account_deletion_locks(user_id,
   started_at)`. Both tables remain internal/RLS-protected and cascade with Auth
   deletion. New calls write the latter; the combined guards still honor earlier
   requests as well as locks.
1. `list_account_storage_objects(p_user_id uuid, p_limit integer DEFAULT 100)`
   returns `bucket_id`, `name`, ordered across buckets with a maximum page of 100,
   matching either `owner` or UUID `owner_id` (case-insensitively). The handler
   repeatedly removes the first page through the Storage API, which deletes bytes
   as well as metadata. SQL enumeration is not a Storage byte deletion operation.
1. `delete_account_data(p_user_id uuid)` rechecks absence of owned objects and
   deletes the Auth user. Auth/profile deletion triggers refuse to bypass owned
   Storage cleanup. Storage metadata guards serialize with Auth ownership and
   reject new uploads for deleted/deleting UUID owners.

The handler bounds calls/work and returns `{ deleted: true }` only after final SQL
success. HTTP 202 `{ deleted: false, retryable: true, code: 'cleanup_pending' }`
and HTTP 503 `account_deletion_failed` require retry, not success UI. A locked
account can retry after partial cleanup. Legacy `delete_my_account()` remains
authenticated, but objects require the Edge cleanup first. Unowned/shared files,
cached copies, logs, billing/provider records and backup retention require separate
operational/legal policy; the RPC is not a promise of immediate total erasure.

### Durable Push Delivery

- `notification_events` adds `delivery_state` and `delivery_initialized` without
  deleting inbox history. Event states are `pending`, `processing`, `delivered`,
  `no_tokens`, `error`, `exhausted`, `unknown`. Historical sent rows are backfilled
  delivered; legacy unsent events with at least five attempts become exhausted.
- Service-only `push_delivery_jobs` snapshots each event/token pair uniquely.
  It stores recipient, token, state, send/receipt attempts, ticket ID, due time,
  receipt deadline, worker lease and last error. Job states are `pending`, `retry`,
  `sending`, `receipt`, `checking`, `delivered`, `error`, `exhausted`, `unknown`.
- Service-only `claim_push_jobs(p_worker uuid, p_kind text, p_limit integer DEFAULT
  100)`, `finish_push_job(...)`, `finish_push_jobs(p_worker uuid, p_results jsonb)`
  and `refresh_push_event(p_event_id uuid)` own transitions. Claims use row locks,
  skip-locked selection, 90-second leases and worker fencing. Send attempts cap at
  five; receipts at 20 with a 24-hour deadline and 15-minute check intervals.
- Expo send tickets enter receipt polling, not delivered state. Ambiguous sends or
  expired sending leases become `unknown`, never blindly auto-resend. Expired
  checking leases can resume receipt polling. `DeviceNotRegistered` disables the
  matching recipient's token. Event `sent_at` is set only for delivered/no-token
  terminal aggregation, not simply ticket/HTTP acceptance. Provider delivery does
  not mean the user opened or saw the push.
- `push_tokens.ownership_revision bigint NOT NULL DEFAULT 0` supports authenticated
  `register_push_token(p_token text, p_platform text, p_revision bigint,
  p_enabled boolean DEFAULT true)`. A strictly newer revision fences account
  transfers; a caller cannot disable another owner's token. Existing direct row
  RLS does not allow overwriting another user's token. The worker rechecks token
  ownership/enabled state before sending a claimed job.
- The Edge worker preserves the server-only service-role bearer requirement,
  handles receipt and send claims per invocation, and stamps the verified queue
  recipient into push routing data. The matching client suppresses foreground
  display/routing for a different session recipient. Old and new workers must
  never drain the queue concurrently; cron must continue running afterward to
  resolve receipts.

### Location Defaults and Home Privacy

New minimal profiles initialized by the current client use
`location_visibility='none'`; this does not rewrite existing profiles or establish
a changed SQL default. Precise foreground collection/publication and sharing are
separate choices. Accepted friends may see last-known positions under visibility
and blocking rules. Migration 1819's owner-only `user_home_privacy` excludes nearby
public discovery inside the configured radius, not all friend visibility. Turning
off background tracking alone does not delete stored positions.

The map provider represents failed/rejected own-home reads as unknown
(`home_privacy_loaded=false` plus an error), not as a disabled zone. It retains
only that session owner's last known coordinates until a successful authoritative
read; a successful empty result clears them. These are client cache fields, not
columns on `profiles` or permission to read another user's home pin.

Map cache ownership and foreground GPS work follow the authenticated user and
session epoch, including a new session for the same user. Old requests/watches
cannot populate the new session; an ordinary token refresh within the same session
does not reset the map. Always consent is persisted locally as a versioned record
bound to both user ID and Auth session ID, not as a database setting or reusable
global `always` flag. Legacy unscoped preferences do not enable tracking.
Sign-out/account or session changes revoke consent, abort old work and stop the
native task; a new session must explicitly opt in again. Background dispatch
verifies the session and consent, pins the checked bearer and uses cancellation.
Verify native stop/restart, headless delivery and sign-out/account switching on a
physical device separately; source-level fencing alone is not native execution
acceptance.
