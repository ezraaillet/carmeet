# RevenueCat Billing

**The production billing backend is deployed and verified.** See
[`RELEASE_4.md`](RELEASE_4.md) for current versions and results, and
[`BILLING_DEPLOYMENT.md`](BILLING_DEPLOYMENT.md) for the original rollout.
The approved migrations and secrets are already installed; do not reapply or
re-upload them blindly. RevenueCat delivery is active and Cruizr 1.0.0 (4) is
in internal TestFlight testing. No public App Store review has been submitted.
The concurrency fixes described in
[`BILLING_CONCURRENCY.md`](BILLING_CONCURRENCY.md) are deployed in
`reconcile-billing` v2 and `revenuecat-webhook` v5; build 4 includes the client
fixes and subscription improvements. Further deployments, builds and submissions require separate
authorization. The sequence below is an installation runbook, not a list of pending actions.

See [`BILLING_PREFLIGHT.md`](BILLING_PREFLIGHT.md) for the latest read-only
production checks, pending migrations, local secret preparation and rollback plan.
See [`BILLING_BACKUP.md`](BILLING_BACKUP.md) for the completed authorized EAS
variable setup, live API verification and encrypted local restore evidence.

## Catalog and Access

| Item | Identifier | Store behavior |
| --- | --- | --- |
| Entitlement | `premium` | All three products grant this entitlement |
| Offering | `default` | The app reads this offering explicitly |
| Monthly | `monthly` | Monthly auto-renewable subscription |
| Yearly | `yearly` | Yearly auto-renewable subscription |
| Lifetime | `lifetime` | Non-consumable, one-time purchase |

Both production and sandbox RevenueCat restore behavior must be **Transfer to new App User ID**. The Supabase UUID is the SDK App User ID. Never use an email as the billing identity.

The SDK obtains localized prices; no price or subscription duration is inferred from a package name. The paywall labels the approved products and does not substitute a fake purchasable package when offerings are unavailable. Lifetime does not automatically cancel an existing Apple subscription; the paywall includes this notice and a subscription-management link.

## Source of Truth

`revenuecat-webhook` treats authorized events as reconciliation hints. `reconcile-billing` verifies a Supabase session with `auth.getUser`, ignores caller-supplied identity/access fields, and reconciles only that session's UUID. Both functions query RevenueCat API v2's environment-filtered subscription and purchase lists, attached entitlements, product metadata, and current customer aliases when necessary.

Subscription access follows verified `gives_access`, preserving access after cancellation and during grace. An already-paid next renewal uses the later `ends_at`. If access is verified but no future authoritative boundary is available, it receives a five-minute verification lease. The mobile app renews verification on login, foregrounding and every two minutes while active. An offline app cannot extend this lease. `TEMPORARY_ENTITLEMENT_GRANT` is acknowledged but not granted because it is not independently verified store access. Refunds and reversals are reconciled from current provider state.

Lifetime requires an owned non-consumable purchase attached to `premium`. An unrelated subscription expiry cannot remove it. A refunded lifetime purchase cannot grant access. Other active, eligible purchases remain effective.

Each batch reserves per-user generations before provider fetches. An atomic SQL RPC checks every generation, applies every membership, and marks the event processed together. Failed batches roll back and remain retryable. The deployed concurrency fix retries an explicitly superseded generation up to three total attempts, with fresh reservations and provider reads under one 45-second deadline; persistent contention returns retryable HTTP 409 rather than a false success or generic 503. Existing ledger rows without `processed_at` are also retryable. Duplicate completed events skip processing. Aliases and both sides of a transfer are independently verified; webhook IDs and original ownership alone never prove current ownership.

The build 4 client coalesces only pending reconciliation requests for an identical user/token pair, never settled entitlement data or SDK operations. Each caller rechecks its session before accepting the shared response. Same-account superseded UI refreshes receive one additional attempt; genuine database errors propagate without overwriting the previous bounded lease. See the concurrency report for diagnostic fields and error classification.

Production API timeouts, malformed responses, and errors do not revoke membership. A successfully verified production revocation is not blocked by an unavailable sandbox lookup. If any sandbox lookup in a transfer batch fails, none of its sandbox grants are changed or renewed; existing leases expire at their bounded deadlines. Negative production snapshots leave manual/other-provider memberships unchanged. Purchase/restore reconciliation does not claim manual access as a restored purchase. The own-session hydration RPC `get_my_billing_access()` also reflects legitimate manual grants.

## Environment Isolation

Apple reviews the submitted production binary using sandbox transactions; TestFlight also uses sandbox. Both must work against the backend shipped in that same binary. The former production-only rejection would fail this requirement and has been replaced.

Keep `REVENUECAT_ENVIRONMENT=PRODUCTION` and the database pin at `PRODUCTION`. The server independently verifies production first, then Apple sandbox if no production purchase is active. Active production purchases do not depend on sandbox API availability. Webhooks must deliver both environments to this backend; they are only hints to query current provider state.

Verified sandbox purchases never enter `user_memberships` as production Premium. They receive a separate `sandbox_billing_access` grant. Every grant, including lifetime, has a renewable deadline no more than 15 minutes after verification. Database configuration can shorten the lease or disable sandbox access; clients cannot mutate either. Production access always takes priority. `TEST` and temporary unverified grants remain ignored.

The effective response includes `accessScope: production | sandbox | none`. Client UI accepts verified sandbox scope in the same build and labels it explicitly. It never decides the source environment from a public variable, receipt field, reviewer identity, or developer toggle. SQL keeps `has_active_premium` strictly production/manual-paid; sandbox capabilities require explicit resource-scoped authorization.

- Sandbox meets are immutable test resources, limited to three upcoming hosted meets. They are visible only to their host and authorized sandbox participants, never normal public feeds. Invitations/links/attendance/host RPCs enforce the cohort; sandbox meets generate no notification events.
- Extra garage entries and profile styling created with sandbox access remain test-tagged and hidden from ordinary accounts. The sandbox garage limit is five total cars. Existing production resources cannot be edited using only sandbox entitlement, and test data is never silently promoted after a real purchase.
- A real paid owner can delete their old sandbox customization and explicitly create production styling, avoiding a singleton-row lockout.
- Ordinary free functionality, account profiles, friendships, location sharing, uploaded media and reports are not a separate test universe. This is paid-capability isolation, not a full clone of the application. Existing moderation and abuse limits still apply.

For the current pre-launch application, a completely separate Supabase sandbox project is **not necessary for App Review or TestFlight billing**. One backend with these enforced scopes is simpler and tests the actual release binary. A separate staging project remains recommended for destructive migrations, load tests, and development data. It cannot substitute for sandbox support in the submitted production binary. No hardcoded review account or review-only bypass exists.

## Environment Variables

### Mobile / EAS

| Name | Value / requirement |
| --- | --- |
| `EXPO_PUBLIC_SUPABASE_URL` | Correct Supabase project for this build |
| `EXPO_PUBLIC_SUPABASE_ANON_KEY` | That project's public client key |
| `EXPO_PUBLIC_REVENUECAT_IOS_API_KEY` | Cruizr's Apple public SDK key, `appl_` prefix; never a Test Store key |
| `EXPO_PUBLIC_REVENUECAT_ANDROID_API_KEY` | Optional Android public SDK key, `goog_` prefix |

Local `.env` is ignored and is not a substitute for EAS production variables. `EXPO_PUBLIC_BILLING_ENVIRONMENT` is no longer used and can be removed from local/EAS configuration. The Apple SDK key works for both real and Apple sandbox transactions. Public SDK keys belong in the app; RevenueCat secret API keys, webhook secrets, and Supabase service-role credentials never do.

### Supabase Functions

| Name | Value / requirement |
| --- | --- |
| `SUPABASE_URL` | Provided by hosted Supabase |
| `SUPABASE_SERVICE_ROLE_KEY` | Provided by hosted Supabase; server only |
| `REVENUECAT_SECRET_API_KEY` | RevenueCat **v2** secret key for the correct project |
| `REVENUECAT_PROJECT_ID` | RevenueCat project ID, `proj...`; not the Supabase project ref |
| `REVENUECAT_WEBHOOK_AUTH` | Strong random raw shared secret; header adds `Bearer ` |
| `REVENUECAT_ENVIRONMENT` | Explicit `PRODUCTION` or `SANDBOX`; defaults to `PRODUCTION` |
| `REVENUECAT_APP_ID` | Recommended app pin: RevenueCat's internal `app...` ID, not the bundle identifier |

Required v2 key permissions: `customer_information:customers:read`, `customer_information:subscriptions:read`, `customer_information:purchases:read`, and `project_configuration:products:read`.

Both functions have gateway `verify_jwt=false` in `supabase/config.toml`. This does **not** make reconciliation public: its handler requires a valid Supabase bearer session before any billing RPC/API call. The webhook requires the configured shared-secret bearer. Neither accepts an anon/service-role bearer as a replacement for its intended authentication. HMAC webhook signing is not implemented.

## Deployment Sequence

These are operator instructions, not actions performed by local development or tests. Obtain approval before deploying, changing secrets, pushing migrations or initiating a build. Prefer an optional staging rehearsal for schema changes; the final submitted build must use the real release backend with both billing scopes supported.

1. Verify the Apple app, its StoreKit/In-App Purchase credentials in RevenueCat, all three approved products, the `premium` entitlement, and offering `default`. The lifetime product must be non-consumable. Configure Apple's server notifications to RevenueCat as recommended by RevenueCat; this is distinct from the RevenueCat-to-Supabase webhook.
2. Prepare the RevenueCat v2 secret key with the read permissions above and the EAS production URL/public keys. Confirm the project ref before every database command. Resolve or explicitly accept the remaining dependency risks in `DEPENDENCY_AUDIT.md`; a passing compatibility test is not a clean security audit.
3. Apply migrations in order through `20260818180000_idempotent_meet_creation.sql`, including the preceding reconciliation and App Review migrations. These are already deployed on the existing production project; do not edit or reapply their history. Fresh projects need the preceding application migrations too. Example commands after selecting the intended project:

```bash
npx supabase link --project-ref "$SUPABASE_PROJECT_REF"
npx supabase db push --linked --dry-run
npx supabase db push --linked
```

4. Keep the release database pin at `PRODUCTION`. Migration `1700` defaults `sandbox_enabled=true` and `sandbox_lease_seconds=900`. Do not disable sandbox support during TestFlight or App Review. Only an administrator can change these settings; service-role direct table updates are not granted.
5. Set server environment variables through the Supabase dashboard, or an external, untracked server-only environment file. Never upload the app's `.env` as a server secret bundle and never put secrets in command arguments or logs.

```bash
npx supabase secrets set --project-ref "$SUPABASE_PROJECT_REF" --env-file "$SERVER_ENV_FILE"
```

6. Deploy both functions with their handler authentication and the checked-in JWT settings:

```bash
npx supabase functions deploy reconcile-billing --project-ref "$SUPABASE_PROJECT_REF" --no-verify-jwt
npx supabase functions deploy revenuecat-webhook --project-ref "$SUPABASE_PROJECT_REF" --no-verify-jwt
```

7. In RevenueCat Integrations > Webhooks, configure `https://<supabase-project-ref>.supabase.co/functions/v1/revenuecat-webhook`, the matching Cruizr app, **both production and sandbox events**, and all lifecycle/transfer event types. Use `Authorization: Bearer <REVENUECAT_WEBHOOK_AUTH>`. Dashboard TEST must be acknowledged without granting access.
8. Verify unauthorized requests fail, authenticated reconciliation works, and a dashboard TEST event cannot grant access.
9. Build the actual production-profile iOS binary and test that same binary through TestFlight. Adding Purchases and the SDK 54 patch updates require a native build, not just an OTA update. EAS profiles pin Node 22.22.3; production iOS pins `macos-sequoia-15.6-xcode-26.0`. The post-install hook rejects Xcode or the selected iPhoneOS SDK below 26. Verify final archive metadata as well. This command is documented only:

```bash
eas build --platform ios --profile production
```

10. Complete the acceptance checks below before submission. In review notes, explain that verified sandbox transactions unlock scoped Premium test capabilities, test meets are visible only to sandbox participants and do not send normal-user notifications, and the purchase/restore paths are Profile > Edit profile > Subscription. Do not provide special billing credentials or instruct reviewers to use another binary. Existing purchasers reconcile on sign-in, foregrounding or Restore; plan an administrator-led backfill if needed before their next sign-in. Old unverified RC rows may lose gated access until verification.

The existing production webhook URL is `https://ysrfvhvkkbodjpuacbdk.supabase.co/functions/v1/revenuecat-webhook`. Delivery was enabled after the original rollout; the later concurrency fix is now deployed without changing its credentials or configuration.

## Validation

Use Node 22.18+ (Node 26 tested) for the built-in TypeScript stripping test runner. PGlite is a dev dependency; tests create an in-memory PostgreSQL instance and never contact a deployed database.

```bash
npm ci
npm run typecheck
npm run typecheck:billing
npm run lint
npm test
git diff --check
```

Tests cover subscriptions, cancellation, renewal, grace, refunds, lifetime, environment isolation, aliases/transfers, pagination, authentication, API failures, duplicates, partial failures, generation ordering, atomic rollback, RLS/expiry gates, SDK identity races, and false restore success. PGlite exercises the follow-up migration against a minimal fixture with real membership definitions and moderation/rate-limit functions, not the entire Supabase platform.

Manual device/provider acceptance still required:

- In the production-profile TestFlight binary, buy monthly, yearly and lifetime. Verify localized prices, sandbox success UI, a finite own-session access lease, and no production Premium row.
- Cancel without losing paid-through access; verify renewal, grace, expiration, refund and refund reversal in RevenueCat and Supabase.
- Buy lifetime; ensure unrelated subscription expiry cannot revoke it; test lifetime refund.
- Restore after reinstall with the same Apple account, including restoration into another Supabase account. Verify the source loses access and the destination gains access according to current provider ownership.
- Switch accounts during a purchase/restore; no old-account completion may update the new session's UI or report restoration success.
- Retry a failed webhook and replay an already processed event. Simulate provider failure and verify no partial transfer or premature processed marker.
- Verify sandbox purchases and dashboard TEST never grant production Premium. Verify test meets/cars/styling stay in their scoped visibility/management boundaries and cannot notify or invite ordinary users. A real production purchase must take precedence.
- Test offline/pending confirmation and grace-lease expiry; do not ask the user to buy again while store confirmation is pending.

## Limits

Only confirmed identifiers `monthly`, `yearly`, and `lifetime` are approved. Sandbox qualification requires Apple `app_store`; Android base-plan identifiers need an explicit mapping before Android billing is enabled. Real store/provider acceptance remains necessary; unit tests do not certify Apple's review outcome. Requests have bounded pagination, body sizes and a 45-second overall deadline. No polling scheduler is installed; webhooks and foreground reconciliation maintain memberships. Production lifetime revocation depends on successful delivery or later reconciliation; sandbox lifetime always expires without re-verification. See `DEPENDENCY_AUDIT.md` for the remaining high/moderate vulnerabilities.
