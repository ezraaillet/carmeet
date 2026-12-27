import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const migrations = new URL('../../supabase/migrations/', import.meta.url);
const safety = '20260818200000_release_safety.sql';
const push = '20260818210000_push_delivery.sql';
const sql = name => readFile(new URL(name, migrations), 'utf8');
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const E = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const F = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const handles = ['instagram_handle', 'tiktok_handle', 'youtube_handle', 'twitter_handle', 'snapchat_handle'];

test('release safety executes the full migration chain, original policies and actual default ACLs', async t => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create publication supabase_realtime;
      create schema auth; create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
      grant usage on schema auth to anon, authenticated, service_role;
      create schema storage;
      create table storage.objects(id uuid primary key default gen_random_uuid(), owner uuid, owner_id text,
        bucket_id text not null default 'avatars', name text not null);
      create schema extensions;
      -- PGlite has no pgcrypto extension. Only link token generation/hash calls
      -- use these local functional shims; every application function is real SQL.
      create function extensions.digest(text, text) returns bytea language sql as $$ select sha256(convert_to($1, 'UTF8')); $$;
      create function extensions.gen_random_bytes(integer) returns bytea language sql as $$
        select substring(decode(repeat(md5(random()::text), 10), 'hex') from 1 for $1);
      $$;
    `);
    // Execute the entire baseline, including its old vulnerable functions, all
    // policies/FKs, explicit anon grants and ALTER DEFAULT PRIVILEGES statements.
    // Only unavailable platform extensions are omitted, not authorization SQL.
    await db.exec((await sql('20260726000000_baseline_current_remote_schema.sql'))
      .replace(/^CREATE EXTENSION[^;]+;$/gm, ''));
    await db.exec('set row_security = on; set check_function_bodies = on; set search_path = public');
    for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')
      && name > '20260726000000_baseline_current_remote_schema.sql' && name < safety).sort()) {
      await db.exec(await sql(name));
    }
    const scalar = async (query, args = []) => Object.values((await db.query(query, args)).rows[0] ?? {})[0];
    const asRole = async (role, id, fn) => {
      await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [id ?? '']);
      await db.exec(`set role ${role}`);
      try { return await fn(); }
      finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false)`); }
    };
    const asUser = (id, fn) => asRole('authenticated', id, fn);
    const rpc = (name, values = []) => scalar(`select to_jsonb(public.${name}(${values.map((_, i) => `$${i + 1}`).join(', ')}))`, values);
    const createMeet = (isPublic = true, capacity = null) => rpc('create_meet', [
      'Safety test', '', '', 'Here', '', 0, 0, '2099-01-01T12:00:00Z', '2099-01-01T13:00:00Z', isPublic, capacity,
    ]);
    const user = async (premium = false) => {
      const id = await scalar('select gen_random_uuid()');
      await db.query('insert into auth.users values ($1)', [id]);
      await db.query('insert into public.profiles(id) values ($1)', [id]);
      if (premium) await db.query(`insert into public.user_memberships(user_id, plan, status, provider)
        values ($1, 'premium', 'active', 'manual')`, [id]);
      return id;
    };
    const sandbox = async id => db.query(`insert into public.sandbox_billing_access(user_id, product_id, verified_at, expires_at)
      values ($1, 'lifetime', clock_timestamp(), clock_timestamp() + interval '14 minutes')
      on conflict (user_id) do update set verified_at = excluded.verified_at, expires_at = excluded.expires_at`, [id]);
    await db.exec(`insert into auth.users values ('${A}'), ('${B}'), ('${C}'), ('${D}'), ('${E}'), ('${F}');
      insert into public.profiles(id, display_name) select id, 'Original' from auth.users;
      insert into public.user_memberships(user_id, plan, status, provider) values
        ('${A}', 'premium', 'active', 'manual'), ('${C}', 'premium', 'active', 'manual');
      insert into public.user_memberships(user_id, plan, status, provider, billing_environment, billing_entitlement_id, provider_product_id)
        values ('${F}', 'premium', 'active', 'revenuecat', 'SANDBOX', 'premium', 'lifetime');
      insert into public.moderation_admins(user_id) values ('${C}');`);
    await sandbox(D); await sandbox(E);
    const real = await asUser(A, () => createMeet());
    const privateMeet = await asUser(A, () => createMeet(false, 1));
    const testMeet = await asUser(D, () => createMeet(false));
    // Concrete shipped state: a guest approved before this migration.
    await asUser(A, () => rpc('create_meet_invitation', [privateMeet.id, B]));
    await asUser(A, () => rpc('approve_meet_attendee', [privateMeet.id, B]));
    const oldForgedInvite = await asUser(C, () => scalar(`insert into public.meet_invitations(meet_id, invitee_id, invited_by)
      values ($1, $2, $3) returning id`, [privateMeet.id, E, C]));
    await asUser(E, () => rpc('respond_meet_invitation', [privateMeet.id, 'accepted']));
    assert.equal(await scalar('select status from public.meet_attendees where meet_id = $1 and user_id = $2', [privateMeet.id, E]), 'pending');
    assert.equal(await asUser(E, () => rpc('can_access_meet', [privateMeet.id])), true);
    const formerlyPrivate = await asUser(A, () => createMeet(false));
    await asUser(A, () => rpc('create_meet_invitation', [formerlyPrivate.id, B]));
    await asUser(A, () => rpc('approve_meet_attendee', [formerlyPrivate.id, B]));
    await asUser(A, () => db.query('update public.meets set is_public = true where id = $1', [formerlyPrivate.id]));
    await asUser(A, () => db.query(`insert into public.profile_customizations(user_id, accent_color) values ($1, '#123456')`, [A]));
    await asUser(A, () => db.query(`insert into public.cars(user_id, make, model) values ($1, 'Legacy', 'Production')`, [A]));
    await asUser(D, () => db.query(`insert into public.profile_customizations(user_id, accent_color) values ($1, '#abcdef')`, [D]));
    await db.query(`update public.profiles set ${handles.map(field => `${field} = 'legacy-${field}'`).join(', ')} where id = $1`, [F]);
    const historicalRemoval = await asUser(D, () => createMeet());
    const historicalReport = await asUser(C, () => rpc('submit_content_report', [null, historicalRemoval.id, 'spam', null]));
    await asUser(C, () => rpc('moderate_report', [historicalReport, 'remove_meet']));
    const oldUpdatedAt = await scalar('select updated_at from public.meets where id = $1', [historicalRemoval.id]);
    const cancelled = await asUser(A, () => createMeet());
    await asUser(A, () => db.query(`update public.meets set status = 'cancelled' where id = $1`, [cancelled.id]));
    await db.query(`insert into public.moderation_actions(admin_id, target_meet_id, action, notes)
      values ($1, $2, 'remove_meet', 'Audit entry alone is not proof of removal')`, [C, cancelled.id]);
    const rescheduled = await asUser(A, () => createMeet());
    const rescheduledReport = await asUser(C, () => rpc('submit_content_report', [null, rescheduled.id, 'spam', null]));
    await asUser(C, () => rpc('moderate_report', [rescheduledReport, 'remove_meet']));
    await asUser(A, () => db.query(`update public.meets set status = 'upcoming' where id = $1`, [rescheduled.id]));
    const oldAcceptedForgery = await asUser(C, () => scalar(`insert into public.meet_invitations(meet_id, invitee_id, invited_by, status)
      values ($1, $2, $3, 'accepted') returning id`, [privateMeet.id, F, C]));
    await db.query(`update public.sandbox_billing_access set expires_at = now() - interval '1 second' where user_id = $1`, [D]);
    await db.query(`insert into public.account_moderation(user_id, status) values ($1, 'banned')`, [D]);
    await db.exec(`insert into public.friend_requests(from_user_id, to_user_id, status) values (null, '${B}', 'pending'), ('${A}', null, 'rejected')`);
    const signatures = ['set_meet_attendance(uuid,text)', 'create_meet_invitation(uuid,uuid)',
      'create_meet_invite_link(uuid)', 'redeem_meet_invite_link(text)', 'approve_meet_attendee(uuid,uuid,text)',
      'remove_meet_attendee(uuid,uuid)', 'respond_meet_invitation(uuid,text)',
      'create_meet(text,text,text,text,text,double precision,double precision,timestamptz,timestamptz,boolean,integer,uuid)'];
    const wrapperDefinitions = await Promise.all(signatures.map(signature => scalar('select pg_get_functiondef($1::regprocedure)', [`public.${signature}`])));
    const storedData = () => db.query(`select * from (select 'profiles' as source, to_jsonb(p) - 'social_handles_sandbox' as value from public.profiles p
      union all select 'meets', to_jsonb(m) - 'moderation_removed' from public.meets m
      union all select 'memberships', to_jsonb(u) from public.user_memberships u
      union all select 'cars', to_jsonb(c) from public.cars c
      union all select 'invitations', to_jsonb(i) - 'approved_at' from public.meet_invitations i
      union all select 'attendees', to_jsonb(a) from public.meet_attendees a
      union all select 'reports', to_jsonb(r) from public.content_reports r
      union all select 'actions', to_jsonb(a) from public.moderation_actions a) snapshots
      order by source, value->>'id'`);
    const beforeMigration = (await storedData()).rows;
    const beforeTablePrivileges = (await db.query(`select c.relname, a.grantee::int, a.privilege_type
      from pg_class c join pg_namespace n on n.oid = c.relnamespace, lateral aclexplode(c.relacl) a
      where n.nspname = 'public' and c.relkind = 'r'
        and not (a.privilege_type = 'TRUNCATE' and a.grantee in (0, 'anon'::regrole::oid, 'authenticated'::regrole::oid))
        and not (c.relname = 'friendships' and a.privilege_type in ('INSERT', 'UPDATE')
          and a.grantee in (0, 'anon'::regrole::oid, 'authenticated'::regrole::oid))
        and not (c.relname = 'friend_requests' and a.privilege_type = 'UPDATE'
          and a.grantee in (0, 'anon'::regrole::oid, 'authenticated'::regrole::oid))
      order by c.relname, a.grantee, a.privilege_type`)).rows;
    const beforeDefaultPrivileges = (await db.query(`select d.defaclobjtype, a.grantee::int, a.privilege_type
      from pg_default_acl d, lateral aclexplode(d.defaclacl) a
      where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 'public'::regnamespace
        and not (a.privilege_type = 'TRUNCATE' and a.grantee in (0, 'anon'::regrole::oid, 'authenticated'::regrole::oid))
      order by d.defaclobjtype, a.grantee, a.privilege_type`)).rows;
    const notificationCount = await scalar('select count(*)::int from public.notification_events');
    assert.equal(await scalar(`select has_function_privilege('anon', 'public.enqueue_notification(uuid,text,text,text,jsonb)', 'EXECUTE')`), true);
    await db.exec(await sql(safety));
    const earlyDeletion = await user();
    await asRole('service_role', null, () => rpc('begin_account_deletion', [earlyDeletion]));
    await db.exec(await sql(push));
    await asUser(earlyDeletion, () => assert.rejects(db.query(`update public.profiles set bio = 'Late write' where id = $1`, [earlyDeletion]), /deletion is in progress/));
    await asRole('service_role', null, () => rpc('delete_account_data', [earlyDeletion]));

    await t.test('baseline policies, functions, FKs and default ACLs really exist', async () => {
      assert.equal(await scalar(`select count(*)::int from pg_policy where polrelid = 'public.friendships'::regclass`), 2);
      assert.equal(await scalar(`select has_table_privilege('anon', 'public.friend_requests', 'INSERT')`), true);
      assert.equal(await scalar(`select count(*)::int from pg_default_acl`), 3);
      assert.equal(await scalar(`select count(*)::int from pg_constraint where conname = 'profiles_id_fkey'`), 1);
      assert.equal(await scalar(`select count(*)::int from public.friend_requests where from_user_id is null or to_user_id is null`), 2);
      assert.equal(await scalar(`select provider from public.user_memberships where user_id = '${A}'`), 'manual');
      assert.equal(await scalar(`select public.has_active_premium('${A}')`), true);
      assert.equal(await scalar(`select public.has_active_premium('${F}')`), false);
      assert.equal(await scalar(`select is_sandbox from public.meets where id = $1`, [real.id]), false);
      assert.equal(await scalar(`select is_sandbox from public.meets where id = $1`, [testMeet.id]), true);
      assert.equal(await scalar('select moderation_removed from public.meets where id = $1', [historicalRemoval.id]), true);
      assert.deepEqual(await scalar('select updated_at from public.meets where id = $1', [historicalRemoval.id]), oldUpdatedAt);
      assert.equal(await scalar('select moderation_removed from public.meets where id = $1', [cancelled.id]), false);
      assert.equal(await scalar('select moderation_removed from public.meets where id = $1', [rescheduled.id]), false);
      assert.deepEqual((await storedData()).rows, beforeMigration);
      assert.equal(await scalar('select count(*)::int from public.notification_events'), notificationCount);
      assert.equal(await scalar('select count(*)::int from public.meet_invitations where id = $1', [oldForgedInvite]), 1);
      assert.equal(await scalar('select approved_at from public.meet_invitations where id = $1', [oldAcceptedForgery]), null);
      assert.equal(await asUser(E, () => rpc('can_access_meet', [privateMeet.id])), false);
      assert.equal(await scalar('select status from public.meet_attendees where meet_id = $1 and user_id = $2', [privateMeet.id, E]), 'pending');
      await asUser(E, async () => {
        assert.equal(await scalar('select count(*)::int from public.meets where id = $1', [privateMeet.id]), 0);
        assert.equal(await scalar('select count(*)::int from public.meet_attendees where meet_id = $1', [privateMeet.id]), 0);
        await assert.rejects(rpc('set_meet_attendance', [privateMeet.id, 'going']), /awaiting host approval/);
      });
      assert.equal(await asUser(F, () => rpc('can_access_meet', [privateMeet.id])), false);
      assert.ok(await scalar(`select approved_at is not null from public.meet_invitations where meet_id = $1 and invitee_id = $2`, [privateMeet.id, B]));
      await db.query('delete from public.account_moderation where user_id = $1', [D]);
      await sandbox(D);
    });

    await t.test('genuine invitations retained after private-to-public conversion backfill and revoke normally', async () => {
      assert.ok(await scalar('select approved_at is not null from public.meet_invitations where meet_id = $1 and invitee_id = $2', [formerlyPrivate.id, B]));
      await asUser(A, async () => {
        assert.equal((await db.query(`update public.meet_invitations set updated_at = updated_at
          where meet_id = $1 and invitee_id = $2 returning id`, [formerlyPrivate.id, B])).rows.length, 1);
        await assert.rejects(db.query(`insert into public.meet_invitations(meet_id, invitee_id, invited_by)
          values ($1, $2, $3)`, [formerlyPrivate.id, C, A]), /parent ownership|row-level security/);
        await rpc('remove_meet_attendee', [formerlyPrivate.id, B]);
      });
      assert.equal(await scalar('select count(*)::int from public.meet_attendees where meet_id = $1 and user_id = $2', [formerlyPrivate.id, B]), 0);
      assert.deepEqual((await db.query('select status, approved_at from public.meet_invitations where meet_id = $1 and invitee_id = $2', [formerlyPrivate.id, B])).rows,
        [{ status: 'revoked', approved_at: null }]);
    });

    await t.test('all public tables and future defaults deny client TRUNCATE without revoking other ACLs', async () => {
      const dataBeforeProbes = (await storedData()).rows;
      assert.deepEqual((await db.query(`select c.relname, a.grantee::int, a.privilege_type
        from pg_class c join pg_namespace n on n.oid = c.relnamespace, lateral aclexplode(c.relacl) a
        where n.nspname = 'public' and c.relname = any($1::text[])
          and not (a.privilege_type = 'TRUNCATE' and a.grantee in (0, 'anon'::regrole::oid, 'authenticated'::regrole::oid))
        order by c.relname, a.grantee, a.privilege_type`, [[...new Set(beforeTablePrivileges.map(row => row.relname))]])).rows, beforeTablePrivileges);
      assert.deepEqual((await db.query(`select d.defaclobjtype, a.grantee::int, a.privilege_type
        from pg_default_acl d, lateral aclexplode(d.defaclacl) a
        where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 'public'::regnamespace
          and not (a.privilege_type = 'TRUNCATE' and a.grantee in (0, 'anon'::regrole::oid, 'authenticated'::regrole::oid))
        order by d.defaclobjtype, a.grantee, a.privilege_type`)).rows, beforeDefaultPrivileges);
      assert.equal(await scalar(`select count(*)::int from pg_default_acl d, lateral aclexplode(d.defaclacl) a
        where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 'public'::regnamespace and d.defaclobjtype = 'r'
          and a.privilege_type = 'TRUNCATE' and a.grantee in (0, 'anon'::regrole::oid, 'authenticated'::regrole::oid)`), 0);
      await db.exec('create table public.test_future_table_acl(id integer)');
      try {
        const tables = (await db.query(`select tablename from pg_tables where schemaname = 'public' order by tablename`)).rows;
        for (const role of ['anon', 'authenticated']) for (const { tablename } of tables) {
          assert.equal(await scalar('select has_table_privilege($1, $2, \'TRUNCATE\')', [role, `public.${tablename}`]), false, `${role}: ${tablename}`);
          await db.exec('begin');
          try {
            await asRole(role, A, async () => {
              await db.exec('savepoint truncate_probe');
              let failure;
              try { await db.exec(`truncate table public."${tablename.replaceAll('"', '""')}" cascade`); }
              catch (error) { failure = error; }
              finally { await db.exec('rollback to savepoint truncate_probe'); }
              assert.match(failure?.message ?? 'TRUNCATE unexpectedly succeeded', /permission denied/, `${role}: ${tablename}`);
            });
          } finally { await db.exec('rollback'); }
        }
        for (const role of ['anon', 'authenticated']) for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
          assert.equal(await scalar(`select has_table_privilege($1, 'public.test_future_table_acl', $2)`, [role, privilege]), true);
        }
      } finally { await db.exec('drop table public.test_future_table_acl'); }
      assert.deepEqual((await storedData()).rows, dataBeforeProbes);
    });

    await t.test('realtime publication adds only client subscription tables, is idempotent and tolerates no publication', async () => {
      const publicationSql = (await sql(safety)).split('-- Realtime subscriptions:')[1];
      assert.ok(publicationSql);
      const published = () => db.query(`select tablename from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' order by tablename`);
      const expected = ['friend_requests', 'friendships', 'locations', 'meet_attendees', 'meet_invitations', 'meets', 'notification_events', 'profiles', 'user_blocks', 'user_home_privacy'];
      assert.deepEqual((await published()).rows.map(row => row.tablename), expected);
      await db.exec(publicationSql); await db.exec(publicationSql);
      assert.deepEqual((await published()).rows.map(row => row.tablename), expected);
      await db.exec('begin');
      try {
        await db.exec('drop publication supabase_realtime');
        await db.exec(publicationSql);
        assert.equal(await scalar(`select count(*)::int from pg_publication where pubname = 'supabase_realtime'`), 0);
      } finally { await db.exec('rollback'); }
    });

    await t.test('public wrapper definitions, defaults and private ACLs survive both release migrations', async () => {
      for (const [i, signature] of signatures.entries()) {
        assert.equal(await scalar('select pg_get_functiondef($1::regprocedure)', [`public.${signature}`]), wrapperDefinitions[i]);
        assert.equal(await scalar(`select has_function_privilege('anon', $1, 'execute')`, [`public.${signature}`]), false);
        assert.equal(await scalar(`select has_function_privilege('authenticated', $1, 'execute')`, [`public.${signature}`]), true);
        if (!signature.startsWith('create_meet(')) for (const role of ['anon', 'authenticated', 'service_role']) {
          assert.equal(await scalar('select has_schema_privilege($1, \'billing_private\', \'usage\')', [role]), false);
          assert.equal(await scalar('select has_function_privilege($1, $2, \'execute\')', [role, `billing_private.${signature}`]), false);
        }
      }
      assert.equal(await scalar(`select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'create_meet'`), 1);
    });

    await t.test('joined profile, car, styling, meet, attendee and invitation RLS is nonrecursive and preserves scope', async () => {
      const joined = () => db.query(`select p.id, c.id as car_id, m.id as meet_id, a.user_id as attendee_id, i.id as invitation_id
        from public.profiles p left join public.cars c on c.user_id = p.id
        left join public.profile_customizations pc on pc.user_id = p.id
        left join public.meets m on m.created_by = p.id
        left join public.meet_attendees a on a.meet_id = m.id
        left join public.meet_invitations i on i.meet_id = m.id where p.id = any($1::uuid[])`, [[A, D]]);
      for (const id of [A, B, D, E]) {
        const rows = (await asUser(id, joined)).rows;
        assert.ok(rows.some(row => row.id === A && row.car_id));
        if (id !== D) assert.ok(rows.every(row => row.meet_id !== testMeet.id));
      }
      // Original sandbox policies deny anon through helper ACLs as well as RLS.
      await asRole('anon', null, () => assert.rejects(joined(), /permission denied/));
    });

    await t.test('null, nonexistent, malformed and suspended callers fail closed without breaking own support/deletion', async () => {
      const recipient = await user();
      const request = await asUser(A, () => scalar(`insert into public.friend_requests(from_user_id, to_user_id) values ($1, $2) returning id`, [A, recipient]));
      await db.query(`insert into public.account_moderation(user_id, status) values ($1, 'suspended')`, [recipient]);
      await asUser(recipient, async () => {
        await assert.rejects(rpc('reject_friend_request', [request]), /restricted/);
        await assert.rejects(rpc('accept_friend_request', [request]), /restricted/);
        await assert.rejects(rpc('set_meet_attendance', [real.id, 'going']), /restricted/);
        assert.equal(await rpc('can_access_meet', [real.id]), false);
        assert.deepEqual((await db.query('select * from public.get_profile_presentations($1::uuid[])', [[A]])).rows, []);
        assert.deepEqual((await db.query('select * from public.get_readable_profiles($1::uuid[])', [[A]])).rows, []);
        assert.equal(await scalar('select count(*)::int from public.get_nearby_public_locations(0, 0, 5000)'), 0);
        assert.equal(await scalar('select count(*)::int from public.profiles where id = $1', [A]), 0);
        assert.ok(await rpc('export_my_account_data'));
        assert.ok(await rpc('submit_moderation_appeal', ['Review', 'Suspended accounts retain support access']));
      });
      assert.equal(await scalar('select status from public.friend_requests where id = $1', [request]), 'pending');
      const absent = await scalar('select gen_random_uuid()');
      for (const id of [null, absent]) await asUser(id, async () => {
        assert.equal(await rpc('can_access_meet', [real.id]), false);
        assert.deepEqual((await db.query('select * from public.get_profile_presentations($1::uuid[])', [[A]])).rows, []);
        assert.deepEqual((await db.query('select * from public.get_readable_profiles($1::uuid[])', [[A]])).rows, []);
        assert.equal(await scalar('select count(*)::int from public.profiles where id = $1', [A]), 0);
        await assert.rejects(rpc('set_meet_attendance', [real.id, 'going']), /Authentication required|restricted|unavailable/);
      });
      await asRole('anon', null, async () => {
        assert.equal(await rpc('can_access_meet', [real.id]), false);
        assert.equal(await scalar('select count(*)::int from public.profiles'), 0);
        await assert.rejects(rpc('accept_friend_request', [request]), /permission denied/);
      });
      await asRole('anon', C, async () => {
        assert.equal(await rpc('is_moderator'), false);
        assert.equal(await rpc('can_access_meet', [real.id]), false);
        assert.equal(await scalar('select count(*)::int from public.profiles'), 0);
      });
      await asUser('not-a-uuid', () => assert.rejects(rpc('can_access_meet', [real.id]), /invalid input syntax/));
      await asUser(recipient, () => rpc('delete_my_account'));
    });

    await t.test('friendships are server-owned and forged/null/unauthenticated requests fail', async () => {
      const request = await asUser(A, () => scalar(`insert into public.friend_requests(from_user_id, to_user_id) values ($1, $2) returning id`, [A, B]));
      for (const role of ['anon', 'authenticated']) await asRole(role, null, async () => {
        await assert.rejects(rpc('accept_friend_request', [request]), /Authentication required|permission denied/);
        await assert.rejects(rpc('reject_friend_request', [request]), /Authentication required|permission denied/);
      });
      await asUser(A, async () => {
        for (const [from, to, status] of [[A, B, 'accepted'], [A, null, 'pending'], [B, A, 'pending'], [A, A, 'pending']]) {
          await assert.rejects(db.query(`insert into public.friend_requests(from_user_id, to_user_id, status) values ($1, $2, $3)`, [from, to, status]));
        }
        await assert.rejects(db.query(`insert into public.friendships(user_id, friend_id, requested_by, status) values ($1, $2, $1, 'accepted')`, [A, B]), /permission denied/);
        await assert.rejects(rpc('accept_friend_request', [request]), /recipient/);
        await assert.rejects(rpc('reject_friend_request', [request]), /recipient/);
        await assert.rejects(db.query(`update public.friend_requests set status = 'accepted' where id = $1`, [request]), /permission denied/);
      });
      await asUser(B, () => rpc('accept_friend_request', [request]));
      assert.equal(await scalar(`select status from public.friendships where canonical_a = $1 and canonical_b = $2`, [A, B]), 'accepted');
      await asUser(B, async () => {
        await assert.rejects(rpc('accept_friend_request', [request]), /recipient/);
        await assert.rejects(rpc('reject_friend_request', [request]), /recipient/);
        await assert.rejects(db.exec(`update public.friendships set status = 'blocked'`), /permission denied/);
        await assert.rejects(db.exec('truncate public.friendships'), /permission denied/);
        const legacyNull = await scalar('select id from public.friend_requests where from_user_id is null');
        await assert.rejects(rpc('accept_friend_request', [legacyNull]), /recipient/);
        await assert.rejects(rpc('reject_friend_request', [legacyNull]), /recipient/);
      });
      const rejected = await asUser(A, () => scalar(`insert into public.friend_requests(from_user_id, to_user_id) values ($1, $2) returning id`, [A, B]));
      await asUser(B, () => rpc('reject_friend_request', [rejected]));
      assert.equal(await scalar('select status from public.friend_requests where id = $1', [rejected]), 'rejected');
      const blocked = await asUser(A, () => scalar(`insert into public.friend_requests(from_user_id, to_user_id) values ($1, $2) returning id`, [A, B]));
      await asUser(B, () => db.query('insert into public.user_blocks(blocker_id, blocked_id) values ($1, $2)', [B, A]));
      await asUser(B, () => assert.rejects(rpc('accept_friend_request', [blocked]), /blocked/));
      await asUser(B, () => assert.rejects(rpc('reject_friend_request', [blocked]), /blocked/));
      await asUser(A, () => assert.rejects(db.query(`insert into public.friend_requests(from_user_id, to_user_id) values ($1, $2)`, [A, B]), /row-level security/));
      await db.exec('delete from public.user_blocks');
      await db.query(`update public.friendships set status = 'blocked' where canonical_a = $1 and canonical_b = $2`, [A, B]);
      await asUser(B, () => assert.rejects(rpc('accept_friend_request', [blocked]), /blocked/));
      await asUser(B, () => assert.rejects(rpc('reject_friend_request', [blocked]), /blocked/));
      assert.equal(await scalar('select status from public.friend_requests where id = $1', [blocked]), 'pending');
      await db.query(`update public.friendships set status = 'accepted' where canonical_a = $1 and canonical_b = $2`, [A, B]);
      await asRole('anon', null, () => assert.rejects(db.query(`insert into public.friend_requests(from_user_id, to_user_id) values ($1, $2)`, [A, B]), /row-level security/));
    });

    await t.test('enqueue explicitly denies anon, PUBLIC and authenticated despite default grants', async () => {
      const signature = 'public.enqueue_notification(uuid,text,text,text,jsonb)';
      for (const role of ['anon', 'authenticated']) await asRole(role, B, async () => {
        assert.equal(await scalar('select has_function_privilege($1, $2, \'EXECUTE\')', [role, signature]), false);
        await assert.rejects(rpc('enqueue_notification', [B, 'forged', 'Forged', 'Forged', {}]), /permission denied/);
      });
      assert.equal(await scalar(`select count(*)::int from pg_proc p, lateral aclexplode(p.proacl) a
        where p.oid = $1::regprocedure and a.grantee = 0`, [signature]), 0);
      assert.equal(await scalar(`select count(*)::int from public.notification_events where notification_type = 'forged'`), 0);
    });

    await t.test('direct invitations verify parent ownership in production AND sandbox; links cannot be forged/reparented', async () => {
      for (const [meet, attacker] of [[privateMeet, C], [testMeet, E]]) await asUser(attacker, async () => {
        await assert.rejects(db.query(`insert into public.meet_invitations(meet_id, invitee_id, invited_by) values ($1, $2, $3)`, [meet.id, attacker, attacker]), /parent ownership|row-level security/);
        await assert.rejects(db.query(`insert into public.meet_invitations(meet_id, invitee_id, invited_by) values ($1, $2, $3)`, [meet.id, attacker, meet.created_by]), /row-level security/);
        await assert.rejects(db.query(`insert into public.meet_invite_links(meet_id, token_hash, created_by) values ($1, $2, $3)`, [meet.id, attacker, attacker]), /parent ownership|row-level security/);
      });
      const invite = await asUser(A, () => scalar(`insert into public.meet_invitations(meet_id, invitee_id, invited_by) values ($1, $2, $3) returning id`, [privateMeet.id, C, A]));
      await asUser(A, () => assert.rejects(db.query('update public.meet_invitations set invited_by = $1 where id = $2', [C, invite]), /immutable/));
      // Defense in depth: even an accidentally added permissive link policy must
      // not permit changing a link's identity or claiming another host's meet.
      await db.exec('create policy "Legacy link writer" on public.meet_invite_links for all using(true) with check(true)');
      const token = await asUser(A, () => rpc('create_meet_invite_link', [privateMeet.id]));
      await asUser(A, () => assert.rejects(db.query('update public.meet_invite_links set meet_id = $1', [testMeet.id]), /immutable|parent ownership/));
      await asUser(C, async () => {
        await assert.rejects(db.exec(`update public.meet_invite_links set revoked_at = now()`), /parent ownership/);
        await assert.rejects(db.exec('delete from public.meet_invite_links'), /parent ownership/);
        await assert.rejects(db.query(`insert into public.meet_invite_links(meet_id, token_hash, created_by) values ($1, 'forged-token', $2)`, [privateMeet.id, C]), /parent ownership/);
      });
      assert.ok(token);
      await db.exec('drop policy "Legacy link writer" on public.meet_invite_links');
      assert.equal(await scalar(`select count(*)::int from public.meet_invite_links where revoked_at is not null`), 0);
      const repaired = await asUser(A, () => rpc('create_meet_invitation', [privateMeet.id, E]));
      assert.equal(repaired.id, oldForgedInvite);
      assert.equal(repaired.invited_by, A);
      assert.equal(repaired.approved_at, null);
      assert.equal(await asUser(E, () => rpc('can_access_meet', [privateMeet.id])), true);
      await asUser(E, () => assert.rejects(rpc('set_meet_attendance', [privateMeet.id, 'going']), /awaiting host approval/));
    });

    await t.test('RSVP withdrawal/rejoin retains separate approval, responses cannot self-approve, approval enforces capacity', async () => {
      await db.exec(`create function public.test_assert_meet_lock() returns trigger language plpgsql as $$
        begin
          if not exists (select 1 from pg_locks where pid = pg_backend_pid() and granted
            and relation = 'public.meets'::regclass and mode = 'RowShareLock') then
            raise exception 'Attendance capacity write must hold the meet lock'; end if;
          return new;
        end;
      $$;
      create trigger test_assert_meet_lock before insert or update on public.meet_attendees
        for each row when (new.status = 'going') execute function public.test_assert_meet_lock();`);
      try {
        const approved = await scalar('select approved_at from public.meet_invitations where meet_id = $1 and invitee_id = $2', [privateMeet.id, B]);
        await asUser(B, () => rpc('set_meet_attendance', [privateMeet.id, null]));
        assert.deepEqual(await scalar('select approved_at from public.meet_invitations where meet_id = $1 and invitee_id = $2', [privateMeet.id, B]), approved);
        await asUser(B, () => rpc('set_meet_attendance', [privateMeet.id, 'going']));
        await asUser(A, () => rpc('create_meet_invitation', [privateMeet.id, C]));
        await asUser(C, () => rpc('respond_meet_invitation', [privateMeet.id, 'accepted']));
        await asUser(C, async () => {
          assert.deepEqual((await db.query(`update public.meet_invitations set approved_at = now()
            where meet_id = $1 and invitee_id = $2 returning id`, [privateMeet.id, C])).rows, []);
          await assert.rejects(db.query(`insert into public.meet_attendees(meet_id, user_id, status)
            values ($1, $2, 'pending')`, [privateMeet.id, C]), /row-level security/);
        });
        await asUser(C, () => assert.rejects(rpc('set_meet_attendance', [privateMeet.id, 'going']), /awaiting host approval/));
        await asUser(A, () => assert.rejects(rpc('approve_meet_attendee', [privateMeet.id, C]), /full/));
        assert.equal(await scalar('select approved_at from public.meet_invitations where meet_id = $1 and invitee_id = $2', [privateMeet.id, C]), null);
        await asUser(A, () => rpc('approve_meet_attendee', [privateMeet.id, C, 'interested']));
        await asUser(C, () => assert.rejects(rpc('set_meet_attendance', [privateMeet.id, 'going']), /full/));
        await asUser(B, () => rpc('set_meet_attendance', [privateMeet.id, null]));
        await asUser(A, () => rpc('approve_meet_attendee', [privateMeet.id, C]));
        await asUser(B, () => assert.rejects(rpc('set_meet_attendance', [privateMeet.id, 'going']), /full/));
        await asUser(A, () => rpc('remove_meet_attendee', [privateMeet.id, C]));
        await asUser(C, () => assert.rejects(rpc('set_meet_attendance', [privateMeet.id, 'interested']), /awaiting host approval/));
        await asUser(B, () => rpc('set_meet_attendance', [privateMeet.id, 'going']));
      } finally {
        await db.exec('drop trigger test_assert_meet_lock on public.meet_attendees; drop function public.test_assert_meet_lock()');
      }
    });

    await t.test('valid link reopening preserves genuine responses, host approval and withdrawn/rejoined RSVPs in both scopes', async () => {
      for (const scope of ['production', 'sandbox']) {
        const host = await user(scope === 'production'); const guest = await user();
        if (scope === 'sandbox') { await sandbox(host); await sandbox(guest); }
        const meet = await asUser(host, () => createMeet(false, 1));
        const token = await asUser(host, () => rpc('create_meet_invite_link', [meet.id]));
        await asUser(guest, () => rpc('redeem_meet_invite_link', [token]));
        await asUser(guest, () => rpc('respond_meet_invitation', [meet.id, 'accepted']));
        const invitation = () => scalar('select to_jsonb(i) from public.meet_invitations i where meet_id = $1 and invitee_id = $2', [meet.id, guest]);
        const attendee = () => scalar('select to_jsonb(a) from public.meet_attendees a where meet_id = $1 and user_id = $2', [meet.id, guest]);
        const responded = await invitation();
        await asUser(guest, () => rpc('redeem_meet_invite_link', [token]));
        assert.deepEqual(await invitation(), responded);
        await asUser(guest, () => assert.rejects(rpc('set_meet_attendance', [meet.id, 'going']), /awaiting host approval/));
        await asUser(host, () => rpc('approve_meet_attendee', [meet.id, guest]));
        const approved = await invitation(); const going = await attendee();
        assert.ok(approved.approved_at);
        const otherToken = await asUser(host, () => rpc('create_meet_invite_link', [meet.id]));
        for (const link of [token, otherToken, token]) {
          assert.equal(await asUser(guest, () => rpc('redeem_meet_invite_link', [link])), meet.id);
          assert.deepEqual(await invitation(), approved);
          assert.deepEqual(await attendee(), going);
        }
        await asUser(guest, () => rpc('set_meet_attendance', [meet.id, null]));
        await asUser(guest, () => rpc('redeem_meet_invite_link', [token]));
        assert.deepEqual(await invitation(), approved);
        assert.equal(await attendee(), undefined);
        await asUser(guest, () => rpc('set_meet_attendance', [meet.id, 'going']));
        assert.equal((await attendee()).status, 'going');
        await asUser(host, () => rpc('create_meet_invitation', [meet.id, guest]));
        assert.equal((await invitation()).status, 'pending');
        assert.equal((await invitation()).approved_at, null);
        assert.equal((await attendee()).status, 'pending');
        await asUser(guest, () => assert.rejects(rpc('set_meet_attendance', [meet.id, 'going']), /awaiting host approval/));
        await asUser(host, () => rpc('approve_meet_attendee', [meet.id, guest]));
        await db.query(`update public.meet_invite_links set expires_at = now() - interval '1 second'
          where token_hash = encode(extensions.digest($1, 'sha256'), 'hex')`, [token]);
        await asUser(guest, () => assert.rejects(rpc('redeem_meet_invite_link', [token]), /invalid or expired/));
        await asUser(guest, () => rpc('redeem_meet_invite_link', [otherToken]));
        assert.equal((await invitation()).status, 'accepted');
        assert.ok((await invitation()).approved_at);
      }
    });

    await t.test('bidirectional blocks hide meets/attendees and guard invitation/RSVP/approve/respond/link RPCs', async () => {
      const token = await asUser(A, () => rpc('create_meet_invite_link', [privateMeet.id]));
      await asUser(A, () => rpc('create_meet_invitation', [privateMeet.id, C]));
      for (const [blocker, blocked] of [[A, B], [B, A]]) {
        await db.query('insert into public.user_blocks(blocker_id, blocked_id) values ($1, $2)', [blocker, blocked]);
        await asUser(B, async () => {
          assert.equal(await rpc('can_access_meet', [real.id]), false);
          assert.equal(await scalar('select count(*)::int from public.meets where id = $1', [privateMeet.id]), 0);
          assert.equal(await scalar('select count(*)::int from public.meet_attendees where meet_id = $1', [privateMeet.id]), 0);
          await assert.rejects(rpc('set_meet_attendance', [real.id, 'going']), /blocked/);
          await assert.rejects(rpc('respond_meet_invitation', [privateMeet.id, 'accepted']), /blocked/);
          await assert.rejects(rpc('redeem_meet_invite_link', [token]), /blocked/);
        });
        await asUser(A, async () => {
          await assert.rejects(rpc('create_meet_invitation', [privateMeet.id, B]), /blocked/);
          await assert.rejects(rpc('approve_meet_attendee', [privateMeet.id, B]), /blocked/);
        });
        // Third-party attendees must not expose blocked participants either.
        await asUser(B, () => assert.rejects(db.query(`insert into public.meet_invitations(meet_id, invitee_id, invited_by) values ($1, $2, $3)`, [privateMeet.id, B, B])));
        await db.exec('delete from public.user_blocks');
      }
      await db.query('insert into public.user_blocks(blocker_id, blocked_id) values ($1, $2)', [B, C]);
      await asUser(C, async () => assert.equal(await scalar('select count(*)::int from public.meet_attendees where meet_id = $1 and user_id = $2', [privateMeet.id, B]), 0));
      await db.exec('delete from public.user_blocks');
    });

    await t.test('sandbox wrapper boundaries, private ACLs and manual production access survive the fixes', async () => {
      await asUser(A, () => assert.rejects(rpc('set_meet_attendance', [testMeet.id, 'going']), /Sandbox cohort/));
      await asUser(D, () => assert.rejects(rpc('create_meet_invitation', [testMeet.id, B]), /Sandbox cohort/));
      await asUser(D, () => rpc('create_meet_invitation', [testMeet.id, E]));
      const token = await asUser(D, () => rpc('create_meet_invite_link', [testMeet.id]));
      await asUser(E, () => rpc('redeem_meet_invite_link', [token]));
      await asUser(E, () => rpc('respond_meet_invitation', [testMeet.id, 'accepted']));
      await asUser(D, () => rpc('approve_meet_attendee', [testMeet.id, E]));
      await asUser(E, () => rpc('set_meet_attendance', [testMeet.id, null]));
      await asUser(E, () => rpc('set_meet_attendance', [testMeet.id, 'going']));
      await asUser(E, () => rpc('set_meet_attendance', [real.id, 'going']));
      await asUser(E, () => assert.rejects(db.exec(`select billing_private.set_meet_attendance('${testMeet.id}', 'going')`), /permission denied/));
      assert.equal(await scalar('select count(*)::int from public.notification_events where data->>\'meet_id\' = $1', [testMeet.id]), 0);
      await db.query(`update public.sandbox_billing_access set expires_at = now() - interval '1 second' where user_id = $1`, [E]);
      await asUser(E, () => assert.rejects(rpc('redeem_meet_invite_link', [token]), /Sandbox cohort/));
      await sandbox(E);
      assert.equal(await scalar('select public.has_active_premium($1)', [D]), false);
      assert.equal(await scalar('select public.has_active_premium($1)', [A]), true);
    });

    await t.test('presentation and readable-profile RPCs expose only RLS-visible verified styling, never billing rows', async () => {
      const presentations = ids => db.query('select * from public.get_profile_presentations($1::uuid[]) order by user_id', [ids]);
      await asUser(B, async () => {
        const rows = (await presentations([A, D, F])).rows;
        assert.deepEqual(rows, [
          { user_id: A, is_active_premium: true, accent_color: '#123456' },
          { user_id: D, is_active_premium: false, accent_color: null },
          { user_id: F, is_active_premium: false, accent_color: null },
        ]);
        assert.equal(await scalar('select count(*)::int from public.user_memberships where user_id = $1', [A]), 0);
      });
      assert.deepEqual((await asUser(E, () => presentations([D]))).rows, [{ user_id: D, is_active_premium: true, accent_color: '#abcdef' }]);
      await asUser(A, () => db.query(`update public.profiles set profile_visibility = 'private' where id = $1`, [A]));
      assert.deepEqual((await asUser(B, () => presentations([A]))).rows, []);
      await asUser(A, () => db.query(`update public.profiles set profile_visibility = 'public' where id = $1`, [A]));
      await db.query('insert into public.user_blocks(blocker_id, blocked_id) values ($1, $2)', [B, A]);
      assert.deepEqual((await asUser(B, () => presentations([A]))).rows, []);
      await db.exec('delete from public.user_blocks');
      await asUser(A, () => db.query(`update public.profiles set instagram_handle = 'paid' where id = $1`, [A]));
      await asUser(D, () => db.query(`update public.profiles set instagram_handle = 'testonly' where id = $1`, [D]));
      assert.equal(await asUser(B, () => scalar('select instagram_handle from public.get_readable_profiles($1::uuid[])', [[A]])), 'paid');
      assert.equal(await asUser(B, () => scalar('select instagram_handle from public.get_readable_profiles($1::uuid[])', [[D]])), null);
      assert.equal(await asUser(E, () => scalar('select instagram_handle from public.get_readable_profiles($1::uuid[])', [[D]])), 'testonly');
      await asUser(B, () => assert.rejects(db.query(`update public.profiles set instagram_handle = 'forged' where id = $1`, [B]), /Premium required/));
      await asUser(D, () => assert.rejects(db.query(`update public.profiles set social_handles_sandbox = '{}' where id = $1`, [D]), /server-owned/));
      await db.query(`update public.user_memberships set current_period_end = now() - interval '1 second' where user_id = $1`, [A]);
      assert.deepEqual((await asUser(B, () => presentations([A]))).rows, [{ user_id: A, is_active_premium: false, accent_color: null }]);
      assert.equal(await asUser(B, () => scalar('select instagram_handle from public.get_readable_profiles($1::uuid[])', [[A]])), null);
      await asUser(A, () => db.query(`update public.profiles set display_name = 'Unrelated edit', instagram_handle = 'paid' where id = $1`, [A]));
      await asUser(A, () => assert.rejects(db.query(`update public.profiles set instagram_handle = 'newpaid' where id = $1`, [A]), /Premium required/));
      await asUser(A, () => db.query('update public.profiles set instagram_handle = null where id = $1', [A]));
      await db.query(`update public.user_memberships set current_period_end = null where user_id = $1`, [A]);
      await asRole('anon', null, () => assert.rejects(presentations([A]), /permission denied/));
      const production = await user();
      await db.query(`insert into public.user_memberships(user_id, plan, status, provider, billing_environment,
        billing_entitlement_id, provider_product_id, current_period_end) values
        ($1, 'premium', 'active', 'revenuecat', 'PRODUCTION', 'premium', 'monthly', now() + interval '1 day')`, [production]);
      assert.equal((await asUser(B, () => presentations([production]))).rows[0].is_active_premium, true);
      await db.query(`update public.user_memberships set status = 'past_due' where user_id = $1`, [production]);
      assert.equal((await asUser(B, () => presentations([production]))).rows[0].is_active_premium, false);
      await db.query(`update public.sandbox_billing_access set expires_at = now() - interval '1 second' where user_id = $1`, [D]);
      assert.deepEqual((await asUser(E, () => presentations([D]))).rows, [{ user_id: D, is_active_premium: false, accent_color: null }]);
      assert.equal(await asUser(E, () => scalar('select instagram_handle from public.get_readable_profiles($1::uuid[])', [[D]])), null);
      await sandbox(D);
    });

    await t.test('pending-only reporting uniqueness allows reporting new incidents without deleting history', async () => {
      const report = await asUser(B, () => rpc('submit_content_report', [A, null, 'spam', 'First incident']));
      await asUser(B, () => assert.rejects(rpc('submit_content_report', [A, null, 'spam', 'Duplicate']), /already reported/));
      await asUser(C, () => rpc('moderate_report', [report, 'dismiss']));
      const next = await asUser(B, () => rpc('submit_content_report', [A, null, 'harassment', 'New incident']));
      assert.notEqual(next, report);
      assert.equal(await scalar('select count(*)::int from public.content_reports where reporter_id = $1 and reported_user_id = $2', [B, A]), 2);
      const meetReport = await asUser(B, () => rpc('submit_content_report', [null, real.id, 'spam', null]));
      await asUser(C, () => rpc('moderate_report', [meetReport, 'dismiss']));
      assert.notEqual(await asUser(B, () => rpc('submit_content_report', [null, real.id, 'spam', null])), meetReport);
    });

    await t.test('every real social field is paid-gated, masked and scoped independently without changing legacy payloads', async () => {
      assert.deepEqual((await db.query(`select column_name from information_schema.columns where table_schema = 'public'
        and table_name = 'profiles' and column_name like '%\\_handle' escape '\\' order by column_name`)).rows.map(row => row.column_name), [...handles].sort());
      for (const field of handles) await asUser(F, () => assert.rejects(db.query(`update public.profiles set ${field} = 'forged-new' where id = $1`, [F]), /Premium required/));
      await asUser(F, () => db.query(`update public.profiles set display_name = 'Unchanged legacy handles',
        ${handles.map(field => `${field} = 'legacy-${field}'`).join(', ')} where id = $1`, [F]));
      const read = (viewer, target) => asUser(viewer, () => scalar('select to_jsonb(p) from public.get_readable_profiles($1::uuid[]) p', [[target]]));
      for (const field of handles) assert.equal((await read(B, F))[field], null);
      for (const field of handles) await asUser(F, () => db.query(`update public.profiles set ${field} = null where id = $1`, [F]));
      const target = await user();
      await sandbox(target);
      await asUser(target, () => db.query(`update public.profiles set ${handles.map(field => `${field} = 'test-${field}'`).join(', ')} where id = $1`, [target]));
      for (const field of handles) {
        assert.equal((await read(B, target))[field], null);
        assert.equal((await read(E, target))[field], `test-${field}`);
      }
      await db.query(`insert into public.user_memberships(user_id, plan, status, provider) values ($1, 'premium', 'active', 'manual')`, [target]);
      await asUser(target, () => db.query('update public.profiles set instagram_handle = null where id = $1', [target]));
      for (const field of handles.slice(1)) assert.equal((await read(B, target))[field], null);
      await asUser(target, () => db.query(`update public.profiles set instagram_handle = 'real-instagram' where id = $1`, [target]));
      assert.equal((await read(B, target)).instagram_handle, 'real-instagram');
      for (const field of handles.slice(1)) {
        assert.equal((await read(B, target))[field], null);
        assert.equal((await read(E, target))[field], `test-${field}`);
      }
      await db.query(`update public.user_memberships set current_period_end = now() - interval '1 second' where user_id = $1`, [target]);
      await asUser(target, () => db.query(`update public.profiles set youtube_handle = 'new-test-youtube' where id = $1`, [target]));
      assert.equal((await read(E, target)).instagram_handle, null);
      assert.equal((await read(E, target)).youtube_handle, 'new-test-youtube');
      await db.query(`update public.sandbox_billing_access set expires_at = now() - interval '1 second' where user_id = $1`, [target]);
      for (const field of handles) assert.equal((await read(E, target))[field], null);
      await asUser(target, () => db.query(`update public.profiles set display_name = 'Expired but editable' where id = $1`, [target]));
      for (const field of handles) await asUser(target, () => assert.rejects(db.query(`update public.profiles set ${field} = 'expired-write' where id = $1`, [target]), /Premium required/));
    });

    await t.test('moderator privileges are live, revoked or suspended sessions cannot enforce, and genuine moderators can release accounts', async () => {
      const moderator = await user(); const target = await user(); const reporter = await user();
      await db.query('insert into public.moderation_admins(user_id) values ($1)', [moderator]);
      const report = await asUser(reporter, () => rpc('submit_content_report', [target, null, 'spam', null]));
      assert.equal(await asUser(moderator, () => rpc('is_moderator')), true);
      await db.query(`insert into public.account_moderation(user_id, status) values ($1, 'suspended')`, [moderator]);
      await asUser(moderator, async () => {
        assert.equal(await rpc('is_moderator'), false);
        await assert.rejects(rpc('moderate_report', [report, 'ban']), /Moderator access required/);
      });
      await db.query('delete from public.account_moderation where user_id = $1', [moderator]);
      await asUser(moderator, () => rpc('moderate_report', [report, 'ban']));
      await asUser(moderator, () => rpc('moderate_report', [report, 'reinstate']));
      assert.equal(await scalar('select status from public.account_moderation where user_id = $1', [target]), 'active');
      await db.query('delete from public.moderation_admins where user_id = $1', [moderator]);
      await asUser(moderator, async () => {
        assert.equal(await rpc('is_moderator'), false);
        await assert.rejects(rpc('moderate_report', [report, 'ban']), /Moderator access required/);
      });
    });

    await t.test('ban maps to banned, moderation removal is independent of cancellation and hosts cannot undo it', async () => {
      const removed = await asUser(A, () => createMeet());
      const report = await asUser(B, () => rpc('submit_content_report', [null, removed.id, 'spam', null]));
      await asUser(C, () => rpc('moderate_report', [report, 'remove_meet']));
      assert.equal(await scalar('select moderation_removed from public.meets where id = $1', [removed.id]), true);
      assert.equal(await scalar('select status from public.meets where id = $1', [removed.id]), 'cancelled');
      await asUser(A, async () => {
        assert.equal(await rpc('can_access_meet', [removed.id]), false);
        assert.deepEqual((await db.query(`update public.meets set status = 'upcoming', moderation_removed = false where id = $1 returning id`, [removed.id])).rows, []);
        await assert.rejects(rpc('set_meet_attendance', [removed.id, 'going']), /unavailable/);
        await assert.rejects(db.query(`insert into public.meets(title, location_name, latitude, longitude, start_time, created_by, moderation_removed)
          values ('Forged', 'Here', 0, 0, now(), $1, true)`, [A]), /immutable/);
      });
      assert.equal(await scalar('select moderation_removed from public.meets where id = $1', [removed.id]), true);
      const target = await user(true);
      await asUser(target, () => db.query(`insert into public.cars(user_id, make, model) values ($1, 'Before', 'Ban')`, [target]));
      await asUser(target, () => db.query(`insert into public.locations(user_id, lat, lng) values ($1, 0, 0)`, [target]));
      await asUser(target, () => db.query(`update public.profiles set location_visibility = 'everyone' where id = $1`, [target]));
      const bannedMeet = await asUser(target, () => createMeet());
      const ban = await asUser(B, () => rpc('submit_content_report', [target, null, 'harassment', null]));
      await asUser(C, () => rpc('moderate_report', [ban, 'ban']));
      assert.equal(await scalar('select status from public.account_moderation where user_id = $1', [target]), 'banned');
      await asUser(target, async () => {
        await assert.rejects(db.query(`update public.profiles set bio = 'Abuse' where id = $1`, [target]), /restricted/);
        await assert.rejects(db.query(`update public.cars set description = 'Abuse' where user_id = $1`, [target]), /restricted/);
        await assert.rejects(db.query(`insert into public.cars(user_id, make, model) values ($1, 'New', 'Abuse')`, [target]), /restricted/);
        assert.equal(await scalar('select count(*)::int from public.profiles where id = $1', [target]), 1);
        assert.ok(await rpc('submit_moderation_appeal', ['Please review', 'I would like to appeal.']));
        assert.ok(await rpc('export_my_account_data'));
      });
      await asUser(B, async () => {
        for (const [table, column] of [['profiles', 'id'], ['cars', 'user_id'], ['locations', 'user_id']])
          assert.equal(await scalar(`select count(*)::int from public.${table} where ${column} = $1`, [target]), 0);
        assert.equal(await rpc('can_access_meet', [bannedMeet.id]), false);
        assert.equal(await scalar('select count(*)::int from public.get_nearby_public_locations(0, 0, 100) where user_id = $1', [target]), 0);
        assert.deepEqual((await db.query('select * from public.get_profile_presentations($1::uuid[])', [[target]])).rows, []);
      });
      await asUser(target, () => rpc('delete_my_account'));
      assert.equal(await scalar('select count(*)::int from auth.users where id = $1', [target]), 0);
      const archivedAppeal = await scalar(`select id from public.moderation_appeals where user_id is null and status = 'pending'
        and reason = 'Please review'`);
      await asUser(C, () => rpc('review_moderation_appeal', [archivedAppeal, 'denied', 'Archived after account deletion']));
      assert.equal(await scalar('select status from public.moderation_appeals where id = $1', [archivedAppeal]), 'denied');
      const sandboxReport = await asUser(C, () => rpc('submit_content_report', [null, testMeet.id, 'spam', null]));
      await db.query(`insert into public.account_moderation(user_id, status) values ($1, 'banned')`, [D]);
      await db.query(`update public.sandbox_billing_access set expires_at = now() - interval '1 second' where user_id = $1`, [D]);
      await asUser(C, () => rpc('moderate_report', [sandboxReport, 'remove_meet']));
      assert.equal(await scalar('select moderation_removed from public.meets where id = $1', [testMeet.id]), true);
      await asUser(D, async () => {
        assert.deepEqual((await db.query(`update public.meets set status = 'upcoming', moderation_removed = false where id = $1 returning id`, [testMeet.id])).rows, []);
      });
    });

    await t.test('account deletion fails closed for both Storage owner conventions; finalizer is service-only and identity-explicit', async () => {
      const victim = await user();
      for (const column of ['owner', 'owner_id']) {
        await db.query(`insert into storage.objects(${column}, name) values ($1, 'owned.jpg')`, [victim]);
        await asUser(victim, () => assert.rejects(rpc('delete_my_account'), /Storage cleanup required/));
        await asUser(victim, async () => {
          assert.deepEqual((await db.query('delete from public.profiles where id = $1 returning id', [victim])).rows, []);
          await assert.rejects(db.query('delete from auth.users where id = $1', [victim]), /permission denied/);
        });
        await asRole('service_role', null, () => assert.rejects(rpc('delete_account_data', [victim]), /Storage cleanup required/));
        await assert.rejects(db.query('delete from auth.users where id = $1', [victim]), /Storage cleanup required/);
        await assert.rejects(db.query('delete from public.profiles where id = $1', [victim]), /Storage cleanup required/);
        assert.equal(await scalar(`select count(*)::int from storage.objects where ${column}::text = $1`, [victim]), 1);
        assert.equal(await scalar('select count(*)::int from auth.users where id = $1', [victim]), 1);
        // Local fixture simulates successful Storage API removal. Application
        // functions must never perform this metadata DELETE themselves.
        await db.exec('delete from storage.objects');
      }
      for (const role of ['anon', 'authenticated']) await asRole(role, victim, () => assert.rejects(rpc('delete_account_data', [victim]), /permission denied/));
      await asRole('service_role', null, () => assert.rejects(rpc('delete_account_data', [null]), /identity required/));
      await db.query(`insert into storage.objects(owner_id, name) values ($1, $2)`, [B, `${victim}/not-owned-by-path.jpg`]);
      // The JWT subject intentionally differs from the explicit finalizer user.
      await asRole('service_role', A, () => rpc('delete_account_data', [victim]));
      assert.equal(await scalar('select count(*)::int from auth.users where id = $1', [victim]), 0);
      assert.equal(await scalar('select count(*)::int from auth.users where id = $1', [A]), 1);
      assert.equal(await scalar('select count(*)::int from storage.objects where owner_id = $1', [B]), 1);
      await db.exec('delete from storage.objects');
      await assert.rejects(db.query(`insert into storage.objects(owner_id, name) values ($1, 'late-upload.jpg')`, [victim]), /unavailable/);
      const own = await user();
      await asUser(own, () => rpc('delete_my_account'));
      assert.equal(await scalar('select count(*)::int from auth.users where id = $1', [own]), 0);
    });

    await t.test('finalization requires a durable marker and recognizes UUID ownership independent of textual case', async () => {
      const victim = await user();
      const originalBegin = await scalar(`select pg_get_functiondef('public.begin_account_deletion(uuid)'::regprocedure)`);
      await db.exec(`create or replace function public.begin_account_deletion(p_user_id uuid) returns void
        language plpgsql security definer set search_path = public as $$ begin return; end; $$`);
      try {
        await asRole('service_role', null, () => assert.rejects(rpc('delete_account_data', [victim]), /marker required/));
        assert.equal(await scalar('select count(*)::int from auth.users where id = $1', [victim]), 1);
      } finally { await db.exec(originalBegin); }
      await db.query(`insert into storage.objects(owner_id, name) values ($1, 'uppercase-owner.jpg')`, [victim.toUpperCase()]);
      await asRole('service_role', null, () => assert.rejects(rpc('delete_account_data', [victim]), /Storage cleanup required/));
      assert.equal(await scalar('select count(*)::int from auth.users where id = $1', [victim]), 1);
      assert.equal(await scalar(`select count(*)::int from storage.objects where name = 'uppercase-owner.jpg'`), 1);
      await db.exec('delete from storage.objects');
      await asRole('service_role', null, () => rpc('delete_account_data', [victim]));
    });

    await t.test('explicit service finalization cascades sandbox invitations independently of an unrelated JWT subject', async () => {
      const host = await user(); const victim = await user();
      await sandbox(host); await sandbox(victim);
      const meet = await asUser(host, () => createMeet(false));
      await asUser(host, () => rpc('create_meet_invitation', [meet.id, victim]));
      await asRole('service_role', A, () => rpc('delete_account_data', [victim]));
      assert.equal(await scalar('select count(*)::int from auth.users where id = $1', [victim]), 0);
      assert.equal(await scalar('select count(*)::int from auth.users where id = $1', [A]), 1);
      assert.equal(await scalar('select count(*)::int from public.meets where id = $1', [meet.id]), 1);
      assert.equal(await scalar('select count(*)::int from public.meet_invitations where meet_id = $1', [meet.id]), 0);
      assert.equal(await scalar('select count(*)::int from public.meet_attendees where meet_id = $1', [meet.id]), 0);
    });

    await t.test('Edge cleanup RPCs durably stop uploads, page owned objects and safely finalize after retryable cleanup', async () => {
      const victim = await user();
      await db.query(`insert into storage.objects(owner_id, name)
        select $1, 'image-' || lpad(n::text, 3, '0') from generate_series(1, 101) n`, [victim]);
      await db.query(`insert into storage.objects(owner, bucket_id, name) values ($1, 'other-bucket', 'legacy-owner.jpg')`, [victim]);
      await db.query(`insert into storage.objects(owner_id, name) values ($1, 'unrelated.jpg')`, [B]);
      for (const role of ['anon', 'authenticated']) await asRole(role, victim, async () => {
        await assert.rejects(rpc('begin_account_deletion', [victim]), /permission denied/);
        await assert.rejects(rpc('list_account_storage_objects', [victim, 100]), /permission denied/);
        await assert.rejects(db.query('insert into public.account_deletion_requests(user_id) values ($1)', [victim]), /permission denied/);
      });
      assert.equal((await asRole('service_role', null, () => db.query('select * from public.list_account_storage_objects($1)', [victim]))).rows.length, 100);
      await asRole('service_role', null, () => rpc('begin_account_deletion', [victim]));
      await asRole('service_role', null, () => rpc('begin_account_deletion', [victim]));
      assert.equal(await scalar('select count(*)::int from public.account_deletion_locks where user_id = $1', [victim]), 1);
      await assert.rejects(db.query(`insert into storage.objects(owner_id, name) values ($1, 'late.jpg')`, [victim]), /deletion is in progress/);
      await assert.rejects(db.query(`update storage.objects set name = 'changed.jpg' where owner_id = $1`, [victim]), /deletion is in progress/);
      await asUser(victim, () => assert.rejects(db.query(`update public.profiles set bio = 'Late write' where id = $1`, [victim]), /deletion is in progress/));
      await asRole('service_role', null, () => assert.rejects(rpc('delete_account_data', [victim]), /Storage cleanup required/));
      assert.equal(await scalar('select count(*)::int from public.account_deletion_locks where user_id = $1', [victim]), 1);
      const page = () => asRole('service_role', null, () => db.query('select * from public.list_account_storage_objects($1, $2)', [victim, 1000]));
      const first = (await page()).rows;
      assert.equal(first.length, 100);
      assert.deepEqual(Object.keys(first[0]).sort(), ['bucket_id', 'name']);
      await db.query('delete from storage.objects where owner_id = $1 and name = any($2::text[])', [victim, first.map(o => o.name)]);
      const remaining = (await page()).rows;
      assert.equal(remaining.length, 2);
      assert.ok(remaining.some(o => o.bucket_id === 'other-bucket' && o.name === 'legacy-owner.jpg'));
      await db.query('delete from storage.objects where owner_id = $1 or owner = $1::uuid', [victim]);
      assert.deepEqual((await page()).rows, []);
      await asRole('service_role', A, () => rpc('delete_account_data', [victim]));
      await asRole('service_role', A, () => rpc('delete_account_data', [victim]));
      assert.equal(await scalar('select count(*)::int from auth.users where id = $1', [victim]), 0);
      assert.equal(await scalar('select count(*)::int from public.account_deletion_requests where user_id = $1', [victim]), 0);
      assert.equal(await scalar('select count(*)::int from public.account_deletion_locks where user_id = $1', [victim]), 0);
      assert.equal(await scalar(`select count(*)::int from storage.objects where name = 'unrelated.jpg'`), 1);
      await db.exec('delete from storage.objects');
    });

    await t.test('Storage guards also execute against owner-only and owner_id-only schemas', async () => {
      for (const [present, absent, type] of [['owner', 'owner_id', 'text'], ['owner_id', 'owner', 'uuid']]) {
        const victim = await user();
        await db.exec(`alter table storage.objects drop column ${absent}`);
        try {
          await db.query(`insert into storage.objects(${present}, name) values ($1, 'single-owner.jpg')`, [victim]);
          await asUser(victim, () => assert.rejects(rpc('delete_my_account'), /Storage cleanup required/));
          assert.equal(await scalar('select count(*)::int from storage.objects'), 1);
          await db.exec('delete from storage.objects');
          await asRole('service_role', null, () => rpc('delete_account_data', [victim]));
          assert.equal(await scalar('select count(*)::int from auth.users where id = $1', [victim]), 0);
        } finally {
          await db.exec(`alter table storage.objects add column ${absent} ${type}`);
        }
      }
    });

    await t.test('deleting reporter, subject, meet and moderator anonymizes and preserves reports/actions/appeals', async () => {
      const host = await user(true); const reporter = await user(); const moderator = await user();
      await db.query('insert into public.moderation_admins(user_id) values ($1)', [moderator]);
      const meet = await asUser(host, () => createMeet(false));
      await asUser(host, () => rpc('create_meet_invitation', [meet.id, reporter]));
      const meetReport = await asUser(reporter, () => rpc('submit_content_report', [null, meet.id, 'spam', 'Meet evidence']));
      await asUser(moderator, () => rpc('moderate_report', [meetReport, 'remove_meet', 'Keep this history']));
      const accountReport = await asUser(reporter, () => rpc('submit_content_report', [host, null, 'spam', 'Account evidence']));
      await asUser(moderator, () => rpc('moderate_report', [accountReport, 'ban']));
      const appeal = await asUser(host, () => rpc('submit_moderation_appeal', ['Review', 'Appeal evidence']));
      await asUser(moderator, () => rpc('review_moderation_appeal', [appeal, 'approved', 'Reviewed evidence']));
      const eventId = await scalar(`insert into public.notification_events(recipient_user_id, notification_type, title, body)
        values ($1, 'fixture', 'Fixture', 'Fixture') returning id`, [reporter]);
      const jobId = await scalar(`insert into public.push_delivery_jobs(event_id, recipient_user_id, expo_push_token)
        values ($1, $2, 'ExpoPushToken[auditCascade]') returning id`, [eventId, reporter]);
      for (const id of [reporter, host, moderator]) await asRole('service_role', null, () => rpc('delete_account_data', [id]));
      assert.equal(await scalar('select count(*)::int from public.push_delivery_jobs where id = $1', [jobId]), 0);
      assert.equal(await scalar('select count(*)::int from public.notification_events where id = $1', [eventId]), 0);
      const reports = (await db.query('select reporter_id, reported_user_id, reported_meet_id, details from public.content_reports where id = any($1::uuid[]) order by details', [[meetReport, accountReport]])).rows;
      assert.deepEqual(reports, [
        { reporter_id: null, reported_user_id: null, reported_meet_id: null, details: 'Account evidence' },
        { reporter_id: null, reported_user_id: null, reported_meet_id: null, details: 'Meet evidence' },
      ]);
      assert.equal(await scalar('select count(*)::int from public.moderation_actions where report_id = any($1::uuid[]) and admin_id is null', [[meetReport, accountReport]]), 2);
      assert.equal(await scalar(`select count(*)::int from public.moderation_actions where action = 'reinstate' and admin_id is null and report_id is null and target_user_id is null and target_meet_id is null`), 1);
      assert.deepEqual((await db.query('select user_id, reviewer_id, details, decision_notes from public.moderation_appeals where id = $1', [appeal])).rows,
        [{ user_id: null, reviewer_id: null, details: 'Appeal evidence', decision_notes: 'Reviewed evidence' }]);
    });
  } finally { await db.close(); }
});
