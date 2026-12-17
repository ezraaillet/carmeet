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
- `delete_my_account()` permanently deletes the authenticated user's account and owned data.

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
