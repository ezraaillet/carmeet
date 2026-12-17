# Production Billing Deployment Report

This report records the original backend rollout, not the latest release state.
For the completed migration 1800 deployment, function v2/v5 rollout and internal
TestFlight build 4, see [`RELEASE_4.md`](RELEASE_4.md).
Subsequently, RevenueCat delivery was activated, Cruizr 1.0.0 (3) reached internal
TestFlight, and a real Apple sandbox monthly purchase was verified. The follow-up
investigation and subsequently deployed concurrency fixes are documented in
[`BILLING_CONCURRENCY.md`](BILLING_CONCURRENCY.md). No public App Store review has
been submitted.

## Status: Backend Deployed and Verified

Target: `ysrfvhvkkbodjpuacbdk`. All Supabase CLI commands were run strictly
sequentially. The approved resume completed without credential mismatches,
deployment failures, authentication-boundary failures or evidence of data loss.
No destructive rollback, RevenueCat webhook activation, EAS build or Apple
submission was performed.

The two approved migrations remain applied and all five billing secrets remain
installed correctly. This resume did not reapply migrations or re-upload any
secret. Corrected `reconcile-billing` version 1 and `revenuecat-webhook` version 4
are active, with handler-level authentication and `verify_jwt=false`.

The prior pause was caused by a local adapter expecting `digest`; CLI 2.113.0
returns SHA-256 metadata in `value`. The adapter now accepts both validated
hash formats, with regression checks. Fresh remote verification confirms all
five installed digests match their local intended values, without displaying
either values or digests.

The previous secret update also advanced both existing functions one version
without changing their code timestamps. Before resuming, the deployed
maintenance source was downloaded and matched byte-for-byte to the approved
deny-all handler, JWT settings were unchanged, and its `503` response was
verified. The local check was corrected to verify code and authentication
state instead of assuming version numbers never advance on secret refresh.

## Completed In Order

1. Confirmed linked project, unchanged migration history, successful dry run,
   unchanged baseline function/trigger/RLS catalogs and authenticated backup.
2. Sealed the approved migrations and function sources in an owner-only local
   deployment directory. Only the two approved migrations were pending.
3. Replaced webhook v1 with a temporary deny-all maintenance function, v2,
   retaining gateway JWT verification. A valid anon-JWT POST returned the
   intended `503` maintenance response. No event handling or database calls
   exist in the temporary handler.
4. Applied `20260818160000_reconcile_revenuecat_billing.sql`, followed by
   `20260818170000_app_review_billing.sql`. Remote migration history confirms both.
5. Confirmed original membership fingerprints, counts and application row counts
   remain unchanged: 28 memberships and one manual/other-provider Premium row.
6. Confirmed database billing configuration: production environment, sandbox
   enabled, 900-second maximum lease.
7. Rechecked the active maintenance guard and its `503` behavior, then uploaded
   only the five approved billing secrets. The old implementation was already
   replaced before any new credentials were installed.
8. Stopped on the verification adapter error. Local inspection of the captured
   hash metadata subsequently established that all five uploaded values match.
9. On explicit resume approval, corrected the local metadata checks, verified
   existing migrations/secrets/data and confirmed the unchanged maintenance guard.
10. Deployed corrected `reconcile-billing`, then corrected `revenuecat-webhook`,
    using the sealed approved source snapshot. Downloaded deployed sources match
    both entry points and `_shared/billing.ts` exactly.
11. Verified handler authentication, REST RPC permission denials, manual Premium,
    existing data, database catalogs and rollback-only authorization probes.
12. Confirmed no pending migrations, unchanged secret digests and stable active
    function metadata. Ran all local validation checks successfully.

## Exact Production State

| Component | State |
| --- | --- |
| Migration `20260818160000` | Applied |
| Migration `20260818170000` | Applied |
| `revenuecat-webhook` | Corrected version 4, ACTIVE, gateway JWT disabled; shared-secret handler authentication verified |
| `reconcile-billing` | Corrected version 1, ACTIVE, gateway JWT disabled; Supabase-session handler authentication enforced |
| `send-push-notifications` | Version 3, ACTIVE; no source deployment/change performed by this resume |
| Five RevenueCat Supabase secrets | Unchanged on resume; all exact intended digests reverified |
| Existing memberships | Fingerprints/counts unchanged |
| Manual Premium row | Preserved; one expected row and one valid `has_active_premium` authorization |
| RevenueCat webhook delivery | Not activated by this deployment |
| EAS/Apple | No build or submission started |

The five configured names are `REVENUECAT_SECRET_API_KEY`,
`REVENUECAT_PROJECT_ID`, `REVENUECAT_APP_ID`, `REVENUECAT_WEBHOOK_AUTH`, and
`REVENUECAT_ENVIRONMENT`. No other Supabase secret was intentionally changed.

## Hosted Verification

| Check | Result |
| --- | --- |
| Both function sources | Exact match to approved sealed source |
| Missing/forged/anon authentication | HTTP 401 from both functions |
| Shared-secret webhook TEST | HTTP 200, ignored; no membership/event mutation |
| Shared-secret malformed webhook | HTTP 400 |
| GET method validation | HTTP 405 from both functions |
| Reconciliation OPTIONS | HTTP 204 |
| Anonymous hydration/reserve/apply REST RPCs | HTTP 401 |
| Billing write RPCs | Service role allowed; client execution denied |
| Private billing implementation schema | Authenticated client access denied |
| Client configuration/grant writes | Denied |
| Existing memberships | All 28 fingerprints/counts preserved |
| Existing manual Premium | One row, valid paid authorization |
| Final migration dry run | No pending migrations |
| Live RevenueCat read permissions | All four required permission groups returned HTTP 200; expected app products match |

The resulting public/Auth/Storage catalog contains 73 functions, 34 triggers,
54 policies and 60 table RLS settings. All original 27 trigger definitions and
enable modes remain intact. Existing function/policy differences are restricted
to the approved migration changes; all original table RLS flags are preserved.

### Transactional Isolation Probes

Rollback-only SQL fixtures exercised the deployed authorization and RPC paths:

- Sandbox entitlement never satisfies strict production Premium authorization.
- Sandbox lifetime access is clamped to a finite maximum 15-minute lease.
- Sandbox meets are marked and readable by the host, not ordinary users.
- Actual notification insertion for a sandbox meet is suppressed.
- Authenticated users see only their own membership; anonymous access is denied.
- Production access takes precedence over an existing sandbox lease.
- Production revocation and sandbox expiry remove their respective permissions.
- Trusted billing writes remain inaccessible to ordinary clients.

Every probe write was rolled back, not committed. Final checks found zero
persisted sandbox grants, reconciliation-state rows or sandbox resources, and
the original membership fingerprints/application row counts still match.
No migration rollback was performed.

## Local Validation

- `npm test`: 103 passed, zero failures/skips/TODOs.
- App TypeScript, shared billing TypeScript, lint and Deno function checks pass.
- Expo SDK compatibility check: dependencies are up to date.
- `git diff --check` passes.

## Remaining Launch Work

The backend deployment is complete for the approved scope. Keep RevenueCat
delivery off and do not initiate an EAS build or Apple submission until
separately authorized. No RevenueCat configuration write was performed.

Actual Apple purchase/restore, renewals, refunds and transfers still require
production-profile TestFlight acceptance. No real store transaction or
successful end-user-session HTTP reconciliation was initiated in this rollout;
authenticated database-role/RPC behavior and endpoint rejection boundaries
were verified instead. No existing user's session was impersonated and no
temporary Auth account was created.

The previously documented six high and 25 moderate dependency audit entries
remain; see `DEPENDENCY_AUDIT.md`. Backup exclusions and recovery limits remain
in `BILLING_BACKUP.md`. This report is not App Store release approval.

Private deployment state and redacted diagnostics are retained outside Git:

```text
/Users/ezraaillet/CruizrBackups/deployment-MZZZjD/
```

The original encrypted recovery point remains untouched. Credentials were not
printed, no passwords/auth settings were reset, and no existing application
data was removed.
