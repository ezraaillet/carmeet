# Executable End-to-End Testing

## Goal

The repository has a guarded iOS E2E harness so an automated coding session can
reset an isolated backend, install a release-mode app on Simulator, and run real
UI interactions. It never uses the known production project and it does not turn
unit mocks into a substitute for native/service acceptance.

## Current Machine Prerequisites

The current machine was checked on 2026-12-26 with Xcode 26.1, an iOS 26.1
Simulator runtime, OrbStack, Maestro 2.14.0, Node 26.7.0, and CocoaPods 1.17.0.
The release-mode simulator build and all six flows passed. To prepare another machine, install:

1. Full Xcode from Apple, launch it once, install an iOS simulator runtime, then select it:

   ```sh
   sudo xcode-select -s /Applications/Xcode.app/Contents/Developer
   sudo xcodebuild -license accept
   ```

2. Docker Desktop or OrbStack, running locally. Supabase CLI uses it for the isolated stack.
3. Maestro, for example with its documented Homebrew installation method.

Verify without changing data:

```sh
npm run e2e:doctor
```

## Local Run

The default command creates a separate ignored `carmeet-e2e` Supabase workdir with
isolated container names and ports, applies the complete migration chain there,
resets only users marked in admin-owned E2E app metadata, creates random local test passwords, builds
the iOS app against localhost, installs it, and runs every ordered Maestro flow:

```sh
npm run e2e:ios
```

Generated credentials, fixture IDs, and JUnit output are owner-local under
`.e2e/` and ignored by git. Values are passed to Maestro without printing service
credentials. Use `E2E_IOS_DEVICE` to select another installed simulator. After an
unchanged build, `E2E_SKIP_BUILD=1 npm run e2e:ios` skips native compilation.
Set `E2E_FLOW=.maestro/flows/03_moderation.yaml` to run one flow; fixtures are
still reset first.

## Remote Isolated Project

Local is preferred. A separately provisioned disposable Supabase project can be
used only with all of these variables:

```text
E2E_SUPABASE_URL=https://<e2e-ref>.supabase.co
E2E_SUPABASE_ANON_KEY=<e2e publishable/anon key>
E2E_SUPABASE_SERVICE_ROLE_KEY=<e2e service-role key>
E2E_PROJECT_REF=<e2e-ref>
E2E_ALLOW_REMOTE_RESET=RESET-<e2e-ref>
E2E_APPROVED_URL=https://<e2e-ref>.supabase.co
```

The reset script hard-denies the known production project and refuses every other
remote host unless the hostname, project ref, and explicit reset phrase match.
Never put these values in `EXPO_PUBLIC_*` except the URL/anon key used by the E2E
client build. Store server credentials outside the repository.
Apply the same pending migration chain to the disposable remote project before
running the seed. The runner automatically resets/applies migrations only for the
default local stack; it never pushes schema changes to a remote project.

## Automated Scenarios

- Signed-out routing, sign-in, and default location sharing.
- Privacy visibility save behavior.
- Friend-request inbox acceptance.
- Private-meet invitation acceptance and address access.
- Moderator-only queue visibility and seeded report content.
- Account legal/support controls and the subscription deletion warning.
- Password-recovery request entry.

The seed also creates public/private meets, manual Premium host state, locations,
a blocked pair, and dedicated free/host/guest/moderator/delete accounts for adding
more flows. Accessibility IDs are stable app contracts, not screen-coordinate taps.

## What Simulator Cannot Certify

These remain separate physical-device or controlled-provider tests:

- App Store StoreKit monthly/yearly/lifetime purchase, restore, refund, transfer,
  interrupted purchase, and App Review sandbox behavior.
- Production APNs/Expo delivery and receipt timing to a real device.
- iOS Always authorization, real background/headless location execution, force
  quit behavior, and device Settings revocation.
- Real recovery email delivery and universal SMTP/template/redirect behavior.
- Actual Supabase Storage byte removal/CDN behavior and multi-connection races.
- Camera/limited Photos behavior and signing/provisioning in the final IPA.

Use `docs/APP_STORE_RELEASE.md` for the full native/provider acceptance matrix.
