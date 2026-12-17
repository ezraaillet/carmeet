import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deferred, harness, loadTs, native, nodes, text } from '../map/harness.mjs';

const profile = (id, extra = {}) => ({ id, username: `driver-${id}`, display_name: `Driver ${id}`,
  location_visibility: 'everyone', photo_url: `https://profile.test/${id}.jpg`, ...extra });
const car = (id, extra = {}) => ({ id: `car-${id}`, user_id: id, year: 2020, make: 'Honda', model: `Civic ${id}`,
  trim: 'Sport', color: 'Red', description: `Build ${id}`, photo_url: `https://cars.test/${id}.jpg`,
  is_primary: true, is_sandbox: false, ...extra });
const meet = id => ({ meet_id: `meet-${id}`, meets: { title: `Meet ${id}`, description: `Cruise ${id}`,
  location_name: `Venue ${id}`, start_time: null } });

async function fixture(options = {}) {
  const host = harness();
  const calls = [], routes = [], renders = [];
  let focused = options.focused ?? true;
  let params = options.params ?? {};
  let map = { myUserId: 'A', myEmail: 'A@example.test', authHydrated: true, sessionEpoch: 1,
    profilesById: { A: profile('A') }, loading: false, ...options.map };
  let account = { account: { userId: 'A' }, isPremium: true };
  const { colors } = await loadTs('styles/themes.tsx', {}, host.clock);
  const styles = (await loadTs('styles/profilestyles.tsx', {
    'react-native': native, './themes': { colors },
  }, host.clock)).default;
  const supabase = {
    auth: new Proxy({}, { get() { assert.fail('Profile must use provider auth, not a second auth listener/request'); } }),
    from(table) {
      const request = { table, filters: [] };
      const query = {
        select(columns) { request.columns = columns; return query; },
        eq(key, value) { request.filters.push([key, value]); return query; },
        order() { return query; },
        maybeSingle() { return query; },
        then(resolve, reject) {
          calls.push(request);
          return Promise.resolve().then(async () => {
            const custom = await options.query?.(request);
            if (custom !== undefined) return custom;
            const uid = request.filters.find(([key]) => key === 'user_id')?.[1];
            return { data: table === 'cars' ? [car(uid)] : table === 'meet_attendees' ? [meet(uid)] :
              { user_id: uid, accent_color: '#334455' }, error: null };
          }).then(resolve, reject);
        },
      };
      return query;
    },
  };
  const { default: Screen } = await loadTs('app/profile.tsx', {
    react: host.react, 'react/jsx-runtime': host.runtime, 'react-native': native,
    'expo-linking': { openURL: async () => {} }, '@expo/vector-icons': { MaterialCommunityIcons: 'Icon' },
    '@/styles/profilestyles': { default: styles, __esModule: true }, '../database/supabase': { supabase },
    '@/components/MapDataProvider': { useMapData: () => ({ ...map, refresh: async () => {
      calls.push({ table: 'full-refresh' }); throw new Error('Profile must not reload the whole map');
    } }) },
    '@/components/UserAccountProvider': { useUserAccount: () => account },
    'expo-router': { useLocalSearchParams: () => params, router: {
      push: route => routes.push(['push', route]), replace: route => routes.push(['replace', route]),
    } },
    '@react-navigation/native': {
      useIsFocused: () => focused,
      useFocusEffect: callback => host.react.useEffect(() => focused ? callback() : undefined, [focused, callback]),
    },
    '@/utils/profileReadiness': {
      ensureMinimalProfileExists: async (uid, email) => {
        calls.push({ table: 'ensure', uid, email });
        return options.ensure ? options.ensure(uid, email) : profile(uid);
      },
      hasMapProfileData: row => Boolean((row?.username || row?.display_name) && row?.location_visibility),
    },
  }, host.clock);
  function Root() { const tree = Screen(); renders.push(tree); return tree; }
  host.setRoot(Root);
  const f = {
    host, calls, routes, renders, styles,
    get tree() { return host.tree; },
    count(table) { return calls.filter(call => call.table === table).length; },
    async settle() { for (let i = 0; i < 4; i++) await host.drain(); },
    update(next) { map = { ...map, ...next }; renders.length = 0; host.invalidate(); },
    identity(uid, epoch, cache = uid ? { [uid]: profile(uid) } : {}) {
      account = { account: uid ? { userId: uid } : null, isPremium: true };
      this.update({ myUserId: uid, myEmail: uid ? `${uid}@example.test` : null,
        sessionEpoch: epoch, profilesById: cache });
    },
    focus(value) { focused = value; host.invalidate(); },
    params(value) { params = value; host.invalidate(); },
    press(label) {
      const matches = host.nodes(node => node.type === 'Pressable' &&
        (node.props.accessibilityLabel === label || text(node) === label));
      assert.equal(matches.length, 1, `Expected one ${label} button in ${text(host.tree)}`);
      matches[0].props.onPress(); host.render();
    },
    assertNotVisible(pattern) {
      for (const tree of renders) {
        assert.doesNotMatch(text(tree), pattern);
        for (const image of nodes(tree, node => node.type === 'Image')) {
          assert.doesNotMatch(image.props.source?.uri ?? '', pattern);
        }
      }
    },
  };
  return f;
}

test('missing self profile hydrates once without full-map feedback from unrelated provider mutations', async () => {
  const pending = deferred();
  const f = await fixture({ map: { profilesById: {} }, ensure: () => pending.promise });
  await f.settle();
  for (let i = 0; i < 12; i++) {
    f.update({ profilesById: { other: profile(`other-${i}`) }, loading: i % 2 === 0 });
    await f.settle();
  }
  assert.equal(f.count('ensure'), 1);
  assert.deepEqual(f.calls.find(call => call.table === 'ensure'), { table: 'ensure', uid: 'A', email: 'A@example.test' });
  assert.equal(f.count('full-refresh'), 0);
  assert.equal(f.count('cars'), 1, 'Provider renders, including a new refresh function, must not rerun focus loading');
  pending.resolve(profile('A')); await f.settle();
   assert.match(text(f.tree), /Driver A.*CarsMeetsManage your garageAdd or update your cars.*2020 Honda Civic A/s);
  f.update({ profilesById: { A: profile('A', { display_name: 'Updated driver' }), other: profile('other') } });
  await f.settle();
  assert.match(text(f.tree), /Updated driver/);
  assert.equal(f.count('ensure'), 1);
  assert.equal(f.count('full-refresh'), 0);
  f.host.unmount();
});

test('provider auth hydration gates loads and redirects; hidden onboarding cannot hijack another tab', async () => {
  const pending = deferred();
  const f = await fixture({ focused: false, map: { authHydrated: false, myUserId: null, profilesById: {} },
    params: { onboarding: '1' }, ensure: () => pending.promise });
  await f.settle(); assert.equal(f.calls.length, 0); assert.deepEqual(f.routes, []);
  f.identity('B', 2, {}); await f.settle(); assert.equal(f.calls.length, 0);
  f.update({ authHydrated: true }); await f.settle();
  pending.resolve(profile('B', { username: null, display_name: null, location_visibility: null }));
  await f.settle(); assert.deepEqual(f.routes, []);
  f.focus(true); await f.settle();
  assert.deepEqual(f.routes, [['push', '/edit-profile']]);
  f.focus(false); f.identity(null, 3); await f.settle();
  assert.equal(f.routes.length, 1);
  f.focus(true); await f.settle();
  assert.deepEqual(f.routes[1], ['replace', '/auth?redirectTo=/profile']);
  f.host.unmount();
});

for (const releaseOn of ['B', 'A']) test(`delayed A profile, cars and customization cannot populate ${releaseOn === 'B' ? 'B' : 'a later A session'}`, async () => {
  const oldProfile = deferred(), oldCars = deferred(), oldColor = deferred();
  let aEnsures = 0, aCars = 0, aColors = 0;
  const f = await fixture({ map: { profilesById: {} },
    ensure: uid => uid === 'A' && ++aEnsures === 1 ? oldProfile.promise : profile(uid, { display_name: `Current ${uid}` }),
    query: request => {
      const uid = request.filters.find(([key]) => key === 'user_id')?.[1];
      if (uid === 'A' && request.table === 'cars' && ++aCars === 1) return oldCars.promise;
      if (uid === 'A' && request.table === 'profile_customizations' && ++aColors === 1) return oldColor.promise;
    },
  });
  await f.settle();
  f.identity('B', 2, {}); await f.settle();
  assert.match(text(f.tree), /Current B.*Civic B/s);
  f.assertNotVisible(/STALE|Driver A|Civic A|\.test\/A\.jpg/);
  if (releaseOn === 'A') {
    f.identity(null, 3); await f.settle();
    assert.doesNotMatch(text(f.tree), /Current B|Civic B|Manage cars/);
    f.identity('A', 4, {}); await f.settle();
  }
  oldProfile.resolve(profile('A', { display_name: 'STALE profile' }));
  oldCars.resolve({ data: [car('A', { model: 'STALE car' })], error: null });
  oldColor.resolve({ data: { user_id: 'A', accent_color: '#abcdef' }, error: null });
  await f.settle();
  if (releaseOn === 'B') {
    assert.match(text(f.tree), /Current B.*Civic B/s);
    f.assertNotVisible(/STALE|Driver A|Civic A|\.test\/A\.jpg/);
    f.identity(null, 3); await f.settle();
    assert.doesNotMatch(text(f.tree), /Current B|Civic B|Manage cars/);
    f.identity('A', 4, {}); await f.settle();
  }
  assert.equal(f.host.nodes(node => [node.props?.style].flat().some(style => style?.borderColor === '#abcdef')).length, 0);
  assert.match(text(f.tree), /Current A.*Civic A/s);
  f.assertNotVisible(/STALE/);
  assert.equal(f.count('full-refresh'), 0);
  f.host.unmount();
});

test('visible account data is hidden on the first identity render, and old meets/color cannot return after A-B-A', async () => {
  const oldMeets = deferred(), oldColor = deferred();
  let firstColor = true, firstMeet = true;
  const f = await fixture({ query: request => {
    const uid = request.filters.find(([key]) => key === 'user_id')?.[1];
    if (uid === 'A' && request.table === 'profile_customizations' && firstColor) {
      firstColor = false; return oldColor.promise;
    }
    if (uid === 'A' && request.table === 'meet_attendees' && firstMeet) {
      firstMeet = false; return oldMeets.promise;
    }
  } });
  await f.settle(); assert.match(text(f.tree), /Driver A.*Civic A/s);
  f.press('Meets'); await f.settle();
  f.identity('B', 2); await f.settle();
  f.assertNotVisible(/Driver A|Civic A|Build A|\.test\/A\.jpg/);
  assert.match(text(f.tree), /Driver B.*Meet B/s);
  f.identity(null, 3); await f.settle();
  f.assertNotVisible(/Driver B|Meet B|Manage cars|\.test\/B\.jpg/);
  f.identity('A', 4, { A: profile('A', { display_name: 'New A session' }) }); await f.settle();
  oldMeets.resolve({ data: [meet('STALE')], error: null });
  oldColor.resolve({ data: { user_id: 'A', accent_color: '#abcdef' }, error: null });
  await f.settle();
  assert.match(text(f.tree), /New A session.*Meet A/s);
  f.assertNotVisible(/STALE/);
  assert.equal(f.host.nodes(node => [node.props?.style].flat().some(style => style?.borderColor === '#abcdef')).length, 0);
  f.press('Cars'); await f.settle(); assert.match(text(f.tree), /Civic A/);
  f.host.unmount();
});

test('Manage cars opens Settings cars; focus return refetches display cards without a full map reload', async () => {
  let rows = [car('A', { is_sandbox: true })];
  const f = await fixture({ query: request => request.table === 'cars' ? { data: rows, error: null } : undefined });
  await f.settle();
  assert.match(text(f.tree), /CarsMeetsManage your garageAdd or update your cars2020 Honda Civic ABuild ARed \u2022 Sport \u2022 Primary \u2022 Sandbox test car/);
  assert.equal(f.host.nodes(node => node.type === 'TextInput').length, 0);
  assert.equal(f.host.nodes(node => node.props?.style === f.styles.carCard).length, 1);
  assert.equal(f.host.nodes(node => node.type === 'Image' && node.props.style === f.styles.carImage)[0].props.source.uri,
    'https://cars.test/A.jpg');
  assert.match(f.calls.find(call => call.table === 'cars').columns, /is_sandbox/);
  f.press('Manage cars');
  assert.deepEqual(f.routes, [['push', { pathname: '/edit-profile', params: { section: 'cars' } }]]);
  f.focus(false);
  rows = [car('A', { model: 'Updated in Settings', description: 'Saved build' }), car('new', { user_id: 'A', photo_url: null })];
  f.update({ profilesById: { A: profile('A'), unrelated: profile('other') } }); await f.settle();
  assert.equal(f.count('cars'), 1);
  f.focus(true); await f.settle();
  assert.equal(f.count('cars'), 2);
  assert.match(text(f.tree), /Updated in SettingsSaved build.*No photo.*Civic new/s);
  assert.equal(f.host.nodes(node => node.props?.style === f.styles.carCard).length, 2);
  assert.equal(f.count('full-refresh'), 0);
  f.press('Meets'); await f.settle();
  assert.match(text(f.tree), /Meets GoingMeet AVenue ACruise A/);
  f.host.unmount();
});

test('focus load rejections are caught, recover on return, and late unmounted work is ignored', async () => {
  let fail = true;
  const pending = deferred();
  const f = await fixture({ query: () => { if (fail) throw new Error('offline'); } });
  await f.settle(); assert.match(text(f.tree), /offline/);
  f.press('Meets'); await f.settle(); assert.match(text(f.tree), /offline/);
  f.focus(false); fail = false; f.focus(true); await f.settle();
  assert.match(text(f.tree), /Meet A/); assert.doesNotMatch(text(f.tree), /offline/);
  f.host.unmount();
  const g = await fixture({ map: { profilesById: {} }, ensure: () => pending.promise, query: () => pending.promise });
  await g.settle(); g.host.unmount();
  pending.resolve(profile('A')); await g.settle();
  assert.deepEqual(g.routes, []);
});

test('failed profile hydration has no retry loop and cannot redirect or expose a foreign cached profile', async () => {
  const f = await fixture({ map: { profilesById: { A: profile('OTHER') } },
    ensure: async () => { throw new Error('profile offline'); } });
  await f.settle();
  assert.match(text(f.tree), /Profile not found.*profile offline/s);
  assert.doesNotMatch(text(f.tree), /OTHER|Manage cars/);
  for (let i = 0; i < 5; i++) { f.update({ loading: i % 2 === 0 }); await f.settle(); }
  assert.equal(f.count('ensure'), 1); assert.equal(f.count('full-refresh'), 0);
  assert.deepEqual(f.routes, []);
  f.host.unmount();
});
