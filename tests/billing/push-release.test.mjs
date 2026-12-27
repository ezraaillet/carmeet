import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';
import { PGlite } from '@electric-sql/pglite';
import { AbortController as PolyfillAbortController, AbortSignal as PolyfillAbortSignal } from 'abort-controller';
import { createPushHandler } from '../../supabase/functions/_shared/pushDelivery.ts';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const W = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const V = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const migration = await readFile(new URL('../../supabase/migrations/20260818210000_push_delivery.sql', import.meta.url), 'utf8');
const original = await readFile(new URL('../../supabase/migrations/20260809030000_add_push_notifications.sql', import.meta.url), 'utf8');
const request = (authorization = 'Bearer service', method = 'POST') => new Request('https://local/send-push-notifications', { method, headers: { authorization } });

test('real PostgreSQL push migration, fenced claims, tickets and receipts', async t => {
  const db = new PGlite();
  const scalar = async (sql, args = []) => Object.values((await db.query(sql, args)).rows[0] ?? {})[0];
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid; $$;
      grant usage on schema auth to anon, authenticated, service_role;
      create schema storage; create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid, owner_id text);
      create table public.friend_requests(id uuid, status text, from_user_id uuid, to_user_id uuid);
      create table public.meets(id uuid primary key, created_by uuid, status text, title text, start_time timestamptz, end_time timestamptz, location_name text, address text);
      create table public.meet_attendees(id uuid, meet_id uuid, user_id uuid, status text);
      create function public.set_updated_at() returns trigger language plpgsql as $$ begin new.updated_at = now(); return new; end; $$;
      insert into auth.users values ('${A}'),('${B}');
    `);
    await db.exec(original);
    await db.query(`insert into public.notification_events(recipient_user_id,notification_type,title,body,sent_at,attempts)
      values($1,'history','Title','Body','2026-01-01',2),($1,'pending','Title','Body',null,1)`, [A]);
    await db.query(`insert into public.notification_events(recipient_user_id,notification_type,title,body,attempts)
      values($1,'legacy-four','Title','Body',4),($2,'legacy-five','Title','Body',5)`, [A, B]);
    await db.exec(migration);
    const reset = () => db.exec('truncate public.notification_events cascade; delete from public.push_tokens; delete from public.account_deletion_locks; delete from storage.objects;');
    const event = (user = A, attempts = 0) => scalar(`insert into public.notification_events(recipient_user_id, notification_type, title, body, attempts, data)
      values($1,'test','Title','Body',$2,'{"recipient_user_id":"spoof"}') returning id`, [user, attempts]);
    const token = (user = A, name = 'one') => db.query(`insert into public.push_tokens(user_id, expo_push_token, platform) values($1,$2,'ios')`, [user, `ExpoPushToken[${name}]`]);
    const claim = (worker = W, kind = 'send', limit = 100) => scalar('select public.claim_push_jobs($1,$2,$3)', [worker, kind, limit]);
    const finish = (jobs, outcome, worker = W) => scalar('select public.finish_push_jobs($1,$2::jsonb)', [worker, JSON.stringify(jobs.map(j => ({
      id: j.id, outcome, ticket_id: outcome === 'ticket' ? `ticket-${j.id}` : null,
    })))]);
    const rpc = async (name, args) => {
      try {
        const data = name === 'claim_push_jobs' ? await claim(args.p_worker, args.p_kind, args.p_limit)
          : await scalar('select public.finish_push_jobs($1,$2::jsonb)', [args.p_worker, JSON.stringify(args.p_results)]);
        return { data, error: null };
      } catch (error) { return { data: null, error }; }
    };
    const handler = transport => createPushHandler({ db: { rpc }, serviceRoleKey: 'service', workerId: () => W, fetch: transport });

    await t.test('private tables and service-only RPCs reject client roles; inbox history survives migration', async () => {
      for (const role of ['anon', 'authenticated']) {
        assert.equal(await scalar(`select has_table_privilege('${role}','public.push_delivery_jobs','select')`), false);
        assert.equal(await scalar(`select has_table_privilege('${role}','public.account_deletion_locks','select')`), false);
        for (const signature of ['claim_push_jobs(uuid,text,integer)', 'finish_push_jobs(uuid,jsonb)', 'finish_push_job(uuid,uuid,text,text,text)',
          'refresh_push_event(uuid)', 'begin_account_deletion(uuid)', 'list_account_storage_objects(uuid,integer)']) {
          assert.equal(await scalar('select has_function_privilege($1,$2,\'execute\')', [role, signature]), false);
        }
      }
      assert.equal(await scalar(`select has_function_privilege('authenticated','register_push_token(text,text,bigint,boolean)','execute')`), true);
      assert.equal(await scalar('select count(*)::int from public.notification_events'), 4);
      assert.equal(await scalar(`select delivery_state from public.notification_events where notification_type='history'`), 'delivered');
      assert.equal(await scalar(`select attempts from public.notification_events where notification_type='history'`), 2);
      assert.match(migration, /for update skip locked/i);
      assert.doesNotMatch(migration, /delete from (public\.)?notification_events/i);
    });

    await t.test('legacy attempt four has only one send left; attempt five stays terminal', async () => {
      await token(A); await token(B, 'two');
      const four = await scalar(`select id from public.notification_events where notification_type='legacy-four'`);
      const five = await scalar(`select id from public.notification_events where notification_type='legacy-five'`);
      const jobs = await claim();
      const legacy = jobs.filter(job => job.event_id === four);
      assert.equal(legacy.length, 1);
      assert.equal(legacy[0].send_attempts, 5);
      assert.equal(await scalar('select attempts from public.notification_events where id=$1', [four]), 5);
      assert.equal(await scalar('select count(*)::int from public.push_delivery_jobs where event_id=$1', [five]), 0);
      assert.equal(await scalar('select delivery_state from public.notification_events where id=$1', [five]), 'exhausted');
      assert.equal(await scalar('select attempts from public.notification_events where id=$1', [five]), 5);
      await finish(jobs, 'retry');
      assert.equal(await scalar('select state from public.push_delivery_jobs where event_id=$1', [four]), 'exhausted');
      assert.equal(await scalar('select delivery_state from public.notification_events where id=$1', [four]), 'exhausted');
      await db.exec('update public.push_delivery_jobs set next_attempt_at=now()');
      assert.ok((await claim()).every(job => job.event_id !== four && job.event_id !== five));
      assert.equal(await scalar('select send_attempts from public.push_delivery_jobs where event_id=$1', [four]), 5);
      assert.equal(await scalar('select attempts from public.notification_events where id=$1', [four]), 5);
    });

    await t.test('mixed per-event attempts, parallel claims, wrong worker and expired leases', async () => {
      await reset();
      const first = await event(A, 0); const second = await event(B, 3);
      await token(A); await token(B, 'two');
      const [one, two] = await Promise.all([claim(W, 'send', 1), claim(V, 'send', 1)]);
      assert.equal(one.length, 1); assert.equal(two.length, 1);
      assert.notEqual(one[0].id, two[0].id);
      assert.equal(await scalar('select attempts from public.notification_events where id=$1', [first]), 1);
      assert.equal(await scalar('select attempts from public.notification_events where id=$1', [second]), 4);
      await assert.rejects(finish(one, 'ticket', V), /lease lost/i);
      await db.exec(`update public.push_delivery_jobs set lease_until = now() - interval '1 second'`);
      assert.deepEqual(await claim(), []);
      assert.equal(await scalar(`select count(*)::int from public.push_delivery_jobs where state='unknown'`), 2);
      assert.equal(await scalar(`select count(*)::int from public.notification_events where delivery_state='unknown' and sent_at is null`), 2);
    });

    await t.test('HTTP 200 mixed errors are not sent; transient ticket retries and disabled invalid tokens', async () => {
      await reset(); await event();
      for (const name of ['one', 'two', 'three']) await token(A, name);
      const response = await handler(async (_url, init) => {
        const messages = JSON.parse(init.body);
        assert.ok(init.signal instanceof AbortSignal);
        assert.equal(init.redirect, 'error');
        assert.ok(messages.every(message => message.data.recipient_user_id === A));
        return Response.json({ data: [
          { status: 'ok', id: 'accepted' },
          { status: 'error', details: { error: 'DeviceNotRegistered' } },
          { status: 'error', details: { error: 'MessageRateExceeded' } },
        ] });
      })(request());
      assert.equal(response.status, 200);
      const rows = (await db.query('select state from public.push_delivery_jobs order by state')).rows.map(row => row.state);
      assert.deepEqual(rows, ['error', 'receipt', 'retry']);
      assert.equal(await scalar('select count(*)::int from public.push_tokens where not enabled'), 1);
      assert.equal(await scalar('select sent_at from public.notification_events'), null);
    });

    await t.test('successful chunk stays durable when another chunk fails; receipt status finalizes separately', async () => {
      await reset(); const id = await event();
      await db.query(`insert into public.push_tokens(user_id,expo_push_token,platform)
        select $1,'ExpoPushToken[t' || n || ']','ios' from generate_series(1,201) n`, [A]);
      let sends = 0;
      const sentTokens = [];
      const response = await handler(async (url, init) => {
        assert.ok(url.endsWith('/send'));
        const messages = JSON.parse(init.body); assert.equal(messages.length, 100);
        sentTokens.push(...messages.map(message => message.to));
        sends++;
        return sends === 1 ? Response.json({ data: messages.map((_, n) => ({ status: 'ok', id: `receipt-${n}` })) })
          : new Response('provider unavailable', { status: 503 });
      })(request());
      assert.equal(response.status, 200); assert.equal(sends, 2);
      assert.equal(new Set(sentTokens).size, 200);
      assert.equal(await scalar(`select count(*)::int from public.push_delivery_jobs where state='receipt'`), 100);
      assert.equal(await scalar(`select count(*)::int from public.push_delivery_jobs where state='retry'`), 100);
      assert.equal(await scalar('select attempts from public.notification_events where id=$1', [id]), 2);
      // Only the remaining unattempted token is eligible, not any accepted token.
      const rest = await claim(); assert.equal(rest.length, 1);
      assert.ok(!sentTokens.includes(rest[0].expo_push_token));
      await finish(rest, 'error');
      await db.exec(`update public.push_delivery_jobs set next_attempt_at=now() where state='receipt'`);
      const receiptResponse = await handler(async (url, init) => {
        assert.ok(url.endsWith('/getReceipts'));
        const { ids } = JSON.parse(init.body); assert.equal(ids.length, 100);
        return Response.json({ data: Object.fromEntries(ids.map((id, n) => [id, n === 0
          ? { status: 'error', details: { error: 'DeviceNotRegistered' } } : { status: 'ok' }])) });
      })(request());
      assert.equal(receiptResponse.status, 200);
      assert.equal(await scalar(`select count(*)::int from public.push_delivery_jobs where state='delivered'`), 99);
      assert.equal(await scalar('select sent_at from public.notification_events'), null);
    });

    await t.test('receipt deadlines, missing receipts, send exhaustion and terminal aggregation are finite', async () => {
      await reset(); await event(); await token();
      let jobs = await claim();
      await finish(jobs, 'retry');
      for (let attempt = 2; attempt <= 5; attempt++) {
        await db.exec(`update public.push_delivery_jobs set next_attempt_at=now()`);
        jobs = await claim(); assert.equal(jobs[0].send_attempts, attempt);
        await finish(jobs, 'retry');
      }
      assert.deepEqual(await claim(), []);
      assert.equal(await scalar('select delivery_state from public.notification_events'), 'exhausted');
      await reset(); await event(); await token();
      jobs = await claim(); await finish(jobs, 'ticket');
      await db.exec(`update public.push_delivery_jobs set next_attempt_at=now()`);
      assert.equal((await handler(async () => Response.json({ data: {} }))(request())).status, 200);
      assert.equal(await scalar('select state from public.push_delivery_jobs'), 'receipt');
      await db.exec(`update public.push_delivery_jobs set receipt_deadline=now()-interval '1 second'`);
      await claim(W, 'receipt');
      assert.equal(await scalar('select delivery_state from public.notification_events'), 'exhausted');
      await reset(); await event(); await token();
      jobs = await claim(); await finish(jobs, 'ticket');
      await db.exec(`update public.push_delivery_jobs set next_attempt_at=now()`);
      await claim(W, 'receipt');
      await db.exec(`update public.push_delivery_jobs set lease_until=now()-interval '1 second'`);
      const recovered = await claim(V, 'receipt');
      assert.equal(recovered.length, 1); assert.equal(recovered[0].send_attempts, 1);
      await finish(recovered, 'wait', V);
      await db.exec(`update public.push_delivery_jobs set next_attempt_at=now()`);
      const receipts = await claim(W, 'receipt');
      await finish(receipts, 'delivered');
      assert.equal(await scalar('select delivery_state from public.notification_events'), 'delivered');
      assert.ok(await scalar('select sent_at from public.notification_events'));
      assert.deepEqual(await claim(), []);
    });

    await t.test('ownership changes skip old event jobs and delayed registration cannot reclaim ownership', async () => {
      await reset(); await event(); await token();
      const jobs = await claim(); await finish(jobs, 'retry');
      const asUser = async (id, fn) => {
        await db.query(`select set_config('request.jwt.claim.sub',$1,false)`, [id]);
        await db.exec('set role authenticated');
        try { return await fn(); } finally { await db.exec('reset role'); }
      };
      const register = (rev, enabled = true) => scalar(`select public.register_push_token('ExpoPushToken[one]','ios',$1,$2)`, [rev, enabled]);
      await asUser(B, async () => {
        // RLS hides another owner's row rather than allowing a direct transfer.
        assert.equal((await db.query(`update public.push_tokens set user_id=$1 where expo_push_token='ExpoPushToken[one]' returning id`, [B])).rows.length, 0);
        assert.equal(await register(20), true);
      });
      assert.equal(await asUser(A, () => register(10)), false);
      assert.equal(await asUser(A, () => register(30, false)), false);
      assert.equal(await scalar('select user_id from public.push_tokens'), B);
      await db.exec('update public.push_delivery_jobs set next_attempt_at=now()');
      assert.deepEqual(await claim(), []);
      assert.equal(await scalar('select last_error from public.push_delivery_jobs'), 'token_owner_changed');
      assert.equal(await asUser(B, () => register(40, false)), true);
      assert.equal(await asUser(A, () => register(35)), false);
      assert.equal(await scalar('select enabled from public.push_tokens'), false);
    });

    await t.test('deletion lock covers both owner formats and service metadata enumerates all buckets', async () => {
      await reset();
      await db.query(`insert into storage.objects(bucket_id,name,owner,owner_id) values
        ('z','a',$1,null),('a','nested/file',null,$1),('a','other',$2,null)`, [A, B]);
      assert.deepEqual(await scalar('select jsonb_agg(x) from public.list_account_storage_objects($1,1) x', [A]), [{ bucket_id: 'a', name: 'nested/file' }]);
      await scalar('select public.begin_account_deletion($1)', [A]);
      await assert.rejects(db.query(`insert into storage.objects(bucket_id,name,owner_id) values('z','new',$1)`, [A]), /unavailable/);
      await assert.rejects(db.query(`insert into storage.objects(bucket_id,name,owner) values('z','new',$1)`, [A]), /unavailable/);
      await db.query(`insert into storage.objects(bucket_id,name,owner) values('z','new',$1)`, [B]);
      await scalar('select public.begin_account_deletion($1)', [A]);
      assert.equal(await scalar('select count(*)::int from public.account_deletion_locks'), 1);
    });
  } finally { await db.close(); }
});

test('push transport fail-closed parsing, bounded claims, authentication and persistence failures', async () => {
  const job = { id: 'job', recipient_user_id: A, expo_push_token: 'ExpoPushToken[one]', title: 'Title', body: 'Body', data: {}, notification_type: 'test' };
  for (const [transport, expected] of [
    [async () => Response.json({ data: [{ status: 'error', details: { error: 'MessageTooBig' } }] }), 'error'],
    [async () => Response.json({ data: [{ status: 'ok' }] }), 'unknown'],
    [async () => new Response('not json'), 'unknown'],
    [async () => { throw new Error('network timeout'); }, 'unknown'],
    [async () => new Response('', { status: 429 }), 'retry'],
    [async () => new Response('', { status: 401 }), 'error'],
  ]) {
    const outcomes = []; let claims = 0;
    const h = createPushHandler({ serviceRoleKey: 'service', fetch: transport, db: { async rpc(name, args) {
      if (name === 'claim_push_jobs') { claims++; return { data: args.p_kind === 'send' && claims === 2 ? [job] : [], error: null }; }
      outcomes.push(...args.p_results); return { data: args.p_results.length, error: null };
    } } });
    assert.equal((await h(request())).status, 200);
    assert.equal(outcomes[0].outcome, expected); assert.equal(claims, 4);
  }
  let calls = 0;
  const h = createPushHandler({ serviceRoleKey: 'service', db: { async rpc() { calls++; return { data: null, error: { message: 'private data' } }; } } });
  assert.equal((await h(request('Bearer user'))).status, 401);
  assert.equal((await h(request('Bearer service', 'GET'))).status, 405); assert.equal(calls, 0);
  const failure = await h(request()); assert.equal(failure.status, 503);
  assert.doesNotMatch(await failure.text(), /private data/);
  let tick = 0;
  const deadline = createPushHandler({ serviceRoleKey: 'service', now: () => (tick++ ? 40_000 : 0), db: { async rpc() { assert.fail('past deadline'); } } });
  assert.equal((await deadline(request())).status, 200);
});

test('hung send transports are bounded and persisted as unknown; diagnostic failures cannot mask DB failures', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  let claims = 0; const outcomes = [];
  const h = createPushHandler({ serviceRoleKey: 'service',
    fetch: async () => { started(); return new Promise(() => {}); },
    db: { async rpc(name, args) {
      if (name === 'claim_push_jobs') return { error: null, data: ++claims === 2 ? [{ id: 'job', data: {} }] : [] };
      outcomes.push(...args.p_results); return { error: null, data: args.p_results.length };
    } },
  });
  const pending = h(request()); await entered;
  t.mock.timers.tick(10_001);
  assert.equal((await pending).status, 200);
  assert.equal(outcomes[0].outcome, 'unknown');
  const broken = createPushHandler({ serviceRoleKey: 'service', log() { throw new Error('logger failed'); },
    db: { async rpc() { return { data: null, error: 'database failed' }; } } });
  assert.equal((await broken(request())).status, 503);
});

const clientSource = await readFile(new URL('../../features/notifications/pushNotifications.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(clientSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });

function clientFixture(options = {}) {
  let user = 'A'; let bearer = 'bearer-A'; let handler;
  const cache = new Map(); const calls = []; const writes = [];
  const dependencies = {
    '@react-native-async-storage/async-storage': { async getItem(key) { return cache.get(key) ?? null; }, async setItem(key, value) { cache.set(key, value); writes.push(JSON.parse(value)); } },
    'expo-device': { isDevice: true },
    'expo-constants': { expoConfig: { extra: { eas: { projectId: 'project' } } } },
    'react-native': { Platform: { OS: 'ios' } },
    'expo-notifications': {
      setNotificationHandler(value) { handler = value; }, PermissionStatus: { GRANTED: 'granted' },
      async getPermissionsAsync() { await options.permissions?.(); return { status: 'granted' }; },
      async getExpoPushTokenAsync() { return { data: 'ExpoPushToken[device]' }; },
    },
    '@/database/supabase': { supabase: { auth: {
      async getSession() { options.session?.(); return { data: { session: user ? { user: { id: user }, access_token: bearer } : null }, error: null }; },
      async getUser(token) { return { data: { user: { id: token.split('-')[1] } }, error: null }; },
    } } },
  };
  const exports = {};
  new Function('exports', 'require', 'fetch', 'process', 'AbortController', 'AbortSignal', outputText)(exports, name => {
    assert.ok(Object.hasOwn(dependencies, name), name); return dependencies[name];
  }, async (url, init) => {
    const call = { url, ...init, body: JSON.parse(init.body) }; calls.push(call);
    return options.transport ? options.transport(call) : Response.json(true);
  }, { env: { EXPO_PUBLIC_SUPABASE_URL: 'https://db.local', EXPO_PUBLIC_SUPABASE_ANON_KEY: 'anon' } }, PolyfillAbortController, PolyfillAbortSignal);
  return { ...exports, calls, cache, writes, get handler() { return handler; }, setUser(id) { user = id; bearer = `bearer-${id}`; }, refreshBearer() { bearer += '-refreshed'; } };
}

test('client uses the RN abort-controller polyfill and clears request timers on every settled path', async t => {
  assert.equal(PolyfillAbortSignal.timeout, undefined);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const outcome of ['success', 'http-error', 'json-error']) {
    let signal;
    const f = clientFixture({ async transport(call) {
      signal = call.signal;
      assert.ok(signal instanceof PolyfillAbortSignal);
      if (outcome === 'http-error') return new Response('', { status: 503 });
      if (outcome === 'json-error') return { ok: true, status: 200, async json() { throw new Error('invalid JSON'); } };
      return Response.json(true);
    } });
    const pending = f.registerForPushNotifications('A');
    if (outcome === 'success') assert.equal(await pending, 'ExpoPushToken[device]');
    else await assert.rejects(pending, outcome === 'http-error' ? /database request failed/ : /invalid JSON/);
    t.mock.timers.tick(15_001);
    assert.equal(signal.aborted, false, `${outcome} must clear its timer`);
  }
});

test('client request timeout aborts fetch and response-body reads without static AbortSignal APIs', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const phase of ['fetch', 'body']) {
    let entered; let signal;
    const started = new Promise(resolve => { entered = resolve; });
    const f = clientFixture({ transport(call) {
      signal = call.signal;
      const waitForAbort = () => {
        entered();
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('request aborted'))));
      };
      return phase === 'fetch' ? waitForAbort() : { ok: true, status: 200, json: waitForAbort };
    } });
    const pending = f.registerForPushNotifications('A');
    const rejected = assert.rejects(pending, /request aborted/);
    await started; t.mock.timers.tick(15_001); await rejected;
    assert.equal(signal.aborted, true);
    assert.equal(f.calls.length, 1);
  }
});

test('suspension prevents foreground re-enabling after cleanup while the auth identity is unchanged', async () => {
  const f = clientFixture();
  f.syncPushNotificationAccount('A', 'session-one');
  await f.registerForPushNotifications('A');
  const resume = f.suspendPushNotificationRegistration('A');
  await f.removePushTokenForUser('A');
  f.syncPushNotificationAccount('A', 'session-one');
  assert.equal(await f.registerForPushNotifications('A'), null);
  assert.deepEqual(f.calls.map(call => call.body.p_enabled ?? true), [true, false]);
  assert.ok(f.calls[1].body.p_revision > f.calls[0].body.p_revision);
  resume();
  assert.equal(await f.registerForPushNotifications('A'), 'ExpoPushToken[device]');
  assert.deepEqual(f.calls.map(call => call.body.p_enabled ?? true), [true, false, true]);
  assert.ok(f.calls[2].body.p_revision > f.calls[1].body.p_revision);
});

test('suspension invalidates queued and in-flight registrations; removal remains ordered after any dispatched enable', async () => {
  for (const phase of ['queued', 'permissions', 'transport']) {
    let entered; let release;
    const started = new Promise(resolve => { entered = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    let permissionCalls = 0; let enables = 0;
    const f = clientFixture({
      async permissions() {
        if (++permissionCalls === 2 && phase === 'permissions') { entered(); await blocked; }
      },
      async transport(call) {
        if (call.body.p_enabled !== false && ++enables === 2 && phase === 'transport') { entered(); await blocked; }
        return Response.json(true);
      },
    });
    await f.registerForPushNotifications('A');
    const old = f.registerForPushNotifications('A');
    if (phase !== 'queued') await started;
    f.suspendPushNotificationRegistration('A');
    const removal = f.removePushTokenForUser('A');
    assert.equal(await f.registerForPushNotifications('A'), null);
    release();
    assert.equal(await old, null); await removal;
    assert.equal(await f.registerForPushNotifications('A'), null);
    assert.deepEqual(f.calls.map(call => call.body.p_enabled ?? true), phase === 'transport' ? [true, true, false] : [true, false]);
    assert.ok(f.calls.at(-1).body.p_revision > f.calls.at(-2).body.p_revision);
  }
});

test('suspension between the last async bearer check and dispatch still prevents an enable request', async () => {
  let suspended = false;
  const f = clientFixture({ session() {
    if (!suspended && f.writes.length) {
      suspended = true;
      // Let current() finish its check, then suspend before its caller resumes.
      queueMicrotask(() => queueMicrotask(() => f.suspendPushNotificationRegistration('A')));
    }
  } });
  assert.equal(await f.registerForPushNotifications('A'), null);
  assert.equal(suspended, true); assert.equal(f.calls.length, 0);
  await f.removePushTokenForUser('A');
  assert.deepEqual(f.calls.map(call => call.body.p_enabled), [false]);
});

test('resume applies only to its exact suspension, and identity/session changes reset it without reviving old callbacks', async () => {
  for (const nextUser of ['A', 'B']) {
    const f = clientFixture();
    f.syncPushNotificationAccount('A', 'session-one');
    const oldResume = f.suspendPushNotificationRegistration('A');
    f.setUser(nextUser); f.syncPushNotificationAccount(nextUser, 'session-two');
    assert.equal(await f.registerForPushNotifications(nextUser), 'ExpoPushToken[device]');
    const currentResume = f.suspendPushNotificationRegistration(nextUser);
    oldResume();
    assert.equal(await f.registerForPushNotifications(nextUser), null);
    currentResume();
    assert.equal(await f.registerForPushNotifications(nextUser), 'ExpoPushToken[device]');
    const newerResume = f.suspendPushNotificationRegistration(nextUser);
    currentResume();
    assert.equal(await f.registerForPushNotifications(nextUser), null);
    const latestResume = f.suspendPushNotificationRegistration(nextUser);
    newerResume();
    assert.equal(await f.registerForPushNotifications(nextUser), null);
    latestResume();
    assert.equal(await f.registerForPushNotifications(nextUser), 'ExpoPushToken[device]');
  }
});

test('client registration deduplicates in flight, pins bearer and serializes persisted ownership on account switch', async () => {
  let release; let entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const f = clientFixture({ async transport(call) {
    if (call.headers.Authorization === 'Bearer bearer-A') { entered(); await blocked; }
    return Response.json(true);
  } });
  f.syncPushNotificationAccount('A');
  const first = f.registerForPushNotifications('A');
  assert.equal(f.registerForPushNotifications('A'), first);
  await started;
  f.setUser('B'); f.syncPushNotificationAccount('B');
  const next = f.registerForPushNotifications('B');
  assert.equal(f.calls.length, 1);
  release();
  assert.equal(await first, null); assert.equal(await next, 'ExpoPushToken[device]');
  assert.deepEqual(f.calls.map(call => call.headers.Authorization), ['Bearer bearer-A', 'Bearer bearer-B']);
  assert.ok(f.calls[1].body.p_revision > f.calls[0].body.p_revision);
  assert.equal(f.writes.at(-1).userId, 'B');
  assert.equal(await f.registerForPushNotifications('A'), null);
});

test('client stops stale permission/session work and suppresses cross-account foreground notifications', async () => {
  let release; const pending = new Promise(resolve => { release = resolve; });
  const f = clientFixture({ permissions: () => pending });
  f.syncPushNotificationAccount('A'); const registration = f.registerForPushNotifications('A');
  await new Promise(resolve => setImmediate(resolve));
  f.setUser('B'); f.syncPushNotificationAccount('B'); release();
  assert.equal(await registration, null); assert.equal(f.calls.length, 0);
  for (const recipient of ['A', undefined, 'B']) {
    const result = await f.handler.handleNotification({ request: { content: { data: { recipient_user_id: recipient } } } });
    assert.equal(result.shouldShowBanner, recipient === 'B');
  }
  const refreshed = clientFixture({ permissions: async () => refreshed.refreshBearer() });
  assert.equal(await refreshed.registerForPushNotifications('A'), null); assert.equal(refreshed.calls.length, 0);
});

test('same-user new sessions invalidate old registrations without joining their in-flight work', async () => {
  let entered; let release;
  const started = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const f = clientFixture({ async transport(call) {
    if (call.headers.Authorization === 'Bearer bearer-A') { entered(); await blocked; }
    return Response.json(true);
  } });
  f.syncPushNotificationAccount('A', 'session-one');
  const old = f.registerForPushNotifications('A'); await started;
  f.refreshBearer(); f.syncPushNotificationAccount('A', 'session-two');
  const next = f.registerForPushNotifications('A'); assert.notEqual(old, next);
  release(); assert.equal(await old, null); assert.equal(await next, 'ExpoPushToken[device]');
  assert.equal(f.calls[1].headers.Authorization, 'Bearer bearer-A-refreshed');
});

test('client removal persists a disable fence, propagates database failures and never uses a different user bearer', async () => {
  const f = clientFixture({ transport: async call => call.body.p_enabled === false ? new Response('database failure', { status: 500 }) : Response.json(true) });
  await f.registerForPushNotifications('A');
  await assert.rejects(f.removePushTokenForUser('A'), /database request failed \(500\)/);
  assert.equal(f.calls.at(-1).body.p_enabled, false);
  assert.ok(f.calls.at(-1).body.p_revision > f.calls[0].body.p_revision);
  assert.equal(f.writes.at(-1).userId, null);
  f.setUser('B'); f.syncPushNotificationAccount('B');
  const count = f.calls.length; await f.removePushTokenForUser('A'); assert.equal(f.calls.length, count);
});
