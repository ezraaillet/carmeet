import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deferred, harness, loadTs, native, nodes, text } from '../map/harness.mjs';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MEET = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const FRIEND = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const response = (identifier, data) => ({ notification: { request: { identifier, content: { data } } } });

async function fixture(options = {}) {
  const host = harness(), calls = [], responses = new Set(), foreground = new Set(), realtime = new Set();
  let map = { authHydrated: true, sessionEpoch: 1, myUserId: A, myEmail: 'a@example.test', ...options.map };
  let lastResponse = options.lastResponse ?? null;
  let unmounted = false;
  const useState = host.react.useState;
  host.react.useState = initial => {
    const [value, set] = useState(initial);
    return [value, next => { assert.equal(unmounted, false, 'No state writes after unmount'); set(next); }];
  };
  const api = {
    register: async () => null,
    getLast: async () => lastResponse,
    clearLast: async () => { lastResponse = null; },
    reply: async () => ({ data: [], error: null }),
    rpc: async () => ({ data: false, error: null }),
    ...options.api,
  };
  const appState = { currentState: 'active', addEventListener(event, callback) {
    assert.equal(event, 'change'); foreground.add(callback);
    return { remove: () => foreground.delete(callback) };
  } };
  const animation = () => ({ start() {}, stop() {} });
  const { default: Root } = await loadTs('app/_layout.tsx', {
    react: host.react, 'react/jsx-runtime': host.runtime,
    'react-native': { ...native, AppState: appState,
      Animated: { ...native.Animated, Text: 'AnimatedText',
        Value: class { interpolate() { return 0; } },
        loop: animation, sequence: animation, parallel: animation, timing: animation, delay: animation },
      Easing: { out: value => value, in: value => value, cubic() {}, quad() {} } },
    '@/components/MapDataProvider': { useMapData: () => ({ ...map, refresh }), MapDataProvider: 'MapDataProvider' },
    '@/components/UserAccountProvider': { useUserAccount: () => ({ hydrated: true }), UserAccountProvider: 'UserAccountProvider' },
    '@expo/vector-icons': { Ionicons: 'Ionicons', MaterialCommunityIcons: 'MaterialCommunityIcons' },
    'expo-router': { Tabs: Object.assign(({ children }) => children, { Screen: 'Tabs.Screen' }), router: {
      navigate: route => calls.push(['navigate', route]), push: route => calls.push(['push', route]), replace() {},
    } },
    'expo-notifications': {
      addNotificationResponseReceivedListener(callback) {
        responses.add(callback); calls.push(['listen', callback]);
        return { remove: () => responses.delete(callback) };
      },
      getLastNotificationResponseAsync() { calls.push(['getLast', map.sessionEpoch]); return api.getLast(); },
      clearLastNotificationResponseAsync() { calls.push(['clearLast']); return api.clearLast(); },
    },
    '../components/NotificationsOverlay': { default: 'NotificationsOverlay', __esModule: true },
    '../styles/themes': { colors: {} }, '../styles/homestyles': { default: {}, __esModule: true },
    '@/features/location/locationTracking': { syncLocationTrackingAccount: (...args) => calls.push(['locationSync', ...args]) },
    '@/features/notifications/pushNotifications': {
      syncPushNotificationAccount: (...args) => calls.push(['pushSync', ...args]),
      registerForPushNotifications: userId => { calls.push(['register', userId, map.sessionEpoch]); return api.register(userId); },
    },
    '@/utils/profileReadiness': { ensureProfileAndMembershipExists: async () => {} },
    '../database/supabase': { supabase: {
      auth: new Proxy({}, { get() { assert.fail('Root must not subscribe to auth or fetch a second identity'); } }),
      rpc: (...args) => api.rpc(...args),
      from(table) {
        const query = { table, filters: [] }, builder = {};
        for (const method of ['select', 'eq', 'is', 'order', 'in']) builder[method] = (...args) => {
          query.filters.push([method, ...args]); return builder;
        };
        builder.then = (resolve, reject) => Promise.resolve().then(() => api.reply(query)).then(resolve, reject);
        return builder;
      },
      channel() {
        const channel = { on(event, filter, callback) { channel.table = filter.table; channel.callback = callback; return channel; },
          subscribe() { realtime.add(channel); return channel; } };
        return channel;
      },
      removeChannel: channel => { realtime.delete(channel); return Promise.resolve(); },
    } },
  }, host.clock);
  function refresh() { calls.push(['refresh']); return Promise.resolve(); }
  host.setRoot(Root);
  return { host, calls, api, responses, foreground, realtime,
    get inbox() { return host.nodes(node => node.type === 'NotificationsOverlay')[0].props; },
    get routes() { return calls.filter(call => call[0] === 'navigate' || call[0] === 'push'); },
    session(next) { map = { ...map, ...next }; host.invalidate(); },
    emit(value) { for (const callback of responses) callback(value); host.render(); },
    state(value) { appState.currentState = value; for (const callback of foreground) callback(value); host.render(); },
    async settle() { for (let i = 0; i < 4; i++) await host.drain(); },
    unmount() { host.unmount(); unmounted = true; },
  };
}

test('root fences hydrated identities synchronously, never invalidates pre-hydration consent, and ignores token/GPS churn', async () => {
  const f = await fixture({ map: { authHydrated: false, myUserId: null, sessionEpoch: 0 } });
  await f.settle();
  assert.equal(f.calls.length, 0);
  f.session({ authHydrated: true, myUserId: A, sessionEpoch: 1 });
  assert.deepEqual(f.calls.slice(0, 2), [['pushSync', A, '1'], ['locationSync', A, 1]]);
  await f.settle();
  const count = f.calls.length;
  f.session({ myMarkerReady: true, myEmail: 'refreshed@example.test', access_token: 'rotated' });
  await f.settle(); assert.equal(f.calls.length, count);
  f.session({ myUserId: B, sessionEpoch: 2 });
  f.session({ myUserId: A, sessionEpoch: 3 });
  f.session({ myUserId: A, sessionEpoch: 4 });
  f.session({ myUserId: null, sessionEpoch: 5 });
  await f.settle();
  assert.deepEqual(f.calls.filter(call => call[0] === 'pushSync'), [
    ['pushSync', A, '1'], ['pushSync', B, '2'], ['pushSync', A, '3'], ['pushSync', A, '4'], ['pushSync', null, '5'],
  ]);
  assert.deepEqual(f.calls.filter(call => call[0] === 'locationSync'), [
    ['locationSync', A, 1], ['locationSync', B, 2], ['locationSync', A, 3], ['locationSync', A, 4], ['locationSync', null, 5],
  ]);
  f.unmount();
});

test('cold and warm taps share dedupe, consume the last response, and route validated meet/user/appeal targets', async () => {
  const cold = deferred();
  const f = await fixture({ api: { getLast: () => cold.promise } });
  const meet = response('meet', { recipient_user_id: A, meet_id: MEET });
  f.emit(meet);
  cold.resolve(meet); await f.settle();
  f.emit(meet);
  assert.deepEqual(f.routes, [['navigate', { pathname: '/map', params: { focusMeetId: MEET } }]]);
  assert.equal(f.calls.filter(call => call[0] === 'clearLast').length, 1);
  f.emit(response('friend', { recipient_user_id: A, user_id: FRIEND }));
  f.emit(response('appeal', { recipient_user_id: A, appeal: true }));
  assert.deepEqual(f.routes.slice(1), [
    ['navigate', { pathname: '/map', params: { focusUserId: FRIEND } }], ['push', '/appeal'],
  ]);
  f.unmount();

  const coldOnly = response('cold-only', { recipient_user_id: A, meet_id: MEET });
  const g = await fixture({ lastResponse: coldOnly });
  await g.settle();
  assert.equal(g.routes.length, 1, 'A cold-start response is handled without a listener event');
  g.emit(coldOnly);
  assert.equal(g.routes.length, 1, 'A later warm duplicate cannot route the cold response twice');
  assert.equal(g.calls.filter(call => call[0] === 'clearLast').length, 1);
  g.unmount();
});

test('missing/mismatched recipients and malformed routed UUIDs fail closed and are consumed', async () => {
  const f = await fixture(); await f.settle();
  const payloads = [
    { meet_id: MEET }, { recipient_user_id: B, appeal: true }, { recipient_user_id: null, user_id: FRIEND },
    { recipient_user_id: A, meet_id: '/admin' }, { recipient_user_id: A, user_id: 123 },
    { recipient_user_id: A, meet_id: null }, { recipient_user_id: A, user_id: 'not-a-uuid' },
  ];
  payloads.forEach((data, index) => f.emit(response(`bad-${index}`, data)));
  await f.settle();
  assert.deepEqual(f.routes, []); assert.equal(f.inbox.open, false);
  assert.equal(f.calls.filter(call => call[0] === 'clearLast').length, payloads.length);
  f.session({ myUserId: null, sessionEpoch: 2 });
  f.emit(response('signed-out', { recipient_user_id: A, meet_id: MEET }));
  await f.settle(); assert.deepEqual(f.routes, []); assert.equal(f.inbox.open, false);
  f.unmount();
});

test('A-B-A and same-user epochs reject stale cold reads/listeners without clearing a new account response', async () => {
  const old = deferred(), coldB = deferred();
  const f = await fixture({ api: { getLast: () => old.promise } });
  const staleListener = [...f.responses][0];
  f.api.getLast = () => coldB.promise;
  f.session({ myUserId: B, sessionEpoch: 2 });
  f.api.getLast = async () => null;
  f.session({ myUserId: A, sessionEpoch: 3 });
  old.resolve(response('old-A', { recipient_user_id: A, meet_id: MEET }));
  coldB.resolve(response('old-B', { recipient_user_id: B, meet_id: MEET }));
  staleListener(response('old-listener', { recipient_user_id: A, user_id: FRIEND }));
  await f.settle();
  assert.deepEqual(f.routes, []); assert.equal(f.calls.filter(call => call[0] === 'clearLast').length, 0);
  f.emit(response('current', { recipient_user_id: A, meet_id: MEET }));
  const sameUserListener = [...f.responses][0];
  f.session({ sessionEpoch: 4 });
  sameUserListener(response('old-same-user', { recipient_user_id: A, meet_id: MEET }));
  f.emit(response('current', { recipient_user_id: A, meet_id: MEET }));
  await f.settle(); assert.equal(f.routes.length, 1, 'Dedupe survives account/session changes');
  assert.equal(f.responses.size, 1); f.unmount();
});

test('registration retries are bounded, foreground refreshes, and identity changes cancel scheduled retries', async () => {
  const f = await fixture({ api: { register: async () => { throw new Error('offline'); } } });
  await f.settle();
  const registrations = () => f.calls.filter(call => call[0] === 'register');
  assert.equal(registrations().length, 1);
  for (const delay of [1000, 3000, 10000]) { f.host.advance(delay); await f.settle(); }
  assert.equal(registrations().length, 4);
  f.host.advance(60000); await f.settle(); assert.equal(registrations().length, 4);
  f.state('background'); f.state('active'); await f.settle();
  assert.equal(registrations().length, 5);
  f.state('active'); await f.settle(); assert.equal(registrations().length, 5);
  f.api.register = async () => 'token';
  f.session({ myUserId: B, sessionEpoch: 2 }); await f.settle();
  f.host.advance(60000); await f.settle();
  assert.deepEqual(registrations().slice(5), [['register', B, 2]], 'No delayed A retry survives switching to B');
  f.session({ sessionEpoch: 3 }); await f.settle();
  assert.deepEqual(registrations().at(-1), ['register', B, 3]);
  f.session({ myUserId: null, sessionEpoch: 4 });
  f.state('background'); f.state('active'); await f.settle();
  assert.equal(registrations().length, 7);
  f.unmount();
});

test('in-flight registration is not duplicated on foreground and late failures cannot retry after switching or unmount', async () => {
  const pending = deferred();
  const f = await fixture({ api: { register: () => pending.promise } });
  f.state('background'); f.state('active'); await f.settle();
  assert.equal(f.calls.filter(call => call[0] === 'register').length, 1);
  f.api.register = async () => null;
  f.session({ myUserId: B, sessionEpoch: 2 }); await f.settle();
  pending.reject(new Error('stale registration')); await f.settle();
  f.host.advance(60000); await f.settle();
  assert.equal(f.calls.filter(call => call[0] === 'register').length, 2);
  const cold = deferred(), registration = deferred(), inbox = deferred();
  f.api.getLast = () => cold.promise;
  f.api.register = () => registration.promise;
  f.api.reply = () => inbox.promise;
  f.session({ sessionEpoch: 3 }); await f.settle();
  const listener = [...f.responses][0];
  f.unmount();
  assert.equal(f.responses.size, 0); assert.equal(f.foreground.size, 0); assert.equal(f.realtime.size, 0);
  cold.resolve(response('after-unmount', { recipient_user_id: B, meet_id: MEET }));
  registration.reject(new Error('late registration'));
  inbox.reject(new Error('late inbox'));
  listener(response('removed-listener', { recipient_user_id: B, meet_id: MEET }));
  await new Promise(resolve => setImmediate(resolve));
  f.host.advance(60000);
  assert.deepEqual(f.routes, []);
  assert.equal(f.calls.filter(call => call[0] === 'clearLast').length, 0);
  assert.equal(f.calls.filter(call => call[0] === 'register').length, 3);
});

test('scheduled registration retries are cancelled on same-user session changes, signout, and unmount', async () => {
  const f = await fixture({ api: { register: async () => { throw new Error('offline'); } } });
  await f.settle();
  f.api.register = async () => null;
  f.session({ sessionEpoch: 2 }); await f.settle();
  f.host.advance(60000); await f.settle();
  assert.deepEqual(f.calls.filter(call => call[0] === 'register'), [['register', A, 1], ['register', A, 2]]);
  f.api.register = async () => { throw new Error('offline'); };
  f.session({ sessionEpoch: 3 }); await f.settle();
  f.session({ myUserId: null, sessionEpoch: 4 }); await f.settle();
  f.host.advance(60000); await f.settle();
  assert.equal(f.calls.filter(call => call[0] === 'register').length, 3);
  f.session({ myUserId: A, sessionEpoch: 5 }); await f.settle();
  f.unmount(); f.host.advance(60000);
  assert.equal(f.calls.filter(call => call[0] === 'register').length, 4);
  assert.equal(f.foreground.size, 0); assert.equal(f.responses.size, 0);
});

test('notification APIs and inbox callbacks catch rejected transports; stale inbox completions cannot reopen another session', async () => {
  const f = await fixture({ api: { getLast: async () => { throw new Error('unavailable'); },
    clearLast: async () => { throw new Error('clear failed'); } } });
  await f.settle();
  f.api.reply = async () => { throw new Error('inbox offline'); };
  f.emit(response('inbox', { recipient_user_id: A })); await f.settle();
  assert.equal(f.inbox.open, true); assert.equal(f.inbox.loading, false); assert.equal(f.inbox.error, 'inbox offline');
  for (const channel of f.realtime) channel.callback({ new: { to_user_id: A } });
  await f.settle();
  f.api.rpc = async () => { throw new Error('action offline'); };
  await f.inbox.onRespond('request', 'accepted');
  await f.inbox.onRespondToMeet(MEET, 'accepted');
  await f.settle(); assert.equal(f.inbox.error, 'action offline');
  const pending = deferred();
  f.api.reply = () => pending.promise;
  f.emit(response('held-inbox', { recipient_user_id: A }));
  await f.settle();
  f.api.reply = async () => ({ data: [], error: null });
  f.session({ myUserId: B, sessionEpoch: 2 });
  f.session({ myUserId: A, sessionEpoch: 3 });
  pending.reject(new Error('stale A inbox')); await f.settle();
  assert.equal(f.inbox.open, false); assert.equal(f.inbox.error, null);
  assert.deepEqual(f.routes, []); f.unmount();
});

test('inbox has a bounded scroll area containing every action and no ancestor tap dismiss handler', async () => {
  const host = harness(), calls = [];
  const { default: Overlay } = await loadTs('components/NotificationsOverlay.tsx', {
    react: host.react, 'react/jsx-runtime': host.runtime, 'react-native': native,
    '../styles/homestyles': { default: { notifOverlayCard: { flex: 1 } }, __esModule: true },
  }, host.clock);
  host.setRoot(Overlay, { open: true, loading: false, error: null, actionLoadingId: null,
    pendingRequests: Array.from({ length: 40 }, (_, i) => ({ id: `request-${i}`, from_user_id: FRIEND,
      created_at: new Date().toISOString() })),
    meetInvitations: Array.from({ length: 40 }, (_, i) => ({ id: `invitation-${i}`, meet_id: MEET,
      title: `Meet ${i}`, body: 'Invitation', created_at: new Date().toISOString() })),
    onClose: () => calls.push(['close']), onRespond: (...args) => calls.push(['friend', ...args]),
    onRespondToMeet: (...args) => calls.push(['meet', ...args]), onOpenProfile: (...args) => calls.push(['profile', ...args]),
  });
  const [scroll] = host.nodes(node => node.type === 'ScrollView');
  assert.equal(scroll.props.style.flex, 1); assert.equal(scroll.props.style.minHeight, 0);
  assert.equal(scroll.props.keyboardShouldPersistTaps, 'handled');
  assert.equal(nodes(scroll, node => node.type === 'Pressable').length, 240);
  assert.equal(host.nodes(node => node.type === 'View' && node.props.onPress).length, 0);
  const actions = nodes(scroll, node => node.type === 'Pressable' && text(node) === 'Decline');
  actions[39].props.onPress(); actions.at(-1).props.onPress();
  assert.deepEqual(calls, [['friend', 'request-39', 'rejected'], ['meet', MEET, 'declined']]);
  host.unmount();
});
