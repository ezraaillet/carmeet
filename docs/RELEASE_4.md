# Build 4 Deployment Report

## Result

The approved rollout completed on 2026-12-13 against Supabase
`ysrfvhvkkbodjpuacbdk`. All Supabase CLI commands ran sequentially.

| Component | Verified Result |
| --- | --- |
| Migration | Only `20260818180000_idempotent_meet_creation.sql` applied |
| `reconcile-billing` | Version 2, ACTIVE, handler authentication, `verify_jwt=false` |
| `revenuecat-webhook` | Version 5, ACTIVE, shared-secret authentication, `verify_jwt=false` |
| `send-push-notifications` | Version 3 unchanged |
| Migration history | Expected history preserved; no pending migrations |
| Billing credentials/configuration | Preserved; no secret upload or environment change |
| Memberships | All 29 preserved, including manual Premium |
| Existing meets | All eight preserved; both duplicate pairs untouched |
| iOS release | Cruizr 1.0.0 (4), iPhone-only, successful production build |
| TestFlight upload | FINISHED; Apple processing VALID |
| Internal testing | IN_BETA_TESTING |
| External beta | READY_FOR_BETA_SUBMISSION; no beta review requested |
| Public App Store review | Not submitted |

## Fresh Backup

```text
Archive:
/Users/ezraaillet/CruizrBackups/billing-predeploy-AtO8ct/database-backup.tar.gz.aes256gcm

Independent key:
/Users/ezraaillet/.cruizr-backup-keys/billing-predeploy-AtO8ct.key
```

The archive uses AES-256-GCM. On-disk authenticated decryption and exact archive
byte checks passed before deployment. Directories are owner-only; archive and key
are mode 0600, with the key stored separately. The earlier backup is untouched.

A real, isolated Supabase Postgres restore matched all 57 checked tables, 82
functions including private billing implementations, 34 triggers, 54 policies,
60 RLS settings, 29 memberships and 33 Auth users. Privilege verification matched
147 objects and 560 columns. Auth/Storage migration levels matched the observed
service versions. Cron and HTTP queues were empty, cron execution disabled, and
the restored database had no network, TCP listener or exposed port.

The rehearsal identified that CLI default restore grants alone did not preserve
restricted function execution. The fresh backup therefore includes an explicit
source privilege supplement and comparison query. This corrected only the local
restore; production grants were verified correct and were not changed. Prefer
this recovery point and follow its `RECOVERY.md`, including `source-privileges.sql`.

Plaintext dump/log artifacts were removed after encryption verification. The
disposable restore container, volume, VM and fresh runtime homes were removed;
the archive, independent key and original backup/tooling were preserved.

This remains a logical database backup, not PITR or offsite redundancy. Storage
object bytes, role passwords, service/project configuration, Edge Function secrets,
Vault root/secret workflows and cron/net operational recovery are outside its
verified scope. Separate dumps do not share one atomic database snapshot.

## Deployment Verification

Before mutation, migration history, previously deployed source, function/trigger/
policy/RLS catalogs, private implementations, source privileges and credentials
matched the expected baseline. The sole pending migration was sealed and rehearsed
against the restored database. The deployed function sources match the sealed
approved files exactly.

All 59 rollback-only SQL probes passed both locally and on production. They
exercise legacy eleven-argument creation, keyed first-write-wins replay,
cross-owner isolation, intentional new attempts, immutable keys, sandbox and daily
caps, sandbox notification suppression, actual client permission denials, membership
RLS, finite leases, production priority and revocation. Fixture rows were rolled
back; existing duplicate meets were never updated or deleted.

HTTP checks rejected missing/forged/anonymous authentication, acknowledged an
authorized webhook TEST without processing, rejected malformed authorized events,
and verified methods/CORS and server-generated diagnostic IDs. Both eleven- and
twelve-argument creation payloads resolve through PostgREST and reject anonymous
execution. Authenticated database-role probes verify successful creation and
hydration; no existing user's session was impersonated for HTTP success testing.

The final read-only check confirmed preserved membership/meet fingerprints,
duplicate groups, unrelated object/column privileges, billing credentials and
active function versions. No unexpected production data changes were found.

## Build Evidence

- EAS build: `3eeaedb6-bbe3-44a9-b3c7-2ea661455e8a`.
- TestFlight upload: `ddd07317-c89e-46ca-afff-3156091b0e2b`.
- Bundle identifier: `com.ezraaillet.cruizr`.
- App Store Connect app: `6809647129`.
- Production build runtime: Node 22.22.3, pinned Xcode 26 image.
- Final IPA: device family `[1]`, Xcode `2600`, SDK `iphoneos26.0`.
- All 113 sealed source files, including uncommitted changes, verified in the
  source archive. Private environment/signing files were excluded.
- Compiled JS includes creation recovery/request-ID behavior, sandbox/restore UI
  and the new membership subtitle. Production public configuration is correct,
  native RevenueCat is linked, and server secrets are absent.
- Existing signing, provisioning and submission credentials were preserved.
  No automatic TestFlight group setup or public review submission was requested.

The IPA inspector initially treated Metro dependency asset paths as private
source paths. Reviewed image/font exceptions now require exact bytes from the
installed package's platform/scale variants and still undergo the full secret
scan. The original IPA was re-downloaded and matched; no rebuild or binary change
was needed. Apple `IN_BETA_TESTING` was confirmed as active internal availability,
not mistaken for a still-pending `READY_FOR_BETA_TESTING` transition.

Build: https://expo.dev/accounts/ezraaillet/projects/carmeet/builds/3eeaedb6-bbe3-44a9-b3c7-2ea661455e8a

TestFlight: https://appstoreconnect.apple.com/apps/6809647129/testflight/ios

## Regression Results

- 277 tests passed on the release-pinned Node 22.22.3, with zero failures.
- App TypeScript, shared billing TypeScript, Expo lint and both Deno entry-point
  checks passed.
- Expo SDK compatibility and whitespace checks passed.
- 59 hosted rollback-only probes passed; Build 3 compatibility is retained.

Native device retesting of rapid taps, Restore and the subscription layout remains
necessary. The full yearly/lifetime/refund/transfer provider acceptance matrix and
the dependency-audit residuals in `DEPENDENCY_AUDIT.md` remain applicable.

Private deployment evidence is retained at
`/Users/ezraaillet/CruizrBackups/release4-deployment-GP5009/`. The IPA, source archive
and private build/upload evidence are retained with verified file checksums at
`/Users/ezraaillet/CruizrBackups/testflight-release4-fIBFI2/`; the protected external
`release4-testflight-state.json` pointer indexes the original execution state.
No Git commit or push was performed.
