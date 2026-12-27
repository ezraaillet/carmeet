import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateReleaseEnvironment } from '../../scripts/release-preflight.mjs';
import { validateSupportConfiguration } from '../../features/support/supportLinks.ts';

// Synthetic fixtures only. These are not deployed keys, contacts or policies.
const fixture = {
  EXPO_PUBLIC_SUPABASE_URL: 'https://release-fixture.supabase.co',
  EXPO_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_fixture',
  EXPO_PUBLIC_REVENUECAT_IOS_API_KEY: 'appl_fixture',
  EXPO_PUBLIC_SUPPORT_URL: 'mailto:support@example.test',
};
const legacy = role => `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.fixture`;
const script = new URL('../../scripts/release-preflight.mjs', import.meta.url);
const run = (args = [], env = {}) => spawnSync(process.execPath, ['--experimental-strip-types', fileURLToPath(script), ...args], {
  env, encoding: 'utf8',
});

test('release preflight accepts public configuration and reuses optional hosted document rules', () => {
  assert.deepEqual(validateReleaseEnvironment(fixture), { valid: true, errors: [] });
  assert.equal(validateReleaseEnvironment({ ...fixture, EXPO_PUBLIC_SUPPORT_URL: 'https://example.test/support' }).valid, true);
  assert.equal(validateReleaseEnvironment({ ...fixture, EXPO_PUBLIC_SUPABASE_ANON_KEY: legacy('anon') }).valid, true);
  for (const name of ['EXPO_PUBLIC_PRIVACY_URL', 'EXPO_PUBLIC_TERMS_URL']) {
    assert.equal(validateReleaseEnvironment({ ...fixture, [name]: 'https://example.test/document' }).valid, true);
    for (const value of ['http://example.test', 'mailto:help@example.test', 'https://user:pass@example.test', ' ']) {
      const result = validateReleaseEnvironment({ ...fixture, [name]: value });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some(error => error.includes(name)));
    }
  }
});

test('support validation matches the app, including safe mailto queries and optional empty documents', () => {
  for (const value of ['https://example.test/support', 'mailto:support@example.test?subject=Help&body=App%20issue',
    'MAILTO:support@example.test', undefined, '', 'Configure before release', 'http://example.test',
    'https://user:pass@example.test', 'mailto:a@example.test?bcc=b@example.test',
    'mailto:a@example.test?subject=Help%0D%0ABcc%3Ab@example.test', 'mailto:a..b@example.test']) {
    const env = { ...fixture, EXPO_PUBLIC_SUPPORT_URL: value };
    assert.equal(validateReleaseEnvironment(env).valid, validateSupportConfiguration(env).valid, value);
  }
  for (const name of ['EXPO_PUBLIC_PRIVACY_URL', 'EXPO_PUBLIC_TERMS_URL']) {
    for (const value of [undefined, '']) assert.equal(validateReleaseEnvironment({ ...fixture, [name]: value }).valid, true);
  }
});

test('Configure before release is a blocker, never a fallback support contact', () => {
  for (const value of [undefined, '', 'Configure before release']) {
    const env = { ...fixture, EXPO_PUBLIC_SUPPORT_URL: value };
    if (value === undefined) delete env.EXPO_PUBLIC_SUPPORT_URL;
    for (const mode of [[], ['--submission'], ['--eas-build']]) {
      const result = run(mode, { ...env, EAS_BUILD_PROFILE: 'production' });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /EXPO_PUBLIC_SUPPORT_URL/);
      assert.doesNotMatch(result.stdout, /passed/);
    }
    const result = run(['--eas-build'], { ...env, EAS_BUILD_PROFILE: 'development' });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /skipped/);
  }
});

test('every required public value fails closed when missing or invalid', () => {
  for (const name of Object.keys(fixture)) {
    for (const value of [undefined, '', ' ', 'not-configured']) {
      const result = validateReleaseEnvironment({ ...fixture, [name]: value });
      assert.equal(result.valid, false, name);
      assert.ok(result.errors.some(error => error.includes(name)), name);
    }
  }
  for (const value of ['http://release-fixture.supabase.co', 'https://localhost', 'https://127.0.0.1',
    'https://example.com', 'https://project.internal', 'https://user:pass@release-fixture.supabase.co',
    'https://.', 'https://...', 'https://bad..host.org', 'https://bad_label.host.org', 'https://-bad.host.org']) {
    assert.equal(validateReleaseEnvironment({ ...fixture, EXPO_PUBLIC_SUPABASE_URL: value }).valid, false);
  }
  for (const value of ['test_fixture', 'goog_fixture', 'sk_fixture', 'appl_', 'appl_with space']) {
    assert.equal(validateReleaseEnvironment({ ...fixture, EXPO_PUBLIC_REVENUECAT_IOS_API_KEY: value }).valid, false);
  }
  for (const value of ['mailto:', 'mailto:bad-address', 'http://example.test', 'javascript:alert(1)', 'mailto:a@example.test?bcc=b@example.test']) {
    assert.equal(validateReleaseEnvironment({ ...fixture, EXPO_PUBLIC_SUPPORT_URL: value }).valid, false);
  }
  for (const value of ['sb_secret_fixture', 'sb_publishable_', legacy('service_role'), legacy('authenticated'), 'a.b.c']) {
    assert.equal(validateReleaseEnvironment({ ...fixture, EXPO_PUBLIC_SUPABASE_ANON_KEY: value }).valid, false);
  }
});

test('server credentials cannot appear under any public name and diagnostics never disclose values', () => {
  for (const extra of [
    { EXPO_PUBLIC_SUPABASE_SERVICE_ROLE_KEY: 'fixture-server-value' },
    { EXPO_PUBLIC_OTHER: 'sb_secret_fixture' },
    { EXPO_PUBLIC_OTHER: legacy('service_role') },
    { EXPO_PUBLIC_OTHER: 'sk_fixture' },
    { EXPO_PUBLIC_PRIVATE_KEY: 'fixture-server-value' },
  ]) {
    const env = { ...fixture, ...extra };
    assert.equal(validateReleaseEnvironment(env).valid, false);
    const result = run([], env);
    assert.equal(result.status, 1);
    for (const value of Object.values(env)) assert.ok(!`${result.stdout}${result.stderr}`.includes(value));
  }
  // Backend-only names are not read or required by this client configuration gate.
  assert.equal(validateReleaseEnvironment({ ...fixture, SUPABASE_SERVICE_ROLE_KEY: 'server-only-fixture' }).valid, true);
});

test('submission requires a public HTTPS privacy URL, while a native build can omit hosted documents', () => {
  assert.equal(validateReleaseEnvironment(fixture).valid, true);
  for (const value of [undefined, '', 'http://example.test', 'https://example.test/privacy', 'https://example.com/privacy',
    'https://localhost/privacy', 'https://192.168.1.1/privacy', 'https://[::1]/privacy',
    'https://policy.example.com./privacy', 'https://policy.local/privacy', 'https://bad..host.org/privacy']) {
    assert.equal(validateReleaseEnvironment({ ...fixture, EXPO_PUBLIC_PRIVACY_URL: value }, { submission: true }).valid, false);
  }
  const env = { ...fixture, EXPO_PUBLIC_PRIVACY_URL: 'https://policy.release-fixture.org/privacy' };
  assert.equal(validateReleaseEnvironment(env, { submission: true }).valid, true);
  assert.equal(run(['--submission'], env).status, 0);
  assert.equal(run(['--submission'], fixture).status, 1);
});

test('CLI checks process environment only, gates EAS production, and does not gate nonproduction exports', () => {
  assert.equal(run([], fixture).status, 0);
  const missing = run();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no dotenv or EAS environment was loaded/);
  for (const env of [{}, { EAS_BUILD_PROFILE: 'preview' }, { EAS_BUILD_PROFILE: 'development' }, { NODE_ENV: 'production' }]) {
    const result = run(['--eas-build'], env);
    assert.equal(result.status, 0); assert.match(result.stdout, /skipped/);
  }
  for (const name of ['EAS_BUILD_PROFILE', 'EAS_BUILD_ENVIRONMENT']) {
    assert.equal(run(['--eas-build'], { [name]: 'production' }).status, 1);
    assert.equal(run(['--eas-build'], { ...fixture, [name]: 'production' }).status, 0);
  }
  for (const args of [['--source-only'], ['--unknown'], ['--eas-build', '--submission']]) {
    const result = run(args);
    assert.equal(result.status, 1); assert.match(result.stderr, /Usage:/);
  }
});

test('package hook preserves the iOS toolchain check and test globs; image picking remains without microphone permission', async () => {
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts['eas-build-post-install'], 'node scripts/verify-ios-toolchain.mjs && node --experimental-strip-types scripts/release-preflight.mjs --eas-build');
  assert.equal(pkg.scripts['release:preflight'], 'node --experimental-strip-types scripts/release-preflight.mjs');
  for (const name of ['start', 'android', 'ios', 'web', 'test', 'test:dependencies', 'lint', 'typecheck', 'typecheck:billing']) {
    assert.doesNotMatch(pkg.scripts[name], /release-preflight|release:preflight/);
    assert.equal(pkg.scripts[`pre${name}`], undefined);
  }
  assert.equal(pkg.scripts.postinstall, undefined);
  for (const dir of ['billing', 'meets', 'map', 'cars', 'dependencies']) assert.ok(pkg.scripts.test.includes(`tests/${dir}/*.test.mjs`));
  const app = JSON.parse(await readFile(new URL('../../app.json', import.meta.url), 'utf8')).expo;
  const picker = app.plugins.find(plugin => Array.isArray(plugin) && plugin[0] === 'expo-image-picker');
  assert.equal(picker[1].microphonePermission, false);
  assert.match(picker[1].photosPermission, /photos/i);
  assert.notEqual(picker[1].photosPermission, false);
  const location = app.plugins.find(plugin => Array.isArray(plugin) && plugin[0] === 'expo-location')[1];
  assert.match(location.locationWhenInUsePermission, /precise/);
  assert.match(location.locationWhenInUsePermission, /off by default/);
  assert.match(location.locationAlwaysAndWhenInUsePermission, /last-known/);
  assert.match(location.locationAlwaysAndWhenInUsePermission, /visibility controls/);
  assert.match(location.locationAlwaysAndWhenInUsePermission, /signed-in session/);
});
