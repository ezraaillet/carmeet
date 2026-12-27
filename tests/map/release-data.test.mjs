import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import { deferred, harness, loadTs, native } from './harness.mjs';

const ok = (data = []) => ({ data, error: null });
const meet = (id, overrides = {}) => ({ id, title: id, created_by: 'host', is_public: true,
  is_sandbox: false, status: 'upcoming', start_time: '2030-01-01T12:00:00Z', end_time: null,
  latitude: 30, longitude: -92, ...overrides });
const profile = id => ({ id, username: 'driver', display_name: null, photo_url: null,
  profile_visibility: 'public', location_visibility: 'everyone', instagram_handle: 'expired-social' });

async function fixture(t, { account = null, accessScope = 'none' } = {}) {
  const f = harness();
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  t.after(() => { f.unmount(); Date.now = originalNow; });
  let authId = 'A', sessionId = 'one', listener, appListener;
  const requests = [], channels = [], removed = [];
  const tables = { meets: [], meet_attendees: [], meet_invitations: [], friendships: [], user_blocks: [], locations: [] };
  const api = {
    privacy: () => ok([{ user_id: authId, lat: 30, lng: -92, radius_m: 250 }]),
    readableProfiles: ids => ok(ids.map(profile)),
    presentations: ids => ok(ids.map(user_id => ({ user_id, is_active_premium: user_id === 'F', accent_color: '#123456' }))),
    nearby: () => ok(),
    canReadMeet: row => !row.moderation_removed && (row.is_public || row.created_by === authId ||
      tables.meet_attendees.some(attendee => attendee.meet_id === row.id && attendee.user_id === authId && ['pending', 'going', 'interested'].includes(attendee.status)) ||
      tables.meet_invitations.some(invitation => invitation.meet_id === row.id && invitation.invitee_id === authId &&
        invitation.invited_by === row.created_by && ['pending', 'accepted'].includes(invitation.status))),
    reply(q) {
      assert.ok(!['profiles', 'user_memberships', 'profile_customizations'].includes(q.table), 'Map profiles use privacy-safe RPCs, not raw profiles or private billing/customization reads');
      if (q.table === 'user_home_privacy') return api.privacy(q);
      let rows = [...(tables[q.table] ?? [])];
      if (q.table === 'meets') rows = rows.filter(api.canReadMeet);
      for (const [method, column, value] of q.filters) {
        if (method === 'eq') rows = rows.filter(row => row[column] === value);
        if (method === 'in') rows = rows.filter(row => value.includes(row[column]));
        if (method === 'or' && q.table === 'meets') rows = rows.filter(row => row.end_time
          ? Date.parse(row.end_time) >= now : Date.parse(row.start_time) >= now);
      }
      rows.sort((a, b) => {
        for (const [column, options] of q.orders) {
          const order = String(a[column] ?? '').localeCompare(String(b[column] ?? ''));
          if (order) return options.ascending ? order : -order;
        }
        return 0;
      });
      const [start, end] = q.range ?? [0, 999];
      return ok(rows.slice(start, Math.min(end + 1, start + 1000)));
    },
  };
  const supabase = {
    auth: {
      getSession: async () => ({ data: { session: { user: { id: authId } } } }),
      onAuthStateChange(callback) { listener = callback; return { data: { subscription: { unsubscribe() {} } } }; },
    },
    from(table) {
      const q = { table, filters: [], orders: [], columns: '' };
      const builder = {};
      for (const method of ['select', 'eq', 'or', 'in', 'order', 'range']) builder[method] = (...args) => {
        if (method === 'select') q.columns = args[0];
        else if (method === 'range') q.range = args;
        else if (method === 'order') q.orders.push(args);
        else q.filters.push([method, ...args]);
        return builder;
      };
      builder.then = (resolve, reject) => Promise.resolve().then(() => { q.authId = authId; requests.push(q); return api.reply(q); }).then(resolve, reject);
      return builder;
    },
    rpc(name, args) {
      const query = { rpc: name, args, columns: '' };
      return {
        select(columns) { query.columns = columns; return this; },
        then(resolve, reject) {
          return Promise.resolve().then(() => {
            requests.push(query);
            if (name === 'get_readable_profiles') return api.readableProfiles(args.p_user_ids);
            if (name === 'get_profile_presentations') return api.presentations(args.p_user_ids);
            assert.equal(name, 'get_nearby_public_locations');
            return api.nearby(args);
          }).then(resolve, reject);
        },
      };
    },
    channel(name) {
      const channel = { name, handlers: [], on(_event, filter, callback) { this.handlers.push({ ...filter, callback }); return this; }, subscribe() { return this; } };
      channels.push(channel);
      return channel;
    },
    removeChannel(channel) { removed.push(channel); return Promise.resolve(); },
  };
  const access = await loadTs('features/billing/membershipAccess.ts', {}, f.clock);
  const react = { ...f.react, createContext: () => ({ Provider: 'Provider' }) };
  const module = await loadTs('components/MapDataProvider.tsx', {
    react, 'react/jsx-runtime': f.runtime,
    'react-native': { ...native, Image: { prefetch: async () => {} }, AppState: {
      currentState: 'active', addEventListener(_name, callback) { appListener = callback; return { remove() { appListener = null; } }; },
    } },
    '../database/supabase': { supabase },
    './UserAccountProvider': { useUserAccount: () => ({ account, accessScope }) },
    '../features/billing/membershipAccess': access,
  }, f.clock);
  f.setRoot(module.MapDataProvider, { children: null });
  const value = () => f.nodes(node => node.type === 'Provider')[0].props.value;
  const drain = async () => { for (let i = 0; i < 3; i++) await f.drain(); };
  await drain();
  return { ...f, api, tables, requests, channels, removed, value, drain,
    async refresh() { await value().refresh('A'); await drain(); },
    advance(ms) { now += ms; f.advance(ms); },
    app(state) { appListener?.(state); },
    account(next, scope) { account = next; accessScope = scope; f.invalidate(); },
    auth(id, nextSession = sessionId) {
      authId = id; sessionId = nextSession;
      listener(id ? 'SIGNED_IN' : 'SIGNED_OUT', id ? { user: { id },
        access_token: `header.${Buffer.from(JSON.stringify({ session_id: nextSession })).toString('base64url')}.signature` } : null);
      f.render();
    },
    emit(table, row = {}) { channels.at(-1).handlers.filter(h => h.table === table).forEach(h => h.callback({ new: row, old: {}, eventType: 'UPDATE' })); f.render(); },
  };
}

test('actual provider pages current/upcoming discovery independently of bounded host/RSVP history and loads requested IDs', async t => {
  const f = await fixture(t);
  f.tables.meets = [
    ...Array.from({ length: 150 }, (_, i) => meet(`past-${i}`, { start_time: '2020-01-01T00:00:00Z' })),
    ...Array.from({ length: 130 }, (_, i) => meet(`new-${String(i).padStart(3, '0')}`)),
    meet('current', { start_time: '2020-01-01T00:00:00Z', end_time: '2035-01-01T00:00:00Z' }),
    meet('cancelled', { status: 'cancelled' }), meet('completed', { status: 'completed' }),
    meet('requested-private', { is_public: false, created_by: 'A', start_time: '2010-01-01T00:00:00Z' }),
    ...Array.from({ length: 125 }, (_, i) => meet(`own-${i}`, { created_by: 'A', start_time: `2020-01-${String(i % 28 + 1).padStart(2, '0')}T00:00:00Z` })),
  ];
  await f.value().refreshMeets('A'); await f.drain();
  assert.equal(f.value().meets.filter(row => row.id.startsWith('new-')).length, 130);
  assert.equal(f.value().meets.filter(row => row.id.startsWith('own-')).length, 100);
  assert.ok(f.value().meets.some(row => row.id === 'current'));
  assert.ok(!f.value().meets.some(row => ['cancelled', 'completed', 'requested-private'].includes(row.id) || row.id.startsWith('past-')));
  const discovery = f.requests.filter(q => q.table === 'meets' && q.filters.some(([method, col, value]) => method === 'eq' && col === 'is_public' && value === true));
  assert.deepEqual(discovery.slice(-2).map(q => q.range), [[0, 99], [100, 199]]);
  assert.deepEqual(discovery.at(-1).orders, [['start_time', { ascending: true }], ['id', { ascending: true }]]);
  await f.value().loadMeetById('requested-private', 'A'); await f.drain();
  assert.ok(f.value().meets.some(row => row.id === 'requested-private'));
  assert.ok(f.requests.some(q => q.table === 'meets' && q.filters.some(filter => filter[0] === 'eq' && filter[1] === 'id' && filter[2] === 'requested-private')));
  const ids = f.value().meets.filter(row => row.start_time === '2030-01-01T12:00:00Z').map(row => row.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => a.localeCompare(b)));
});

test('attendance summaries page beyond the API row cap without counting pending rows or losing a focused RSVP', async t => {
  const f = await fixture(t);
  f.tables.meets = [meet('big')];
  f.tables.meet_attendees = Array.from({ length: 1201 }, (_, i) => ({ meet_id: 'big', user_id: `user-${i}`, status: i < 1100 ? 'going' : 'interested' }));
  f.tables.meet_attendees.push({ meet_id: 'big', user_id: 'pending', status: 'pending' }, { meet_id: 'big', user_id: 'A', status: 'going' });
  await f.value().refreshMeets('A'); await f.drain();
  assert.deepEqual(f.value().meetAttendeeSummaryByMeetId.big, { going: 1101, interested: 101 });
  assert.equal(f.value().myMeetAttendanceByMeetId.big, 'going');
  assert.deepEqual(f.requests.filter(q => q.table === 'meet_attendees' && q.filters.some(([m]) => m === 'in')).slice(-3).map(q => q.range), [[0, 499], [500, 999], [1000, 1499]]);
});

test('foreground authoritative meet polling hides RLS-removed rows without GPS or a realtime payload', async t => {
  const f = await fixture(t);
  f.tables.meets = [meet('removed'), meet('remaining')];
  f.tables.meet_attendees = [{ meet_id: 'removed', user_id: 'A', status: 'going' }];
  await f.value().refreshMeets('A'); await f.drain();
  assert.equal(f.value().meets.length, 2);
  f.tables.meets[0].moderation_removed = true;
  const before = f.requests.filter(q => q.table === 'meets').length;
  f.advance(29999); await f.drain();
  assert.equal(f.requests.filter(q => q.table === 'meets').length, before);
  assert.equal(f.value().meets.length, 2);
  f.advance(1); await f.drain();
  assert.deepEqual(f.value().meets.map(row => row.id), ['remaining']);
  assert.equal(f.value().myMeetAttendanceByMeetId.removed, undefined);
  assert.equal(f.value().meetAttendeeSummaryByMeetId.removed, undefined);
  assert.equal(f.requests.filter(q => q.rpc === 'get_nearby_public_locations').length, 0, 'Meet revalidation does not need GPS');
});

test('self server-readable handles survive provisional free access and a paid transition during a held initial snapshot queues own/friend reloads', async t => {
  const free = { userId: 'A', membership: { plan: 'free', status: 'inactive' }, sandboxAccess: null };
  const paid = { ...free, membership: { plan: 'premium', status: 'active', provider: 'revenuecat',
    billing_environment: 'PRODUCTION', billing_entitlement_id: 'premium', provider_product_id: 'lifetime' } };
  const f = await fixture(t, { account: free });
  f.tables.friendships = [{ user_id: 'A', friend_id: 'F', status: 'accepted' }];
  const locations = deferred();
  const reply = f.api.reply;
  f.api.reply = q => q.table === 'locations' ? locations.promise : reply(q);
  let paidViewer = false;
  f.api.readableProfiles = ids => ok(ids.map(id => ({ ...profile(id), instagram_handle: id === 'A' ? 'saved_handle' : paidViewer ? 'friend_handle' : null })));
  f.api.presentations = ids => ok(ids.map(user_id => ({ user_id, is_active_premium: user_id === 'A' || paidViewer, accent_color: '#123456' })));
  const snapshot = f.value().refresh('A'); await f.drain();
  assert.equal(f.value().loading, true);
  assert.equal(f.value().profilesById.A.is_active_premium, false, 'Local placeholder is not a paid styling entitlement');
  assert.equal(f.value().profilesById.A.instagram_handle, 'saved_handle', 'Local entitlement must not destroy server-readable self fields');
  assert.equal(f.value().profilesById.F.instagram_handle, null);
  paidViewer = true;
  f.account(paid, 'production'); await f.drain();
  assert.equal(f.value().loading, true, 'Initial snapshot remains held while access hydrates');
  locations.resolve(ok());
  await snapshot; await f.drain();
  assert.equal(f.value().profilesById.A.instagram_handle, 'saved_handle');
  assert.equal(f.value().profilesById.A.is_active_premium, true);
  assert.equal(f.value().profilesById.F.instagram_handle, 'friend_handle');
  assert.equal(f.value().loading, false);
  const reads = f.requests.filter(q => q.rpc === 'get_readable_profiles');
  assert.equal(reads.length, 2, 'The queued bootstrap invalidation is drained exactly once');
  assert.deepEqual(reads.map(q => q.args.p_user_ids), [['A', 'F'], ['A', 'F']]);
  assert.equal(f.requests.filter(q => q.rpc === 'get_nearby_public_locations').length, 0);
});

test('an obsolete free-scope profile response cannot erase known self handles while the paid reload is pending', async t => {
  const free = { userId: 'A', membership: null, sandboxAccess: null };
  const f = await fixture(t, { account: free });
  f.api.readableProfiles = ids => ok(ids.map(id => ({ ...profile(id), instagram_handle: 'saved_handle' })));
  await f.refresh();
  const previousScope = deferred(), currentScope = deferred();
  let reads = 0;
  f.api.readableProfiles = () => ++reads === 1 ? previousScope.promise : currentScope.promise;
  const snapshot = f.value().refresh('A'); await f.drain();
  f.account({ ...free, membership: { plan: 'premium', status: 'active', provider: 'revenuecat',
    billing_environment: 'PRODUCTION', billing_entitlement_id: 'premium', provider_product_id: 'lifetime' } }, 'production');
  await f.drain();
  previousScope.resolve(ok([{ ...profile('A'), instagram_handle: null }]));
  await f.drain();
  assert.equal(reads, 2, 'The current-scope reload is in flight');
  assert.equal(f.value().profilesById.A.instagram_handle, 'saved_handle', 'Obsolete masking must not become editable cached data');
  currentScope.resolve(ok([{ ...profile('A'), instagram_handle: 'saved_handle' }]));
  await snapshot; await f.drain();
  assert.equal(f.value().profilesById.A.instagram_handle, 'saved_handle');
  assert.equal(f.value().profilesById.A.is_active_premium, true);
});

test('active private invited/attended/owned meets bypass the latest 100 historical relationships under RLS', async t => {
  const f = await fixture(t);
  const old = '2010-01-01T00:00:00Z', recent = '2026-01-01T00:00:00Z';
  const historical = Array.from({ length: 120 }, (_, i) => `history-${String(i).padStart(3, '0')}`);
  f.tables.meets = [meet('active-invited', { is_public: false }), meet('active-attended', { is_public: false }),
    meet('active-owned', { is_public: false, created_by: 'A', start_time: old, end_time: '2035-01-01T00:00:00Z' }),
    meet('inaccessible', { is_public: false }), meet('removed-owned', { is_public: false, created_by: 'A', moderation_removed: true }),
    ...historical.flatMap(id => [meet(`attended-${id}`, { is_public: false, start_time: old, status: 'completed' }),
      meet(`invited-${id}`, { is_public: false, start_time: old, status: 'completed' })])];
  f.tables.meet_attendees = [{ meet_id: 'active-attended', user_id: 'A', status: 'going', updated_at: old },
    ...historical.map(id => ({ meet_id: `attended-${id}`, user_id: 'A', status: 'interested', updated_at: recent }))];
  f.tables.meet_invitations = [{ meet_id: 'active-invited', invitee_id: 'A', invited_by: 'host', status: 'accepted', created_at: old },
    ...historical.map(id => ({ meet_id: `invited-${id}`, invitee_id: 'A', invited_by: 'host', status: 'accepted', created_at: recent }))];
  const start = f.requests.length;
  await f.value().refreshMeets('A'); await f.drain();
  const ids = f.value().meets.map(row => row.id);
  for (const id of ['active-invited', 'active-attended', 'active-owned']) assert.ok(ids.includes(id), `${id} must not depend on historical relationship recency`);
  assert.ok(!ids.includes('inaccessible'));
  assert.ok(!ids.includes('removed-owned'));
  assert.equal(ids.filter(id => id.startsWith('attended-history')).length, 100);
  assert.equal(ids.filter(id => id.startsWith('invited-history')).length, 100);
  assert.equal(f.value().myMeetAttendanceByMeetId['active-attended'], 'going');
  const requests = f.requests.slice(start);
  const privateActive = requests.find(q => q.table === 'meets' && q.filters.some(([method, column, value]) => method === 'eq' && column === 'is_public' && value === false));
  assert.ok(privateActive, 'An RLS-authorized active-private query is required independently of relationship history');
  assert.deepEqual(privateActive.orders, [['start_time', { ascending: true }], ['id', { ascending: true }]]);
  assert.deepEqual(privateActive.range, [0, 99]);
  const historyIds = requests.filter(q => q.table === 'meets').flatMap(q => q.filters.filter(([method, column]) => method === 'in' && column === 'id').flatMap(([, , values]) => values));
  assert.ok(!historyIds.includes('active-invited') && !historyIds.includes('active-attended'), 'The active relationships really fall outside the history windows');
  assert.equal(f.requests.filter(q => q.rpc === 'get_nearby_public_locations').length, 0);
});

test('public and private active windows each load 500 rows with deterministic pages independently of 100-row host history', async t => {
  const f = await fixture(t);
  f.tables.meets = Array.from({ length: 505 }, (_, i) => String(i).padStart(3, '0')).flatMap(id => [
    meet(`public-${id}`), meet(`private-${id}`, { is_public: false, created_by: 'A' }),
  ]);
  const start = f.requests.length;
  await f.value().refreshMeets('A'); await f.drain();
  assert.equal(f.value().meets.filter(row => row.is_public).length, 500);
  assert.equal(f.value().meets.filter(row => !row.is_public).length, 500);
  for (const visibility of [true, false]) {
    const pages = f.requests.slice(start).filter(q => q.table === 'meets' && q.filters.some(([method, column, value]) => method === 'eq' && column === 'is_public' && value === visibility));
    assert.deepEqual(pages.map(q => q.range), [[0, 99], [100, 199], [200, 299], [300, 399], [400, 499]]);
    assert.ok(pages.every(q => JSON.stringify(q.orders) === JSON.stringify([['start_time', { ascending: true }], ['id', { ascending: true }]])));
  }
  const owned = f.requests.slice(start).find(q => q.table === 'meets' && q.filters.some(([method, column]) => method === 'eq' && column === 'created_by'));
  assert.deepEqual(owned.range, [0, 99]);
  assert.equal(f.value().meets.some(row => row.id.endsWith('504')), false);
  const summaries = f.requests.slice(start).filter(q => q.table === 'meet_attendees' && q.filters.some(([method, column]) => method === 'in' && column === 'meet_id'));
  assert.equal(summaries.length, 10, 'Each attendance query has a bounded parent-ID filter');
  assert.ok(summaries.every(q => q.filters.find(([method]) => method === 'in')[2].length === 100));
  assert.ok(summaries.every(q => JSON.stringify(q.range) === '[0,499]'));
});

test('meet revalidation is bounded while offline, stops in background, and resumes without GPS or realtime', async t => {
  const f = await fixture(t);
  f.tables.meets = [meet('removed')];
  await f.value().refreshMeets('A'); await f.drain();
  f.tables.meets[0].moderation_removed = true;
  const reply = f.api.reply;
  f.api.reply = q => q.table === 'meets' ? { data: null, error: { message: 'offline' } } : reply(q);
  const count = () => f.requests.filter(q => q.table === 'meets').length;
  const before = count();
  f.advance(30000); await f.drain();
  assert.equal(count(), before + 1, 'A failed poll makes one attempt, not an immediate retry loop');
  assert.equal(f.value().error, 'offline');
  assert.equal(f.value().meets.length, 1, 'A failed read is not an authoritative empty snapshot');
  for (let i = 0; i < 5; i++) f.invalidate();
  await f.drain();
  assert.equal(count(), before + 1, 'Rendering errors does not restart the timer');
  f.app('background'); f.advance(90000); await f.drain();
  assert.equal(count(), before + 1);
  f.api.reply = reply;
  f.app('active'); await f.drain();
  assert.deepEqual(f.value().meets, [], 'Resume removes the RLS-hidden row on a successful read');
  const resumed = count();
  f.app('active'); await f.drain();
  assert.equal(count(), resumed, 'Duplicate active notifications do not create parallel polling loops');
  f.advance(30000); await f.drain();
  assert.equal(count(), resumed + 3, 'One timer drives the public, private and host-history reads');
  assert.equal(f.requests.filter(q => q.rpc === 'get_nearby_public_locations').length, 0);
});

test('slow foreground meet polls coalesce and a previous owner cannot refill the new session cache', async t => {
  const f = await fixture(t);
  f.tables.meets = [meet('previous-owner')];
  await f.value().refreshMeets('A'); await f.drain();
  const held = deferred();
  const reply = f.api.reply;
  let reads = 0;
  f.api.reply = q => q.table === 'meets' && q.filters.some(([method, column, value]) => method === 'eq' && column === 'is_public' && value === true)
    ? (++reads === 1 ? held.promise : reply(q)) : reply(q);
  f.advance(30000); await f.drain();
  assert.equal(reads, 1);
  f.advance(90000); await f.drain();
  assert.equal(reads, 1, 'Timer ticks join a pending request instead of invalidating/restarting it');
  const previousOwnerRequests = f.requests.filter(q => q.authId === 'A').length;
  f.tables.meets = [];
  f.api.reply = reply;
  f.auth('B', 'new-session'); await f.drain();
  assert.deepEqual(f.value().meets, []);
  held.resolve(ok([meet('previous-owner')]));
  await f.drain();
  assert.deepEqual(f.value().meets, []);
  f.tables.meets = [meet('new-owner')];
  f.advance(30000); await f.drain();
  assert.deepEqual(f.value().meets.map(row => row.id), ['new-owner']);
  assert.equal(f.requests.filter(q => q.authId === 'A').length, previousOwnerRequests, 'Previous owner timers and trailing work have been released');
});

test('privacy errors remain unknown, retain own known zone, and explicit no-row clears it; foreign styling uses safe presentation RPC', async t => {
  const f = await fixture(t);
  f.tables.friendships = [{ user_id: 'A', friend_id: 'F', status: 'accepted' }];
  await f.refresh();
  assert.equal(f.value().profilesById.A.home_privacy_loaded, true);
  assert.equal(f.value().profilesById.F.is_active_premium, true);
  assert.equal(f.value().profilesById.F.accent_color, '#123456');
  assert.equal(f.value().profilesById.F.home_privacy_lat, undefined);
  assert.equal(f.value().profilesById.F.home_privacy_loaded, undefined);
  f.api.privacy = () => ({ data: null, error: { message: 'offline' } });
  f.api.presentations = () => ok();
  await f.refresh();
  assert.equal(f.value().profilesById.A.home_privacy_loaded, false);
  assert.equal(f.value().profilesById.A.home_privacy_error, 'offline');
  assert.equal(f.value().profilesById.A.home_privacy_lat, 30);
  assert.equal(f.value().profilesById.F.is_active_premium, false);
  assert.equal(f.value().profilesById.F.instagram_handle, null);
  f.api.privacy = () => ok();
  await f.refresh();
  assert.equal(f.value().profilesById.A.home_privacy_loaded, true);
  assert.equal(f.value().profilesById.A.home_privacy_lat, null);
  assert.ok(f.requests.some(q => q.rpc === 'get_profile_presentations' && q.args.p_user_ids.includes('F')));
  assert.ok(f.requests.some(q => q.rpc === 'get_readable_profiles' && q.args.p_user_ids.includes('F')));
  assert.ok(f.requests.filter(q => q.table === 'user_home_privacy').every(q => q.filters.some(filter => filter[1] === 'user_id' && filter[2] === 'A')));
});

test('initial rejected privacy read publishes unknown, never a disabled zone, and a later profile error does not retain a loaded flag', async t => {
  const f = await fixture(t);
  f.api.privacy = () => Promise.reject(new Error('transport offline'));
  await f.refresh();
  assert.equal(f.value().profilesById.A.home_privacy_loaded, false);
  assert.equal(f.value().profilesById.A.home_privacy_lat, undefined);
  assert.match(f.value().profilesById.A.home_privacy_error, /unavailable/);
  f.api.privacy = () => ok([{ user_id: 'A', lat: 30, lng: -92, radius_m: 250 }]);
  await f.refresh();
  f.api.readableProfiles = () => ({ data: null, error: { message: 'profile offline' } });
  f.api.privacy = () => ({ data: null, error: { message: 'privacy offline' } });
  await f.refresh();
  assert.equal(f.value().profilesById.A.home_privacy_loaded, false);
  assert.equal(f.value().profilesById.A.home_privacy_lat, 30);
});

test('foreground discovery polls without realtime, expires strangers independently of failed RPCs, and retains old friends', async t => {
  const f = await fixture(t);
  const timestamp = new Date(Date.now()).toISOString();
  f.tables.friendships = [{ user_id: 'A', friend_id: 'F', status: 'accepted' }];
  f.tables.locations = [{ user_id: 'F', lat: 40, lng: -92, updated_at: '2020-01-01T00:00:00Z' }];
  f.api.nearby = () => ok([{ user_id: 'stranger', lat: 30.0001, lng: -92, updated_at: timestamp }]);
  await f.refresh();
  f.value().setMyLiveLocation({ user_id: 'A', lat: 30, lng: -92, updated_at: timestamp });
  await f.drain();
  assert.ok(f.value().locationsById.stranger);
  const count = () => f.requests.filter(q => q.rpc === 'get_nearby_public_locations').length;
  const before = count();
  for (let i = 0; i < 100; i++) f.value().setMyLiveLocation({ user_id: 'A', lat: 30 + i / 100000, lng: -92, updated_at: timestamp });
  await f.drain();
  assert.equal(count(), before, 'GPS bursts are coalesced behind a single bounded trailing timer');
  f.advance(30000); await f.drain();
  assert.ok(count() > before);
  f.app('background');
  const backgroundCount = count();
  f.advance(90001); await f.drain();
  assert.equal(count(), backgroundCount);
  assert.equal(f.value().locationsById.stranger, undefined);
  assert.equal(f.value().profilesById.stranger, undefined);
  assert.ok(f.value().locationsById.F);
  f.api.nearby = () => ({ data: null, error: { message: 'offline' } });
  f.app('active'); await f.drain();
  assert.ok(count() > backgroundCount);
});

test('session owners suppress delayed discovery, profiles, direct-ID results and superseded meet drains', async t => {
  const f = await fixture(t);
  const held = deferred();
  const reply = f.api.reply;
  f.api.reply = q => q.table === 'meets' ? held.promise : reply(q);
  const pending = f.value().loadMeetById('old-request', 'A');
  await f.drain();
  const oldChannel = f.channels.at(-1);
  f.auth('B', 'two');
  f.api.reply = reply;
  await f.drain();
  held.resolve(ok([meet('old-request')]));
  await pending; await f.drain();
  assert.ok(f.removed.includes(oldChannel));
  assert.deepEqual(f.value().meets, []);
  await assert.rejects(f.value().loadMeetById('old-request', 'A'), /session changed/);
  f.tables.meets = [meet('fresh')];
  const first = deferred();
  let reads = 0;
  f.api.reply = q => q.table === 'meets' && q.filters.some(([m, c, value]) => m === 'eq' && c === 'is_public' && value === true) && ++reads === 1 ? first.promise : reply(q);
  const drain = f.value().refreshMeets('B');
  await f.drain();
  f.emit('meets'); f.emit('meet_attendees');
  first.resolve(ok([meet('obsolete')]));
  await drain; await f.drain();
  assert.equal(reads, 2);
  assert.deepEqual(f.value().meets.map(row => row.id), ['fresh']);
});
