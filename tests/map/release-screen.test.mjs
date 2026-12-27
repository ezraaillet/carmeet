import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deferred, harness, loadTs, native, text } from './harness.mjs';

const profile = id => ({ id, username: null, display_name: null, photo_url: null,
  profile_visibility: 'public', location_visibility: 'everyone' });
const meet = id => ({ id, title: 'A meet', created_by: 'host', latitude: 30, longitude: -92,
  status: 'upcoming', start_time: '2030-01-01T19:00:00Z', end_time: null, is_public: true });

async function fixture(t, { params = {}, permission = 'granted' } = {}) {
  const f = harness();
  const originalNow = Date.now;
  let now = originalNow(), focused = true;
  Date.now = () => now;
  t.after(() => { f.unmount(); Date.now = originalNow; });
  const timestamp = new Date(now).toISOString();
  const location = (user_id, lat = 30) => ({ user_id, lat, lng: -92, updated_at: timestamp });
  const data = {
    authHydrated: true, sessionEpoch: 1, myUserId: 'A', profilesById: { A: profile('A') }, locationsById: {},
    friendIds: [], blockedUserIds: [], meets: [], myMeetAttendanceByMeetId: {}, meetAttendeeSummaryByMeetId: {},
    loading: false, error: null, refresh: async () => {}, refreshMeets: async () => {},
    setMyLiveLocation() {}, setMyMarkerReady() {},
  };
  const calls = { cards: [], loads: [], params: [], settings: 0, camera: [], refreshes: [] };
  const api = {
    card: async id => [{ data: profile(id), error: null }, {}, {}, {}, {}],
    load: async id => { data.meets = [meet(id)]; f.invalidate(); },
    from: () => { throw new Error('Unexpected table request'); },
    readableProfiles: ids => ({ data: ids.map(profile), error: null }),
    presentations: ids => ({ data: ids.map(user_id => ({ user_id, is_active_premium: true, accent_color: '#ff0000' })), error: null }),
    refreshMeets: async () => {},
  };
  data.loadMeetById = async id => { calls.loads.push(id); await api.load(id); };
  data.refreshMeets = async uid => { calls.refreshes.push(uid); await api.refreshMeets(); };
  const helpers = await loadTs('features/map/mapHelpers.ts', {}, f.clock);
  const screen = await loadTs('app/map.tsx', {
    react: f.react, 'react/jsx-runtime': f.runtime,
    'react-native': { ...native, Linking: { openSettings: async () => { calls.settings++; } } },
    'expo-image': { Image: 'Image' },
    'react-native-maps': { __esModule: true, default: 'MapView', Marker: 'Marker' },
    'expo-location': { requestForegroundPermissionsAsync: async () => ({ status: permission }),
      Accuracy: {}, watchPositionAsync: async () => ({ remove() {} }),
      getLastKnownPositionAsync: async () => null, getCurrentPositionAsync: () => new Promise(() => {}) },
    'expo-linking': {},
    'expo-router': { useLocalSearchParams: () => params, useRouter: () => router },
    '@react-navigation/native': { useIsFocused: () => focused },
    '@expo/vector-icons': { MaterialCommunityIcons: 'Icon' },
    '@/styles/themes': { colors: { primary: 'red' } }, '@/styles/mapstyles': {},
    '@/components/MapDataProvider': { PUBLIC_DISCOVERY_RADIUS_METERS: 100, useMapData: () => data },
    '@/components/UserAccountProvider': { useUserAccount: () => ({ account: { userId: 'A' }, accessScope: 'none' }) },
    '@/components/map/UserMapMarker': { UserMapMarker: 'UserMarker', ClusterMapMarker: 'ClusterMarker', getMarkerInitials: value => value[0] },
    '@/features/map/mapHelpers': helpers,
    '@/utils/profileReadiness': { ensureMinimalProfileExists: async () => ({}), hasMapProfileData: () => true },
    '@/features/location/locationTracking': { getLocationTrackingMode: async () => 'while_using' },
    '@/features/map/mapService': {
      getCurrentAuthUser: async () => ({ id: 'A' }),
      fetchUserMarkerCardData: async id => { calls.cards.push(id); return api.card(id); },
      fetchUserCars: async () => ({ data: [], error: null }),
    },
    '../database/supabase': { supabase: { from: table => api.from(table),
      rpc(name, args) {
        return {
          select() { return this; },
          then(resolve, reject) {
            return Promise.resolve().then(() => {
              if (name === 'get_readable_profiles') return api.readableProfiles(args.p_user_ids);
              assert.equal(name, 'get_profile_presentations');
              return api.presentations(args.p_user_ids);
            }).then(resolve, reject);
          },
        };
      },
      auth: {
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      getSession: async () => ({ data: { session: { user: { id: 'A' }, access_token: 'checked-A' } } }),
    } } },
  }, f.clock);
  const router = { navigate() {}, push() {}, setParams(patch) { calls.params.push(patch); Object.assign(params, patch); f.invalidate(); } };
  f.setRoot(screen.default);
  await f.drain(); await f.drain();
  const map = () => f.nodes(node => node.type === 'MapView')[0];
  if (map()) map().props.ref.current.animateToRegion = (...args) => calls.camera.push(args);
  return { ...f, data, api, calls, params, location, map,
    get tree() { return f.tree; },
    advance(ms) { now += ms; f.advance(ms); },
    focus(value) { focused = value; f.invalidate(); },
    pin(id) { return f.nodes(node => node.type === 'UserMarker' && node.props.identifier === `user-${id}`)[0]; },
  };
}

test('denied location permits map/meet browsing and an explicit native Settings action', async t => {
  const f = await fixture(t, { permission: 'denied' });
  f.data.meets = [meet('public')]; f.invalidate();
  assert.ok(f.map());
  assert.match(text(f.tree), /A meet/);
  assert.match(text(f.tree), /Location permission is denied/);
  const settings = f.nodes(node => node.props?.accessibilityLabel === 'Open location Settings')[0];
  await settings.props.onPress();
  assert.equal(f.calls.settings, 1);
});

test('actual marker inclusion expires strangers without provider/realtime changes while retaining stale friends', async t => {
  const f = await fixture(t);
  f.data.locationsById = { A: f.location('A'), stranger: f.location('stranger', 30.0001), F: { ...f.location('F', 40), updated_at: '2020-01-01T00:00:00Z' } };
  f.data.profilesById = { A: profile('A'), stranger: profile('stranger'), F: profile('F') };
  f.data.friendIds = ['F']; f.invalidate();
  assert.ok(f.pin('stranger'));
  assert.ok(f.pin('F'));
  f.advance(120000);
  assert.equal(f.pin('stranger'), undefined);
  assert.ok(f.pin('F'));
  assert.doesNotMatch(text(f.tree), /user-[0-9a-f-]{20}/);
});

test('focused ID loads outside discovery and consumes route parameters before subsequent meet updates', async t => {
  const f = await fixture(t, { params: { focusMeetId: 'requested' }, permission: 'denied' });
  assert.deepEqual(f.calls.loads, ['requested']);
  f.map().props.onMapReady(); f.render();
  assert.equal(f.params.focusMeetId, undefined);
  assert.equal(f.calls.camera.length, 1);
  f.data.meets = [{ ...meet('requested'), latitude: 31 }, meet('another')]; f.invalidate();
  assert.equal(f.calls.camera.length, 1, 'Meet refresh cannot hijack the camera again');
});

test('refocusing a denied-location map authoritatively revalidates and closes an unavailable meet without realtime', async t => {
  const f = await fixture(t, { permission: 'denied' });
  f.data.meets = [meet('removed')]; f.invalidate();
  const marker = () => f.nodes(node => node.type === 'Marker' && node.props.identifier === 'meet-removed')[0];
  marker().props.onPress({}); f.render();
  assert.match(text(f.tree), /A meet/);
  const before = f.calls.refreshes.length;
  f.focus(false);
  f.api.refreshMeets = async () => { f.data.meets = []; f.invalidate(); };
  f.focus(true); await f.drain();
  assert.equal(f.calls.refreshes.length, before + 1);
  assert.equal(marker(), undefined);
  assert.doesNotMatch(text(f.tree), /A meet/);
  assert.ok(f.map());
});

test('focused users are consumed and cannot reopen selection on profile cache changes', async t => {
  const f = await fixture(t, { params: { focusUserId: 'foreign-user' }, permission: 'denied' });
  assert.equal(f.params.focusUserId, undefined);
  assert.deepEqual(f.calls.cards, ['foreign-user']);
  f.data.profilesById = { A: profile('A'), 'foreign-user': profile('foreign-user') }; f.invalidate();
  await f.drain();
  assert.deepEqual(f.calls.cards, ['foreign-user']);
});

test('an explicitly unreadable profile clears its previously cached marker-card identity', async t => {
  const f = await fixture(t, { permission: 'denied' });
  f.data.profilesById = { A: profile('A'), hidden: { ...profile('hidden'), display_name: 'Previously readable name' } };
  f.api.card = async () => [{ data: null, error: null }, {}, {}, {}, {}];
  f.params.focusUserId = 'hidden'; f.invalidate();
  assert.match(text(f.tree), /Previously readable name/);
  await f.drain();
  assert.match(text(f.tree), /No profile found/);
  assert.doesNotMatch(text(f.tree), /Previously readable name/);
});

test('same-user session change rejects old attendee/profile work with the paged presentation contract', async t => {
  const f = await fixture(t, { permission: 'denied' });
  const oldProfiles = deferred();
  let reads = 0;
  f.api.readableProfiles = () => ++reads === 1 ? oldProfiles.promise
    : { data: [{ ...profile('attendee'), display_name: 'New session attendee' }], error: null };
  f.api.from = table => {
    assert.equal(table, 'meet_attendees');
    const builder = {};
    for (const method of ['select', 'eq', 'in', 'order', 'range']) builder[method] = () => builder;
    builder.then = (resolve, reject) => Promise.resolve({ data: [{ user_id: 'attendee', status: 'going', updated_at: new Date().toISOString() }], error: null }).then(resolve, reject);
    return builder;
  };
  f.data.meets = [meet('selected')]; f.invalidate();
  const select = () => {
    f.nodes(node => node.type === 'Marker' && node.props.identifier === 'meet-selected')[0].props.onPress({});
    f.render();
    f.nodes(node => node.props?.accessibilityLabel === 'View meet attendees')[0].props.onPress();
    f.render();
  };
  select(); await f.drain();
  assert.equal(reads, 1);
  f.data.sessionEpoch++; f.invalidate(); await f.drain();
  select(); await f.drain();
  assert.match(text(f.tree), /New session attendee/);
  oldProfiles.resolve({ data: [{ ...profile('attendee'), display_name: 'Old session attendee' }], error: null });
  await f.drain();
  assert.match(text(f.tree), /New session attendee/);
  assert.doesNotMatch(text(f.tree), /Old session attendee/);
});

test('actual marker-card service only uses privacy-safe foreign presentation flags and strips expired social handles', async () => {
  const requests = [];
  let premium = false;
  let readable = true, handlesVisible = true, selfReadableHandle = false;
  const supabase = {
    from(table) {
      assert.ok(['friendships', 'friend_requests'].includes(table), 'No raw profile or private membership/customization reads');
      const builder = {};
      for (const method of ['select', 'eq', 'or', 'maybeSingle']) builder[method] = () => builder;
      builder.then = (resolve, reject) => Promise.resolve({ data: null, error: null }).then(resolve, reject);
      return builder;
    },
    rpc(name, args) {
      let single = false;
      return {
        select() { return this; },
        maybeSingle() { single = true; return this; },
        then(resolve, reject) {
          return Promise.resolve().then(() => {
            requests.push([name, args]);
            if (name === 'get_readable_profiles') {
              const rows = readable ? [{ ...profile('F'), instagram_handle: selfReadableHandle ? 'saved_handle' : premium && handlesVisible ? 'private-until-premium' : null }] : [];
              return { data: single ? rows[0] ?? null : rows, error: null };
            }
            assert.equal(name, 'get_profile_presentations');
            return { data: readable ? [{ user_id: 'F', is_active_premium: premium, accent_color: '#ff0000' }] : [], error: null };
          }).then(resolve, reject);
        },
      };
    },
  };
  const module = await loadTs('features/map/mapService.ts', { '@/database/supabase': { supabase } }, harness().clock);
  const [expired] = await module.fetchUserMarkerCardData('F', 'A', { includeCars: false });
  assert.equal(expired.data.instagram_handle, null);
  assert.equal(expired.data.is_active_premium, false);
  assert.equal(expired.data.accent_color, null);
  selfReadableHandle = true;
  const [own] = await module.fetchUserMarkerCardData('F', 'F', { includeCars: false });
  assert.equal(own.data.is_active_premium, false);
  assert.equal(own.data.instagram_handle, 'saved_handle', 'Self server-readable fields are not destructively filtered by a missing presentation flag');
  selfReadableHandle = false;
  premium = true;
  const [active] = await module.fetchUserMarkerCardData('F', 'A', { includeCars: false });
  assert.equal(active.data.instagram_handle, 'private-until-premium');
  assert.equal(active.data.accent_color, '#ff0000');
  assert.deepEqual(requests.slice(0, 2).sort(([left], [right]) => left.localeCompare(right)), [
    ['get_profile_presentations', { p_user_ids: ['F'] }],
    ['get_readable_profiles', { p_user_ids: ['F'] }],
  ]);
  handlesVisible = false;
  const [masked] = await module.fetchUserMarkerCardData('F', 'A', { includeCars: false });
  assert.equal(masked.data.is_active_premium, true);
  assert.equal(masked.data.instagram_handle, null, 'A presentation flag cannot undo server social-handle scope masking');
  readable = false;
  const [hidden] = await module.fetchUserMarkerCardData('F', 'A', { includeCars: false });
  assert.equal(hidden.data, null, 'RLS-hidden profiles are not recovered via an unsafe fallback');
});
