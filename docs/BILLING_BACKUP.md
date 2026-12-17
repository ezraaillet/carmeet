# Verified Billing Deployment Backup

This is the historical original-backup report. The fresh release 4 backup and
restore evidence are recorded in [`RELEASE_4.md`](RELEASE_4.md). Prefer that new
recovery point: it includes explicit source privileges and verified replay of
147 object/560 column privilege records, correcting default CLI restore grants
that were not checked by the original drill. Follow its retained `RECOVERY.md`.

## Result

The live RevenueCat v2 credentials were accepted, all four required read
permissions returned HTTP 200, and the confirmed app contains `monthly`,
`yearly` and `lifetime` products. No provider/customer data or secret values
were displayed. The existing local Apple public SDK key was installed in the
EAS **project-scoped production** environment as
`EXPO_PUBLIC_REVENUECAT_IOS_API_KEY` with sensitive visibility. Its exact value
was verified without display.

The only authorized persistent remote configuration change was that EAS
variable. No production migrations, function deployments, webhook activation,
or EAS builds were performed.

## Backup Location and Protection

```text
/Users/ezraaillet/CruizrBackups/billing-predeploy-R1upGI/
```

The archive is `database-backup.tar.gz.aes256gcm`, encrypted and authenticated
with AES-256-GCM. Its independent key is owner-only at:

```text
/Users/ezraaillet/.cruizr-backup-keys/billing-predeploy-R1upGI.key
```

No key value is recorded in the repository or printed. Backup/key directories
are mode 0700; archive, key and recovery metadata are mode 0600. The key is not
inside the archive. Authenticated decryption, byte-level archive integrity and
required SQL artifact presence were tested. Plaintext SQL and private logs
were removed only after the encrypted archive was verified. The disposable
local database/VM and its plaintext database disk were then removed.

`RECOVERY.md`, `manifest.json`, a dependency-free decryption helper, private
state metadata and procedure sources remain beside the encrypted archive.
Detailed SQL and verification metadata are inside it, never in Git. This is
one local backup, not offsite redundancy or Supabase-managed PITR. Losing the
independent key makes the archive unrecoverable.

## Official CLI Procedure

Supabase CLI 2.113.0 produced unmodified `roles.sql`, `schema.sql` and COPY-form
`data.sql` from the linked project `ysrfvhvkkbodjpuacbdk`. Additional official
dumps preserve the Auth/Storage schema reference and separate application
migration history. Managed-schema function/column/table/trigger/policy/RLS
definitions were captured read-only to restore customizations omitted by the
default application-schema dump.

The original dumps remain in the encrypted archive. A separate
`data.local-safe.sql` explicitly excludes cron jobs and HTTP queues for the
restore drill. The default original data dump also contained no Vault or
cron/net operational rows; those platform operations must be recreated during
disaster recovery rather than being represented as verified restored data.

Official guidance:
https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore

## Actual Isolated Restore

This was a real Supabase Postgres restore, not PGlite or mocked SQL. An empty
CLI-initialized database was prepared with the live service versions:

| Component | Verified Version |
| --- | --- |
| Postgres image | `17.6.1.011` |
| Auth | `v2.199.0` |
| Storage | `v1.100.1-version.1` |

The application's cached Auth/Storage version pins were stale. The final lab
used the versions observed through the live services and matched their current
database migration levels. No production service was changed.

Only the clean baseline volume was cloned into the restore container. Before
production SQL was imported, it had network mode `none`, zero published ports,
no TCP listener, disabled cron and no connected API/application workers. Restore
ran in a single transaction with stop-on-error. Trigger modes were preserved
and all user triggers, including ALWAYS/REPLICA triggers, were suppressed
during COPY. Restored operational cron/HTTP queues were verified empty.

The matching Storage image created two empty optional analytics tables absent
from the source project. Only those proven-empty local baseline extras were
removed before exact catalog comparison; no source table was touched.

## Verification Evidence

| Check | Result |
| --- | --- |
| Membership rows | 28, matching source |
| Auth users | 32, matching source |
| Checked table contents | All 54 counts and content fingerprints match |
| Function definitions | All 62 match |
| Trigger definitions and enable modes | All 27 match |
| RLS policy definitions | All 46 match |
| Table RLS and forced-RLS settings | All 57 match |
| Auth/Storage migration levels | Match source |
| Authenticated membership visibility | One own row, no other rows |
| Anonymous membership visibility | Zero rows |
| Cron/HTTP safety | Disabled/empty; no egress or exposed DB port |

The roles dump was applied successfully. It contains no custom role CREATE
statements; reserved platform roles are provided by the matching Supabase
baseline, and role passwords are omitted by the official procedure.

Separate dump commands do not share one atomic PostgreSQL snapshot. The final
row-content comparisons matched the live source for all 54 checked tables;
this does not turn the separate commands into an atomic snapshot.

## Exclusions

- Storage object bytes, despite backed-up object/bucket metadata.
- Role passwords, Auth/project/service settings, API keys and Edge Function deployment state.
- Vault secret rows and Vault/pgsodium root encryption keys; decrypted-secret workflows were not tested.
- Cron/net operational data and other provider-managed/transient internals omitted by the default CLI dump.
- `storage.buckets_vectors` and `storage.vector_indexes` data, explicitly excluded per official guidance.
- Auth/Storage platform migration records, recreated by matching service images; application migration history is preserved separately.
- Provider infrastructure, external integrations, offsite redundancy, and a full application-stack disaster-recovery drill.

## Deployment Readiness

The credential, EAS-variable and verified local database-backup prerequisites
now pass for a **controlled billing backend rollout after explicit approval**.
This is not automatic deployment or App Store release approval. The known
dependency residuals in `DEPENDENCY_AUDIT.md` and real production-profile
TestFlight acceptance remain relevant.

The last migration dry run still selects only `20260818160000` followed by
`20260818170000`. Production Supabase secrets/functions/webhooks remain to be
configured in the approved sequence in `BILLING.md`. The verified local backup
is a logical recovery point for the checked scope, not a replacement for
provider-managed PITR or separate media/configuration recovery.
