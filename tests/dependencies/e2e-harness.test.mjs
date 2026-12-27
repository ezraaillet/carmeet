import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const root = new URL('../../', import.meta.url);

test('E2E seed fails before network access without explicit backend credentials', () => {
  const result = spawnSync(process.execPath, ['scripts/e2e/seed.mjs'], {
    cwd: root, encoding: 'utf8', env: {},
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /E2E_SUPABASE_URL and E2E_SUPABASE_SERVICE_ROLE_KEY are required/);
});

test('E2E seed always refuses the known production project', () => {
  const result = spawnSync(process.execPath, ['scripts/e2e/seed.mjs'], {
    cwd: root, encoding: 'utf8', env: {
      E2E_SUPABASE_URL: 'https://ysrfvhvkkbodjpuacbdk.supabase.co',
      E2E_SUPABASE_SERVICE_ROLE_KEY: 'not-used',
      E2E_PROJECT_REF: 'ysrfvhvkkbodjpuacbdk',
      E2E_ALLOW_REMOTE_RESET: 'RESET-ysrfvhvkkbodjpuacbdk',
    },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Refusing to reset the known production Supabase project/);
});

test('E2E runner retains isolated artifacts and covers critical native entry points', async () => {
  const [ignored, packageJson, docs, login, privacy, friend, invite, moderation, account, recovery] = await Promise.all([
    readFile(new URL('.gitignore', root), 'utf8'),
    readFile(new URL('package.json', root), 'utf8').then(JSON.parse),
    readFile(new URL('docs/E2E_TESTING.md', root), 'utf8'),
    ...['helpers/login.yaml', 'flows/00_auth_privacy.yaml', 'flows/01_friend_request.yaml',
      'flows/02_private_invitation.yaml', 'flows/03_moderation.yaml',
      'flows/04_account_controls.yaml', 'flows/05_recovery_entry.yaml']
      .map(path => readFile(new URL(`.maestro/${path}`, root), 'utf8')),
  ]);
  assert.match(ignored, /\/\.e2e\//);
  assert.equal(packageJson.scripts['e2e:doctor'], 'node scripts/e2e/doctor.mjs');
  assert.equal(packageJson.scripts['e2e:ios'], 'node scripts/e2e/run-ios.mjs');
  for (const value of [login, privacy, friend, invite, moderation, account, recovery]) {
    assert.match(value, /appId: com\.ezraaillet\.cruizr/);
  }
  assert.match(docs, /Simulator Cannot Certify/);
  assert.match(privacy, /Privacy & Location/);
  assert.match(friend, /Accept friend request/);
  assert.match(invite, /Private meet invitation/);
  assert.match(moderation, /Moderation queue/);
  assert.match(account, /does NOT cancel an Apple subscription/);
  assert.match(recovery, /Reset password/);
});
