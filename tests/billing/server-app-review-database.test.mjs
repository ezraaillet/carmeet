import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createReconcileHandler, createWebhookHandler } from '../../supabase/functions/_shared/billing.ts';

const directory = new URL('../../supabase/migrations/', import.meta.url);
const sql = name => readFile(new URL(name, directory), 'utf8');
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const free = { isPremium: false, environment: 'PRODUCTION', productId: null, expiresAt: null };
const sandbox = (productId = 'lifetime', expiresAt = new Date(Date.now() + 900_000).toISOString()) =>
  ({ isPremium: true, environment: 'SANDBOX', productId, expiresAt });
const production = { isPremium: true, environment: 'PRODUCTION', productId: 'lifetime', expiresAt: null };

test('App Review migration executes real PostgreSQL resource and reconciliation boundaries', async t => {
  const db = new PGlite();
  try {
    const baseline = await sql('20260726000000_baseline_current_remote_schema.sql');
    const tables = ['profiles', 'cars', 'meets', 'meet_attendees', 'profile_customizations', 'user_memberships', 'friend_requests', 'friendships', 'locations'];
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create publication supabase_realtime;
      create schema auth; create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid; $$;
      grant usage on schema auth to anon, authenticated, service_role;
      create type public.relationship_status as enum ('pending', 'accepted', 'declined');
      ${tables.map(table => baseline.match(new RegExp(`CREATE TABLE IF NOT EXISTS "public"\\."${table}" \\([\\s\\S]*?\\n\\);`))[0]).join('\n')}
      ${tables.filter(table => !['profile_customizations', 'locations'].includes(table)).map(table => `alter table public.${table} add primary key(id);`).join('\n')}
      alter table public.profile_customizations add primary key(user_id);
      alter table public.locations add primary key(user_id);
      alter table public.user_memberships add unique(user_id);
      alter table public.meet_attendees add unique(meet_id, user_id);
      alter table public.meet_attendees add foreign key(meet_id) references public.meets(id) on delete cascade;
      create function public.set_updated_at() returns trigger language plpgsql as $$ begin new.updated_at := now(); return new; end; $$;
      ${baseline.match(/CREATE OR REPLACE TRIGGER "set_meets_updated_at"[^;]+;/)[0]}
      -- PGlite has no pgcrypto. These test-only shims let the unchanged real link
      -- RPCs execute; production still uses extensions.pgcrypto, never these.
      create schema extensions;
      create function extensions.digest(text, text) returns bytea language sql as $$ select sha256(convert_to($1, 'UTF8')); $$;
      create function extensions.gen_random_bytes(integer) returns bytea language sql as $$ select substring(decode(repeat(md5(random()::text), 10), 'hex') from 1 for $1); $$;
      ${tables.map(table => `alter table public.${table} enable row level security;`).join('\n')}
      create policy "Users can view their own membership" on public.user_memberships for select using(user_id = auth.uid());
      create policy "Users can insert their own cars" on public.cars for insert with check(user_id = auth.uid());
      create policy "Users can update their own cars" on public.cars for update using(user_id = auth.uid()) with check(user_id = auth.uid());
      create policy "Users can delete their own cars" on public.cars for delete using(user_id = auth.uid());
      insert into auth.users values ('${A}'), ('${B}'), ('${C}');
      insert into public.profiles(id) values ('${A}'), ('${B}'), ('${C}');
    `);
    for (const name of [
      '20260809000000_secure_visibility_memberships_and_attendance.sql',
      '20260809030000_add_push_notifications.sql',
      '20260811000000_add_user_blocks.sql',
      '20260813000000_fix_block_meet_rls_recursion.sql',
      '20260818000000_add_content_reports.sql',
      '20260818020000_add_abuse_prevention_moderation.sql',
      '20260818030000_add_action_rate_limits.sql',
      '20260818040000_fix_suspend_moderation_action.sql',
      '20260818050000_fix_warn_moderation_action.sql',
      '20260818060000_allow_moderator_enforcement_actions.sql',
      '20260818070000_notify_moderation_actions.sql',
      '20260818080000_add_private_meet_invites.sql',
      '20260818090000_fix_direct_meet_invitation_requests.sql',
      '20260818110000_fix_invite_link_crypto_schema.sql',
      '20260818120000_add_meet_invitation_notifications.sql',
      '20260818150000_add_billing_events.sql',
      '20260818160000_reconcile_revenuecat_billing.sql',
    ]) await db.exec(await sql(name));
    await db.exec(`${tables.map(table => `grant select, insert, update, delete on public.${table} to authenticated;`).join('\n')}
      grant select, insert, update, delete on public.meet_invitations, public.meet_invite_links to authenticated;
      insert into public.user_memberships(user_id, plan, status, provider) values ('${C}', 'premium', 'active', 'manual');
      insert into public.user_memberships(user_id, plan, status, provider, billing_provider, billing_environment, billing_entitlement_id, provider_product_id)
        values ('${B}', 'premium', 'active', 'revenuecat', 'revenuecat', 'SANDBOX', 'premium', 'lifetime');
      insert into public.cars(user_id, make, model) values ('${A}', 'Real', 'Existing');
      insert into public.profile_customizations(user_id, theme) values ('${C}', 'original');`);
    const migration = await sql('20260818170000_app_review_billing.sql');
    assert.doesNotMatch(migration, /drop\s+(table|column)|truncate\s|delete\s+from/i);
    await db.exec(migration);
    await db.exec(await sql('20260818180000_idempotent_meet_creation.sql'));
    const scalar = async (query, args = []) => Object.values((await db.query(query, args)).rows[0] ?? {})[0];
    const asUser = async (id, fn) => {
      await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [id]);
      await db.exec('set role authenticated');
      try { return await fn(); } finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false)`); }
    };
    const reserve = async (ids = [A], eventId = null, environment = 'PRODUCTION') => scalar(
      'select public.reserve_billing_reconciliation($1::uuid[], $2, $3)', [ids, environment, eventId]);
    const apply = async (reservation, snapshots, event = null, environment = 'PRODUCTION') => scalar(
      'select public.apply_billing_reconciliation($1, $2::jsonb, $3::jsonb, $4::jsonb)',
      [environment, JSON.stringify(reservation.reservations), JSON.stringify(snapshots), event && JSON.stringify(event)]);
    const snapshot = (id, test = sandbox(), prod = free) => ({ user_id: id, ...prod, sandboxAccess: test });
    const grant = async (id, test = sandbox(), prod = free) => apply(await reserve([id]), [snapshot(id, test, prod)]);
    const createMeet = (publicMeet = true) => scalar(`select to_jsonb(public.create_meet('Test meet', '', '', 'Here', '', 0, 0,
      now(), now() + interval '1 hour', $1, null))`, [publicMeet]);

    await t.test('no migration promotion or existing data reclassification; manual paid remains strict production', async () => {
      assert.equal(await scalar(`select public.has_active_premium('${C}')`), true);
      assert.equal(await scalar(`select is_sandbox from public.cars where user_id = '${A}'`), false);
      assert.equal(await scalar(`select theme from public.profile_customizations where user_id = '${C}'`), 'original');
      assert.equal(await scalar(`select public.has_active_premium('${B}')`), false);
      assert.equal(await scalar(`select plan from public.user_memberships where user_id = '${B}'`), 'premium');
      assert.equal(await scalar('select count(*)::integer from public.sandbox_billing_access'), 0);
    });

    await t.test('sandbox outage allows free verification and lifetime refunds; manual hydration is never purchase proof', async () => {
      await grant(B, null, production);
      for (const id of [A, B, C]) {
        const handler = createReconcileHandler({
          log: () => {},
          config: { environment: 'PRODUCTION', apiKey: 'sk_test', projectId: 'projTest', webhookAuth: '' },
          db: {
            auth: { getUser: async () => ({ data: { user: { id } }, error: null }) },
            rpc: async (name, args) => ({ error: null, data: name === 'reserve_billing_reconciliation'
              ? await reserve(args.p_user_ids, args.p_event_id, args.p_environment)
              : await apply({ reservations: args.p_reservations }, args.p_snapshots, args.p_event, args.p_environment) }),
          },
          fetch: async input => {
            const url = new URL(input);
            if (url.searchParams.get('environment') === 'sandbox') return new Response('unavailable', { status: 503 });
            const items = id === B && url.pathname.endsWith('/purchases') ? [{
              object: 'purchase', id: 'refundedLifetime', customer_id: B,
              environment: 'production', store: 'app_store', status: 'refunded',
            }] : [];
            return Response.json({ object: 'list', items, next_page: null });
          },
        });
        const response = await handler(new Request('https://local/reconcile-billing', {
          method: 'POST', headers: { authorization: 'Bearer valid-session' },
        }));
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { ...free, accessScope: 'none' });
      }
      assert.equal(await scalar(`select public.has_active_premium('${B}')`), false);
      assert.equal(await scalar(`select status from public.user_memberships where user_id = '${B}'`), 'inactive');
      assert.equal(await scalar('select count(*)::integer from public.sandbox_billing_access'), 0);
      assert.equal(await scalar(`select provider from public.user_memberships where user_id = '${C}'`), 'manual');
      assert.deepEqual(await asUser(C, () => scalar('select public.get_my_billing_access()')),
        { isPremium: true, environment: 'PRODUCTION', productId: null, expiresAt: null, accessScope: 'production' });
      const noPurchase = await apply(await reserve([C]), [snapshot(C, { ...free, environment: 'SANDBOX' })]);
      assert.deepEqual(noPurchase.snapshots, [{ user_id: C, ...free, accessScope: 'none' }]);
      assert.equal(await scalar(`select public.has_active_premium('${C}')`), true);
    });

    await t.test('monthly/yearly/lifetime leases never enter memberships, renew, clamp and expire independently', async () => {
      for (const product of ['monthly', 'yearly', 'lifetime']) {
        await grant(A, sandbox(product, '2099-01-01T00:00:00Z'));
        assert.equal(await scalar(`select public.has_active_premium('${A}')`), false);
        assert.equal(await scalar(`select public.has_sandbox_premium('${A}')`), true);
        assert.equal(await scalar(`select public.has_feature_premium('${A}')`), true);
        assert.equal(await scalar(`select count(*)::integer from public.user_memberships where user_id = '${A}' and plan = 'premium'`), 0);
        assert.equal(await scalar(`select expires_at <= verified_at + interval '15 minutes' from public.sandbox_billing_access where user_id = '${A}'`), true);
        const result = await asUser(A, () => scalar('select public.get_my_billing_access()'));
        assert.equal(result.accessScope, 'sandbox'); assert.equal(result.productId, product);
      }
      await db.exec(`update public.sandbox_billing_access set expires_at = now() - interval '1 second' where user_id = '${A}'`);
      assert.equal(await scalar(`select public.has_feature_premium('${A}')`), false);
      assert.equal((await asUser(A, () => scalar('select public.get_my_billing_access()'))).accessScope, 'none');
      await grant(A);
    });

    await t.test('client cannot forge grants, environment, configuration, scope or RPC ownership', async () => {
      await asUser(A, async () => {
        await assert.rejects(db.exec(`update public.sandbox_billing_access set expires_at = '2099-01-01'`), /permission denied/);
        await assert.rejects(db.exec(`update public.billing_configuration set sandbox_enabled = false`), /permission denied/);
        await assert.rejects(reserve(), /permission denied/);
        await assert.rejects(db.exec('select billing_private.can_access_meet(gen_random_uuid())'), /permission denied/);
        assert.equal(await scalar(`select count(*)::integer from public.sandbox_billing_access where user_id = '${B}'`), 0);
      });
      await assert.rejects(grant(A, sandbox('lifetime', null)), /Invalid sandbox lease/);
      await assert.rejects(apply(await reserve(), [{ ...snapshot(A), environment: 'SANDBOX' }]), /Invalid billing snapshot/);
    });

    await t.test('sandbox event cannot downgrade verified production; production wins the own-session RPC', async () => {
      const evt = { id: 'sandbox-refund-with-production', type: 'EXPIRATION', environment: 'SANDBOX' };
      assert.equal((await apply(await reserve([B], evt.id), [snapshot(B, { ...free, environment: 'SANDBOX' }, production)], evt)).applied, true);
      assert.equal(await scalar(`select public.has_active_premium('${B}')`), true);
      assert.equal((await asUser(B, () => scalar('select public.get_my_billing_access()'))).accessScope, 'production');
      await grant(B, sandbox(), production);
      assert.equal((await asUser(B, () => scalar('select public.get_my_billing_access()'))).accessScope, 'production');
    });

    await t.test('leases and event ledger update atomically with one-use generations and transfers', async () => {
      const stale = await reserve([A, B], 'stale-test');
      await reserve([B]);
      assert.deepEqual(await apply(stale, [snapshot(A), snapshot(B)], { id: 'stale-test', type: 'TRANSFER' }), { applied: false });
      const batch = await reserve([A, B], 'test-transfer');
      await assert.rejects(apply(batch, [snapshot(A), snapshot(B, sandbox('invalid'))], { id: 'test-transfer', type: 'TRANSFER' }), /Invalid sandbox lease/);
      assert.equal(await scalar(`select count(*)::integer from public.billing_events where event_id = 'test-transfer'`), 0);
      assert.equal((await apply(batch, [snapshot(A, { ...free, environment: 'SANDBOX' }), snapshot(B)], { id: 'test-transfer', type: 'TRANSFER' })).applied, true);
      assert.equal(await scalar(`select public.has_sandbox_premium('${A}')`), false);
      assert.equal(await scalar(`select public.has_sandbox_premium('${B}')`), true);
      assert.equal((await reserve([A, B], 'test-transfer')).duplicate, true);
      await grant(A); await grant(B);
    });

    await t.test('verified sandbox refund and expiry revoke only the independent test lease', async () => {
      for (const type of ['CANCELLATION', 'EXPIRATION']) {
        await grant(A, sandbox(), production);
        const evt = { id: `test-${type}`, type, environment: 'SANDBOX' };
        await apply(await reserve([A], evt.id), [snapshot(A, { ...free, environment: 'SANDBOX' }, production)], evt);
        assert.equal(await scalar(`select public.has_sandbox_premium('${A}')`), false);
        assert.equal(await scalar(`select public.has_active_premium('${A}')`), true);
      }
      await grant(A);
    });

    await t.test('missing sandbox transfer verification preserves every lease without granting or renewing either side', async () => {
      await grant(A, sandbox(), production);
      await grant(B);
      const leases = (await db.query('select user_id, to_jsonb(s) as lease from public.sandbox_billing_access s order by user_id')).rows;
      const evt = { id: 'outage-transfer', type: 'TRANSFER' };
      const result = await apply(await reserve([A, B], evt.id), [snapshot(A, null), snapshot(B, null, production)], evt);
      assert.equal(result.applied, true);
      assert.equal(await scalar(`select public.has_active_premium('${A}')`), false);
      assert.equal(await scalar(`select public.has_active_premium('${B}')`), true);
      assert.deepEqual((await db.query('select user_id, to_jsonb(s) as lease from public.sandbox_billing_access s order by user_id')).rows, leases);
      assert.equal(result.snapshots[0].accessScope, 'sandbox');
      assert.equal(result.snapshots[0].expiresAt, leases.find(row => row.user_id === A).lease.expires_at);
      assert.equal((await reserve([A, B], evt.id)).duplicate, true);
      await db.exec(`update public.sandbox_billing_access set expires_at = now() - interval '1 second' where user_id = '${A}'`);
      assert.equal((await grant(A, null)).snapshots[0].accessScope, 'none');
      await grant(A); await grant(B);
    });

    let testMeet; let privateMeet; let realMeet; let token;
    await t.test('sandbox hosts create only marked bounded test meets; real attendance remains free', async () => {
      realMeet = await asUser(C, createMeet);
      testMeet = await asUser(A, createMeet);
      privateMeet = await asUser(A, () => createMeet(false));
      assert.equal(testMeet.is_sandbox, true); assert.equal(realMeet.is_sandbox, false);
      const third = await asUser(A, createMeet);
      await asUser(A, () => assert.rejects(createMeet(), /Sandbox active meet limit/));
      await asUser(A, () => db.query(`update public.meets set status = 'cancelled' where id = $1`, [third.id]));
      await asUser(C, () => scalar(`select public.set_meet_attendance($1, 'going')`, [realMeet.id]));
      await asUser(A, () => scalar(`select public.set_meet_attendance($1, 'going')`, [realMeet.id]));
      assert.equal(await scalar(`select count(*)::integer from public.meet_attendees where meet_id = $1`, [realMeet.id]), 2);
      await asUser(A, () => assert.rejects(db.query(`update public.meets set is_sandbox = false where id = $1`, [testMeet.id]), /immutable/));
    });

    await t.test('restrictive RLS and security-definer access helper hide sandbox meets from real/anonymous users', async () => {
      // Deliberately permissive extra policy must not punch through the boundary.
      await db.exec('create policy "Broad legacy feed" on public.meets for select using(true)');
      await asUser(C, async () => {
        assert.equal(await scalar('select count(*)::integer from public.meets where id = $1', [testMeet.id]), 0);
        assert.equal(await scalar('select public.can_access_meet($1)', [testMeet.id]), false);
      });
      await asUser(B, async () => assert.equal(await scalar('select public.can_access_meet($1)', [testMeet.id]), true));
      await db.exec('grant select on public.meets to anon; set role anon');
      try { assert.equal(await scalar('select count(*)::integer from public.meets where id = $1', [testMeet.id]), 0); }
      finally { await db.exec('reset role'); }
    });

    await t.test('attendance, invitations, links, approvals, responses and removal enforce cohort at RPC boundary', async () => {
      await asUser(C, () => assert.rejects(scalar(`select public.set_meet_attendance($1, 'going')`, [testMeet.id]), /Sandbox cohort/));
      await asUser(A, () => assert.rejects(scalar('select public.create_meet_invitation($1, $2)', [privateMeet.id, C]), /Sandbox cohort/));
      await asUser(A, () => scalar('select public.create_meet_invitation($1, $2)', [privateMeet.id, B]));
      await asUser(B, () => assert.rejects(db.query(`insert into public.meet_invitations(meet_id, invitee_id, invited_by) values ($1, $2, $3)`,
        [privateMeet.id, A, B]), /Sandbox resource host/));
      token = await asUser(A, () => scalar('select public.create_meet_invite_link($1)', [privateMeet.id]));
      await asUser(C, () => assert.rejects(scalar('select public.redeem_meet_invite_link($1)', [token]), /Sandbox cohort/));
      await asUser(B, () => scalar('select public.redeem_meet_invite_link($1)', [token]));
      await asUser(B, () => scalar(`select public.respond_meet_invitation($1, 'accepted')`, [privateMeet.id]));
      await asUser(A, () => scalar(`select public.approve_meet_attendee($1, $2, 'going')`, [privateMeet.id, B]));
      await asUser(B, () => scalar(`select public.set_meet_attendance($1, 'interested')`, [privateMeet.id]));
      await asUser(A, () => assert.rejects(scalar(`select public.approve_meet_attendee($1, $2, 'going')`, [privateMeet.id, C]), /Sandbox cohort/));
      await asUser(A, () => assert.rejects(scalar('select public.remove_meet_attendee($1, $2)', [privateMeet.id, C]), /Sandbox cohort/));
      await asUser(A, () => scalar('select public.remove_meet_attendee($1, $2)', [privateMeet.id, B]));
      await asUser(A, () => db.query(`update public.meets set location_name = 'Changed' where id = $1`, [testMeet.id]));
      assert.equal(await scalar(`select count(*)::integer from public.notification_events where data->>'meet_id' = any($1::text[])`, [[testMeet.id, privateMeet.id]]), 0);
      assert.ok(await scalar(`select count(*)::integer from public.notification_events where data->>'meet_id' = $1`, [realMeet.id]));
    });

    await t.test('existing private approval/capacity semantics and original RPC defaults are preserved', async () => {
      await asUser(A, () => scalar('select public.create_meet_invitation($1, $2)', [privateMeet.id, B]));
      await asUser(B, () => assert.rejects(scalar(`select public.set_meet_attendance($1, 'going')`, [privateMeet.id]), /awaiting host approval/));
      await asUser(A, () => scalar('select public.approve_meet_attendee($1, $2)', [privateMeet.id, B]));
      await asUser(A, () => db.query('update public.meets set max_attendees = 1 where id = $1', [testMeet.id]));
      await asUser(B, () => scalar(`select public.set_meet_attendance($1, 'going')`, [testMeet.id]));
      await asUser(A, () => assert.rejects(scalar(`select public.set_meet_attendance($1, 'going')`, [testMeet.id]), /meet is full/));
      await asUser(A, () => scalar('select public.remove_meet_attendee($1, $2)', [testMeet.id, B]));
    });

    await t.test('sandbox entitlement cannot manage former paid real meets or paid customization', async () => {
      await grant(B, null, production);
      const former = await asUser(B, () => createMeet(false));
      await asUser(B, () => db.query(`insert into public.profile_customizations(user_id, theme) values ($1, 'real')`, [B]));
      await grant(B);
      await asUser(B, async () => {
        assert.equal((await db.query(`update public.meets set title = 'Changed' where id = $1 returning id`, [former.id])).rows.length, 0);
        assert.equal((await db.query('delete from public.meets where id = $1 returning id', [former.id])).rows.length, 0);
        await assert.rejects(scalar('select public.create_meet_invite_link($1)', [former.id]), /Production premium/);
        await assert.rejects(scalar('select public.remove_meet_attendee($1, $2)', [former.id, A]), /Production premium/);
        assert.equal((await db.query(`update public.profile_customizations set theme = 'test' where user_id = $1 returning user_id`, [B])).rows.length, 0);
        assert.equal((await db.query('delete from public.profile_customizations where user_id = $1 returning user_id', [B])).rows.length, 0);
      });
      assert.equal(await scalar('select theme from public.profile_customizations where user_id = $1', [B]), 'real');
    });

    await t.test('test cars and customization are marked, hidden, bounded and never promoted after production purchase', async () => {
      await asUser(A, async () => {
        for (let i = 0; i < 4; i++) await db.query(`insert into public.cars(user_id, make, model) values ($1, 'Test', 'Car')`, [A]);
        await assert.rejects(db.query(`insert into public.cars(user_id, make, model) values ($1, 'Test', 'Overflow')`, [A]), /Sandbox garage limit/);
        await db.query(`insert into public.profile_customizations(user_id, theme) values ($1, 'test')`, [A]);
      });
      assert.equal(await scalar(`select count(*)::integer from public.cars where user_id = '${A}' and is_sandbox`), 4);
      await asUser(C, async () => {
        assert.equal(await scalar(`select count(*)::integer from public.cars where user_id = '${A}'`), 1);
        assert.equal(await scalar(`select count(*)::integer from public.profile_customizations where user_id = '${A}'`), 0);
      });
      await grant(A, null, production);
      assert.equal(await scalar(`select count(*)::integer from public.cars where user_id = '${A}' and is_sandbox`), 4);
      await asUser(A, () => assert.rejects(db.query(`update public.cars set is_sandbox = false where user_id = '${A}' and is_sandbox`), /immutable/));
      await grant(A);
    });

    await t.test('production owners can delete expired sandbox customization and explicitly recreate production data', async () => {
      await db.exec(`update public.sandbox_billing_access set expires_at = now() - interval '1 second' where user_id = '${A}'`);
      await asUser(A, async () => {
        assert.equal((await db.query('delete from public.profile_customizations where user_id = $1 returning user_id', [A])).rows.length, 0);
      });
      await grant(A, null, production);
      assert.equal(await scalar(`select public.has_sandbox_premium('${A}')`), false);
      assert.equal(await scalar(`select is_sandbox from public.profile_customizations where user_id = '${A}'`), true);
      await asUser(C, async () => {
        assert.equal((await db.query('delete from public.profile_customizations where user_id = $1 returning user_id', [A])).rows.length, 0);
      });
      await asUser(A, async () => {
        assert.equal((await db.query('update public.profile_customizations set is_sandbox = false where user_id = $1 returning user_id', [A])).rows.length, 0);
        const removed = await db.query('delete from public.profile_customizations where user_id = $1 returning is_sandbox', [A]);
        assert.deepEqual(removed.rows, [{ is_sandbox: true }]);
        await db.query(`insert into public.profile_customizations(user_id, theme) values ($1, 'real replacement')`, [A]);
      });
      assert.deepEqual((await db.query('select is_sandbox, theme from public.profile_customizations where user_id = $1', [A])).rows,
        [{ is_sandbox: false, theme: 'real replacement' }]);
      await grant(A);
    });

    await t.test('expiry/refund revokes test surfaces without webhook and database kill switch is immediate', async () => {
      await grant(B);
      await db.exec(`update public.sandbox_billing_access set expires_at = now() - interval '1 second' where user_id = '${B}'`);
      await asUser(B, async () => {
        assert.equal(await scalar('select public.can_access_meet($1)', [testMeet.id]), false);
        await assert.rejects(scalar('select public.redeem_meet_invite_link($1)', [token]), /Sandbox cohort/);
      });
      await grant(B);
      await db.exec('update public.billing_configuration set sandbox_enabled = false');
      assert.equal(await scalar(`select public.has_sandbox_premium('${A}')`), false);
      await asUser(A, () => assert.rejects(createMeet(), /Premium membership required/));
      const disabled = await apply(await reserve([A]), [snapshot(A)]);
      assert.equal(disabled.snapshots[0].accessScope, 'none');
      await db.exec('update public.billing_configuration set sandbox_enabled = true, sandbox_lease_seconds = 30');
      const clamped = await grant(A);
      assert.equal(await scalar(`select expires_at <= verified_at + interval '30 seconds' from public.sandbox_billing_access where user_id = '${A}'`), true);
      assert.equal(Date.parse(clamped.snapshots[0].expiresAt), await scalar(`select floor(extract(epoch from expires_at) * 1000)::float8 from public.sandbox_billing_access where user_id = '${A}'`));
      await db.exec(`update public.billing_configuration set environment = 'SANDBOX'`);
      const pinned = await apply(await reserve([A], null, 'SANDBOX'), [snapshot(A, sandbox(), production)], null, 'SANDBOX');
      assert.equal(pinned.snapshots[0].accessScope, 'sandbox');
      assert.equal(await scalar(`select public.has_active_premium('${A}')`), false);
      assert.equal(await scalar(`select public.has_sandbox_premium('${A}')`), true);
      assert.equal(await scalar(`select public.has_active_premium('${C}')`), true);
    });

    await t.test('real moderate_report removes banned owners real and expired test meets; ordinary users remain blocked', async () => {
      await db.exec(`insert into public.account_moderation(user_id, status) values ('${A}', 'banned')`);
      assert.equal(await scalar(`select public.has_sandbox_premium('${A}')`), false);
      await asUser(A, () => assert.rejects(createMeet(), /Account is restricted/));
      await db.exec(`update public.sandbox_billing_access set expires_at = now() - interval '1 second' where user_id = '${A}';
        insert into public.moderation_admins(user_id) values ('${C}');
        insert into public.account_moderation(user_id, status) values ('${B}', 'banned');`);
      const formerReal = await scalar(`select id from public.meets where created_by = '${B}' and not is_sandbox limit 1`);
      for (const meetId of [testMeet.id, formerReal]) {
        const reportId = await asUser(C, () => scalar(`select public.submit_content_report(null, $1, 'spam', null)`, [meetId]));
        await asUser(B, async () => {
          await assert.rejects(scalar(`select public.moderate_report($1, 'remove_meet')`, [reportId]), /Moderator access required/);
          assert.equal((await db.query(`update public.meets set status = 'cancelled' where id = $1 returning id`, [meetId])).rows.length, 0);
        });
        await asUser(C, () => scalar(`select public.moderate_report($1, 'remove_meet')`, [reportId]));
        assert.equal(await scalar('select status from public.meets where id = $1', [meetId]), 'cancelled');
        assert.equal(await scalar('select status from public.content_reports where id = $1', [reportId]), 'actioned');
        assert.equal(await scalar(`select count(*)::integer from public.moderation_actions where report_id = $1 and admin_id = $2 and action = 'remove_meet'`, [reportId, C]), 1);
      }
      assert.equal(await scalar(`select public.is_account_restricted('${A}')`), true);
      assert.equal(await scalar(`select public.is_account_restricted('${B}')`), true);
      for (let i = 0; i < 9; i++) await asUser(C, createMeet);
      await asUser(C, () => assert.rejects(createMeet(), /Meet creation limit reached/));
    });

    await t.test('real generation RPCs let two clients and a webhook converge without 503s or production grants', async () => {
      await db.exec(`update public.billing_configuration set environment='PRODUCTION',sandbox_enabled=true,sandbox_lease_seconds=900;
        delete from public.account_moderation where user_id='${A}';
        delete from public.billing_reconciliation_state where user_id='${A}';
        delete from public.sandbox_billing_access where user_id='${A}';`);
      const logs = [];
      let firstRequests = 0;
      let release;
      const together = new Promise(resolve => { release = resolve; });
      const expires = Date.now() + 3600_000;
      const deps = {
        config: { environment: 'PRODUCTION', apiKey: 'sk_test', projectId: 'projTest', webhookAuth: 'test-webhook-secret' },
        log: (level, entry) => logs.push({ level, ...entry }),
        wait: async () => { await new Promise(resolve => setTimeout(resolve, 5)); },
        db: {
          auth: { getUser: async () => ({ data: { user: { id: A } }, error: null }) },
          rpc: async (name, args) => ({ error: null, data: name === 'reserve_billing_reconciliation'
            ? await reserve(args.p_user_ids, args.p_event_id, args.p_environment)
            : await apply({ reservations: args.p_reservations }, args.p_snapshots, args.p_event, args.p_environment) }),
        },
        fetch: async input => {
          const url = new URL(input);
          if (url.pathname.endsWith('/subscriptions') && url.searchParams.get('environment') === 'production' && firstRequests < 3) {
            if (++firstRequests === 3) release();
            await together;
          }
          if (url.pathname.includes('/products/')) return Response.json({ object: 'product', id: 'prodMonthly', store_identifier: 'monthly', type: 'subscription' });
          const items = url.pathname.endsWith('/subscriptions') && url.searchParams.get('environment') === 'sandbox' ? [{
            object: 'subscription', id: 'subConcurrent', customer_id: A, product_id: 'prodMonthly', gives_access: true,
            environment: 'sandbox', store: 'app_store', current_period_ends_at: expires, ends_at: expires,
            entitlements: { object: 'list', items: [{ object: 'entitlement', lookup_key: 'premium', project_id: 'projTest', state: 'active' }], next_page: null },
          }] : [];
          return Response.json({ object: 'list', items, next_page: null });
        },
      };
      const input = () => new Request('https://local/reconcile-billing', { method: 'POST', headers: { authorization: 'Bearer valid-session' }, body: '{}' });
      const callback = new Request('https://local/webhook', { method: 'POST', headers: { authorization: 'Bearer test-webhook-secret' },
        body: JSON.stringify({ event: { id: 'real-db-concurrency', type: 'INITIAL_PURCHASE', environment: 'SANDBOX', app_user_id: A } }) });
      const responses = await Promise.all([
        createReconcileHandler(deps)(input()), createReconcileHandler(deps)(input()), createWebhookHandler(deps)(callback),
      ]);
      assert.deepEqual(responses.map(response => response.status), [200, 200, 200]);
      for (const response of responses.slice(0, 2)) {
        const result = await response.json();
        assert.equal(result.isPremium, true); assert.equal(result.accessScope, 'sandbox'); assert.equal(result.productId, 'monthly');
      }
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), false);
      assert.equal(await scalar('select public.has_sandbox_premium($1)', [A]), true);
      assert.equal(await scalar(`select count(*)::integer from public.billing_events where event_id='real-db-concurrency' and processed_at is not null`), 1);
      assert.equal(await scalar(`select generation=applied_generation from public.billing_reconciliation_state where user_id=$1`, [A]), true);
      assert.equal(await scalar(`select last_billing_event_id from public.sandbox_billing_access where user_id=$1`, [A]), 'real-db-concurrency');
      assert.ok(logs.some(entry => entry.code === 'generation_superseded'));
      assert.ok(!logs.some(entry => entry.level === 'error'));
    });

    const newHost = async (scope = 'production') => {
      const id = await scalar('select gen_random_uuid()');
      await db.query('insert into auth.users(id) values ($1)', [id]);
      await db.query('insert into public.profiles(id) values ($1)', [id]);
      if (scope === 'sandbox') await grant(id);
      else await db.query(`insert into public.user_memberships(user_id, plan, status, provider)
        values ($1, 'premium', 'active', 'manual')`, [id]);
      return id;
    };
    const attempt = (requestId, changes = {}) => {
      const payload = {
        p_title: '  Original meet  ', p_description: 'Original description', p_cover_image_url: 'original.jpg',
        p_location_name: '  Original location  ', p_address: '  Original address  ', p_latitude: 12, p_longitude: 34,
        p_start_time: '2099-01-01T12:00:00Z', p_end_time: '2099-01-01T13:00:00Z', p_is_public: true,
        p_max_attendees: 20, p_request_id: requestId, ...changes,
      };
      return scalar(`select to_jsonb(public.create_meet(${Object.keys(payload).map((name, i) => `${name} => $${i + 1}`).join(', ')}))`, Object.values(payload));
    };
    const changedPayload = {
      p_title: 'Different title', p_description: 'Different description', p_cover_image_url: 'different.jpg',
      p_location_name: 'Different location', p_address: 'Different address', p_latitude: 56, p_longitude: 78,
      p_start_time: '2099-02-01T12:00:00Z', p_end_time: '2099-02-01T14:00:00Z', p_is_public: false, p_max_attendees: 1,
    };
    const storedMeet = id => scalar('select to_jsonb(m) from public.meets m where id = $1', [id]);
    const meetCount = id => scalar('select count(*)::integer from public.meets where created_by = $1', [id]);

    await t.test('creation has one auth-only 12-argument signature, one null default, and the original return/security contract', async () => {
      const { rows } = await db.query(`select p.pronargs, p.pronargdefaults, p.proargnames,
        pg_get_expr(p.proargdefaults, 0) as defaults, p.prorettype::regtype::text as result,
        p.prosecdef, p.provolatile, p.proconfig, p.oid::text as oid
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'create_meet'`);
      assert.equal(rows.length, 1);
      const fn = rows[0];
      assert.equal(fn.pronargs, 12); assert.equal(fn.pronargdefaults, 1);
      assert.equal(fn.defaults, 'NULL::uuid'); assert.equal(fn.result, 'meets');
      assert.deepEqual(fn.proargnames, ['p_title', 'p_description', 'p_cover_image_url', 'p_location_name',
        'p_address', 'p_latitude', 'p_longitude', 'p_start_time', 'p_end_time', 'p_is_public', 'p_max_attendees', 'p_request_id']);
      assert.equal(fn.prosecdef, true); assert.equal(fn.provolatile, 'v');
      assert.deepEqual(fn.proconfig, ['search_path=public']);
      for (const role of ['anon', 'service_role', 'authenticated']) {
        assert.equal(await scalar('select has_function_privilege($1, $2::oid, \'EXECUTE\')', [role, fn.oid]), role === 'authenticated');
      }
      assert.equal(await scalar(`select count(*)::integer from pg_proc p,
        lateral aclexplode(p.proacl) a where p.oid = $1::oid and a.grantee = 0`, [fn.oid]), 0);
      assert.equal(await scalar(`select to_regprocedure('public.create_meet(text,text,text,text,text,double precision,double precision,timestamptz,timestamptz,boolean,integer)')`), null);
      const body = await scalar('select pg_get_functiondef($1::oid)', [fn.oid]);
      assert.match(body, /perform 1 from public\.profiles where id = auth\.uid\(\) for update/);
      assert.ok(body.indexOf('for update') < body.indexOf('select * into v_meet'));
      assert.ok(body.indexOf('select * into v_meet') < body.indexOf('insert into public.meets'));
      assert.match(await scalar(`select pg_get_functiondef('public.guard_billing_resource_scope()'::regprocedure)`),
        /perform 1 from public\.profiles where id = v_owner for update/);
      assert.ok(await scalar('select count(*)::integer from public.meets where creation_request_id is null'));
    });

    await t.test('shipped 11-argument calls and explicit null keys still create distinct meets with legacy normalization', async () => {
      const host = await newHost();
      const first = await asUser(host, createMeet);
      const second = await asUser(host, createMeet);
      const third = await asUser(host, () => attempt(null, { p_address: '   ', p_is_public: null }));
      const fourth = await asUser(host, () => attempt(null));
      assert.equal(new Set([first.id, second.id, third.id, fourth.id]).size, 4);
      for (const meet of [first, second, third, fourth]) assert.equal(meet.creation_request_id, null);
      assert.equal(third.title, 'Original meet'); assert.equal(third.location_name, 'Original location');
      assert.equal(third.address, null); assert.equal(third.is_public, true); assert.equal(third.status, 'upcoming');
      assert.equal(await meetCount(host), 4);
    });

    await t.test('same owner/key is first-write-wins with unchanged timestamps and a different key intentionally creates', async () => {
      const host = await newHost();
      const original = await asUser(host, () => attempt(A));
      assert.equal(original.creation_request_id, A);
      assert.deepEqual(await asUser(host, () => attempt(A)), original);
      assert.deepEqual(await asUser(host, () => attempt(A, changedPayload)), original);
      assert.deepEqual(await storedMeet(original.id), original);
      assert.equal(await meetCount(host), 1);
      const next = await asUser(host, () => attempt(B));
      assert.notEqual(next.id, original.id); assert.equal(next.creation_request_id, B);
      assert.equal(await meetCount(host), 2);
    });

    await t.test('another owner using the same request UUID creates only their own row and cannot claim the original', async () => {
      const firstHost = await newHost(); const secondHost = await newHost();
      const first = await asUser(firstHost, () => attempt(A, { p_is_public: false }));
      const second = await asUser(secondHost, () => attempt(A, changedPayload));
      assert.notEqual(first.id, second.id);
      assert.equal(first.created_by, firstHost); assert.equal(second.created_by, secondHost);
      assert.deepEqual(await asUser(secondHost, () => attempt(A)), second);
      assert.deepEqual(await storedMeet(first.id), first);
      assert.equal(await meetCount(firstHost), 1); assert.equal(await meetCount(secondHost), 1);
    });

    await t.test('sandbox-cap replays bypass INSERT limits while a new key still fails the three-active-meet cap', async () => {
      const host = await newHost('sandbox');
      const first = await asUser(host, () => attempt(A));
      await asUser(host, () => attempt(B)); await asUser(host, () => attempt(C));
      assert.equal(first.is_sandbox, true);
      assert.deepEqual(await asUser(host, () => attempt(A, changedPayload)), first);
      const newKey = await scalar('select gen_random_uuid()');
      await asUser(host, () => assert.rejects(attempt(newKey), /Sandbox active meet limit/));
      assert.equal(await meetCount(host), 3);
      assert.equal(await scalar('select count(*)::integer from public.meets where creation_request_id = $1', [newKey]), 0);
    });

    await t.test('daily-cap replays bypass INSERT limits while a new key still fails the ten-per-day cap', async () => {
      const host = await newHost();
      const first = await asUser(host, () => attempt(A));
      for (let i = 1; i < 10; i++) {
        const key = await scalar('select gen_random_uuid()');
        await asUser(host, () => attempt(key));
      }
      assert.deepEqual(await asUser(host, () => attempt(A, changedPayload)), first);
      await asUser(host, () => assert.rejects(attempt(B), /Meet creation limit reached/));
      assert.equal(await meetCount(host), 10);
    });

    await t.test('failed inserts and rolled-back successful calls do not consume the request key', async () => {
      const host = await newHost();
      await asUser(host, () => assert.rejects(attempt(A, { p_end_time: '2098-01-01T00:00:00Z' }), /meets_time_check/));
      assert.equal(await meetCount(host), 0);
      const retry = await asUser(host, () => attempt(A));
      assert.equal(retry.creation_request_id, A); assert.equal(await meetCount(host), 1);
      let rolledBack;
      await db.exec('begin');
      try { rolledBack = await asUser(host, () => attempt(B)); }
      finally { await db.exec('rollback'); }
      assert.equal(await meetCount(host), 1);
      const next = await asUser(host, () => attempt(B));
      assert.notEqual(next.id, rolledBack.id); assert.equal(next.creation_request_id, B);
    });

    await t.test('creation keys are immutable including null transitions, owner/scope stay immutable, and uniqueness covers direct inserts', async () => {
      const host = await newHost();
      const keyed = await asUser(host, () => attempt(A));
      const legacy = await asUser(host, createMeet);
      await asUser(host, async () => {
        for (const key of [null, B]) {
          await assert.rejects(db.query('update public.meets set creation_request_id = $1 where id = $2', [key, keyed.id]), /immutable/);
        }
        await assert.rejects(db.query('update public.meets set creation_request_id = $1 where id = $2', [A, legacy.id]), /immutable/);
        await db.query('update public.meets set creation_request_id = $1 where id = $2', [A, keyed.id]);
        await assert.rejects(db.query('update public.meets set created_by = $1 where id = $2', [C, keyed.id]), /immutable/);
        await assert.rejects(db.query('update public.meets set is_sandbox = true where id = $1', [keyed.id]), /immutable/);
        await assert.rejects(db.query(`insert into public.meets(title, location_name, latitude, longitude, start_time, created_by, creation_request_id)
          select title, location_name, latitude, longitude, start_time, created_by, creation_request_id from public.meets where id = $1`, [keyed.id]),
        error => error.code === '23505' && /meets_owner_creation_request_key/.test(error.message));
      });
      assert.equal((await storedMeet(keyed.id)).creation_request_id, A);
      assert.equal((await storedMeet(legacy.id)).creation_request_id, null);
      assert.equal(await meetCount(host), 2);
    });

    await t.test('replay still requires authentication, unrestricted accounts, and unexpired premium', async () => {
      const host = await newHost();
      const original = await asUser(host, () => attempt(A));
      await assert.rejects(attempt(A), /Authentication required/);
      await db.exec('set role anon');
      try { await assert.rejects(attempt(A), /permission denied/); }
      finally { await db.exec('reset role'); }
      for (const status of ['suspended', 'banned']) {
        await db.query(`insert into public.account_moderation(user_id, status) values ($1, $2)
          on conflict (user_id) do update set status = excluded.status`, [host, status]);
        await asUser(host, () => assert.rejects(attempt(A), /Account is restricted/));
      }
      await db.query('delete from public.account_moderation where user_id = $1', [host]);
      await db.query(`update public.user_memberships set current_period_end = now() - interval '1 second' where user_id = $1`, [host]);
      await asUser(host, () => assert.rejects(attempt(A), /Premium membership required/));
      assert.deepEqual(await storedMeet(original.id), original); assert.equal(await meetCount(host), 1);
    });

    await t.test('replay uses the stored resource entitlement and never promotes sandbox rows after a production purchase', async () => {
      const host = await newHost('sandbox');
      const testRow = await asUser(host, () => attempt(A));
      await db.query(`update public.sandbox_billing_access set expires_at = now() - interval '1 second' where user_id = $1`, [host]);
      await asUser(host, () => assert.rejects(attempt(A), /Premium membership required/));
      await grant(host, null, production);
      await asUser(host, () => assert.rejects(attempt(A), /Sandbox access required/));
      const realRow = await asUser(host, () => attempt(B));
      assert.equal(realRow.is_sandbox, false);
      await grant(host, sandbox(), production);
      assert.deepEqual(await asUser(host, () => attempt(A, changedPayload)), testRow);
      await grant(host);
      await asUser(host, () => assert.rejects(attempt(B), /Production premium required/));
      assert.deepEqual(await asUser(host, () => attempt(A)), testRow);
      assert.deepEqual(await storedMeet(testRow.id), testRow); assert.deepEqual(await storedMeet(realRow.id), realRow);
      assert.equal(await meetCount(host), 2);
    });

    await t.test('keyed replay leaves attendees and notification queues untouched, preserving real updates and sandbox suppression', async () => {
      const host = await newHost(); const attendee = await newHost('sandbox');
      const realRow = await asUser(host, () => attempt(A));
      await asUser(attendee, () => scalar(`select public.set_meet_attendance($1, 'going')`, [realRow.id]));
      await asUser(host, () => db.query(`update public.meets set location_name = 'Host edited location' where id = $1`, [realRow.id]));
      const edited = await storedMeet(realRow.id);
      const notifications = () => db.query('select to_jsonb(n) as event from public.notification_events n order by id');
      const attendees = () => db.query('select to_jsonb(a) as attendee from public.meet_attendees a where meet_id = $1 order by id', [realRow.id]);
      assert.ok(await scalar(`select count(*)::integer from public.notification_events where data->>'meet_id' = $1 and notification_type = 'meet_updated'`, [realRow.id]));
      const beforeNotifications = (await notifications()).rows; const beforeAttendees = (await attendees()).rows;
      assert.deepEqual(await asUser(host, () => attempt(A, changedPayload)), edited);
      assert.deepEqual((await notifications()).rows, beforeNotifications);
      assert.deepEqual((await attendees()).rows, beforeAttendees);
      const testRow = await asUser(attendee, () => attempt(A));
      await grant(host, sandbox(), production);
      await asUser(host, () => scalar(`select public.set_meet_attendance($1, 'going')`, [testRow.id]));
      await asUser(attendee, () => db.query(`update public.meets set location_name = 'Test edited location' where id = $1`, [testRow.id]));
      const editedTest = await storedMeet(testRow.id);
      assert.deepEqual(await asUser(attendee, () => attempt(A, changedPayload)), editedTest);
      assert.equal(await scalar(`select count(*)::integer from public.notification_events where data->>'meet_id' = $1`, [testRow.id]), 0);
    });

    await t.test('deleting a meet frees its owner/key for a later intentional create', async () => {
      const host = await newHost();
      const original = await asUser(host, () => attempt(A));
      await asUser(host, () => db.query('delete from public.meets where id = $1', [original.id]));
      assert.equal(await meetCount(host), 0);
      const recreated = await asUser(host, () => attempt(A));
      assert.notEqual(recreated.id, original.id); assert.equal(recreated.creation_request_id, A);
      assert.equal(await meetCount(host), 1);
    });
  } finally { await db.close(); }
});
