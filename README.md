# Cruizr

Cruizr is a location-based social app for finding friends, sharing live locations, and creating public or private car meets.

See [`docs/APP_GUIDE.md`](docs/APP_GUIDE.md) for frontend, backend, database, security, notification, and testing context.
See [`docs/RELEASE_4.md`](docs/RELEASE_4.md) for the latest verified backend rollout,
encrypted backup and iPhone-only internal TestFlight build 1.0.0 (4).
See [`docs/APP_STORE_RELEASE.md`](docs/APP_STORE_RELEASE.md) for the next-release
preflight, migration-first 1820+1821/Edge rollout, public support/policy requirements,
implicit recovery redirect setup, session-bound location consent and the final
physical-device/StoreKit acceptance matrix. The checklist is not evidence of
deployment or App Store readiness.
See [`docs/E2E_TESTING.md`](docs/E2E_TESTING.md) for the isolated Supabase,
iOS Simulator, and Maestro harness used to execute repeatable UI scenarios.

This is an [Expo](https://expo.dev) project created with [`create-expo-app`](https://www.npmjs.com/package/create-expo-app).

## Get started

1. Install dependencies

   ```bash
   npm install
   ```

2. Start the app

   ```bash
   npx expo start
   ```

Create a local `.env` with:

```text
EXPO_PUBLIC_SUPABASE_URL=your-supabase-url
EXPO_PUBLIC_SUPABASE_ANON_KEY=your-supabase-anon-key
EXPO_PUBLIC_REVENUECAT_IOS_API_KEY=your-revenuecat-ios-public-key
EXPO_PUBLIC_REVENUECAT_ANDROID_API_KEY=your-revenuecat-android-public-key
```

Never put a Supabase service-role key in the app or client environment.

Before release, configure `EXPO_PUBLIC_SUPPORT_URL` with a real monitored HTTPS
support page or valid `mailto:` contact. Optional hosted documents use
`EXPO_PUBLIC_PRIVACY_URL` and `EXPO_PUBLIC_TERMS_URL` (HTTPS only). Submission
requires a real public HTTPS privacy policy URL and App Store support website
metadata, even if the in-app support contact uses mailto. No contact or hosted URL
is supplied by this repository change.

RevenueCat uses entitlement `premium`, offering `default`, and products `monthly`, `yearly`, and `lifetime`. Purchases and restores are verified server-side before access is confirmed. The same production binary supports Apple App Review and TestFlight through short-lived, isolated sandbox access, never production Premium grants. No client environment flag is needed. See [`docs/BILLING.md`](docs/BILLING.md) for setup and deployment, and [`docs/DEPENDENCY_AUDIT.md`](docs/DEPENDENCY_AUDIT.md) for remaining dependency risks. Use Node 22.18+; EAS profiles pin Node 22.22.3 locally.

## Validation

```bash
npx tsc --noEmit
npm run typecheck:billing
npm run lint
npm test
git diff --check
```

With approved public values explicitly injected into the process environment:

```bash
npm run release:preflight
npm run release:preflight -- --submission
```

These commands do not load `.env` or fetch EAS configuration and never print key
values. Production EAS postinstall preserves the iOS toolchain check and then
requires build configuration/support; nonproduction profiles skip the release
gate. Local tests/exports do not establish production configuration, live service
acceptance, completed moderation staffing/filtering or legal signoff.

For a separately authorized deployment, review the migration-first release runbook
before applying linked migrations (including quiescing the old push worker):

```bash
npx supabase db push --linked
```

In the output, you'll find options to open the app in a

- [development build](https://docs.expo.dev/develop/development-builds/introduction/)
- [Android emulator](https://docs.expo.dev/workflow/android-studio-emulator/)
- [iOS simulator](https://docs.expo.dev/workflow/ios-simulator/)
- [Expo Go](https://expo.dev/go), a limited sandbox for trying out app development with Expo

You can start developing by editing the files inside the **app** directory. This project uses [file-based routing](https://docs.expo.dev/router/introduction).

## Get a fresh project

When you're ready, run:

```bash
npm run reset-project
```

This command will move the starter code to the **app-example** directory and create a blank **app** directory where you can start developing.

## Learn more

To learn more about developing your project with Expo, look at the following resources:

- [Expo documentation](https://docs.expo.dev/): Learn fundamentals, or go into advanced topics with our [guides](https://docs.expo.dev/guides).
- [Learn Expo tutorial](https://docs.expo.dev/tutorial/introduction/): Follow a step-by-step tutorial where you'll create a project that runs on Android, iOS, and the web.

## Join the community

Join our community of developers creating universal apps.

- [Expo on GitHub](https://github.com/expo/expo): View our open source platform and contribute.
- [Discord community](https://chat.expo.dev): Chat with Expo users and ask questions.
