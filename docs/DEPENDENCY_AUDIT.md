# Dependency Audit

## Result

Targeted security refresh for Expo SDK 54, without `npm audit fix --force`, peer-check bypasses, deployment, infrastructure changes, or secret access.

Counts are npm **package-level audit entries**, including transitive parent findings, not unique advisories or proven remotely exploitable vulnerabilities.

| Audit | Critical | High | Moderate | Low | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| Before, full | 3 | 21 | 26 | 1 | 51 |
| After, full | 0 | 6 | 25 | 0 | 31 |
| After, `--omit=dev` | 0 | 6 | 18 | 0 | 24 |

Net reduction: **20 entries**, with all three original critical findings resolved. Twenty-six previous package entries disappear; six inherited parent entries are now reported through the remaining minimatch advisory: `@expo/fingerprint` and five TypeScript ESLint entries. Their installed TypeScript ESLint versions remain 8.45.0; these parent findings are not six newly introduced vulnerable libraries. Tar remains a high-severity entry because the compatible patch fixes critical/older issues but not every newer tar advisory.

Both audit commands still exit 1. This is **not** a clean security audit or release approval.

## Applied Fixes

- Overrides: `cross-spawn@7.1.2`, `shell-quote@1.12.0`, `ws@6 -> 6.2.8`, `ws@7 -> 7.5.15`, `ws@8 -> 8.23.2`, `nanoid@3 -> 3.3.20`.
- Scoped override: `@expo/metro-config -> postcss@8.5.35`. No global PostCSS major substitution.
- Targeted within-range `tar@7.5.2 -> 7.5.24`, retaining Expo's streaming API. This removes the critical decompression/parser advisory and fixes the basic traversal/hardlink regression fixture, but does not clear newer high-severity tar advisories.
- Expo patch alignment: `expo@54.0.38`, `expo-constants@18.0.14`, `expo-dev-client@6.0.21`, `expo-font@14.0.12`, `expo-image-picker@17.0.11`, `expo-linking@8.0.12`, `expo-router@6.0.24`, `expo-web-browser@15.0.11`.
- Named, within-range transitive refresh: `@babel/core@7.29.19`, `@humanfs/node@0.16.8`, `@xmldom/xmldom@0.8.15`, `ajv@6.15.0/8.20.0`, `baseline-browser-mapping@2.11.44`, `browserslist@4.29.6`, `brace-expansion@1.1.22/2.1.8`, `compression@1.8.2`, `fast-uri@3.1.9`, `flatted@3.6.1`, `js-yaml@3.15.3/4.3.3`, `minimatch@3.1.5`, `node-forge@1.4.4`, `picomatch@2.3.2/4.0.7`, `source-map-js@1.3.0`, `terser@5.51.4`, `undici@6.29.2`, `yaml@2.9.1`.
- Refresh and deduplication remove `@isaacs/brace-expansion` and picomatch 3; no unused packages were added just to obtain their patched versions. Other compatible versions selected by upstream packages include `@xmldom/xmldom@0.9.12`, `brace-expansion@5.1.4`, and `minimatch@9.0.9/10.2.6`. The latter still have moderate advisories.
- Expo's updated packages bring their declared tooling dependencies. npm deduplication removes accidental wildcard-peer SDK 58 copies. All installed `expo` and `@expo/cli` copies remain SDK 54.
- `expo-router -> @react-navigation/drawer@7.5.0` constrains an optional peer within Router's `^7.5.0` range. Without it, npm 11 selected drawer 7.14.6, requiring native navigation `^7.5.3` and failing resolution against the existing stack. Drawer remains uninstalled; this avoids updating navigation just to satisfy an unused optional peer.
- React 19.1.0, React DOM 19.1.0, React Native 0.81.5, Purchases 10.9.0, and Supabase 2.58.0 are preserved in the lockfile. Existing navigation native 7.1.17, elements 2.6.4, core 7.12.4, and native-stack 7.3.26 are also preserved.
- Main `npm test` includes both billing and dependency tests. `engines.node >=22.18.0` reflects the TypeScript-stripping test requirement, not adoption of tar 8.

All explicitly requested candidate versions were checked against the registry before installation. No broad `npm update` was run; named updates and npm deduplication were used, followed by restoration of unrelated navigation versions.

Previous entries no longer reported: `@babel/core`, `@expo/config-plugins`, `@expo/metro-config`, `@humanfs/node`, `@isaacs/brace-expansion`, `@xmldom/xmldom`, `ajv`, `baseline-browser-mapping`, `brace-expansion`, `browserslist`, `compression`, `cross-spawn`, `fast-uri`, `flatted`, `js-yaml`, `nanoid`, `node-forge`, `picomatch`, `postcss`, `shell-quote`, `source-map-js`, `terser`, `undici`, `ws`, `xcode`, `yaml`.

## Tar Decision

**Do not install the scoped tar 8 override with this Expo CLI.** The candidate `@expo/cli -> tar@8.0.2` was actually installed and tested against CLI 54.0.28, not merely checked for exported functions.

| Actual Expo utility | tar 8.0.2 result |
| --- | --- |
| `build/src/utils/tar.js: extractAsync`, native system tar | Pass |
| Same utility, empty PATH forcing native failure and npm tar fallback | Pass |
| `build/src/utils/npm.js: extractLocalNpmTarballAsync` | **Fail** |

The npm-template utility constructs a writable extractor using `tar.extract({ cwd, filter, onentry, strip }, fileList)` and pipes the archive into it. Tar 8 throws **`TypeError: extract needs input or file`** before that pipeline can run. This would break Expo template/prebuild archive handling. A higher Node version does not repair the API incompatibility.

The override was removed. A targeted, compatible update now locks `tar@7.5.24`, without forcing a major. This fixes the critical advisory affecting versions through 7.5.18. It is a partial security improvement, not a clean tar audit: several newer high-severity advisories affect every version below 8, and resource-bookkeeping issues affect versions below 8.0.2. No fully patched, demonstrated API-compatible replacement was found within this task.

The executable traversal smoke test reproduced an escaping hardlink on tar 7.5.2. Its original, unchanged security assertions pass on 7.5.24, so the TODO marker has been removed. This tests only the named fixtures, not every remaining tar vulnerability. The same assertions passed on tar 8.0.2 before its separate compatibility failure ruled it out.

Exposure is developer/build tooling: downloaded Expo applications, local or remote npm templates, and archive extraction. The npm-template utility always uses JS tar; the application archive utility uses it on Windows and when native extraction fails. Native tar success does not protect the npm-template path. Do not process untrusted archives, and do not treat trusted registry provenance alone as a complete mitigation.

Tar 7 supports the existing Node API contract. Local EAS profile configuration now pins Node 22.22.3, compatible with Expo SDK 54 and the declared `>=22.18.0` test floor. No EAS build or remote infrastructure change was made.

## Residual Risks

| Root package / installed versions | Severity | Executable context | Why not forced |
| --- | --- | --- | --- |
| `tar@7.5.24` | High | Expo application/template extraction during CLI, prebuild and builds | Compatible patch applied; a fully clean tar 8.0.2 breaks the actual npm-template streaming API. |
| `decode-uri-component@0.2.2` | High | `query-string` used by Expo Router and React Navigation to parse URL/deep-link queries in the application | No fixed compatible CommonJS 0.2 release. ESM 0.5 is not a drop-in fix and the current audit also reports an advisory through 0.5.0. |
| `image-size@1.2.1` | High | Metro/build asset dimension parsing, including attacker-controlled image files incorporated into a build | Fixed newer major changes API/format handling; no untested major override. |
| `glob@7.2.3/13.0.7` | Moderate | React Native codegen, Jest coverage, filesystem traversal, Expo CLI/Metro/fingerprinting | Fully clearing current advisories requires changing upstream supported ranges/major APIs. |
| `minimatch@9.0.9/10.2.6` | Moderate | Expo CLI/fingerprinting, glob, TypeScript ESLint matching | Patch refresh removes older high-severity issues; remaining amplification/escape issues require newer majors outside consumers' ranges. |
| `uuid@3.4.0` under `@expo/ngrok` | Moderate | Development tunnel tooling, UUID buffer APIs | No compatible fixed version offered for this dependency; no forced major. This entry is absent with `--omit=dev`. |

The decoder is present in runtime navigation packages, unlike the build-only archive risk. Expo Router's default fork uses `URL.searchParams` instead of this query-string parser; no custom application parser was identified. It remains a latent runtime dependency risk, not a demonstrated exploitable default link route. Nano ID also executes at runtime, but has been patched. Supabase uses React Native's native WebSocket, not npm's Node `ws` implementation; the latter and development copies were patched too. A future compatible Router/navigation update is needed to remove the decoder finding. Build-only classification does not make malformed archives harmless.

Complete remaining **31-entry** full-audit inventory:

- Critical: none.
- High (6): `tar`, `decode-uri-component`, `query-string`, `@react-navigation/core`, `expo-router`, `image-size`.
- Moderate (25): `@expo/cli`, `@expo/fingerprint`, `@expo/ngrok`, `@jest/transform`, `@react-native/babel-plugin-codegen`, `@react-native/babel-preset`, `@react-native/codegen`, `@react-native/community-cli-plugin`, `@react-native/dev-middleware`, `@typescript-eslint/eslint-plugin`, `@typescript-eslint/parser`, `@typescript-eslint/type-utils`, `@typescript-eslint/typescript-estree`, `@typescript-eslint/utils`, `babel-jest`, `babel-plugin-istanbul`, `babel-preset-expo`, `chromium-edge-launcher`, `expo`, `glob`, `minimatch`, `react-native`, `rimraf`, `test-exclude`, `uuid`.

The omit-dev inventory is the same except for seven moderate entries: `@expo/ngrok`, `uuid`, and the five `@typescript-eslint/*` entries above. Expo and React Native carry CLI/codegen tooling as production dependencies, so `--omit=dev` does **not** mean every reported package executes in the mobile app.

## Verification

Executed locally with Node 26.7.0 and npm 11.19.0:

```sh
npm run test:dependencies
EXPO_NO_DOTENV=1 EXPO_NO_TELEMETRY=1 npx --no-install expo install --check
npm ls --all
npm audit --json
npm audit --omit=dev --json
```

- Dependency tests: seven pass, no TODO/skipped tests. Native/fallback extraction, npm-template streaming, and the basic traversal/hardlink fixtures pass on tar 7.5.24; newer tar attack classes remain unverified and reported by npm.
- Expo check: `Dependencies are up to date`.
- `npm ls --all`: exit 0, no dependency problems. Uninstalled optional/platform-specific packages are not missing required dependencies.
- Audits: counts above; both exit 1 because residual vulnerabilities remain.
- Full suite: **102 passed, zero failed/skipped/TODO**, on both Node 26.7.0 and Node 22.22.3.
- App TypeScript, shared billing TypeScript, Deno checks for both Edge Functions, and lint pass.
- Local iOS and Android production JS/Hermes bundle exports pass with dotenv loading disabled; these are not native signed builds or EAS builds.
- Installs used `--ignore-scripts`. No Xcode/Gradle native compilation, Windows native run, signing, real device purchase, deployment, or remote infrastructure change was performed.

The tests resolve Expo CLI from the installed Expo package, verify installed versions against the lockfile, run its actual archive utility in child processes, force the fallback without mocking tar, and exercise npm-template streaming, filtering, prefix stripping, filename rewriting, and checksum generation. They do not claim exhaustive exploit coverage.
