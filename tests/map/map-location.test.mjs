import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { deferred, harness, loadTs, markerModule, native, text } from './harness.mjs';

const never = () => new Promise(() => {});
const position = (latitude = 30, timestamp = Date.now()) => ({
  timestamp, coords: { latitude, longitude: -92, heading: null, speed: null },
});
const liveLocation = (user_id, lat = 30) => ({ user_id, lat, lng: -92, updated_at: new Date().toISOString() });
const profile = id => ({ id, username: `driver-${id}`, display_name: 'A Driver', photo_url: null });

async function fixture({ initialAuth, permission = 'granted', platform = 'ios' } = {}) {
  const f = harness();
  const markers = await markerModule(f, platform);
  const helpers = await loadTs('features/map/mapHelpers.ts', {}, f.clock);
  let authCallback;
  let owner = 'A';
  let focused = true;
  let accessScope = 'none';
  const subscriptions = [];
  const published = [];
  const uploads = [];
  const readyEvents = [];
  const meetRefreshes = [];
  const rpcRequests = [];
  const api = {
    getUser: () => initialAuth?.promise ?? Promise.resolve({ id: owner }),
    getSession: async () => ({ data: { session: { user: { id: owner }, access_token: `fake-${owner}` } }, error: null }),
    permission: async () => ({ status: permission }),
    lastKnown: never,
    current: never,
    watch: async () => {},
    upload: async () => ({ error: null }),
    card: async id => [
      { data: profile(id) }, { data: [] }, { data: {} }, { data: null }, { data: null },
    ],
    cars: async () => ({ data: [], error: null }),
    readableProfiles: async ids => ({ data: ids.map(profile), error: null }),
    presentations: async () => ({ data: [], error: null }),
    openSettings: async () => {},
  };
  const refreshMeets = async uid => { meetRefreshes.push(uid); };
  const setMyMarkerReady = value => readyEvents.push(value);
  const setMyLiveLocation = loc => {
    published.push(loc);
    if (data.myUserId === loc.user_id) data = { ...data, locationsById: { ...data.locationsById, [loc.user_id]: loc } };
  };
  let data = {
    authHydrated: true, sessionEpoch: 1, myEmail: 'a@example.test',
    myUserId: 'A', profilesById: {}, locationsById: {}, friendIds: [], blockedUserIds: [], meets: [],
    myMeetAttendanceByMeetId: {}, meetAttendeeSummaryByMeetId: {}, loading: false, error: null,
    setMyLiveLocation, setMyMarkerReady, refreshMeets,
    refresh() { assert.fail('GPS/focus must not trigger a full provider refresh'); },
  };
  const router = { navigate() {}, replace() {}, push() {} };
  const dependencies = {
    react: f.react, 'react/jsx-runtime': f.runtime,
    'react-native': { ...native, Platform: { OS: platform }, Linking: { openSettings: () => api.openSettings() } },
    'expo-image': { Image: 'Image' },
    'react-native-maps': { __esModule: true, default: 'MapView', Marker: 'Marker', PROVIDER_GOOGLE: 'google' },
    'expo-location': {
      Accuracy: { High: 'high', BestForNavigation: 'navigation' },
      requestForegroundPermissionsAsync: () => api.permission(),
      getLastKnownPositionAsync: (...args) => api.lastKnown(...args),
      getCurrentPositionAsync: (...args) => api.current(...args),
      watchPositionAsync: async (options, callback, onError) => {
        const record = { options, callback, onError, removed: 0, remove() { this.removed++; } };
        subscriptions.push(record);
        await api.watch();
        return record;
      },
    },
    'expo-linking': {},
    'expo-router': { useRouter: () => router, useLocalSearchParams: () => ({}) },
    '@react-navigation/native': { useIsFocused: () => focused },
    '@expo/vector-icons': { MaterialCommunityIcons: 'Icon' },
    '@/styles/themes': { colors: { primary: 'red' } }, '@/styles/mapstyles': {},
    '@/components/map/UserMapMarker': markers,
    '@/components/MapDataProvider': { PUBLIC_DISCOVERY_RADIUS_METERS: 100, useMapData: () => data },
    '@/components/UserAccountProvider': { useUserAccount: () => ({ account: { userId: owner }, accessScope }) },
    '@/features/map/mapHelpers': helpers,
    '@/utils/profileReadiness': { ensureMinimalProfileExists: async () => ({}), hasMapProfileData: () => true },
    '@/features/map/mapService': {
      getCurrentAuthUser: () => api.getUser(), fetchUserMarkerCardData: (...args) => api.card(...args),
      fetchUserCars: (...args) => api.cars(...args),
    },
    '@/features/location/locationTracking': { getLocationTrackingMode: async () => 'while_using' },
    '../database/supabase': { supabase: {
      auth: {
        onAuthStateChange(callback) { authCallback = callback; return { data: { subscription: { unsubscribe() {} } } }; },
        getSession: () => api.getSession(),
      },
      from(table) {
        assert.ok(!['profiles', 'user_memberships', 'profile_customizations'].includes(table), 'Map profiles must use privacy-safe RPCs');
        if (api.from) return api.from(table);
        assert.equal(table, 'locations');
        return { upsert(payload) {
          const request = { payload, headers: new Map() };
          return {
            setHeader(name, value) { request.headers.set(name, value); return this; },
            abortSignal(signal) { request.signal = signal; return this; },
            then(resolve, reject) { uploads.push(request); return api.upload(request).then(resolve, reject); },
          };
        } };
      },
      rpc(name, args) {
        const query = { name, args, columns: '' };
        return {
          select(columns) { query.columns = columns; return this; },
          then(resolve, reject) {
            return Promise.resolve().then(() => {
              rpcRequests.push(query);
              if (name === 'get_readable_profiles') return api.readableProfiles(args.p_user_ids);
              assert.equal(name, 'get_profile_presentations');
              return api.presentations(args.p_user_ids);
            }).then(resolve, reject);
          },
        };
      },
    } },
  };
  const screen = await loadTs('app/map.tsx', dependencies, f.clock);
  f.setRoot(screen.default);
  return Object.assign(f, {
    api, subscriptions, published, uploads, readyEvents, meetRefreshes, rpcRequests,
    async ready() { await f.drain(); await f.drain(); },
    async auth(id, { updateProvider = true, newSession = false, event = 'SIGNED_IN' } = {}) {
      const changed = id !== owner || newSession;
      owner = id;
      authCallback(event, id ? { user: { id }, access_token: `${event}-${id}` } : null);
      if (updateProvider) data = { ...data, myUserId: id,
        ...(changed ? { sessionEpoch: data.sessionEpoch + 1, locationsById: {}, profilesById: {},
          friendIds: [], meets: [], myMeetAttendanceByMeetId: {}, meetAttendeeSummaryByMeetId: {} } : {}),
      };
      f.invalidate(); await f.drain(); await f.drain();
    },
    provider(patch) { data = { ...data, ...patch }; f.invalidate(); },
    focus(value) { focused = value; f.invalidate(); },
    scope(value) { accessScope = value; f.invalidate(); },
    pin: id => f.nodes(node => node.type === 'Marker' && node.props.identifier === id)[0],
    map: () => f.nodes(node => node.type === 'MapView')[0],
    button: label => f.nodes(node => node.type === 'Pressable' && node.props.accessibilityLabel === label)[0],
  });
}

test('a hanging one-shot/last-known GPS does not block watch fixes or depend on uploads', async () => {
  const f = await fixture();
  f.api.upload = never;
  await f.ready();
  assert.equal(f.subscriptions.length, 1);
  assert.match(text(f.tree), /Getting your location/);
  f.subscriptions[0].callback(position()); f.render(); await f.drain();
  assert.equal(f.pin('current-user').props.coordinate.latitude, 30);
  assert.equal(f.uploads.length, 1);
  assert.equal(f.uploads[0].payload.user_id, 'A');
  assert.equal(f.uploads[0].headers.get('Authorization'), 'Bearer fake-A');
  assert.doesNotMatch(text(f.tree), /Getting your location/);
  f.map().props.onMapReady(); f.render();
  const nativePin = f.pin('current-user').props.ref.current;
  f.subscriptions[0].callback(position(31, Date.now() + 1)); f.render();
  assert.equal(f.pin('current-user').props.coordinate.latitude, 31);
  assert.equal(f.pin('current-user').props.ref.current, nativePin);
  assert.equal(f.uploads.length, 1, 'Do not accumulate uploads behind a hung request');
  f.unmount();
  assert.equal(f.uploads[0].signal.aborted, true);
});

test('programmatic follow callbacks without gesture metadata do not disable driving follow mode', async () => {
  const f = await fixture();
  await f.ready();
  f.subscriptions[0].callback(position(30)); f.render();
  f.map().props.onMapReady(); f.render();
  f.map().props.onRegionChangeComplete({ latitude: 30, longitude: -92, latitudeDelta: 0.01, longitudeDelta: 0.01 });
  f.map().props.onRegionChangeComplete({ latitude: 30, longitude: -92, latitudeDelta: 0.01, longitudeDelta: 0.01 });
  f.subscriptions[0].callback(position(31, Date.now() + 1)); f.render();
  assert.equal(f.pin('current-user').props.coordinate.latitude, 31);
  f.unmount();
});

test('account A -> B -> A resets local pins/readiness/selection and rejects every old watch', async () => {
  const f = await fixture();
  await f.ready();
  const firstA = f.subscriptions[0];
  firstA.callback(position()); f.render();
  const readyView = f.nodes(node => node.props?.onLayout)[0];
  readyView.props.onLayout(); f.render(); f.advance(100);
  assert.equal(f.readyEvents.at(-1), true);
  await f.auth('B');
  assert.equal(f.pin('current-user'), undefined, 'Never fall back to A provider location for B');
  assert.equal(f.readyEvents.at(-1), false);
  assert.equal(firstA.removed, 1);
  const before = f.published.length;
  firstA.callback(position(40)); f.render();
  assert.equal(f.published.length, before);
  const b = f.subscriptions.at(-1);
  b.callback(position(32)); f.render();
  assert.equal(f.pin('current-user').props.coordinate.latitude, 32);
  assert.equal(f.published.at(-1).user_id, 'B');
  await f.auth('A', { updateProvider: true });
  assert.equal(f.pin('current-user'), undefined);
  const returnedCount = f.published.length;
  firstA.callback(position(41)); b.callback(position(42)); f.render();
  assert.equal(f.published.length, returnedCount, 'Same UID is not the same auth generation');
  f.subscriptions.at(-1).callback(position(33)); f.render();
  assert.equal(f.pin('current-user').props.coordinate.latitude, 33);
  f.unmount();
});

test('a provider epoch change for the same UID resets local state and rejects old profile, GPS and upload work', async () => {
  const f = await fixture();
  const session = deferred();
  f.api.getSession = () => session.promise;
  await f.ready();
  const oldWatch = f.subscriptions[0];
  oldWatch.callback(position(31)); f.render();
  const oldRegionChange = f.map().props.onRegionChangeComplete;
  f.nodes(node => node.props?.onLayout)[0].props.onLayout(); f.render(); f.advance(100);
  assert.equal(f.readyEvents.at(-1), true);
  f.provider({ friendIds: ['friend'], locationsById: { friend: liveLocation('friend') },
    profilesById: { friend: { ...profile('friend'), display_name: 'Previous session profile' } } });
  const card = deferred();
  f.api.card = () => card.promise;
  const oldPress = f.pin('user-friend').props.onPress;
  const pending = oldPress(); f.render();
  assert.match(text(f.tree), /Previous session profile/);

  // No local auth event or UID change: the provider epoch alone owns the lifecycle.
  f.provider({ sessionEpoch: 2, profilesById: {}, locationsById: {}, friendIds: [] });
  await f.ready();
  assert.equal(f.pin('current-user'), undefined);
  assert.doesNotMatch(text(f.tree), /Previous session profile/);
  assert.equal(f.readyEvents.at(-1), false);
  assert.equal(oldWatch.removed, 1);
  assert.equal(f.subscriptions.length, 2, 'A new session installs a new watch');
  assert.equal(f.map().key, 'map-A-2');
  oldRegionChange({ latitude: 89, longitude: -92, latitudeDelta: 0.5, longitudeDelta: 0.5 });
  f.render();
  assert.notEqual(f.map().props.initialRegion.latitude, 89);

  const published = f.published.length;
  oldWatch.callback(position(99, Date.now() + 60000)); f.render();
  assert.equal(f.published.length, published);
  assert.equal(f.pin('current-user'), undefined);
  const stalePress = oldPress();
  card.resolve([{ data: { ...profile('friend'), display_name: 'Late old session profile' } },
    { data: [] }, { data: {} }, { data: null }, { data: null }]);
  session.resolve({ data: { session: { user: { id: 'A' }, access_token: 'fake-new-session-A' } } });
  await Promise.all([pending, stalePress]); await f.drain();
  assert.doesNotMatch(text(f.tree), /Late old session profile/);
  assert.equal(f.uploads.length, 0, 'A new same-UID session cannot publish the old GPS upload');
  f.subscriptions[1].callback(position(32)); f.render();
  assert.equal(f.pin('current-user').props.coordinate.latitude, 32);
  f.unmount();
});

test('ordinary same-epoch TOKEN_REFRESHED preserves pin, watch, selection and current async work', async () => {
  const f = await fixture();
  await f.ready();
  const watch = f.subscriptions[0];
  watch.callback(position(31)); f.render();
  f.provider({ friendIds: ['friend'], locationsById: { friend: liveLocation('friend') },
    profilesById: { friend: { ...profile('friend'), display_name: 'Current session profile' } } });
  const card = deferred();
  f.api.card = () => card.promise;
  const pending = f.pin('user-friend').props.onPress(); f.render();
  const nativePin = f.pin('current-user').props.ref.current;
  const refreshes = f.meetRefreshes.length;
  const readiness = [...f.readyEvents];
  await f.auth('A', { event: 'TOKEN_REFRESHED' });
  assert.equal(f.map().key, 'map-A-1');
  assert.equal(f.pin('current-user').props.ref.current, nativePin);
  assert.equal(f.pin('current-user').props.coordinate.latitude, 31);
  assert.equal(watch.removed, 0);
  assert.equal(f.subscriptions.length, 1);
  assert.equal(f.meetRefreshes.length, refreshes, 'JWT refresh does not trigger consumer refreshes');
  assert.deepEqual(f.readyEvents, readiness);
  assert.match(text(f.tree), /Current session profile/);
  card.resolve([{ data: { ...profile('friend'), display_name: 'Fresh same session profile' } },
    { data: [] }, { data: {} }, { data: null }, { data: null }]);
  await pending; f.render();
  assert.match(text(f.tree), /Fresh same session profile/);
  watch.callback(position(32, Date.now() + 1)); f.render();
  assert.equal(f.pin('current-user').props.coordinate.latitude, 32);
  f.unmount();
});

test('same-UID new-session attendee responses cannot overwrite the new session list for the same meet', async () => {
  const f = await fixture();
  await f.ready();
  const meet = { id: 'meet', title: 'Night drive', latitude: 30, longitude: -92, created_by: 'other',
    start_time: new Date().toISOString(), status: 'upcoming', is_public: true };
  const oldProfiles = deferred();
  let profileReads = 0;
  const attendanceQueries = [];
  f.api.readableProfiles = ids => {
    assert.deepEqual(ids, ['attendee']);
    return ++profileReads === 1 ? oldProfiles.promise
      : Promise.resolve({ data: [{ ...profile('attendee'), display_name: 'New session attendee' }], error: null });
  };
  f.api.from = table => {
    assert.equal(table, 'meet_attendees');
    const query = { orders: [], range: null };
    return {
      select() { return this; },
      eq(column, value) { assert.deepEqual([column, value], ['meet_id', 'meet']); return this; },
      order(...args) { query.orders.push(args); return this; },
      range(start, end) { query.range = [start, end]; return this; },
      then(resolve, reject) {
        attendanceQueries.push(query);
        const rows = [{ user_id: 'attendee', status: 'going', updated_at: new Date().toISOString() }];
        return Promise.resolve({ data: rows.slice(query.range[0], query.range[1] + 1), error: null }).then(resolve, reject);
      },
    };
  };
  f.provider({ meets: [meet] });
  const oldMeetPress = f.pin('meet-meet').props.onPress;
  f.pin('meet-meet').props.onPress({}); f.render();
  f.button('View meet attendees').props.onPress(); f.render(); await f.drain();
  assert.equal(profileReads, 1);
  assert.deepEqual(attendanceQueries[0], { orders: [['updated_at', { ascending: false }], ['user_id', { ascending: true }]], range: [0, 499] });
  await f.auth('A', { newSession: true });
  assert.equal(f.map().key, 'map-A-2');
  assert.equal(f.nodes(node => node.type === 'Modal' && node.props.visible).length, 0);
  f.provider({ meets: [meet] });
  oldMeetPress({}); f.render();
  assert.equal(f.button('View meet attendees'), undefined, 'Old native marker events cannot restore selection');
  f.pin('meet-meet').props.onPress({}); f.render();
  f.button('View meet attendees').props.onPress(); f.render(); await f.drain();
  assert.match(text(f.tree), /New session attendee/);
  oldProfiles.resolve({ data: [{ ...profile('attendee'), display_name: 'Old session attendee' }] });
  await f.drain();
  assert.match(text(f.tree), /New session attendee/);
  assert.doesNotMatch(text(f.tree), /Old session attendee/);
  assert.equal(profileReads, 2);
  assert.equal(f.rpcRequests.filter(q => q.name === 'get_profile_presentations').length, 2);
  f.unmount();
});

test('map GPS work waits for the provider auth lifecycle to hydrate', async () => {
  const f = await fixture();
  f.provider({ authHydrated: false });
  await f.ready();
  assert.equal(f.subscriptions.length, 0);
  assert.equal(f.map(), undefined);
  f.provider({ authHydrated: true });
  await f.ready();
  assert.equal(f.subscriptions.length, 1);
  f.unmount();
});

test('stale initial getUser cannot overwrite a newer auth subscription event', async () => {
  const initialAuth = deferred();
  const f = await fixture({ initialAuth });
  await f.auth('B', { updateProvider: true });
  initialAuth.resolve({ id: 'A' }); await f.ready();
  f.subscriptions.at(-1).callback(position()); f.render();
  assert.equal(f.published.at(-1).user_id, 'B');
  assert.equal(f.map().key, 'map-B-2');
  f.unmount();
});

test('late watch registration removes its subscription after blur, account or session change', async () => {
  for (const change of ['blur', 'account', 'session', 'unmount']) {
    const f = await fixture();
    const held = deferred();
    f.api.watch = () => held.promise;
    await f.ready();
    const late = f.subscriptions[0];
    if (change === 'blur') f.focus(false);
    else if (change === 'account') await f.auth('B');
    else if (change === 'session') await f.auth('A', { newSession: true });
    else f.unmount();
    held.resolve();
    if (change === 'unmount') await new Promise(resolve => setImmediate(resolve));
    else await f.drain();
    assert.equal(late.removed, 1, change);
    const before = f.published.length;
    late.callback(position());
    assert.equal(f.published.length, before, change);
    if (change !== 'unmount') f.unmount();
  }
});

test('upload preflight cannot publish A coordinates under a later B session', async () => {
  const f = await fixture();
  const session = deferred();
  f.api.getSession = () => session.promise;
  await f.ready();
  f.subscriptions[0].callback(position()); f.render();
  await f.auth('B');
  session.resolve({ data: { session: { user: { id: 'B' }, access_token: 'fake-B' } } });
  await f.drain();
  assert.equal(f.uploads.length, 0);
  f.unmount();
});

test('installed SDK dispatch uses the checked A token even if its asynchronous token provider returns B', async () => {
  const f = await fixture();
  const dispatchToken = deferred();
  const requests = [];
  const client = createClient('https://supabase.example.test', 'fake-public-key', {
    accessToken: () => dispatchToken.promise,
    global: { fetch: async (url, init) => {
      requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
      return new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } });
    } },
  });
  f.api.from = table => client.from(table);
  await f.ready();
  f.subscriptions[0].callback(position()); f.render(); await f.drain();
  assert.equal(requests.length, 0);
  dispatchToken.resolve('fake-B'); await f.drain();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers.get('Authorization'), 'Bearer fake-A');
  assert.equal(requests[0].body.user_id, 'A');
  f.unmount();
});

test('a hung upload is bounded and cannot permanently prevent subsequent GPS uploads', async () => {
  const f = await fixture();
  f.api.upload = never;
  await f.ready();
  f.subscriptions[0].callback(position()); f.render(); await f.drain();
  assert.equal(f.uploads.length, 1);
  f.advance(8000); await f.drain();
  assert.equal(f.uploads[0].signal.aborted, true);
  f.subscriptions[0].callback(position(31, Date.now() + 1)); f.render(); await f.drain();
  assert.equal(f.uploads.length, 2);
  assert.equal(f.pin('current-user').props.coordinate.latitude, 31);
  f.unmount();
});

test('hanging GPS and permission requests settle to actionable UI rather than an endless loader', async () => {
  const f = await fixture();
  await f.ready();
  f.advance(12000); await f.drain();
  assert.match(text(f.tree), /No GPS fix yet/);
  assert.doesNotMatch(text(f.tree), /Getting your location/);
  assert.ok(f.map());
  assert.ok(f.nodes(node => node.type === 'Pressable' && text(node) === 'Retry GPS').length);
  f.subscriptions[0].callback(position()); f.render();
  assert.doesNotMatch(text(f.tree), /No GPS fix/);
  assert.ok(f.pin('current-user'));
  f.unmount();

  const denied = await fixture({ permission: 'denied' });
  await denied.ready();
  assert.match(text(denied.tree), /Location permission is denied/);
  assert.equal(denied.subscriptions.length, 0);
  assert.ok(denied.map(), 'Denied location does not block browsing');
  let openedSettings = 0;
  denied.api.openSettings = async () => { openedSettings++; };
  await denied.button('Open location Settings').props.onPress();
  assert.equal(openedSettings, 1);
  denied.api.permission = async () => ({ status: 'granted' });
  denied.nodes(node => node.type === 'Pressable' && text(node) === 'Try again')[0].props.onPress();
  denied.render(); await denied.ready();
  assert.equal(denied.subscriptions.length, 1);
  denied.unmount();

  const permission = await fixture();
  permission.api.permission = never;
  await permission.ready();
  permission.advance(15000); await permission.drain();
  assert.match(text(permission.tree), /Could not check location permission/);
  permission.unmount();
});

test('current UID provider location is a usable fallback; errors and background updates stay visible', async () => {
  const f = await fixture();
  await f.ready();
  f.provider({ locationsById: { A: liveLocation('A') }, loading: true });
  assert.ok(f.pin('current-user'));
  assert.match(text(f.tree), /Updating map data/);
  f.provider({ error: 'Profile data unavailable' });
  assert.match(text(f.tree), /Profile data unavailable/);
  assert.doesNotMatch(text(f.tree), /Updating map data/);
  f.provider({ loading: false, error: null });
  f.scope('sandbox');
  assert.match(text(f.tree), /Sandbox Premium is active/);
  const refreshCount = f.meetRefreshes.length;
  f.focus(false); f.focus(true);
  assert.equal(f.meetRefreshes.length, refreshCount + 1);
  f.scope('production');
  assert.equal(f.meetRefreshes.length, refreshCount + 1, 'Provider owns access-change refreshes');
  const changedApiCalls = [];
  f.provider({ refreshMeets: async uid => changedApiCalls.push(uid) });
  assert.equal(changedApiCalls.length, 0, 'Provider callback replacement is not a focus event');
  f.focus(false); f.focus(true);
  assert.deepEqual(changedApiCalls, ['A']);
  f.unmount();
});

test('friends never cluster, missing names never expose UUID digits, and real groups retain counts', async () => {
  const f = await fixture();
  await f.ready();
  const friendIds = ['7-friend', '8-friend', '9-friend', '6-friend'];
  const publicIds = ['p1', 'p2', 'p3', 'p4'];
  const profilesById = Object.fromEntries(publicIds.map(id => [id, profile(id)]));
  const locationsById = Object.fromEntries(['A', ...friendIds, ...publicIds].map(id => [id, liveLocation(id)]));
  f.provider({ friendIds, profilesById, locationsById });
  friendIds.forEach(id => {
    const pin = f.pin(`user-${id}`);
    assert.ok(pin);
    assert.equal(text(pin), '?');
  });
  const groups = f.nodes(node => node.type === 'Marker' && node.props.title === 'Nearby group');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].props.description, '4 people nearby');
  assert.match(text(groups[0]), /4$/);
  f.provider({ profilesById: { ...profilesById, '7-friend': { ...profile('7-friend'), photo_url: 'new-avatar' } } });
  assert.equal(f.pin('user-7-friend').props.tracksViewChanges, true);
  assert.ok(f.nodes(node => node.type === 'Image' && node.props.source.uri === 'new-avatar').length);
  f.map().props.onRegionChangeComplete({ latitude: 30, longitude: -92, latitudeDelta: 0.005, longitudeDelta: 0.005 });
  f.render();
  assert.equal(f.nodes(node => node.type === 'Marker' && node.props.title === 'Nearby group').length, 0);
  publicIds.forEach(id => assert.ok(f.pin(`user-${id}`)));
  f.unmount();
});

test('tapping a nearby cluster reveals its individual users', async () => {
  const f = await fixture();
  await f.ready();
  const ids = ['p1', 'p2', 'p3', 'p4'];
  f.provider({
    locationsById: Object.fromEntries(['A', ...ids].map(id => [id, liveLocation(id)])),
    profilesById: Object.fromEntries(ids.map(id => [id, profile(id)])),
  });
  const cluster = f.nodes(node => node.type === 'Marker' && node.props.title === 'Nearby group')[0];
  assert.ok(cluster);
  cluster.props.onPress({ stopPropagation() {} });
  f.render();
  assert.equal(f.nodes(node => node.type === 'Marker' && node.props.title === 'Nearby group').length, 0);
  ids.forEach(id => assert.ok(f.pin(`user-${id}`)));
  f.unmount();
});

test('meet selection/toggling preserves its redraw behavior and restores the own pin', async () => {
  const f = await fixture();
  await f.ready();
  const ids = ['p1', 'p2', 'p3', 'p4'];
  f.provider({
    locationsById: Object.fromEntries(['A', ...ids].map(id => [id, liveLocation(id)])),
    profilesById: Object.fromEntries(ids.map(id => [id, profile(id)])),
    meets: [{ id: 'meet', title: 'Night drive', latitude: 30, longitude: -92, created_by: 'other',
      start_time: new Date().toISOString(), status: 'upcoming', is_public: true }],
  });
  const ownPin = f.pin('current-user').props.ref.current;
  const cluster = () => f.nodes(node => node.type === 'Marker' && node.props.title === 'Nearby group')[0];
  const clusterPin = cluster().props.ref.current;
  f.pin('meet-meet').props.onPress({}); f.render();
  assert.notEqual(f.pin('current-user').props.ref.current, ownPin);
  assert.equal(f.pin('meet-meet').props.tracksViewChanges, true);
  f.advance(350);
  assert.equal(f.pin('meet-meet').props.tracksViewChanges, false);
  f.button('Hide meet pins').props.onPress(); f.render();
  assert.equal(f.pin('meet-meet').props.opacity, 0);
  assert.notEqual(f.pin('current-user').props.ref.current, ownPin);
  assert.equal(cluster().props.ref.current, clusterPin);
  f.button('Show meet pins').props.onPress(); f.render();
  assert.equal(f.pin('meet-meet').props.opacity, 1);
  assert.notEqual(f.pin('current-user').props.ref.current, ownPin);
  const restoredPin = f.pin('current-user').props.ref.current;
  f.button('Hide meet pins').props.onPress(); f.render();
  f.button('Show meet pins').props.onPress(); f.render();
  assert.notEqual(f.pin('current-user').props.ref.current, restoredPin);
  f.unmount();
});

test('a slower last-known result cannot overwrite a newer watch fix', async () => {
  const f = await fixture();
  const lastKnown = deferred();
  f.api.lastKnown = () => lastKnown.promise;
  await f.ready();
  const timestamp = Date.now();
  f.subscriptions[0].callback(position(31, timestamp)); f.render();
  lastKnown.resolve(position(30, timestamp - 1000)); await f.drain();
  assert.equal(f.pin('current-user').props.coordinate.latitude, 31);
  f.unmount();
});

test('late selected-profile responses cannot reopen an overlay after an account switch', async () => {
  const f = await fixture();
  await f.ready();
  f.provider({ friendIds: ['friend'], locationsById: { friend: liveLocation('friend') } });
  const card = deferred();
  f.api.card = () => card.promise;
  const pending = f.pin('user-friend').props.onPress();
  f.render();
  await f.auth('B');
  card.resolve([{ data: { ...profile('friend'), display_name: 'Old account profile' } },
    { data: [] }, { data: {} }, { data: null }, { data: null }]);
  await pending; f.render();
  assert.doesNotMatch(text(f.tree), /Old account profile/);
  f.unmount();
});

test('profile request rejection ends loading and displays a retryable error', async () => {
  const f = await fixture();
  await f.ready();
  f.provider({ friendIds: ['friend'], locationsById: { friend: liveLocation('friend') } });
  f.api.card = async () => { throw new Error('Offline'); };
  await f.pin('user-friend').props.onPress(); f.render();
  assert.match(text(f.tree), /Could not load this profile/);
  assert.doesNotMatch(text(f.tree), /Loading profile/);
  f.unmount();
});

test('nearby marker card data is prefetched and reused on tap', async () => {
  const f = await fixture();
  await f.ready();
  let calls = 0;
  f.api.card = async id => {
    calls++;
    return [{ data: { ...profile(id), display_name: 'Prefetched driver' } },
      { data: [] }, { data: {} }, { data: null }, { data: null }];
  };
  f.provider({ friendIds: ['friend'], locationsById: { friend: liveLocation('friend') } });
  f.advance(1);
  await f.drain();
  assert.equal(calls, 1);
  await f.pin('user-friend').props.onPress(); f.render();
  assert.equal(calls, 1);
  assert.match(text(f.tree), /Prefetched driver/);
  f.unmount();
});
