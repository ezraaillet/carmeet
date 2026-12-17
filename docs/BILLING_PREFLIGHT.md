# Production Billing Preflight

The approved deployment and resume are now complete: both migrations are
applied, secrets verified, and corrected functions active. Current production
versions and verification are in `BILLING_DEPLOYMENT.md`; pre-deployment
snapshots below are historical, not a reason to repeat completed actions.

The initial read-only preflight was checked 2026-12-12. The subsequent explicitly
authorized preparation verified RevenueCat live credentials, configured the EAS
production public SDK variable, and created/restored a protected local database
backup. See `BILLING_BACKUP.md` for current evidence. No production migrations,
function deployments, Supabase secret changes, webhooks or builds were executed.

## Readiness

Local preparation and the approved backend rollout are complete, including
live credential checks, the EAS SDK variable and a verified database restore.
Further RevenueCat delivery activation/build/submission needs separate approval.
This is not release approval;
real TestFlight purchase acceptance and the remaining dependency risks in
`DEPENDENCY_AUDIT.md` still need review.

### Sequential Authentication Retry

The subsequent preflight retry used Supabase CLI **2.113.0** with every CLI
command run strictly sequentially. Migration history, migration dry run and
all fresh schema dumps succeeded without authentication failures. No database
password was reset and no authentication settings were changed. This result
is consistent with avoiding the concurrent temporary-login credential race
documented in https://github.com/supabase/cli/issues/7281; it is not a claim that
the CLI issue itself has been fixed.

The linked project remains exactly `ysrfvhvkkbodjpuacbdk`, remote history remains
applied through `20260818150000`, and the dry run selects only `20260818160000`
followed by `20260818170000`.

Fresh application-schema, explicit Auth/Storage-schema, migration-history-schema
and role dumps match the encrypted pre-deployment baseline. Comparison removes
only generated dump headers, random psql restrict markers and trailing whitespace.
Independent catalog comparisons also match all 62 functions, 27 triggers,
46 policies and 57 table RLS settings. Platform migration levels are unchanged;
no schema drift was detected within these compared scopes.

The encrypted archive checksum, AES-256-GCM authenticated decryption, decrypted
archive checksum and all **22 artifact checksums** passed. Temporary plaintext
files and the private local dump runtime were removed afterward; the original
backup and its independent key were not modified. A protected machine-readable
report is retained at:

```text
/Users/ezraaillet/CruizrBackups/preflight-schema-XCh4Bb/preflight-report.json
```

This retry is **ready for the next approved deployment stage**, but its scope
was preflight only. No production migrations were applied, functions deployed,
webhooks activated, EAS builds started, or destructive rollback performed.

## Project and Migration Plan

The linked project is exactly `ysrfvhvkkbodjpuacbdk`. Supabase CLI 2.113.0 was
used for the read-only checks. Remote history is applied through
`20260818150000_add_billing_events.sql`.

The dry run selected exactly these files, in order:

1. `20260818160000_reconcile_revenuecat_billing.sql`
2. `20260818170000_app_review_billing.sql`

No earlier migration will be reapplied. Dry run verifies the selected history,
not execution against production schema or DDL lock duration. Recheck immediately
before approved execution because another operator may change remote state.

## Function Configuration

| Function | Local intended configuration | Current remote state |
| --- | --- | --- |
| `revenuecat-webhook` | Gateway `verify_jwt=false`; handler requires shared-secret `Authorization: Bearer ...` | Corrected version 4 ACTIVE; authentication verified |
| `reconcile-billing` | Gateway `verify_jwt=false`; handler validates Supabase session using `auth.getUser` before billing requests | Corrected version 1 ACTIVE; rejection boundaries verified |

Both entry points and the shared billing implementation are present locally.
`supabase/config.toml` contains both JWT settings. The handler, not an anon key,
is responsible for reconciliation authentication. The five approved
`REVENUECAT_*` secrets are now configured and their digests reverified.
The old webhook was replaced by maintenance code before credential upload;
only corrected code is now active. RevenueCat delivery remains a separate action.

The RevenueCat endpoint after deployment is:

```text
https://ysrfvhvkkbodjpuacbdk.supabase.co/functions/v1/revenuecat-webhook
```

Use both production and sandbox lifecycle/transfer events for the Cruizr app.
Store only the raw secret in Supabase; RevenueCat's Authorization value adds
the `Bearer ` prefix. TEST events must never grant access.

## EAS Production

| Variable | Current status |
| --- | --- |
| `EXPO_PUBLIC_SUPABASE_URL` | Present at project scope; matches the linked project |
| `EXPO_PUBLIC_SUPABASE_ANON_KEY` | Present at project scope |
| `EXPO_PUBLIC_REVENUECAT_IOS_API_KEY` | Configured at project production scope with sensitive visibility; exact local value verified without display |

The local app environment has an Apple public SDK key (`appl_` type); its value
was not displayed. Confirm it belongs to the intended Cruizr RevenueCat app
before configuring EAS. No `EXPO_PUBLIC_BILLING_ENVIRONMENT` is required or
listed. No `DEVELOPER_DIR`, `SDKROOT`, `TOOLCHAINS` or `EAS_BUILD_IMAGE` override
was listed in project production variables.

### Xcode and SDK

The production profile is now pinned locally to
`macos-sequoia-15.6-xcode-26.0`, with Node 22.22.3. Read-only `eas config`
resolution confirms that exact image and store distribution. Expo documents
the image for SDK 54 with Xcode 26.0 (17A324); Apple's compatibility table
lists iOS 26 as its bundled SDK.

`eas-build-post-install` executes `scripts/verify-ios-toolchain.mjs`. For EAS
iOS builds it checks both `xcodebuild -version` and
`xcrun --sdk iphoneos --show-sdk-version`, failing below major 26. The guard has
automated positive/negative tests.

No new native binary was built. Existing recorded production build 12's logs
and archive did not yield verifiable toolchain metadata during this check;
its toolchain is not certified here. For the next approved build, retain the
guard's output and inspect the final archive's `DTXcode` and `DTSDKName` before
submission. A configuration pin is not proof of a previously built artifact.

Sources:

- https://docs.expo.dev/build-reference/infrastructure/
- https://developer.apple.com/support/xcode/

## Local Secret

`.env.billing.production.local` contains a generated 384-bit
cryptographically random webhook secret, `REVENUECAT_ENVIRONMENT=PRODUCTION`,
and the confirmed RevenueCat project/app identifiers. The local Apple public SDK
key matches the user-confirmed suffix; no full key was displayed. The server
file now also contains a v2 API key whose four required read permissions were
successfully checked against the live RevenueCat API. No key value was displayed.
The secret value and its hashes were never printed. Verified protections:

- Mode `0600`, owned by the current user.
- Gitignored and untracked; `.easignore` is absent, so EAS uses Git exclusions.
- The custom filename is not one of Expo's automatically loaded client dotenv files.
- No existing secret was overwritten, and no value was uploaded remotely.

This server-only file includes private RevenueCat credentials. Do not confuse it with the app's public environment
or upload server secrets to EAS `EXPO_PUBLIC_*` variables.

## Required RevenueCat Inputs

Provide these through secure local configuration or the provider dashboards,
not ordinary logs or a chat message:

- `REVENUECAT_SECRET_API_KEY`: a v2 secret API key for the intended project.
- `REVENUECAT_PROJECT_ID`: RevenueCat's `proj...` identifier, not Supabase's ref.
- `REVENUECAT_APP_ID`: RevenueCat's `app...` identifier for source-app pinning.
  Technically optional in the handler, recommended for this production rollout.
- Confirmation that the existing local Apple public SDK key belongs to that app,
  or the correct public key if not.

The exact least-privilege v2 permissions are:

| Permission | Endpoints used |
| --- | --- |
| `customer_information:customers:read` | Customer and current alias lookups |
| `customer_information:subscriptions:read` | Subscription lists and subscription entitlements |
| `customer_information:purchases:read` | One-time purchase lists and purchase entitlements |
| `project_configuration:products:read` | Product type/store ID/app metadata |

These were checked against the operations' official OpenAPI `x-scopes` and all
four permission groups subsequently returned HTTP 200 with the provided key.
Standalone entitlement, app, offering, write, refund or transfer-action
permissions are not needed by this server implementation. Actual credentials
and scopes have now been verified; no write permission or provider mutation was used.

## Existing Data Impact

A read-only aggregate query found 28 membership rows, zero RevenueCat-owned
memberships, and one active Premium row owned by another/manual provider.
No account identifiers or personal data were retrieved for this report.

Neither pending migration deletes existing user rows or drops data columns.
Existing meets, cars and customization remain production resources because
new `is_sandbox` columns default to false. However, this is not a no-op rollout:

- RLS, car limits, meet/customization authorization and moderation guards change.
- New owner/scope immutability checks and row locks affect existing write paths.
- Expired/unverified RevenueCat rows would lose gated access without deletion;
  none currently exist in the checked membership table.
- Manual/other-provider grants remain valid subject to expiry. Negative
  reconciliation preserves them, but a future verified real RevenueCat purchase
  can replace the single membership row and clear old provider-period metadata.
  Previous values are not retained in a dedicated undo log.
- Sandbox tags, grants, event processing markers and ordering state accumulate
  after activation. Do not remove them as a shortcut rollback.

## Rollback and Containment

No automatic down migration is supplied. The read-only provider backups API reports
`pitr_enabled=false`, `walg_enabled=true`, `backups=null`, and an empty
`physical_backup_data` object. No usable backup/restore timestamp was returned;
WAL-G being enabled alone is not recovery readiness. A separate official-CLI
logical backup has since been restored successfully into a network-isolated
local Supabase database, with matching data/functions/triggers/RLS. It is
encrypted outside Git and documented in `BILLING_BACKUP.md`. No production
restore or PITR operation was attempted. Keep its documented platform/media
exclusions in mind and refresh the recovery point if production data changes
materially before the approved rollout.

For a sandbox-only incident, an administrator can use this existing database
kill switch after deployment:

```sql
update public.billing_configuration
set sandbox_enabled = false
where singleton;
```

This immediately disables sandbox authorization without deleting or promoting
test data. Re-enabling can reactivate an unexpired lease. It also disables
App Review/TestFlight paid testing while off. This SQL was not executed.

For a broader incident, prefer a reviewed forward fix and a server-side pause
of affected purchase/grant paths. There is no existing global billing kill
switch. Keep webhook failures retryable if processing is paused; do not return
successful acknowledgements for unprocessed work. Disabling webhook delivery
alone does not stop the authenticated reconciliation endpoint.

Do not redeploy the current remote v1 webhook as a fallback: it lacks the fixed
verification and event semantics. The new handlers require the complete schema
through `1700`; leaving only `1600` is not a finished compatible deployment.
Migration history, schema objects and policy/ACL state must be checked after
any failure rather than assuming both files rolled back together.

Do not blindly reverse `1700`: it moves RPC implementations into
`billing_private`, recreates public wrappers, preserves OID-sensitive policy
dependencies, and adds restrictive sandbox boundaries. Removing these after use
could expose test data. Reverting code does not restore overwritten membership
values or later user changes. Use provider re-verification or targeted backup
recovery where necessary; full PITR would also rewind unrelated user activity.

## Validation

- `npm test`: 103 passed, zero failures/skips/TODOs.
- App TypeScript and lint passed after local preparation.
- Read-only EAS config resolution passed.
- Migration dry run and remote migration history agree on exactly two files.
- No signed build, real Apple purchase, secret upload or deployment was performed.
- `app.json` now sets `ios.supportsTablet=false`; resolved Expo configuration confirms iPhone-only targeting.
