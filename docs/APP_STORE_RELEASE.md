# App Store Release Readiness

## Status and Blockers

This is a source-level release checklist, not a deployment or submission report.
[`RELEASE_4.md`](RELEASE_4.md) records the last verified rollout and internal
TestFlight build 1.0.0 (4). The release-safety migrations and new handlers below
must not be assumed deployed or included in that binary.

- Support contact decision: **Configure before release**. No contact or hosted
  policy URL has been supplied or invented. Missing support must stop a production
  native build. A real public privacy policy URL is also required for submission.
- External content filtering and moderation staffing remain release blockers.
  Reports, blocks and an admin queue are not a complete UGC filtering/review
  operation. No third-party filtering provider has been selected or integrated.
  Assign review coverage, escalation ownership, response targets and abuse/contact
  handling, and verify an approved filtering process before public release.
- Legal signoff remains a blocker: approve the in-app terms/privacy text, hosted
  policies, operator identity/contact, retention criteria and store disclosures.
  Shipping substantive policy text does not establish legal approval.
- Complete the signed-device/provider acceptance matrix below. Unit tests and
  JavaScript exports cannot approve native permissions, background execution,
  push receipts, Apple purchases or a real account deletion.
- Accept or remediate the residual findings in
  [`DEPENDENCY_AUDIT.md`](DEPENDENCY_AUDIT.md). Its recorded audits still exit 1;
  a passing preflight does not mean a clean npm audit.

## Public Configuration Gate

Run with Node 22.18+ (the EAS profiles currently pin 22.22.3):

```sh
npm run release:preflight
npm run release:preflight -- --submission
```

The first command validates the **current process environment**, without loading
`.env`, querying EAS, reading credential files, contacting providers or printing values.
Arrange for approved public values to be injected before running it. A local
`.env` used by Expo is not automatically loaded by this Node script. A successful
local run does not establish that the EAS production environment contains the
same values. Do not substitute dummy keys to approve a build.

| Public Variable | Build Requirement |
| --- | --- |
| `EXPO_PUBLIC_SUPABASE_URL` | Public HTTPS project URL, not a local/example address. |
| `EXPO_PUBLIC_SUPABASE_ANON_KEY` | Supabase `sb_publishable_` key or legacy anon key in this existing client variable; never service-role/server credentials. |
| `EXPO_PUBLIC_REVENUECAT_IOS_API_KEY` | Apple public SDK key with `appl_` prefix; not a RevenueCat secret, Google key or test-store key. |
| `EXPO_PUBLIC_SUPPORT_URL` | Required HTTPS support page or validated `mailto:` address controlled and monitored by the operator. |
| `EXPO_PUBLIC_PRIVACY_URL` | Optional for a native build with in-app documents, but required as a public HTTPS URL by `--submission`. |
| `EXPO_PUBLIC_TERMS_URL` | Optional; if supplied, must be HTTPS. Resolve store EULA/terms metadata separately before submission. |

Support and hosted-document parsing reuses
`features/support/supportLinks.ts`, including the app's mailto validation. The
submission gate additionally rejects local, IP-literal and common example policy
addresses and malformed DNS labels. Support and optional build-document URLs retain
the shared app syntax rules; they are not subjected to that additional public-host
screen, and test fixtures are never approved operator contacts. Neither URL syntax
nor a key prefix proves reachability, ownership, project matching, credential
validity, policy accuracy or legal compliance.
Legacy anon metadata is inspected only to reject the wrong role; signatures are
not verified. Public variable names/known server-key forms are checked to prevent
obvious server credentials from entering the public configuration. This is not a
repository, secret-store or compiled-artifact secret scan.

The existing `eas-build-post-install` iOS toolchain command runs first and retains
its original behavior. The added `--eas-build` check requires the public values
when `EAS_BUILD_PROFILE === 'production'` or
`EAS_BUILD_ENVIRONMENT === 'production'`. Other profiles skip this release gate;
`NODE_ENV=production` alone deliberately does not activate it. Ordinary `npm test`,
development starts and nonproduction exports have no new hook. There is no
source-only bypass for a production build.

`--submission` is a separate operator check, not an automatic EAS Submit hook.
Run it with the intended submission environment and record the result before
submitting; the production build hook alone does not require a hosted privacy URL.

Before an authorized EAS build, configure the actual EAS production public
environment, then confirm the job's gate passed and the compiled app opens the
approved links. All `EXPO_PUBLIC_*` values are public and can be embedded in the
bundle. Keep Supabase service-role, RevenueCat server/webhook credentials and Expo
push access tokens strictly on the backend; never place them in public variables,
app config, docs, logs or source. Android billing configuration is separate; this
check is an Apple release gate, not Android purchase certification.

## Migration-First Rollout

The following is an operator runbook for a separately authorized deployment, not
commands executed by this documentation change. Read the pending migration list
and rehearse the complete chain against the actual supported Postgres/Auth/Storage
schema before touching production.

1. Take a fresh recoverable database backup and rehearse restoration, including
   explicit function/table privileges. Back up Storage **bytes** separately and
   record their recovery process. Build 4's logical database backup did not verify
   object-byte, secrets, Vault, cron/net or service-configuration restoration.
1. Quiesce the old `send-push-notifications` cron/worker and any manual callers.
   Drain or wait for in-flight Edge invocations and queued HTTP calls to finish.
   Record pending/sent event counts. The legacy worker must not run alongside the
   new job-based worker, even though migration 1821 is additive.
1. Apply all pending prerequisites in order, including
   `20260818190000_home_privacy_zone.sql` if not already applied, then
   `20260818200000_release_safety.sql` (**1820**) and
   `20260818210000_push_delivery.sql` (**1821**). Preserve migration history;
   do not replace the baseline, reset production or reclassify sandbox resources.
1. Deploy `delete-account` with gateway **`verify_jwt=false`**, for example using
   the Supabase deployment flag `--no-verify-jwt`. Its handler requires a bearer
   session and calls `auth.getUser(token)` before using the returned user ID; a
    body-supplied ID is never trusted. Committed `supabase/config.toml` declares
    this function's gateway setting; the deployment operator must still verify
    the actual deployed setting. Do not treat disabling
   gateway verification as disabling handler authentication.
1. Deploy the new `send-push-notifications` entry point and shared `pushDelivery`
   implementation only after SQL 1821 exists. Preserve cron's existing server-only
   bearer and endpoint configuration. The handler explicitly requires the
   configured service-role bearer, not a user's session or public anon key.
   Preserve the existing handler-authenticated billing functions/configuration.
1. Verify missing/invalid session rejection for deletion, service-only push claims
   and finalization, client-role denials, preservation of manual/production billing
   grants and sandbox isolation. Use isolated fixtures, not real user sessions or
   destructive production acceptance tests.
1. Resume the one-minute cron **with the new worker**, and monitor both sends and
   receipts. Ticket acceptance is not delivery. Receipt checks first become due
   after 15 minutes, can retry up to 20 checks, and expire after 24 hours. Confirm
   real receipts and `DeviceNotRegistered` token disabling, not just HTTP 200.
1. Release the matching client only after the backend checks pass. Confirm Settings
   uses `delete-account`, handles 202/503 as retryable rather than deleted, and
   exposes approved support/policy links. Keep the migration and new worker during
   a client rollback; do not blindly downgrade the worker or reverse retained
   moderation data and deletion safeguards.

### Compatibility Boundaries

- SQL 1820 adds server-owned removal/approval/social-scope fields, tightens RLS and
  friend mutation grants, and adds safe profile-presentation/read RPCs. Existing
  friend acceptance/rejection and meet RPC names remain, but forged writes and
  private RSVP without host approval now fail. Historical moderator removals are
  backfilled without treating ordinary host cancellations as moderator removals.
- Legacy `delete_my_account()` remains authenticated but no longer deletes Storage
  metadata directly. Owned objects cause a cleanup-required failure. Old clients
  with media must update to the Edge workflow; never undo that safeguard merely to
  make a legacy client report success. The client and new Edge handler cannot be
  deployed before their required SQL RPCs exist.
- SQL 1821 replaces `begin_account_deletion` with the durable
  `account_deletion_locks` upload guard and updates object enumeration. The older
  `account_deletion_requests` table from 1820 remains: new calls write locks, while
  combined account/write guards still honor both markers, including cleanup begun
  before 1821. Validate the **combined chain**, not only either migration in isolation.
- SQL 1821 preserves inbox rows and backfills rows with `sent_at` as delivered.
  Unsent events snapshot enabled tokens into `push_delivery_jobs`; old events with
  five or more attempts become exhausted. New clients need `register_push_token`
  for fenced ownership transfer. Old direct token writes are not a substitute for
  account-switch acceptance; use the matching new client/worker together.
- A timed-out/ambiguous send becomes `unknown` and is not automatically resent;
  this trades possible missed delivery for avoiding blind duplicates. An Expo
  receipt marked delivered still does not prove a user saw the notification.
- Existing manual/production billing grants, the billing reconciliation contract
  and billing function authentication/configuration remain untouched. Rehearsal
  must demonstrate their preservation, not replace them with source-only fixtures
  or convert sandbox leases/resources into production Premium.

## Auth and Recovery

The client requests password-reset emails with the exact redirect
`cruizr://reset-password`. Before release, verify that URI in the **deployed
Supabase Auth redirect allowlist** and verify the actual email template/provider
preserves it. Committed local `supabase/config.toml` includes the native redirect;
it is not evidence that the native redirect is configured remotely.
No Auth settings are deployed by this checklist.

The current SDK flow is **implicit**. Recovery expects `type=recovery` plus access
and refresh tokens from URL query/fragment data, including Expo Router's `#`
parameter. PKCE `code`-only links and token-hash-only links are not implemented.
Do not change the provider/template to those formats without matching client work.
The recovery controller verifies recovery claims and the server user in an isolated,
non-persisted client; it does not replace the app's persisted session. An ordinary
signed-in session or generic recovery event does not authorize password changes.
An unrelated signed-in account must sign out before reopening the link.

On a physical device, test email delivery and completion from a terminated app,
from the foreground/background, and when warm navigation mounts the reset route
after the URL event. Include duplicate deliveries, a newer link superseding a late
initial URL, invalid/expired/replayed links, sign-out/relogin and account changes
during verification/update. Verify safe return routing, failure/retry UI and no
tokens or full recovery URLs in diagnostics. Passing mocked links is not email,
redirect-allowlist or native routing acceptance.

## Store Metadata and Privacy

- Supply a real, reachable public HTTPS **Support URL** in App Store Connect. An
  in-app `mailto:` contact can satisfy the build gate but does not replace the
  store's support website metadata. Verify the support inbox/page is monitored.
- Supply the real public HTTPS privacy policy URL to App Store Connect and the
  submission environment; confirm it opens without sign-in. If custom hosted terms
  are used, publish and verify them and select the appropriate EULA/terms metadata.
  Keep hosted and in-app policies consistent, with legal approval and an effective
  date/change process. No hosted pages are created by these source changes.
- Complete App Store Connect **App Privacy** answers from actual behavior and
  provider processing: account identifiers/email, profile/social and user content,
  photos, precise and background/last-known location, home privacy coordinates,
  friendships/meets/attendance, push tokens/routing, moderation/appeals, and
  purchase/transaction/entitlement data through Supabase, Expo, RevenueCat and Apple.
  Determine linked-to-user purposes, retention, diagnostics and tracking answers
  from evidence; do not assume analytics/tracking or an absence of collection.
- Review the final native privacy manifests, required-reason API declarations and
  provider SDK disclosures. Source configuration is not the final IPA.
- Location purpose strings describe precise positions, opt-in background tracking,
  visibility controls and last-known positions. New profiles initialized by the
  app start with sharing `none`; existing profiles retain their settings. While
  using permission can still collect/publish foreground positions. Stopping Always
  tracking does not erase an existing last-known position or turn sharing off.
- Home privacy excludes positions from **nearby public discovery** inside the
  configured radius; it is not a blanket guarantee against accepted friends seeing
  a last-known location. Profile visibility and location visibility are distinct.
- An unavailable home-privacy read is **unknown**, not a disabled zone. The map
  retains only the current session owner's last known coordinates until an
  authoritative successful read; a successful empty result clears the zone. Test
  first-load errors, refresh failures and account switching without leaking pins.
- Foreground map caches, GPS watches and uploads are fenced by user/session epoch,
  including same-user relogin; same-session token refresh preserves work. Always
  consent is a locally persisted versioned record bound to user and Auth session
  ID; legacy unscoped preferences do not enable it. Sign-out/account/session changes
  revoke consent, cancel pending work and stop the native task; a new session must
  opt in again. Background uploads verify session/consent and pin the checked
  bearer. Test task stop/restart, same-session relaunch and headless delivery on
  device, including sign-out, same-user relogin and A-to-B-to-A switches. Source
  guards do not certify OS background behavior.
- `expo-image-picker` explicitly disables microphone permission, preserving photo
  selection and its purpose string. Inspect the rebuilt IPA to confirm no other
  plugin reintroduces microphone usage; test photo picking with limited access,
  permission denial and cancellation. No audio recording feature is claimed.
- Supply review credentials/steps via the store's approved private channel. Explain
  location choices, moderation access, account deletion, Restore, monthly/yearly
  auto-renewal and lifetime one-time purchase. Account deletion does **not** cancel
  Apple subscriptions; cancellation remains a separate store action.

## Retention and Deletion Acceptance

The deletion handler verifies the session, creates the durable upload lock, drains
ordered pages of at most 100 owned objects across buckets through the **Storage
API**, then calls service-only `delete_account_data`. The final SQL guard refuses
Auth/profile deletion while owned objects remain. Ownership matches both legacy
`owner` and current `owner_id`; a user-ID-looking path alone does not establish
ownership. Plan separately for legacy/unowned/shared objects rather than deleting
them based only on path prefixes.

Work is bounded to 20 pages and a roughly 40-second invocation budget with per-call
timeouts. 202 means cleanup is still pending; 503 means retryable failure, not
account deletion. Retry while the authenticated account remains available. Verify
physical object removal, failed-upload behavior after locking, retry after partial
cleanup, final Auth removal and inability to reuse the session. Do not promise
instant cleanup of caches, CDN copies, provider logs or backups.

Settings suspends push registration before sign-out/deletion so a foreground
registration cannot undo token cleanup. Failed ordinary logout resumes registration
only for the same session. Once deletion cleanup has started, registration stays
suspended. Confirmed deletion and session sign-out are separate retry stages:
the Supabase SDK's local-scope sign-out can still make a network request. A failed
logout after confirmed deletion exposes **Finish signing out**, without repeating
push cleanup or requiring the deleted identity to pass `getUser` again. A lost
deletion response is not success; only explicit server confirmation or a subsequent
invalid-user/session response permits the corresponding recovery path.

Moderation reports/actions/appeals preserve evidence with nullable references after
deletion, rather than promising full erasure. Billing events/reconciliation and
provider records can persist independently under their own rules. Legal and
operations must define and approve retention periods/purposes, deletion schedules,
backup expiry, legal holds, access controls and a support process. No fixed
retention period or automatic backup erasure is established here. Exports contain
the RPC's account bundle, not all provider records or uploaded file bytes.

## Validation Matrix

Run local checks without accessing deployment credentials:

```sh
npm run test:dependencies
npm test
npm run typecheck
npm run typecheck:billing
npm run lint
git diff --check
```

Preflight tests use synthetic public values and child processes with isolated
environments. The existing main test globs include the dependency, billing, meets,
map and cars suites automatically. Record actual command results separately from
the following uncompleted device/operational acceptance evidence.

| Area | Local Evidence | Still Required on Signed Device / Controlled Backend |
| --- | --- | --- |
| Configuration | Required/invalid values, public-key forms, redacted diagnostics, production-only hook, submission privacy gate | Actual EAS public environment, compiled links/keys, live endpoint ownership and matching project |
| Identity/recovery | Session/race, implicit query/fragment and cold/warm route tests | Deployed exact redirect allowlist, real confirmation/recovery email, terminated/warm-mount routing, duplicate/new/expired/replayed links, account switching/relogin and network failures |
| Location/map | Session-epoch lifecycle, stale request and unknown-home-privacy data tests; user/session-bound tracking guards and permission text in source | Precise/reduced accuracy, deny/revoke, None/friends/everyone, home radius/read errors, last-known/offline, Always background/headless stop and restart on real iOS, sign-out, same-user relogin and A-to-B-to-A switching with fresh opt-in |
| Photos | Microphone-disabled picker config regression | Rebuilt native permissions, limited Photos access, pick/cancel/deny and image upload/display |
| Social/private meets | Migration/RLS and screen regressions | Two-account invites/approval, blocks/restrictions, removed meets disappearing, capacity and edit failures without false success |
| Account export/deletion | Mocked handler Storage pagination/failure/retry and SQL guard tests | Export completeness review, actual Storage byte removal, partial retries, concurrent uploads, final session revocation, retained/anonymized evidence |
| Push | Fenced claims, ownership and ticket/receipt simulations | Valid APNs/Expo setup, cron schedule, real receipts, invalid tokens, foreground/background/taps and delayed pushes after account switch |
| Billing / StoreKit | Reconciliation/sandbox scope regressions; manual billing unchanged | On physical iOS in the final signed binary: monthly, yearly, lifetime, Restore, cancellation, renewal/expiry/refund, transfer, interrupted/pending/failed purchase, offline/relaunch and account switch; App Review/TestFlight Apple sandbox never grants production access; manual grants preserved |
| UGC/legal/security | Report/admin flow tests and documented audit residuals | Filtering, staffed moderation/escalation, monitored support, legal approval, App Privacy review and explicit audit risk disposition |

JS/Hermes exports with dotenv disabled are useful bundling checks, not evidence
that production environment was loaded, native permissions were generated, signing
succeeded or any acceptance row passed. Do not label this checklist release-ready
until its blockers and device/backend evidence are resolved.

Repeatable simulator setup and executable UI flows are documented in
[`E2E_TESTING.md`](E2E_TESTING.md). That harness uses an isolated local Supabase
workdir and hard-refuses the known production project. Simulator coverage does
not replace the physical-device/provider rows above.

## Latest Local Verification

The combined release-safety work was checked locally on 2026-12-26. This is not
evidence of backend deployment, a signed native build or App Store submission.

| Check | Observed Result |
| --- | --- |
| Full suite, Node 26.7.0 | 552 passed, no failures, skips or cancellations |
| Same full suite, EAS-pinned Node 22.22.3 | Passed, using the dot reporter |
| App TypeScript | Passed |
| Strict shared billing/deletion/push TypeScript | Passed |
| Expo lint | Passed without warnings |
| Expo SDK dependency alignment | Passed |
| iOS JS/Hermes export, dotenv disabled | Passed; no production configuration or signed native binary certified |
| Release-mode iOS Simulator build and isolated Maestro suite | Native build passed; all 6 flows passed against the isolated local Supabase stack |
| Generated iOS permission inspection | Explicit location/Photos descriptions; no microphone usage description |
| Release preflight with local public environment explicitly injected | Failed only for the deliberately unconfigured support contact |
| Whitespace checks | Passed |

Regression coverage includes the baseline's actual grants and default privileges,
historical accepted forged invitations, private-to-public meet transitions,
approved invite-link replay, inherited push retry budgets, the native
`abort-controller` implementation, logout/registration races, unknown privacy
reads, cancelled GPS pin requests, and interrupted post-deletion sign-out.
Managed Auth/Storage trigger ownership, independent-connection concurrency,
Storage byte removal and signed-device behavior still require controlled live
verification. Deno runtime entry-point checks were not available locally.
