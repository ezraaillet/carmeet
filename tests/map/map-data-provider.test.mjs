import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const compile = async path => ts.transpileModule(await readFile(new URL(path, import.meta.url), 'utf8'), {
  fileName: path, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText;
const providerCode = await compile('../../components/MapDataProvider.tsx');
const accessExports = {};
new Function('exports', await compile('../../features/billing/membershipAccess.ts'))(accessExports);

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const ok = (data = []) => ({ data, error: null });
const profile = id => ({ id, username: id, display_name: id, photo_url: null,
  location_visibility: 'everyone', profile_visibility: 'public' });
const freshTime = new Date().toISOString();
const upcomingTime = new Date(Date.now() + 86400000).toISOString();
const loc = (id, lat = 30, time = freshTime) => ({ user_id: id, lat, lng: -90, updated_at: time });
const meet = (id, owner = 'A', sandbox = false) => ({ id, created_by: owner, is_sandbox: sandbox,
  is_public: true, status: 'upcoming', start_time: upcomingTime, end_time: null });
const isDiscovery = q => q.table === 'meets' && q.filters.some(([method, column, value]) => method === 'eq' && column === 'is_public' && value === true);

async function fixture({ initial = 'A', hydrate, account = null, scope = 'none' } = {}) {
  const hooks = [], effects = [], requests = [], channels = [], removed = [], prefetches = [];
  let index = 0, dirty = true, mounted = true, value, listener;
  let authId = initial;
  let accountValue = { account, accessScope: scope };
  let now = Date.now(), timerId = 0;
  const timers = new Map();
  class FixtureDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const clock = {
    setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, at: now + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  function applyQuery(query, result) {
    if (result.error || !Array.isArray(result.data)) return result;
    let rows = [...result.data];
    if (['meets', 'meet_attendees', 'meet_invitations'].includes(query.table)) {
      for (const [method, column, value] of query.filters) {
        if (method === 'eq') rows = rows.filter(row => row[column] === value);
        if (method === 'in') rows = rows.filter(row => value.includes(row[column]));
        if (method === 'or' && query.table === 'meets') rows = rows.filter(row => row.end_time
          ? Date.parse(row.end_time) >= now : Date.parse(row.start_time) >= now);
      }
    }
    const orders = query.filters.filter(([method]) => method === 'order');
    rows.sort((a, b) => {
      for (const [, column, options] of orders) {
        const comparison = String(a[column] ?? '').localeCompare(String(b[column] ?? ''));
        if (comparison) return options.ascending ? comparison : -comparison;
      }
      return 0;
    });
    const range = query.filters.find(([method]) => method === 'range');
    const start = range?.[1] ?? 0, end = range?.[2] ?? 999;
    return { ...result, data: rows.slice(start, Math.min(end + 1, start + 1000)) };
  }
  const api = {
    reply(query) {
      if (query.table === 'user_home_privacy') return ok([{ user_id: authId, lat: 30, lng: -90, radius_m: 250 }]);
      if (query.table === 'locations') return ok([loc(authId)]);
      return ok();
    },
    readableProfiles: query => ok(query.args.p_user_ids.map(profile)),
    presentations: () => ok(),
    nearby: () => ok(),
    rpc(query) {
      if (query.rpc === 'get_readable_profiles') return api.readableProfiles(query);
      if (query.rpc === 'get_profile_presentations') return api.presentations(query);
      assert.equal(query.rpc, 'get_nearby_public_locations');
      return api.nearby(query);
    },
    prefetch: () => Promise.resolve(true),
    onState: () => {},
  };
  const memo = (fn, deps) => {
    const slot = index++;
    if (!hooks[slot] || deps.some((d, i) => !Object.is(d, hooks[slot].deps[i]))) hooks[slot] = { deps, value: fn() };
    return hooks[slot].value;
  };
  const react = {
    createContext: () => ({ Provider: 'Provider' }), useContext: () => value,
    useState(initialValue) {
      const slot = index++;
      if (!hooks[slot]) {
        const state = { value: typeof initialValue === 'function' ? initialValue() : initialValue };
        state.set = update => {
          assert.ok(mounted, 'No provider state writes after unmount');
          const next = typeof update === 'function' ? update(state.value) : update;
          if (!Object.is(next, state.value)) { state.value = next; dirty = true; api.onState(next); }
        };
        hooks[slot] = state;
      }
      return [hooks[slot].value, hooks[slot].set];
    },
    useRef(initialValue) { const slot = index++; return hooks[slot] ??= { current: initialValue }; },
    useMemo: memo, useCallback: (fn, deps) => memo(() => fn, deps),
    useEffect(fn, deps) {
      const slot = index++;
      if (!hooks[slot] || deps.some((d, i) => !Object.is(d, hooks[slot].deps[i]))) {
        const previous = hooks[slot];
        hooks[slot] = { deps };
        effects.push(() => { previous?.cleanup?.(); hooks[slot].cleanup = fn(); });
      }
    },
  };
  const supabase = {
    auth: {
      getSession: () => hydrate?.promise ?? Promise.resolve({ data: { session: authId ? { user: { id: authId } } : null } }),
      onAuthStateChange(fn) { listener = fn; return { data: { subscription: { unsubscribe() { listener = null; } } } }; },
    },
    from(table) {
      assert.ok(!['profiles', 'user_memberships', 'profile_customizations'].includes(table), 'Map reads must use privacy-safe profile RPCs, never private billing rows');
      const query = { table, filters: [], columns: '' };
      const builder = {};
      for (const method of ['select', 'eq', 'or', 'in', 'order', 'limit', 'range']) builder[method] = (...args) => {
        if (method === 'select') query.columns = args[0];
        else query.filters.push([method, ...args]);
        return builder;
      };
      builder.then = (resolve, reject) => Promise.resolve().then(() => {
        query.authId = authId;
        requests.push(query);
        return api.reply(query);
      }).then(result => applyQuery(query, result)).then(resolve, reject);
      return builder;
    },
    rpc(name, args) {
      const query = { rpc: name, args, filters: [], columns: '' };
      return {
        select(columns) { query.columns = columns; return this; },
        then(resolve, reject) {
          return Promise.resolve().then(() => {
            query.authId = authId;
            requests.push(query);
            return api.rpc(query);
          }).then(resolve, reject);
        },
      };
    },
    channel(name) {
      const channel = { name, handlers: [], on(_event, filter, fn) { this.handlers.push({ ...filter, fn }); return this; }, subscribe() { return this; } };
      channels.push(channel);
      return channel;
    },
    removeChannel(channel) { removed.push(channel); return Promise.resolve('ok'); },
  };
  const deps = {
    react, 'react/jsx-runtime': { jsx: (type, props) => ({ type, props }) },
    'react-native': { Image: { prefetch(uri) { prefetches.push(uri); return api.prefetch(uri); } } },
    '../database/supabase': { supabase },
    './UserAccountProvider': { useUserAccount: () => accountValue },
    '../features/billing/membershipAccess': accessExports,
    'expo-location': new Proxy({}, { get() { assert.fail('Provider must not request GPS'); } }),
  };
  const exports = {};
  new Function('exports', 'require', 'Date', 'setTimeout', 'clearTimeout', providerCode)(exports, name => {
    assert.ok(name in deps, `Unexpected provider dependency: ${name}`);
    return deps[name];
  }, FixtureDate, clock.setTimeout, clock.clearTimeout);
  function render() {
    let turns = 0;
    while (dirty || effects.length) {
      assert.ok(++turns < 100, 'Provider render/effect feedback loop');
      if (dirty) { dirty = false; index = 0; value = exports.MapDataProvider({ children: null }).props.value; }
      for (const effect of effects.splice(0)) effect();
    }
    return value;
  }
  async function drain() { for (let i = 0; i < 4; i++) { await new Promise(resolve => setImmediate(resolve)); render(); } }
  function auth(id, event = id ? 'SIGNED_IN' : 'SIGNED_OUT', sessionId) {
    authId = id;
    listener(event, id ? { user: { id, email: `${id}@example.test` },
      access_token: sessionId ? `header.${Buffer.from(JSON.stringify({ session_id: sessionId })).toString('base64url')}.signature` : undefined } : null);
    render();
  }
  function emit(table, row = {}, eventType = 'UPDATE', channel = channels.at(-1)) {
    channel.handlers.filter(h => h.table === table).forEach(h => h.fn({ new: row, old: row, eventType }));
    render();
  }
  render();
  if (!hydrate) await drain();
  return { api, requests, channels, removed, prefetches, render, drain, auth, emit,
    get value() { return render(); },
    account(next, accessScope) { accountValue = { account: next, accessScope }; dirty = true; render(); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at; timers.delete(next[0]); next[1].callback(); render();
      }
      now = end; render();
    },
    unmount() { for (const hook of hooks) hook?.cleanup?.(); mounted = false; },
  };
}

test('actual provider coalesces only pending full refreshes; profiles publish independently of locations and GPS', async () => {
  const f = await fixture();
  const location = deferred();
  const original = f.api.reply;
  f.api.reply = q => q.table === 'locations' ? location.promise : original(q);
  const first = f.value.refresh('A');
  assert.equal(first, f.value.refresh('A'));
  await f.drain();
  assert.equal(f.value.profilesById.A.id, 'A');
  assert.equal(f.value.profilesById.A.home_privacy_radius_m, 250);
  assert.equal(f.value.profilesById.A.profile_visibility, 'public');
  assert.ok(f.requests.some(q => q.table === 'user_home_privacy' && q.columns.includes('radius_m')));
  assert.equal(f.value.loading, true);
  assert.equal(f.requests.filter(q => q.table === 'friendships').length, 1);
  const profileMap = f.value.profilesById;
  location.resolve(ok([loc('A')]));
  await first; await f.drain();
  assert.equal(f.value.loading, false);
  assert.equal(f.value.locationsById.A.lat, 30);
  f.api.reply = original;
  await f.value.refresh('A'); await f.drain();
  assert.equal(f.requests.filter(q => q.table === 'friendships').length, 2, 'Settled refresh is not cached');
  assert.equal(f.value.profilesById, profileMap, 'No-op pruning/publication retains the cache object');
  f.unmount();
});

test('logout is immediate; overrides cannot switch owner; delayed A -> B -> A profiles/locations/errors cannot publish', async () => {
  const f = await fixture();
  const oldProfiles = deferred(), oldLocations = deferred();
  const original = f.api.reply;
  const originalProfiles = f.api.readableProfiles;
  f.api.readableProfiles = () => oldProfiles.promise;
  f.api.reply = q => q.table === 'locations' ? oldLocations.promise : original(q);
  const staleSetter = f.value.setMyLiveLocation;
  const oldRefresh = f.value.refresh('A');
  await f.drain();
  const oldChannel = f.channels.at(-1);
  f.auth(null);
  assert.equal(f.value.myUserId, null);
  assert.deepEqual(f.value.profilesById, {});
  assert.deepEqual(f.value.locationsById, {});
  assert.equal(f.value.loading, false);
  assert.ok(f.removed.includes(oldChannel));
  await assert.rejects(f.value.refresh('A'), /session changed/);
  await assert.rejects(f.value.refreshMeets('A'), /session changed/);
  f.auth('B');
  await assert.rejects(f.value.refresh(null), /session changed/);
  await assert.rejects(f.value.refreshMeets('A'), /session changed/);
  f.auth('A');
  f.api.reply = original;
  f.api.readableProfiles = originalProfiles;
  await f.value.refresh('A'); await f.drain();
  const snapshot = f.value;
  staleSetter(loc('A', 80));
  oldProfiles.resolve({ data: null, error: { message: 'old A error' } });
  oldLocations.resolve(ok([loc('A', 99)]));
  await oldRefresh; await f.drain();
  assert.equal(f.value.profilesById, snapshot.profilesById);
  assert.equal(f.value.locationsById, snapshot.locationsById);
  assert.equal(f.value.locationsById.A.lat, 30);
  assert.equal(f.value.error, null);
  assert.equal(f.value.loading, false);
  f.emit('locations', loc('B', 70), 'UPDATE', oldChannel);
  assert.equal(f.value.locationsById.B, undefined);
  f.unmount();
});

test('late hydration cannot undo a newer auth event, and same-user token events keep epoch/subscriptions', async () => {
  const hydrate = deferred();
  const f = await fixture({ hydrate });
  f.auth('B');
  const epoch = f.value.sessionEpoch;
  hydrate.resolve({ data: { session: { user: { id: 'A' } } } });
  await f.drain();
  assert.equal(f.value.myUserId, 'B');
  const count = f.channels.length, requestCount = f.requests.length;
  f.auth('B', 'TOKEN_REFRESHED');
  f.auth('B', 'SIGNED_IN');
  await f.drain();
  assert.equal(f.value.sessionEpoch, epoch);
  assert.equal(f.channels.length, count);
  assert.equal(f.requests.length, requestCount);
  f.unmount();
});

test('meet realtime invalidations coalesce with a trailing query, suppressing the obsolete result', async () => {
  const f = await fixture();
  const old = deferred();
  let meetReads = 0;
  const original = f.api.reply;
  f.api.reply = q => isDiscovery(q) ? (++meetReads === 1 ? old.promise : ok([meet('latest')])) : original(q);
  const start = f.requests.length;
  const request = f.value.refreshMeets('A');
  await f.drain();
  f.emit('meets'); f.emit('meet_attendees'); f.emit('meet_invitations');
  assert.equal(meetReads, 1);
  old.resolve(ok([meet('obsolete')]));
  await request; await f.drain();
  assert.equal(meetReads, 2);
  assert.deepEqual(f.requests.slice(start).filter(q => q.table === 'meets').map(q =>
    isDiscovery(q) ? 'public-active' : q.filters.some(([method, column, value]) => method === 'eq' && column === 'is_public' && value === false)
      ? 'private-active' : 'host-history'), ['public-active', 'public-active', 'private-active', 'host-history'],
  'The obsolete public query never proceeds to private/history reads; the replacement does each once');
  assert.deepEqual(f.value.meets.map(m => m.id), ['latest']);
  assert.ok(f.requests.find(q => q.table === 'meets').columns.includes('is_sandbox'));
  f.unmount();
});

test('delayed A meet summaries cannot replace B cache, including after returning to A', async () => {
  const f = await fixture();
  const oldSummary = deferred();
  const original = f.api.reply;
  f.api.reply = q => q.table === 'meets' ? ok([meet('old-A')])
    : q.table === 'meet_attendees' && q.filters.some(x => x[0] === 'in') ? oldSummary.promise : original(q);
  const pending = f.value.refreshMeets('A');
  await f.drain();
  f.auth('B');
  f.api.reply = q => q.table === 'meets' ? ok([meet('B', 'B')]) : original(q);
  await f.drain();
  assert.deepEqual(f.value.meets.map(m => m.id), ['B']);
  f.auth('A');
  f.api.reply = q => q.table === 'meets' ? ok([meet('fresh-A')]) : original(q);
  await f.drain();
  assert.deepEqual(f.value.meets.map(m => m.id), ['fresh-A']);
  oldSummary.resolve(ok([{ meet_id: 'old-A', status: 'going' }]));
  await pending; await f.drain();
  assert.deepEqual(f.value.meets.map(m => m.id), ['fresh-A']);
  assert.equal(f.value.meetAttendeeSummaryByMeetId['old-A'], undefined);
  f.unmount();
});

test('realtime uses updated friends/blocks; discovery uses current self location after refresh and identity switch', async () => {
  const f = await fixture();
  let friends = [], blocks = [];
  const original = f.api.reply;
  f.api.reply = q => q.table === 'friendships' ? ok(friends.map(friend_id => ({ user_id: q.authId, friend_id })))
    : q.table === 'user_blocks' ? ok(blocks.map(blocked_id => ({ blocked_id }))) : original(q);
  await f.value.refresh(); await f.drain();
  friends = ['F'];
  await f.value.refresh(); await f.drain();
  f.emit('locations', loc('F', 70)); await f.drain();
  assert.equal(f.value.locationsById.F.lat, 70, 'New friend is not subject to public radius');
  blocks = ['F'];
  await f.value.refresh(); await f.drain();
  f.emit('locations', loc('F', 71)); await f.drain();
  assert.equal(f.value.locationsById.F, undefined);
  const before = f.requests.filter(q => q.rpc === 'get_nearby_public_locations').length;
  f.value.setMyLiveLocation(loc('A', 32)); f.advance(5000); await f.drain();
  assert.ok(f.requests.filter(q => q.rpc === 'get_nearby_public_locations').length > before);
  assert.equal(f.requests.filter(q => q.rpc === 'get_nearby_public_locations').at(-1).args.p_lat, 32);
  f.auth('B'); await f.drain();
  const clean = f.requests.filter(q => q.rpc === 'get_nearby_public_locations').length;
  f.emit('locations', loc('stranger', 32)); await f.drain();
  assert.equal(f.requests.filter(q => q.rpc === 'get_nearby_public_locations').length, clean, 'Old owner discovery origin was cleared');
  f.unmount();
});

test('profile realtime refreshes snapshot, catches rejected image prefetch and does not trust plan/status-only memberships', async () => {
  const f = await fixture();
  let name = 'first';
  f.api.prefetch = () => Promise.reject(new Error('image unavailable'));
  f.api.readableProfiles = q => ok([{ ...profile(q.authId), display_name: name, photo_url: 'https://example.test/avatar',
    membership_plan: 'premium', membership_status: 'active' }]);
  f.api.presentations = q => ok([{ user_id: q.authId, plan: 'premium', status: 'active' }]);
  await f.value.refresh(); await f.drain();
  assert.equal(f.value.profilesById.A.is_active_premium, false);
  name = 'updated';
  f.emit('profiles', { id: 'A' }); await f.drain();
  assert.equal(f.value.profilesById.A.display_name, 'updated');
  assert.ok(f.prefetches.length >= 2);
  f.unmount();
});

test('access expiry immediately hides foreign sandbox cache and queues a new RLS query; own test meets remain readable', async () => {
  const lease = { userId: 'A', membership: null, sandboxAccess: { isPremium: true, accessScope: 'sandbox',
    environment: 'SANDBOX', productId: 'monthly', expiresAt: '2099-01-01T00:00:00Z' } };
  const f = await fixture({ account: lease, scope: 'sandbox' });
  const original = f.api.reply;
  f.api.reply = q => q.table === 'meets' ? ok([meet('foreign', 'B', true), meet('own', 'A', true), meet('public', 'B')]) : original(q);
  await f.value.refreshMeets(); await f.drain();
  assert.equal(f.value.meets.length, 3);
  const expired = deferred();
  f.api.reply = q => q.table === 'meets' ? expired.promise : original(q);
  f.account({ ...lease, sandboxAccess: null }, 'none');
  assert.deepEqual(f.value.meets.map(m => m.id), ['own', 'public']);
  await f.drain();
  expired.resolve(ok([meet('own', 'A', true), meet('public', 'B')]));
  await f.drain();
  assert.deepEqual(f.value.meets.map(m => m.id), ['own', 'public']);
  f.api.reply = q => q.table === 'meets' ? ok([meet('foreign', 'B', true)]) : original(q);
  f.account({ ...lease, sandboxAccess: { ...lease.sandboxAccess, expiresAt: '2099-02-01T00:00:00Z' } }, 'sandbox');
  await f.drain();
  assert.deepEqual(f.value.meets.map(m => m.id), ['foreign']);
  f.unmount();
});

test('unmount removes channels/listener and ignores late base-data successes and failures', async () => {
  const f = await fixture();
  const pending = deferred();
  f.api.readableProfiles = () => pending.promise;
  const task = f.value.refresh(); await f.drain();
  f.unmount();
  pending.reject(new Error('late failure'));
  await task;
  assert.equal(f.removed.length, f.channels.length);
});

test('a new auth session for the same user resets ownership, while renewed tokens in that session do not', async () => {
  const f = await fixture();
  f.auth('A', 'SIGNED_IN', 'session-one'); await f.drain();
  await f.value.refresh(); await f.drain();
  const epoch = f.value.sessionEpoch;
  const channel = f.channels.at(-1);
  f.auth('A', 'TOKEN_REFRESHED', 'session-one'); await f.drain();
  assert.equal(f.value.sessionEpoch, epoch);
  assert.equal(f.channels.at(-1), channel);
  f.auth('A', 'SIGNED_IN', 'session-two');
  assert.ok(f.value.sessionEpoch > epoch);
  assert.deepEqual(f.value.profilesById, {});
  assert.deepEqual(f.value.locationsById, {});
  assert.ok(f.removed.includes(channel));
  await f.drain(); f.unmount();
});

test('stale A success/failure cannot clear B loading or refill caches before B has loaded', async () => {
  const f = await fixture();
  const aProfiles = deferred(), aLocations = deferred(), bProfiles = deferred();
  const original = f.api.reply;
  f.api.readableProfiles = () => aProfiles.promise;
  f.api.reply = q => q.table === 'locations' ? aLocations.promise : original(q);
  const a = f.value.refresh(); await f.drain();
  f.auth('B');
  f.api.readableProfiles = () => bProfiles.promise;
  f.api.reply = original;
  const b = f.value.refresh(); await f.drain();
  aProfiles.resolve(ok([{ ...profile('A'), display_name: 'stale success' }]));
  aLocations.reject(new Error('stale A location failure'));
  await a; await f.drain();
  assert.equal(f.value.loading, true);
  assert.equal(f.value.error, null);
  assert.equal(f.value.profilesById.A, undefined);
  bProfiles.resolve(ok([profile('B')]));
  await b; await f.drain();
  assert.equal(f.value.loading, false);
  assert.deepEqual(Object.keys(f.value.profilesById), ['B']);
  f.unmount();
});

test('current profile errors preserve successful locations and retry clears errors without caching the failed refresh', async () => {
  const f = await fixture();
  const original = f.api.readableProfiles;
  f.api.readableProfiles = () => ({ data: null, error: { message: 'profile unavailable' } });
  await f.value.refresh(); await f.drain();
  assert.equal(f.value.error, 'profile unavailable');
  assert.equal(f.value.loading, false);
  assert.equal(f.value.locationsById.A.user_id, 'A');
  f.api.readableProfiles = original;
  await f.value.refresh(); await f.drain();
  assert.equal(f.value.error, null);
  assert.equal(f.value.profilesById.A.id, 'A');
  f.unmount();
});

test('full snapshot keeps the last queued profile invalidation even when the first preflight fails', async () => {
  const f = await fixture();
  const first = deferred();
  let reads = 0;
  const original = f.api.reply;
  f.api.reply = q => q.table === 'friendships' && ++reads === 1 ? first.promise : original(q);
  const request = f.value.refresh(); await f.drain();
  f.emit('profiles', { id: 'A' });
  f.emit('friendships');
  first.resolve({ data: null, error: { message: 'obsolete preflight failure' } });
  await request; await f.drain();
  assert.equal(reads, 2);
  assert.equal(f.value.error, null);
  assert.equal(f.value.profilesById.A.id, 'A');
  f.unmount();
});

test('invalidation during the trailing meet query schedules another query, including when the invalidated query fails', async () => {
  const f = await fixture();
  const first = deferred(), second = deferred();
  let reads = 0;
  const original = f.api.reply;
  f.api.reply = q => isDiscovery(q) ? (++reads === 1 ? first.promise : reads === 2 ? second.promise : ok([meet('final')])) : original(q);
  const request = f.value.refreshMeets(); await f.drain();
  f.emit('meets');
  first.resolve(ok([meet('first')])); await f.drain();
  assert.equal(reads, 2);
  f.emit('meets');
  second.reject(new Error('obsolete trailing error'));
  await request; await f.drain();
  assert.equal(reads, 3);
  assert.deepEqual(f.value.meets.map(m => m.id), ['final']);
  assert.equal(f.value.error, null);
  f.unmount();
});

test('late discovery and realtime profile enrichment from a previous owner cannot publish into B', async () => {
  const f = await fixture();
  const discovery = deferred(), enrichment = deferred();
  const original = f.api.reply;
  const originalProfiles = f.api.readableProfiles;
  f.api.reply = q => q.table === 'friendships' ? ok([{ user_id: q.authId, friend_id: 'F' }]) : original(q);
  await f.value.refresh(); await f.drain();
  f.api.nearby = () => discovery.promise;
  f.api.readableProfiles = () => enrichment.promise;
  f.value.setMyLiveLocation(loc('A', 31));
  f.emit('locations', loc('F', 70)); f.advance(5000); await f.drain();
  f.auth('B');
  f.api.reply = original;
  f.api.nearby = () => ok();
  f.api.readableProfiles = originalProfiles;
  await f.value.refresh(); await f.drain();
  discovery.resolve(ok([loc('old-public')]));
  enrichment.resolve(ok([profile('F')]));
  await f.drain();
  assert.equal(f.value.locationsById['old-public'], undefined);
  assert.equal(f.value.locationsById.F, undefined);
  assert.equal(f.value.profilesById.F, undefined);
  f.unmount();
});

test('an in-flight sandbox result cannot repopulate expired access while its replacement is pending', async () => {
  const lease = { userId: 'A', membership: null, sandboxAccess: { isPremium: true,
    accessScope: 'sandbox', environment: 'SANDBOX', productId: 'lifetime', expiresAt: '2099-01-01T00:00:00Z' } };
  const f = await fixture({ account: lease, scope: 'sandbox' });
  const before = deferred(), after = deferred();
  let reads = 0;
  const original = f.api.reply;
  f.api.reply = q => isDiscovery(q) ? (++reads === 1 ? before.promise : after.promise) : original(q);
  const request = f.value.refreshMeets(); await f.drain();
  f.account({ ...lease, sandboxAccess: null }, 'none');
  before.resolve(ok([meet('restricted', 'B', true)])); await f.drain();
  assert.equal(reads, 2);
  assert.deepEqual(f.value.meets, []);
  after.resolve(ok([meet('production', 'B')]));
  await request; await f.drain();
  assert.deepEqual(f.value.meets.map(m => m.id), ['production']);
  f.unmount();
});

test('background discovery can remain unresolved without blocking full refresh or leaving the data loader active', async () => {
  const f = await fixture();
  const gpsOrDiscovery = deferred();
  f.api.nearby = () => gpsOrDiscovery.promise;
  f.value.setMyLiveLocation(loc('A', 31));
  await f.value.refresh(); await f.drain();
  assert.equal(f.value.loading, false);
  assert.equal(f.value.friendsLoaded, true);
  assert.equal(f.value.profilesById.A.id, 'A');
  f.unmount();
  gpsOrDiscovery.resolve(ok());
  await new Promise(resolve => setImmediate(resolve));
});

test('a meet invalidation in the closing microtask is not lost between the drain loop and promise cleanup', async () => {
  const f = await fixture();
  const original = f.api.reply;
  const start = f.requests.length;
  let reads = 0;
  f.api.reply = q => isDiscovery(q) ? ok([meet(++reads === 1 ? 'closing' : 'last')]) : original(q);
  f.api.onState = next => {
    if (Array.isArray(next) && next[0]?.id === 'closing') {
      void Promise.resolve().then(() => f.emit('meets'));
    }
  };
  await f.value.refreshMeets(); await f.drain();
  assert.equal(reads, 2);
  const requests = f.requests.slice(start);
  assert.equal(requests.filter(q => q.table === 'meets' && q.filters.some(([method, column, value]) => method === 'eq' && column === 'is_public' && value === false)).length, 2,
    'Both closing-microtask drains include their active-private window');
  assert.equal(requests.filter(q => q.table === 'meets' && q.filters.some(([method, column]) => method === 'eq' && column === 'created_by')).length, 2,
    'Both closing-microtask drains include their bounded host history');
  assert.deepEqual(f.value.meets.map(m => m.id), ['last']);
  f.unmount();
});

test('discovery cannot overwrite fresh local GPS or friend locations with old RPC rows while upload is pending', async () => {
  const f = await fixture();
  const original = f.api.reply;
  f.api.reply = query => query.table === 'friendships'
    ? ok([{ user_id: 'A', friend_id: 'F' }]) : original(query);
  await f.value.refresh(); await f.drain();
  const freshFriend = loc('F', 32, new Date(Date.now() - 1000).toISOString());
  f.emit('locations', freshFriend); await f.drain();
  const upload = deferred(), discovery = deferred();
  f.api.nearby = () => discovery.promise;
  const freshSelf = loc('A', 31, new Date().toISOString());
  f.value.setMyLiveLocation(freshSelf);
  // MapScreen's upload can still be pending when discovery reads the old DB row.
  let uploaded = false;
  const uploadTask = upload.promise.then(() => { uploaded = true; });
  f.advance(5000); await f.drain();
  assert.equal(f.requests.filter(query => query.rpc === 'get_nearby_public_locations').at(-1).args.p_lat, freshSelf.lat);
  const nearby = loc('nearby', 31.0001, new Date(Date.now() - 1000).toISOString());
  discovery.resolve(ok([loc('A', 30), loc('F', 30.0001), nearby]));
  await f.drain();
  assert.equal(uploaded, false);
  assert.deepEqual(f.value.locationsById.A, freshSelf);
  assert.deepEqual(f.value.locationsById.F, freshFriend);
  assert.deepEqual(f.value.locationsById.nearby, nearby);
  assert.ok(Math.abs(f.value.locationsById.nearby.lat - f.value.locationsById.A.lat) < 0.001,
    'Map inclusion distance uses the fresh cached self location, not the old DB origin');
  assert.equal(f.value.profilesById.nearby.id, 'nearby');
  upload.resolve(); await uploadTask;
  f.unmount();
});
