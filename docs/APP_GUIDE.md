# Cruizr Application Guide

This document describes the current product behavior and technical boundaries of Cruizr. It is intended to give future work enough context to avoid duplicating or bypassing existing flows.

## Product Areas

### Authentication and onboarding

- Supabase Auth owns sign-in, sign-up, and the persisted session.
- `UserAccountProvider` hydrates the signed-in account and membership state.
- Missing profile and membership records are created by the profile-readiness helpers.
- The root layout waits for authentication, account hydration, map bootstrap, and the initial current-user marker before removing the startup overlay.
- Signed-out users can view the map, but create/profile tabs are gated.
- Password recovery starts from the sign-in screen and completes through the `reset-password` route using Supabase Auth recovery sessions.
- Account settings provide data export, permanent account deletion, and links to the Terms and Privacy screens.

### Map

`app/map.tsx` is the main product surface.

- Shows the current user marker, accepted friends, nearby public users, and meet markers.
- Friend markers remain visible using their last known location when offline. Stale markers are visually dimmed.
- Non-friend discovery remains active-only and is limited by the public discovery radius.
- Marker clustering is used at wider zoom levels.
- Custom current-user marker rendering is remounted after native map readiness and after meet-marker redraws.
- Location permissions and foreground/background tracking are handled with `expo-location`.
- The map follows the user until the user manually moves it or focuses another target.

### Friends

- Users can send friend requests from public profile cards.
- Requests can be accepted or rejected from the notification overlay.
- Accepted relationships are stored in `friendships`.
- Blocking removes friend relationships and hides the blocked account from profiles, locations, meets, attendees, and friend interactions.
- Friend requests have server-side volume limits.

### Meets

Meet creation is Premium-only and is performed through the `create_meet` RPC.
The single-submission/retry-safety changes and read-only duplicate findings are
documented in [`MEET_CREATION.md`](MEET_CREATION.md). Migration 1800 is applied and
the client fixes are included in internal TestFlight build 4; see
[`RELEASE_4.md`](RELEASE_4.md).

- Public meets appear in map discovery.
- Private meets are visible only to the host, invited users, pending/approved attendees, and users who redeem a valid invite link.
- Attendance states are `pending`, `going`, and `interested`.
- Public meet attendance can be changed through `set_meet_attendance`.
- Private meet attendees require host approval before they can become `going` or `interested`.
- Hosts can invite accepted friends, generate shareable invite links, approve pending attendees, and remove attendees.
- Invite links use hashed tokens and the `cruizr://map?inviteToken=...` deep-link scheme.
- Removing an attendee deletes their attendance and revokes their invitation.
- Meet creation has a server-side daily rate limit.

### My cars

The local follow-up restores car management in **Settings > My cars**, with a
**Manage cars** link on the profile Cars tab. The first production car is free;
additional cars require verified Premium, and sandbox additions retain their test
scope and server limits. See [`MAP_AND_GARAGE.md`](MAP_AND_GARAGE.md) for the local
status, account-switch fixes and device-validation requirements. These changes
are not yet included in TestFlight build 4.

### Premium subscriptions

The current Premium catalog is defined in `features/billing/premiumFeatures.ts`:

- Create public and private meets.
- Meet attendance tools and host controls.
- Profile social links.
- Premium profile customization, including accent color and premium styling.

RevenueCat is the billing source of truth. The mobile app reads offering `default` with monthly, yearly, and lifetime packages and localized store prices. Both `revenuecat-webhook` and the authenticated `reconcile-billing` function query environment-filtered RevenueCat v2 subscriptions and purchases. Only verified `premium` access is persisted to Supabase. Webhook payloads and SDK `CustomerInfo` never directly grant database access.

Purchase and restore completion waits for reconciliation, then refreshes shared database-backed membership state. The app also reconciles on login, foregrounding, and every two minutes while active. Finite access deadlines are checked by client UI and SQL authorization even without an expiration webhook. Lifetime access has no deadline; grace access without an authoritative future boundary uses a renewable five-minute verification lease.

The production backend supports App Review and TestFlight sandbox transactions in the same submitted binary, without client environment flags. API-verified Apple sandbox purchases receive renewable test leases capped at 15 minutes, stored separately from production memberships. Sandbox hosting, extra cars and styling use immutable test resources with SQL visibility/management boundaries; sandbox meets do not send notifications. Real production purchases take precedence. A separate staging project is optional for destructive testing, not required for purchase review. See [`BILLING.md`](BILLING.md).

### Notifications

Push delivery uses Expo tokens, a database event queue, a Supabase Edge Function, and a one-minute database cron job.

Notification sources include:

- Friend requests and accepted friend requests
- Meet attendance changes
- Meet updates and cancellations
- Private meet invitations
- Moderation warnings, suspensions, bans, reinstatements, and appeal decisions

Push payloads use `meet_id`, `user_id`, `request_id`, or `appeal` data to route taps to the correct screen.

The in-app notification overlay currently supports friend requests and private meet invitations. Private meet invitations can be accepted or declined in-app.

### Safety and moderation

- Users can report profiles and meets with a reason and optional details.
- Duplicate reports per reporter/target are rejected.
- Reports are rate-limited.
- Moderators are explicitly listed in `moderation_admins`.
- The hidden `/admin` route is exposed in the header only to moderators.
- Moderators can dismiss reports, warn, suspend, ban, reinstate, or remove reported meets.
- Account enforcement is database-owned. Suspended and banned accounts cannot create/update meets, send friend requests, publish locations, or RSVP.
- Moderation actions are audited in `moderation_actions`.
- Users with active warnings, suspensions, or bans can submit one pending appeal.
- Moderators can approve or deny appeals. Approval reinstates the account and both decisions notify the user.

## Frontend Architecture

### Routing

Expo Router uses file-based routes under `app/`.

- `_layout.tsx`: auth/account bootstrap, tabs, startup overlay, notifications, moderator navigation.
- `map.tsx`: map, meet sheet, profile cards, reporting, private-meet controls.
- `create.tsx`: Premium meet creation.
- `profile.tsx`: own profile and car management.
- `edit-profile.tsx`: profile, visibility, membership-related settings, and location tracking mode.
- `edit-meet.tsx`: meet editing.
- `admin.tsx`: moderator queue and appeal review.
- `appeal.tsx`: user appeal submission.

### Providers and services

- `MapDataProvider` owns friends, blocks, profiles, locations, meets, attendance summaries, and location realtime subscriptions.
- `UserAccountProvider` owns cached account and Premium membership state.
- `features/map/mapService.ts` contains map, block, report, invitation, and attendance RPC calls.
- `features/location/locationTracking.ts` contains foreground/background location tracking.
- `features/notifications/pushNotifications.ts` registers Expo tokens.
- `database/supabase.ts` creates the single persisted-session Supabase client.

## Backend Architecture

### Supabase responsibilities

- Auth: identity and session management.
- Postgres: application data, RLS, triggers, RPC authorization, moderation state, and notification queue.
- Storage: `avatars` bucket for profile, banner, car, and meet cover images.
- Realtime: location, meet, attendance, friend-request, and notification-event updates where subscribed.
- Edge Functions: `send-push-notifications` drains `notification_events` and sends Expo notifications.
- Cron: invokes the push Edge Function every minute using Vault-managed project/service credentials.
- Billing webhook: `revenuecat-webhook` consumes authorized RevenueCat events and updates server-side membership state.

### Security rules

- Never trust client-provided user IDs for ownership-sensitive operations.
- Prefer security-definer RPCs for operations that combine authorization and writes.
- Keep service-role credentials out of the app and repository.
- Add a timestamped migration for every schema, policy, trigger, function, or index change.
- Update `database/schema-contract.md` whenever app-facing database behavior changes.

## Important RPCs

### Identity and social

- `accept_friend_request`, `reject_friend_request`
- `block_user`, `unblock_user`, `is_user_blocked`

### Map and meets

- `get_nearby_public_locations`, `can_access_meet`, `set_meet_attendance`
- `create_meet`
- `create_meet_invitation`, `create_meet_invite_link`, `redeem_meet_invite_link`
- `respond_meet_invitation`, `approve_meet_attendee`, `remove_meet_attendee`

### Moderation

- `is_moderator`, `is_account_restricted`
- `submit_content_report`, `moderate_report`
- `submit_moderation_appeal`, `review_moderation_appeal`

### Notifications

- `enqueue_notification` is trigger-only and must not be exposed to authenticated clients.

## Database Tables

Core application tables are documented in `database/schema-contract.md`. Additional tables include:

- `user_blocks`, `content_reports`
- `moderation_admins`, `account_moderation`, `moderation_actions`, `moderation_appeals`
- `meet_invitations`, `meet_invite_links`
- `push_tokens`, `notification_events`

## Operational Workflows

### Add a database feature

1. Add a timestamped SQL migration.
2. Add or update the client service/RPC call.
3. Add RLS and server-side validation.
4. Apply with `npx supabase db push --linked`.
5. Verify with `npx supabase migration list --linked`.
6. Update the schema contract and this guide.
7. Run `npx tsc --noEmit`, `npm run lint`, and `git diff --check`.

### Test private meets

1. Create a private meet as a Premium host.
2. Invite a friend directly or share an invite link.
3. Confirm the recipient receives an in-app and push notification.
4. Accept the invitation and verify it opens the meet on the map.
5. Confirm the attendee appears as Pending to the host.
6. Approve the attendee and verify RSVP access.
7. Remove the attendee and verify access is revoked.

### Test moderation

1. Add a test user to `moderation_admins`.
2. Submit a report from a second account.
3. Review it from the moderator shield icon.
4. Test warn, suspend, ban, reinstate, dismiss, and remove-meet actions.
5. Verify the target receives the appropriate notification.
6. Submit an appeal from `/appeal`.
7. Approve or deny it from the admin queue and verify the resulting notification/state.

## Known Product Boundaries

- Admin access is database allowlist-based; there is no separate admin identity provider.
- Appeal notifications provide support guidance, but a dedicated support ticket system is not implemented.
- Notification delivery depends on valid Expo tokens and the scheduled Edge Function.
- The app is mobile-first; deep links require the `cruizr` scheme to be registered in the installed build.
