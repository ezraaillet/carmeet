import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const source = await readFile(new URL('../../app/_layout.tsx', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source + '\nexport { RootLayoutInner, StartupSplash };', {
  fileName: 'app/_layout.tsx', compilerOptions: { module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
});
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function nodes(tree, type) {
  if (tree == null || typeof tree !== 'object') return [];
  if (Array.isArray(tree)) return tree.flatMap(child => nodes(child, type));
  return [...(tree.type === type ? [tree] : []), ...nodes(tree.props?.children, type)];
}

async function fixture({ ensure = async () => {}, refresh = async () => {} } = {}) {
  const hooks = [], effects = [], calls = [], timers = new Map();
  let index = 0, dirty = true, tree, mounted = true, clock = 0;
  const api = { ensure, refresh, reply: () => ({ data: [], error: null }),
    rpc: async () => ({ data: false, error: null }) };
  const refreshMap = (...args) => { calls.push(['refresh', ...args]); return api.refresh(...args); };
  let map = { authHydrated: true, sessionEpoch: 1, myUserId: 'A', myEmail: 'A@example.test',
    myMarkerReady: false, refresh: refreshMap };
  const memo = (fn, deps) => {
    const slot = index++;
    if (!hooks[slot] || deps.some((d, i) => !Object.is(d, hooks[slot].deps[i]))) hooks[slot] = { deps, value: fn() };
    return hooks[slot].value;
  };
  const react = {
    useState(initial) {
      const slot = index++;
      if (!hooks[slot]) {
        const state = { value: typeof initial === 'function' ? initial() : initial };
        state.set = update => {
          assert.ok(mounted, 'No root state writes after unmount');
          const value = typeof update === 'function' ? update(state.value) : update;
          if (!Object.is(value, state.value)) { state.value = value; dirty = true; }
        };
        hooks[slot] = state;
      }
      return [hooks[slot].value, hooks[slot].set];
    },
    useRef(initial) { const slot = index++; return hooks[slot] ??= { current: initial }; },
    useCallback: (fn, deps) => memo(() => fn, deps),
    useEffect(fn, deps) {
      const slot = index++;
      if (!hooks[slot] || deps.some((d, i) => !Object.is(d, hooks[slot].deps[i]))) {
        const previous = hooks[slot];
        hooks[slot] = { deps };
        effects.push(() => { previous?.cleanup?.(); hooks[slot].cleanup = fn(); });
      }
    },
  };
  const runtime = { jsx: (type, props) => ({ type, props }) };
  runtime.jsxs = runtime.jsx;
  const deps = {
    react, 'react/jsx-runtime': runtime,
    'react-native': { View: 'View', Text: 'Text', Pressable: 'Pressable', Animated: {}, Easing: {},
      AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) } },
    '@/components/MapDataProvider': { useMapData: () => map, MapDataProvider: 'MapDataProvider' },
    '@/components/UserAccountProvider': { useUserAccount: () => ({ hydrated: true }), UserAccountProvider: 'UserAccountProvider' },
    '@expo/vector-icons': { Ionicons: 'Ionicons', MaterialCommunityIcons: 'MaterialCommunityIcons' },
    'expo-router': { Tabs: Object.assign(() => {}, { Screen: 'Tabs.Screen' }), router: {} },
    'expo-notifications': {
      addNotificationResponseReceivedListener: () => ({ remove() {} }),
      getLastNotificationResponseAsync: async () => null,
      clearLastNotificationResponseAsync: async () => {},
    },
    '../components/NotificationsOverlay': { default: 'NotificationsOverlay', __esModule: true },
    '../styles/themes': { colors: {} }, '../styles/homestyles': { default: {}, __esModule: true },
    '@/features/location/locationTracking': { syncLocationTrackingAccount() {} },
    '@/features/notifications/pushNotifications': { registerForPushNotifications: async () => {}, syncPushNotificationAccount() {} },
    '@/utils/profileReadiness': { ensureProfileAndMembershipExists: (...args) => {
      calls.push(['ensure', ...args]); return api.ensure(...args);
    } },
    '../database/supabase': { supabase: {
      auth: new Proxy({}, { get() { assert.fail('Root must use provider auth, not install a second auth source'); } }),
      rpc: (...args) => api.rpc(...args),
      from(table) {
        const query = { table, filters: [] };
        const builder = {};
        for (const method of ['select', 'eq', 'is', 'order', 'in']) builder[method] = (...args) => {
          query.filters.push([method, ...args]);
          return builder;
        };
        builder.then = (resolve, reject) => Promise.resolve().then(() => api.reply(query)).then(resolve, reject);
        return builder;
      },
      channel() { return { on() { return this; }, subscribe() { return this; } }; },
      removeChannel: async () => {},
    } },
  };
  const exports = {};
  new Function('exports', 'require', 'setTimeout', 'clearTimeout', 'console', outputText)(exports, name => {
    assert.ok(name in deps, `Unexpected root dependency: ${name}`);
    return deps[name];
  }, (fn, ms) => { const id = {}; timers.set(id, { fn, ms, at: clock + ms }); return id; }, id => timers.delete(id), { warn() {} });
  function render({ flushEffects = true } = {}) {
    let turns = 0;
    while (dirty || effects.length) {
      assert.ok(++turns < 100, 'Root render/effect feedback loop');
      if (dirty) { dirty = false; index = 0; tree = exports.RootLayoutInner(); }
      if (!flushEffects) break;
      for (const effect of effects.splice(0)) effect();
    }
    return tree;
  }
  async function drain() { for (let i = 0; i < 4; i++) { await new Promise(resolve => setImmediate(resolve)); render(); } }
  render();
  return { api, calls, timers, render, drain,
    get splash() { return nodes(render(), exports.StartupSplash).length > 0; },
    get inbox() { return nodes(render(), 'NotificationsOverlay')[0].props; },
    openInbox() {
      const button = nodes(render(), 'Pressable').find(node => nodes(node, 'Ionicons').some(icon => icon.props.name === 'notifications-outline'));
      assert.ok(button, 'Signed-in notification button exists');
      button.props.onPress(); render();
    },
    session(next, options) { map = { ...map, ...next }; dirty = true; return render(options); },
    advance(ms) {
      clock += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= clock) { timers.delete(id); timer.fn(); }
      render();
    },
    unmount() { for (const hook of hooks) hook?.cleanup?.(); mounted = false; },
  };
}

test('actual root startup finishes without any GPS or marker readiness and same-user TOKEN_REFRESHED does not restart it', async () => {
  const f = await fixture();
  assert.equal(f.splash, true);
  await f.drain();
  assert.equal(f.splash, false, 'myMarkerReady=false is not an app-wide startup gate');
  const initialCalls = f.calls.length;
  // Provider emits these same identity fields for TOKEN_REFRESHED / repeated SIGNED_IN.
  f.session({ myUserId: 'A', sessionEpoch: 1, myMarkerReady: false });
  await f.drain();
  assert.equal(f.splash, false);
  assert.equal(f.calls.length, initialCalls);
  f.unmount();
});

test('identity epoch restarts bootstrap, including A -> B -> A, and stale completion cannot release the new splash', async () => {
  const old = deferred(), current = deferred();
  const f = await fixture({ ensure: () => old.promise });
  f.api.ensure = () => current.promise;
  f.session({ sessionEpoch: 2, myUserId: 'B', myEmail: 'B@example.test' });
  old.resolve(); await f.drain();
  assert.equal(f.splash, true);
  assert.equal(f.calls.filter(c => c[0] === 'refresh').length, 0, 'Stale ensure cannot dispatch A bootstrap');
  current.resolve(); await f.drain();
  assert.equal(f.splash, false);
  f.session({ sessionEpoch: 3, myUserId: 'A' });
  assert.equal(f.splash, true);
  await f.drain();
  assert.equal(f.splash, false);
  assert.deepEqual(f.calls.filter(c => c[0] === 'refresh').map(c => c[1]), ['B', 'A']);
  f.unmount();
});

test('startup refresh rejection releases splash and never leaks an unhandled rejection', async () => {
  const f = await fixture({ refresh: async () => { throw new Error('offline'); } });
  await f.drain();
  assert.equal(f.splash, false);
  f.unmount();
});

test('stalled startup has a bounded blanket splash; completion after unmount cannot write state', async () => {
  const stalled = deferred();
  const f = await fixture({ ensure: () => stalled.promise });
  assert.equal(f.splash, true);
  const timeout = [...f.timers.values()].find(timer => timer.ms === 8000);
  assert.ok(timeout);
  timeout.fn(); f.render();
  assert.equal(f.splash, false);
  f.unmount();
  stalled.resolve();
  await new Promise(resolve => setImmediate(resolve));
});

test('switching epochs hides an open A inbox before effects and clears it while B bootstrap exceeds eight seconds', async () => {
  const f = await fixture();
  await f.drain();
  f.api.reply = query => ({ data: query.table === 'friend_requests'
    ? [{ id: 'request-A', from_user_id: 'friend-A', to_user_id: 'A', status: 'pending' }]
    : query.table === 'notification_events'
      ? [{ id: 'invitation-A', title: 'A only', body: 'Private invitation', data: { meet_id: 'meet-A' } }]
      : [{ id: 'friend-A', display_name: 'A friend' }], error: null });
  f.openInbox(); await f.drain();
  assert.equal(f.inbox.open, true);
  assert.deepEqual(f.inbox.pendingRequests.map(row => row.id), ['request-A']);
  assert.deepEqual(f.inbox.meetInvitations.map(row => row.id), ['invitation-A']);
  assert.ok(nodes(f.render(), 'Text').some(node => node.props.children === 2), 'A unread badge is populated');
  const heldBootstrap = deferred();
  f.api.ensure = () => heldBootstrap.promise;
  const beforeEffects = f.session({ sessionEpoch: 2, myUserId: 'B', myEmail: 'B@example.test' }, { flushEffects: false });
  const hidden = nodes(beforeEffects, 'NotificationsOverlay')[0].props;
  assert.equal(hidden.open, false);
  assert.deepEqual(hidden.pendingRequests, []);
  assert.deepEqual(hidden.meetInvitations, []);
  assert.equal(hidden.loading, false);
  assert.equal(hidden.error, null);
  assert.equal(hidden.actionLoadingId, null);
  assert.equal(nodes(beforeEffects, 'Text').some(node => node.props.children === 2), false, 'A unread badge cannot leak before effects');
  f.render(); await f.drain();
  f.advance(8001);
  assert.equal(f.splash, false);
  assert.equal(f.inbox.open, false);
  assert.deepEqual(f.inbox.pendingRequests, []);
  assert.deepEqual(f.inbox.meetInvitations, []);
  assert.equal(f.calls.filter(call => call[0] === 'refresh' && call[1] === 'B').length, 0, 'B ensure is still pending');
  f.api.reply = () => ({ data: [], error: null });
  f.openInbox(); await f.drain();
  assert.equal(f.inbox.open, true);
  assert.deepEqual(f.inbox.pendingRequests, []);
  assert.deepEqual(f.inbox.meetInvitations, []);
  heldBootstrap.resolve(); await f.drain();
  f.unmount();
});

test('moderator header is hidden on the identity render and rechecked for same-user epochs', async () => {
  const f = await fixture();
  await f.drain();
  f.api.rpc = async () => ({ data: true, error: null });
  f.session({ sessionEpoch: 2 }); await f.drain();
  const moderationButtons = tree => nodes(tree, 'Pressable').filter(node => node.props.accessibilityLabel === 'Open moderation queue');
  assert.equal(moderationButtons(f.render()).length, 1);
  const pending = deferred();
  f.api.rpc = () => pending.promise;
  const beforeEffects = f.session({ sessionEpoch: 3, myUserId: 'B' }, { flushEffects: false });
  assert.equal(moderationButtons(beforeEffects).length, 0, 'A moderator access cannot flash on B');
  f.render();
  f.session({ sessionEpoch: 4, myUserId: 'A' });
  pending.resolve({ data: true, error: null }); await f.drain();
  assert.equal(moderationButtons(f.render()).length, 1);
  f.unmount();
});
