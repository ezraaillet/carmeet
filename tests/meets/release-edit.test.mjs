import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { deferred, harness, loadTs, native, text } from '../map/harness.mjs';

const ok = data => ({ data, error: null });
const saved = { id: 'meet-1', latitude: 30, longitude: -92 };
const editable = owner => ({ ...saved, title: 'Night cruise', description: null, cover_image_url: null,
  location_name: 'Garage', address: '123 Main St', start_time: '2030-01-01T19:00:00Z', end_time: null,
  created_by: owner, is_public: true, max_attendees: null, status: 'upcoming', moderation_removed: false });

async function fixture(t, options = {}) {
  const f = harness();
  t.after(() => f.unmount());
  let owner = 'A', epoch = 1;
  const requests = [], navigations = [], calls = [];
  const api = {
    load: async () => ok({ ...editable(owner), ...options.meet }),
    geocode: async () => [{ latitude: 31, longitude: -93 }],
    session: async () => ({ data: { session: { user: { id: owner }, access_token: `checked-${owner}` } }, error: null }),
    update: async () => ok(saved),
    refresh: async () => {},
    navigate: target => navigations.push(target),
    builder: null,
  };
  const call = (name, ...args) => { calls.push([name, ...args]); return api[name](...args); };
  const supabase = {
    auth: { getSession: () => call('session'), getUser: async () => ok({ user: { id: owner } }) },
    from(table) {
      if (api.builder) return api.builder(table);
      const q = { table, filters: [], headers: {} };
      const builder = {};
      for (const method of ['select', 'eq', 'update', 'setHeader', 'maybeSingle', 'single']) builder[method] = (...args) => {
        if (method === 'update') q.payload = args[0];
        if (method === 'eq') q.filters.push(args);
        if (method === 'select') q.columns = args[0];
        if (method === 'setHeader') q.headers[args[0]] = args[1];
        return builder;
      };
      builder.then = (resolve, reject) => Promise.resolve().then(() => {
        requests.push(q);
        return call(q.payload ? 'update' : 'load', q);
      }).then(resolve, reject);
      return builder;
    },
  };
  const screen = await loadTs('app/edit-meet.tsx', {
    react: f.react, 'react/jsx-runtime': f.runtime, 'react-native': native,
    'expo-image-picker': {},
    'expo-location': { geocodeAsync: query => call('geocode', query) },
    'expo-router': { useLocalSearchParams: () => ({ meetId: 'meet-1' }), router: { replace: target => call('navigate', target) } },
    '@react-navigation/native': { useFocusEffect() {} },
    '@expo/vector-icons': { MaterialCommunityIcons: 'Icon' },
    '@/styles/themes': { colors: {} }, '@/styles/homestyles': {},
    '@/database/supabase': { supabase },
    '@/components/MapDataProvider': { useMapData: () => ({ myUserId: owner, sessionEpoch: epoch,
      refreshMeets: uid => call('refresh', uid) }) },
  }, f.clock);
  f.setRoot(screen.default);
  await f.drain();
  const button = () => f.nodes(node => node.type === 'Pressable' && ['Save Meet', 'Open saved meet'].includes(node.props.accessibilityLabel))[0];
  const input = placeholder => f.nodes(node => node.type === 'TextInput' && node.props.placeholder === placeholder)[0];
  return { ...f, api, calls, requests, navigations, button, input,
    get tree() { return f.tree; },
    async switchSession(id = owner) { owner = id; epoch++; f.invalidate(); await f.drain(); },
    address() { input('5620 Johnston St, Lafayette, LA').props.onChangeText('Changed address'); f.render(); },
  };
}

for (const stage of ['geocode', 'session', 'update']) {
  test(`actual editor unlocks after thrown ${stage} failure and retries successfully`, async t => {
    const f = await fixture(t);
    f.address();
    const original = f.api[stage];
    f.api[stage] = () => { throw new Error(`${stage} offline`); };
    await f.button().props.onPress(); f.render();
    assert.match(text(f.tree), new RegExp(`${stage} offline`));
    assert.equal(f.button().props.disabled, false);
    assert.equal(f.button().props.accessibilityState.busy, false);
    f.api[stage] = original;
    await f.button().props.onPress(); f.render();
    assert.equal(f.navigations.length, 1);
    assert.equal(f.button().props.disabled, true, 'Navigation keeps the synchronous mutation lock');
  });
}

test('duplicate taps coalesce before render and at every async save boundary; checked bearer and removal filter are dispatched', async t => {
  const f = await fixture(t);
  f.address();
  const holds = Object.fromEntries(['geocode', 'session', 'update', 'refresh'].map(stage => [stage, deferred()]));
  for (const [stage, hold] of Object.entries(holds)) f.api[stage] = () => hold.promise;
  const handler = f.button().props.onPress;
  const pending = handler();
  await handler(); f.render();
  assert.equal(f.calls.filter(([stage]) => stage === 'geocode').length, 1);
  for (const [stage, result] of [
    ['geocode', [{ latitude: 31, longitude: -93 }]],
    ['session', { data: { session: { user: { id: 'A' }, access_token: 'checked-A' } }, error: null }],
    ['update', ok(saved)], ['refresh', undefined],
  ]) {
    await handler(); await f.button().props.onPress();
    assert.equal(f.button().props.disabled, true);
    holds[stage].resolve(result);
    await f.drain();
  }
  await pending; f.render();
  assert.equal(f.calls.filter(([stage]) => stage === 'update').length, 1);
  const q = f.requests.find(q => q.payload);
  assert.equal(q.headers.Authorization, 'Bearer checked-A');
  assert.ok(q.filters.some(([column, value]) => column === 'moderation_removed' && value === false));
  assert.ok(q.filters.some(([column, value]) => column === 'created_by' && value === 'A'));
  assert.equal(f.navigations.length, 1);
  await handler();
  assert.equal(f.calls.filter(([stage]) => stage === 'update').length, 1);
});

test('committed update plus failed refresh retries completion, never another mutation', async t => {
  const f = await fixture(t);
  f.api.refresh = async () => { throw new Error('offline'); };
  await f.button().props.onPress(); f.render();
  assert.match(text(f.tree), /Your meet was saved/);
  assert.equal(f.button().props.accessibilityLabel, 'Open saved meet');
  assert.equal(f.button().props.disabled, false);
  assert.equal(f.input('Cars and Coffee Lafayette').props.editable, false);
  f.api.refresh = async () => {};
  await f.button().props.onPress(); f.render();
  assert.equal(f.calls.filter(([stage]) => stage === 'update').length, 1);
  assert.equal(f.calls.filter(([stage]) => stage === 'refresh').length, 2);
  assert.equal(f.navigations.length, 1);
});

for (const stage of ['geocode', 'session', 'update', 'refresh']) {
  test(`same-user new session during ${stage} suppresses old work and leaves the new editor unlocked`, async t => {
    const f = await fixture(t);
    f.address();
    const hold = deferred();
    const original = f.api[stage];
    f.api[stage] = () => hold.promise;
    const handler = f.button().props.onPress;
    const pending = handler();
    await f.drain();
    await f.switchSession();
    f.api[stage] = original;
    hold.resolve({ geocode: [{ latitude: 31, longitude: -93 }],
      session: { data: { session: { user: { id: 'A' }, access_token: 'checked-A' } }, error: null },
      update: ok(saved), refresh: undefined }[stage]);
    await pending; await f.drain();
    assert.equal(f.navigations.length, 0);
    assert.equal(f.button().props.disabled, false);
    const before = f.calls.length;
    await handler();
    assert.equal(f.calls.length, before, 'Stale captured handler cannot act in the new session');
    await f.button().props.onPress(); f.render();
    assert.equal(f.navigations.length, 1);
  });
}

test('session mismatch before dispatch sends no update', async t => {
  const f = await fixture(t);
  f.api.session = async () => ({ data: { session: { user: { id: 'B' }, access_token: 'wrong-B' } }, error: null });
  await f.button().props.onPress(); f.render();
  assert.match(text(f.tree), /account changed/);
  assert.equal(f.calls.filter(([stage]) => stage === 'update').length, 0);
  assert.equal(f.button().props.disabled, false);
});

test('moderator-removed meets cannot open an editor or be saved', async t => {
  const f = await fixture(t, { meet: { moderation_removed: true } });
  assert.match(text(f.tree), /removed by moderation/);
  assert.equal(f.button(), undefined);
  assert.equal(f.calls.filter(([stage]) => stage === 'update').length, 0);
});

test('installed SDK preserves editor checked bearer when SDK dispatch token resolves to another user', async t => {
  const f = await fixture(t);
  const token = deferred(), http = [];
  const client = createClient('https://supabase.example.test', 'public-test-key', {
    accessToken: async () => { await token.promise; return 'sdk-B'; },
    global: { fetch: async (url, init) => {
      http.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
      return new Response(JSON.stringify(saved), { status: 200, headers: { 'Content-Type': 'application/json' } });
    } },
  });
  f.api.builder = table => client.from(table);
  const pending = f.button().props.onPress();
  await f.drain();
  assert.equal(http.length, 0);
  token.resolve(); await pending; f.render();
  assert.equal(http.length, 1);
  assert.equal(http[0].headers.get('Authorization'), 'Bearer checked-A');
  assert.match(http[0].url, /moderation_removed=eq.false/);
  assert.equal(f.navigations.length, 1);
});
