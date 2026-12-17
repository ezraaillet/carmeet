import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const migrations = new URL('../../supabase/migrations/', import.meta.url);
const source = await readFile(new URL('20260818160000_reconcile_revenuecat_billing.sql', migrations), 'utf8');
const previous = await readFile(new URL('20260818150000_add_billing_events.sql', migrations), 'utf8');
const baseline = await readFile(new URL('20260726000000_baseline_current_remote_schema.sql', migrations), 'utf8');
const oldGates = await readFile(new URL('20260809000000_secure_visibility_memberships_and_attendance.sql', migrations), 'utf8');
const rates = await readFile(new URL('20260818030000_add_action_rate_limits.sql', migrations), 'utf8');
const moderation = await readFile(new URL('20260818020000_add_abuse_prevention_moderation.sql', migrations), 'utf8');
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const future = '2099-01-01T00:00:00.000Z';
const past = '2000-01-01T00:00:00.000Z';
const free = user_id => ({ user_id, isPremium: false, environment: 'PRODUCTION', productId: null, expiresAt: null });
const paid = (user_id, changes = {}) => ({ user_id, isPremium: true, environment: 'PRODUCTION', productId: 'monthly', expiresAt: future, ...changes });
const event = (id, changes = {}) => ({ id, type: 'RENEWAL', environment: 'PRODUCTION', app_user_id: A, ...changes });

test('follow-up SQL preserves existing data and replaces all premium gates', () => {
  assert.doesNotMatch(source, /drop\s+(table|column)|truncate\s|delete\s+from/i);
  assert.match(source, /add column if not exists processed_at timestamptz/);
  assert.match(source, /default 'PRODUCTION'/);
  assert.match(source, /revoke all on function public\.reserve_billing_reconciliation[^;]+from public, anon, authenticated/);
  assert.match(source, /revoke all on function public\.apply_billing_reconciliation[^;]+from public, anon, authenticated/);
  for (const policy of ['Premium users can create meets', 'Premium users can update their own meets', 'Premium users can delete their own meets', 'Premium users can manage their own customizations']) {
    const definition = source.slice(source.indexOf(`create policy "${policy}"`)).split(';')[0];
    assert.match(definition, /has_active_premium/);
  }
  assert.match(source, /if is_account_restricted\(auth\.uid\(\)\)/);
  assert.match(source, /if not public\.has_active_premium\(auth\.uid\(\)\)/);
});

test('billing migration, atomic RPCs, and expiry-aware gates execute in PostgreSQL', async t => {
  const db = new PGlite();
  try {
    // Minimal application fixture, with the real original membership definition
    // and real moderation/rate-limit functions. No network or persisted DB.
    const membershipTable = baseline.match(/CREATE TABLE IF NOT EXISTS "public"\."user_memberships" \([\s\S]*?\n\);/)[0];
    const restrictionFunction = moderation.match(/create or replace function public\.is_account_restricted\([\s\S]*?\$\$;/i)[0];
    const originalCarFunction = oldGates.match(/create or replace function public\.enforce_free_car_limit\(\)[\s\S]*?\$\$;/i)[0];
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      create schema auth;
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
      grant usage on schema auth to authenticated, anon, service_role;
      grant execute on function auth.uid() to authenticated, anon, service_role;
      create table public.profiles(id uuid primary key);
      ${membershipTable}
      alter table public.user_memberships add primary key (id);
      alter table public.user_memberships add constraint user_memberships_user_id_key unique(user_id);
      alter table public.user_memberships add foreign key (user_id) references public.profiles(id) on delete cascade;
      alter table public.user_memberships enable row level security;
      grant all on public.user_memberships to authenticated, anon, service_role;
      create policy "Users can view their own membership" on public.user_memberships for select using(auth.uid() = user_id);
      create table public.cars(id uuid primary key default gen_random_uuid(), user_id uuid references public.profiles(id));
      ${originalCarFunction}
      create trigger enforce_free_car_limit before insert or update of user_id on public.cars
        for each row execute function public.enforce_free_car_limit();
      create table public.meets(
        id uuid primary key default gen_random_uuid(), title text not null, description text, cover_image_url text,
        location_name text, address text, latitude double precision, longitude double precision,
        start_time timestamptz, end_time timestamptz, created_by uuid, is_public boolean,
        max_attendees integer, status text, created_at timestamptz not null default now()
      );
      alter table public.meets enable row level security;
      grant all on public.meets to authenticated;
      create policy "Read meets" on public.meets for select to authenticated using(true);
      create table public.profile_customizations(id uuid primary key default gen_random_uuid(), user_id uuid, background_url text);
      alter table public.profile_customizations enable row level security;
      grant all on public.profile_customizations to authenticated;
      create table public.friend_requests(from_user_id uuid, created_at timestamptz default now());
      create table public.account_moderation(user_id uuid primary key, status text, expires_at timestamptz);
      ${restrictionFunction}
      ${rates}
      insert into public.profiles(id) values ('${A}'), ('${B}'), ('${C}');
    `);
    await db.exec(previous);
    // Simulate an old ledger row and a manual account BEFORE applying follow-up.
    await db.query(`insert into public.billing_events(event_id, provider, event_type, payload)
      values ('old-event', 'revenuecat', 'INITIAL_PURCHASE', '{}')`);
    await db.query(`insert into public.user_memberships(user_id, plan, status, provider)
      values ($1, 'premium', 'active', 'manual')`, [C]);
    await db.exec(source);
    const scalar = async (sql, args = []) => Object.values((await db.query(sql, args)).rows[0])[0];
    const reserve = async (ids = [A], id = null, env = 'PRODUCTION') => scalar('select public.reserve_billing_reconciliation($1::uuid[], $2, $3)', [ids, env, id]);
    const apply = async (reservation, snapshots, evt = null, env = 'PRODUCTION') => scalar(
      'select public.apply_billing_reconciliation($1, $2::jsonb, $3::jsonb, $4::jsonb)',
      [env, JSON.stringify(reservation.reservations), JSON.stringify(snapshots), evt && JSON.stringify(evt)],
    );
    const reset = async () => {
      await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);
        truncate public.user_memberships, public.billing_reconciliation_state, public.billing_events,
          public.cars, public.meets, public.profile_customizations, public.account_moderation;
        update public.billing_configuration set environment = 'PRODUCTION';`);
    };
    const asUser = async (id, fn) => {
      await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [id]);
      await db.exec('set role authenticated');
      try { return await fn(); } finally { await db.exec('reset role'); }
    };
    const createMeet = () => scalar(`select public.create_meet('Meeting', '', '', 'Here', '', 0, 0, now(), now() + interval '1 hour', true, null)`);

    await t.test('migration preserves manual memberships and old ledger entries', async () => {
      assert.equal(await scalar(`select plan from public.user_memberships where user_id = $1`, [C]), 'premium');
      assert.equal(await scalar(`select processed_at from public.billing_events where event_id = 'old-event'`), null);
      const reservation = await reserve([A], 'old-event');
      assert.equal((await apply(reservation, [paid(A)], event('old-event'))).applied, true);
      assert.ok(await scalar(`select processed_at from public.billing_events where event_id = 'old-event'`));
    });

    await t.test('empty RC snapshots preserve manual/null/other-provider memberships and accounts', async () => {
      await reset();
      await db.query(`insert into public.user_memberships(user_id, plan, status, provider) values
        ($1, 'premium', 'active', 'manual'), ($2, 'premium', 'active', null), ($3, 'premium', 'active', 'stripe')`, [A, B, C]);
      assert.equal((await apply(await reserve([A, B, C]), [free(A), free(B), free(C)])).applied, true);
      assert.equal(await scalar(`select count(*)::integer from public.user_memberships where plan = 'premium'`), 3);
      assert.equal(await scalar(`select count(*)::integer from public.profiles`), 3);
    });

    await t.test('atomic grant, revocation, retryable old event and duplicate processing', async () => {
      await reset();
      await db.query(`insert into public.billing_events(event_id, provider, event_type, payload) values ('retry', 'revenuecat', 'RENEWAL', '{}')`);
      const first = await reserve([A], 'retry');
      assert.deepEqual(await apply(first, [paid(A)], event('retry')), { applied: true });
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), true);
      assert.deepEqual(await reserve([A], 'retry'), { duplicate: true });
      assert.deepEqual(await apply(first, [free(A)], event('retry')), { duplicate: true });
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), true);
      assert.equal((await apply(await reserve([A], 'revoke'), [free(A)], event('revoke'))).applied, true);
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), false);
    });

    await t.test('failed member update rolls back the entire event and every membership', async () => {
      await reset();
      const reservation = await reserve([A, B], 'failed');
      await assert.rejects(apply(reservation, [paid(A), paid(B, { productId: 'untrusted' })], event('failed')), /Invalid billing product/);
      assert.equal(await scalar('select count(*)::integer from public.user_memberships'), 0);
      assert.equal(await scalar('select count(*)::integer from public.billing_events'), 0);
      assert.equal((await apply(reservation, [paid(A), paid(B)], event('failed'))).applied, true);
      assert.equal(await scalar('select count(*)::integer from public.user_memberships'), 2);
    });

    await t.test('delayed snapshots cannot overwrite a later reservation, even before later fetch completes', async () => {
      await reset();
      const delayed = await reserve([A], 'delayed');
      const newer = await reserve([A], 'newer');
      assert.deepEqual(await apply(delayed, [paid(A)], event('delayed')), { applied: false });
      assert.equal(await scalar('select count(*)::integer from public.user_memberships'), 0);
      assert.equal(await scalar(`select processed_at from public.billing_events where event_id = 'delayed'`), null);
      assert.deepEqual(await apply(newer, [free(A)], event('newer')), { applied: true });
      assert.deepEqual(await apply(delayed, [paid(A)], event('delayed')), { applied: false });
      assert.equal((await apply(await reserve([A], 'delayed'), [paid(A)], event('delayed'))).applied, true);
    });

    await t.test('one superseded transfer member aborts all members; fresh transfer batch revokes and grants independently', async () => {
      await reset();
      await apply(await reserve([A]), [paid(A)]);
      const transfer = await reserve([A, B], 'transfer');
      const concurrent = await reserve([B]);
      assert.deepEqual(await apply(transfer, [free(A), paid(B)], event('transfer', { type: 'TRANSFER' })), { applied: false });
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), true);
      assert.equal(await scalar('select public.has_active_premium($1)', [B]), false);
      await apply(concurrent, [free(B)]);
      assert.equal((await apply(await reserve([A, B], 'transfer'), [free(A), paid(B)], event('transfer', { type: 'TRANSFER' }))).applied, true);
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), false);
      assert.equal(await scalar('select public.has_active_premium($1)', [B]), true);
    });

    await t.test('RPC payload mismatches, duplicate members, TEST, and environments are rejected', async () => {
      await reset();
      const reservation = await reserve([A]);
      await assert.rejects(apply(reservation, [paid(B)]), /Invalid billing snapshot/);
      await assert.rejects(apply(reservation, [paid(A, { environment: 'SANDBOX' })]), /Invalid billing snapshot/);
      await assert.rejects(apply(reservation, [paid(A)], event('test', { type: 'TEST' })), /Invalid billing event/);
      await assert.rejects(apply(reservation, [paid(A)], event('temporary', { type: 'TEMPORARY_ENTITLEMENT_GRANT', environment: undefined })), /Invalid billing event/);
      await assert.rejects(apply(reservation, [paid(A)], event('missing', { environment: undefined })), /Invalid billing event/);
      await assert.rejects(apply(reservation, [paid(A)], event('unknown', { type: 'UNKNOWN', environment: undefined })), /Invalid billing event/);
      await assert.rejects(apply({ reservations: [reservation.reservations[0], reservation.reservations[0]] }, [paid(A), paid(A)]), /Invalid billing batch/);
      await assert.rejects(reserve([A], null, 'SANDBOX'), /environment mismatch/);
      await assert.rejects(apply(reservation, [paid(A)], null, 'SANDBOX'), /environment mismatch/);
      assert.equal(await scalar('select count(*)::integer from public.user_memberships'), 0);
    });

    await t.test('environment-less transfers/aliases use only pinned environment and preserve original event payload', async () => {
      for (const environment of ['PRODUCTION', 'SANDBOX']) {
        await reset();
        await db.query('update public.billing_configuration set environment = $1', [environment]);
        for (const type of ['TRANSFER', 'SUBSCRIBER_ALIAS']) {
          const evt = event(`${type}-${environment}`, { type, environment: undefined, transferred_from: [A], transferred_to: [B] });
          const reservation = await reserve([A, B], evt.id, environment);
          assert.equal((await apply(reservation, [
            { ...free(A), environment }, paid(B, { environment }),
          ], evt, environment)).applied, true);
          const payload = await scalar('select payload from public.billing_events where event_id = $1', [evt.id]);
          assert.deepEqual(payload, JSON.parse(JSON.stringify({ event: evt })));
          assert.equal(Object.hasOwn(payload.event, 'environment'), false);
          assert.equal(await scalar('select billing_environment from public.user_memberships where user_id = $1', [B]), environment);
          const wrong = environment === 'PRODUCTION' ? 'SANDBOX' : 'PRODUCTION';
          await assert.rejects(apply(await reserve([B], null, environment), [paid(B, { environment })], event('wrong', { type, environment: wrong }), environment), /Invalid billing event/);
        }
      }
    });

    await t.test('finite verification leases are persisted as access deadlines and expire without webhook delivery', async () => {
      await reset();
      const lease = new Date(Date.now() + 5 * 60_000).toISOString();
      await apply(await reserve([A]), [paid(A, { expiresAt: lease })]);
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), true);
      assert.equal((await scalar('select current_period_end from public.user_memberships where user_id = $1', [A])).toISOString(), lease);
      await db.query('update public.user_memberships set current_period_end = clock_timestamp() - interval \'1 second\' where user_id = $1', [A]);
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), false);
      await assert.rejects(apply(await reserve([A]), [paid(A, { expiresAt: null })]), /Invalid billing product/);
    });

    await t.test('only service_role can call reconciliation RPCs; clients cannot pin environment or billing metadata', async () => {
      await reset();
      await asUser(A, async () => {
        await assert.rejects(reserve([A]), /permission denied/);
        await assert.rejects(apply({ reservations: [] }, []), /permission denied/);
        await assert.rejects(db.exec(`update public.billing_configuration set environment = 'SANDBOX'`), /permission denied/);
        await assert.rejects(db.query(`insert into public.user_memberships(user_id, plan, status, billing_environment, billing_provider)
          values ($1, 'free', 'active', 'PRODUCTION', 'revenuecat')`, [A]), /row-level security/);
        await db.query(`insert into public.user_memberships(user_id, plan, status) values ($1, 'free', 'active')`, [A]);
        await assert.rejects(db.query(`insert into public.user_memberships(user_id, plan, status) values ($1, 'premium', 'active')`, [B]), /row-level security/);
      });
      await db.exec('set role service_role');
      try { assert.ok((await reserve([A])).reservations.length); }
      finally { await db.exec('reset role'); }
    });

    await t.test('unknown local IDs are excluded; generations are one-use', async () => {
      await reset();
      const result = await reserve([A, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd']);
      assert.equal(result.reservations.length, 1);
      assert.equal((await apply(result, [paid(A)])).applied, true);
      assert.equal((await apply(result, [free(A)])).applied, false);
    });

    await t.test('expiry-aware helper supports manual and RC lifetime, rejects unverified/expired/wrong environment RC', async () => {
      await reset();
      await db.query(`insert into public.user_memberships(user_id, plan, status, provider) values ($1, 'premium', 'active', 'manual')`, [A]);
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), true);
      await db.query(`update public.user_memberships set current_period_end = $1 where user_id = $2`, [past, A]);
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), false);
      await apply(await reserve([A]), [paid(A, { productId: 'lifetime', expiresAt: null })]);
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), true);
      await db.query(`update public.user_memberships set billing_environment = null where user_id = $1`, [A]);
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), false);
      await db.query(`update public.user_memberships set billing_environment = 'SANDBOX' where user_id = $1`, [A]);
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), false);
      await db.query(`update public.user_memberships set billing_environment = 'PRODUCTION', provider_product_id = 'monthly' where user_id = $1`, [A]);
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), false);
      await apply(await reserve([A]), [paid(A, { expiresAt: past })]);
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), false);
    });

    await t.test('separate sandbox project requires both server environment and explicit administrator pin', async () => {
      await reset();
      await db.exec(`update public.billing_configuration set environment = 'SANDBOX'`);
      const reservation = await reserve([A], null, 'SANDBOX');
      assert.equal((await apply(reservation, [paid(A, { environment: 'SANDBOX' })], null, 'SANDBOX')).applied, true);
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), true);
      await assert.rejects(reserve([A]), /environment mismatch/);
      await db.exec(`update public.billing_configuration set environment = 'PRODUCTION'`);
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), false);
    });

    await t.test('car/customization/meet SQL gates reject expired premium; create_meet preserves moderation and rate limits', async () => {
      await reset();
      await apply(await reserve([A]), [paid(A)]);
      await asUser(A, createMeet);
      await asUser(A, () => db.query('insert into public.profile_customizations(user_id) values ($1)', [A]));
      await db.query('insert into public.cars(user_id) values ($1), ($1)', [A]);
      // Simulate expiry without a webhook, leaving plan/status premium/active.
      await db.query(`update public.user_memberships set current_period_end = $1 where user_id = $2`, [past, A]);
      await asUser(A, async () => {
        await assert.rejects(createMeet(), /Premium membership required/);
        await assert.rejects(db.query('insert into public.profile_customizations(user_id) values ($1)', [A]), /row-level security/);
        await assert.rejects(db.query(`insert into public.meets(title, created_by) values ('Direct', $1)`, [A]), /row-level security/);
        assert.equal((await db.query(`update public.meets set title = 'Changed' where created_by = $1 returning id`, [A])).rows.length, 0);
        assert.equal((await db.query(`delete from public.meets where created_by = $1 returning id`, [A])).rows.length, 0);
      });
      await assert.rejects(db.query('insert into public.cars(user_id) values ($1)', [A]), /Premium is required/);
      await apply(await reserve([A]), [paid(A)]);
      await db.query(`insert into public.account_moderation(user_id, status) values ($1, 'banned')`, [A]);
      await asUser(A, () => assert.rejects(createMeet(), /Account is restricted/));
      await db.exec('truncate public.account_moderation, public.meets');
      for (let i = 0; i < 10; i++) await asUser(A, createMeet);
      await asUser(A, () => assert.rejects(createMeet(), /Meet creation limit reached/));
    });
  } finally { await db.close(); }
});
