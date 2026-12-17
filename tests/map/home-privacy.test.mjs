import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const migration = await readFile(new URL('../../supabase/migrations/20260818190000_home_privacy_zone.sql', import.meta.url), 'utf8');

test('home privacy data is stored outside public profiles with owner-only RLS', () => {
  assert.match(migration, /create table if not exists public\.user_home_privacy/);
  assert.match(migration, /references public\.profiles\(id\) on delete cascade/);
  assert.match(migration, /alter table public\.user_home_privacy enable row level security/);
  assert.match(migration, /auth\.uid\(\) = user_id/);
  assert.doesNotMatch(migration, /alter table public\.profiles[\s\S]*home_privacy_/i);
});

test('public nearby discovery excludes locations inside the home privacy zone', () => {
  assert.match(migration, /left join public\.user_home_privacy h on h\.user_id = l\.user_id/);
  assert.match(migration, /not \([\s\S]*h\.user_id is not null[\s\S]*<= h\.radius_m/);
  assert.match(migration, /grant execute on function public\.get_nearby_public_locations/);
});
