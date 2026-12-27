import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deferred, harness, loadTs, native, text } from '../map/harness.mjs';
import * as purchaseFlow from '../../features/billing/purchaseFlow.ts';
import * as premiumFeatures from '../../features/billing/premiumFeatures.ts';

const profile = (id, extra = {}) => ({ id, username: `driver-${id}`, display_name: `Driver ${id}`,
  location_visibility: 'none', home_privacy_loaded: true, ...extra });
const packages = ['monthly', 'lifetime'].map(id => ({ identifier: id, product: { identifier: id, priceString: '$4.99' } }));

async function fixture(options = {}) {
  const host = harness();
  const calls = [], alerts = [], routes = [], links = [], listeners = new Set();
  let userId = 'A', sessionEpoch = 1;
  let section = options.section;
  let cached = profile('A', options.profile);
  const api = {
    session: async () => ({ data: { session: { user: { id: userId }, access_token: `token-${userId}` } }, error: null }),
    privacyRead: async () => ({ data: null, error: null }),
    write: async request => ({ data: request.table === 'profiles' ? { ...cached, ...request.payload } : null, error: null }),
    tracking: async mode => ({ mode, denied: false }),
    removePush: async () => {},
    deletion: async () => ({ data: { deleted: true }, error: null }),
    signout: async () => ({ error: null }),
    verifyUser: async () => ({ data: { user: userId ? { id: userId, email: `${userId}@email.test` } : null }, error: null }),
    currentPosition: async () => ({ coords: { latitude: 30, longitude: -90 } }),
    purchase: async () => ({ premium: false }),
    refresh: async () => {},
  };
  const account = () => ({ userId, isPremium: options.premium === true, membership: null });
  const { colors } = await loadTs('styles/themes.tsx', {}, host.clock);
  const styles = (await loadTs('styles/profilestyles.tsx', { 'react-native': native, './themes': { colors } }, host.clock)).default;
  const supabase = {
    auth: {
      getUser: () => api.verifyUser(),
      getSession: () => api.session(),
      onAuthStateChange(callback) { listeners.add(callback); return { data: { subscription: { unsubscribe() { listeners.delete(callback); } } } }; },
      signOut: async args => { calls.push({ action: 'signout', args }); return api.signout(); },
    },
    functions: { invoke: async (name, args) => { calls.push({ action: 'invoke', name, args }); return api.deletion(); } },
    from(table) {
      const request = { table, action: 'read', headers: {}, filters: [] };
      const builder = {
        select() { return this; },
        eq(key, value) { request.filters.push([key, value]); return this; },
        update(payload) { request.action = 'update'; request.payload = payload; return this; },
        upsert(payload) { request.action = 'upsert'; request.payload = payload; return this; },
        delete() { request.action = 'delete'; return this; },
        setHeader(key, value) { request.headers[key] = value; return this; },
        maybeSingle() { return this; }, single() { return this; },
        then(resolve, reject) {
          calls.push(request);
          return Promise.resolve().then(() => request.action !== 'read' ? api.write(request) :
            table === 'user_home_privacy' ? api.privacyRead() : ({ data: null, error: null })).then(resolve, reject);
        },
      };
      return builder;
    },
  };
  const { default: Screen } = await loadTs('app/edit-profile.tsx', {
    react: host.react, 'react/jsx-runtime': host.runtime,
    'react-native': { ...native, Alert: { alert: (...args) => alerts.push(args) },
      Linking: { openURL: async url => { links.push(url); }, openSettings: async () => {} } },
    'expo-image-picker': {}, 'expo-location': {
      Accuracy: { High: 'high' }, requestForegroundPermissionsAsync: async () => ({ status: 'granted' }),
      getCurrentPositionAsync: () => api.currentPosition(),
    }, '@expo/vector-icons': { MaterialCommunityIcons: 'Icon' },
    '@/styles/themes': { colors }, '@/styles/profilestyles': { default: styles, __esModule: true },
    '@/utils/profileReadiness': { ensureMinimalProfileExists: async id => profile(id) },
    '@/features/location/locationTracking': {
      getLocationTrackingMode: async () => 'while_using',
      setLocationTrackingMode: async (mode, id) => { calls.push({ action: 'tracking', mode, userId: id }); return api.tracking(mode); },
    },
    '@/features/notifications/pushNotifications': {
      suspendPushNotificationRegistration: id => {
        calls.push({ action: 'suspendPush', userId: id });
        return () => calls.push({ action: 'resumePush', userId: id });
      }, removePushTokenForUser: async id => {
      calls.push({ action: 'removePush', userId: id }); return api.removePush();
    } },
    '@/features/support/supportLinks': { getSupportLinks: () => ({ supportUrl: options.supportUrl ?? null }) },
    '@/features/billing/billingService': {
      getPremiumOffering: async () => ({ availablePackages: packages }), hasPremiumEntitlement: info => info.premium,
      purchasePremiumPackage: async (_id, pkg) => { calls.push({ action: 'purchase', product: pkg.product.identifier }); return api.purchase(); },
      restorePremiumPurchases: async () => { calls.push({ action: 'restore' }); return { premium: false }; },
      reconcilePremium: async () => ({ isPremium: false, environment: 'PRODUCTION', productId: null, expiresAt: null, accessScope: 'none' }),
    },
    '@/features/billing/purchaseFlow': purchaseFlow, '@/features/billing/premiumFeatures': premiumFeatures,
    'expo-router': { useLocalSearchParams: () => ({ section }), router: {
      replace: value => routes.push(value), push: value => routes.push(value), back: () => routes.push('back'),
    } },
    '@react-navigation/native': { useFocusEffect: callback => host.react.useEffect(callback, [callback]) },
    '../database/supabase': { supabase },
    '@/components/MapDataProvider': { useMapData: () => ({ myUserId: userId, sessionEpoch,
      profilesById: userId ? { [userId]: cached } : {}, loading: false, refresh: () => api.refresh() }) },
    '@/components/UserAccountProvider': { useUserAccount: () => ({ account: account(), isPremium: options.premium === true,
      accessScope: options.premium ? 'production' : 'none', refreshAccount: async () => account() }) },
    '@/components/CarManager': { default: () => null, __esModule: true },
  }, host.clock);
  host.setRoot(Screen);
  async function settle() { for (let i = 0; i < 8; i++) await host.drain(); }
  await settle();
  const button = label => {
    const found = host.nodes(node => node.type === 'Pressable' &&
      (node.props.accessibilityLabel === label || text(node) === label));
    assert.equal(found.length, 1, `Expected ${label}, got ${text(host.tree)}`);
    return found[0];
  };
  return {
    host, api, calls, alerts, routes, links, settle, button,
    async press(label) { const node = button(label); assert.ok(!node.props.disabled, `${label} enabled`); node.props.onPress(); host.render(); await settle(); },
    async section(value) { section = undefined; button(`Open ${value} settings`).props.onPress(); host.render(); await settle(); },
    auth(id) { userId = id; sessionEpoch++; cached = profile(id); for (const listener of listeners) listener('SIGNED_IN', { user: { id } }); host.invalidate(); },
    cache(patch) { cached = { ...cached, ...patch }; host.invalidate(); },
    writes: table => calls.filter(call => call.table === table && call.action !== 'read'),
  };
}

test('ordinary profile saves never read or mutate an unknown home privacy zone or change sharing', async () => {
  const f = await fixture({ profile: { home_privacy_loaded: false, home_privacy_error: 'offline' } });
  await f.section('Profile');
  await f.press('Save');
  assert.equal(f.calls.filter(call => call.table === 'user_home_privacy').length, 0);
  assert.equal(f.writes('profiles').length, 1);
  assert.equal('location_visibility' in f.writes('profiles')[0].payload, false);
  assert.equal(f.writes('profiles')[0].headers.Authorization, 'Bearer token-A');
  f.host.unmount();
});

test('a failed privacy read disables zone changes and saving, then explicit retry loads the saved zone', async () => {
  const f = await fixture({ profile: { home_privacy_loaded: false } });
  f.api.privacyRead = async () => ({ error: { message: 'offline' } });
  await f.section('Privacy & Location');
  assert.match(text(f.host.tree), /Your saved zone has not been changed/);
  assert.equal(f.button('Save').props.disabled, true);
  const toggle = f.host.nodes(node => node.props.accessibilityRole === 'switch')[0];
  assert.equal(toggle.props.disabled, true);
  f.button('Save').props.onPress(); await f.settle();
  assert.equal(f.writes('user_home_privacy').length, 0);
  f.api.privacyRead = async () => ({ data: { lat: 30, lng: -90, radius_m: 200 }, error: null });
  await f.press('Retry privacy settings');
  assert.equal(f.button('Save').props.disabled, false);
  assert.ok(f.button('Enabled'));
  f.host.unmount();
});

test('Always is a draft until Save and Cancel cannot start tracking', async () => {
  const f = await fixture();
  await f.section('Privacy & Location'); await f.press('always');
  assert.equal(f.calls.filter(call => call.action === 'tracking').length, 0);
  await f.press('Cancel');
  assert.equal(f.calls.filter(call => call.action === 'tracking').length, 0);
  await f.section('Privacy & Location'); await f.press('always'); await f.press('Save');
  assert.deepEqual(f.calls.filter(call => call.action === 'tracking'), [{ action: 'tracking', mode: 'always', userId: 'A' }]);
  assert.equal(f.writes('user_home_privacy').length, 0, 'Unchanged absent privacy row is not deleted');
  f.host.unmount();
});

test('an intentional zone disable is the only path to deleting the saved row', async () => {
  const f = await fixture({ profile: { home_privacy_lat: 30, home_privacy_lng: -90, home_privacy_radius_m: 200 } });
  await f.section('Privacy & Location'); await f.press('Enabled'); await f.press('Save');
  assert.equal(f.writes('user_home_privacy').length, 1);
  assert.equal(f.writes('user_home_privacy')[0].action, 'delete');
  assert.equal(f.writes('user_home_privacy')[0].headers.Authorization, 'Bearer token-A');
  f.host.unmount();
});

test('same-render repeated Save is locked and failed writes unlock a retry', async () => {
  const f = await fixture(); await f.section('Profile');
  const held = deferred(); f.api.write = () => held.promise;
  const save = f.button('Save').props.onPress;
  save(); save(); await f.settle();
  assert.equal(f.writes('profiles').length, 1);
  held.resolve({ data: null, error: { message: 'write failed' } }); await f.settle();
  assert.match(text(f.host.tree), /write failed/);
  assert.equal(f.button('Save').props.disabled, false);
  f.api.write = async request => ({ data: { ...profile('A'), ...request.payload }, error: null });
  await f.press('Save'); assert.equal(f.writes('profiles').length, 2);
  f.host.unmount();
});

test('an identity change during the save preflight cannot dispatch the previous account update', async () => {
  const f = await fixture(); await f.section('Profile');
  const held = deferred(); f.api.session = () => held.promise;
  f.button('Save').props.onPress(); await f.settle(); f.auth('B');
  held.resolve({ data: { session: { user: { id: 'A' }, access_token: 'token-A' } } }); await f.settle();
  assert.equal(f.writes('profiles').length, 0); assert.deepEqual(f.routes, []);
  f.host.unmount();
});

test('same-render cross-product purchase and restore taps submit only one store action', async () => {
  const f = await fixture({ section: 'subscription' });
  const held = deferred(); f.api.purchase = () => held.promise;
  const choices = f.host.nodes(node => node.type === 'Pressable' && /\$4\.99/.test(text(node)));
  assert.equal(choices.length, 2);
  choices[0].props.onPress(); choices[1].props.onPress(); f.button('Restore purchases').props.onPress();
  await f.settle(); assert.equal(f.calls.filter(call => call.action === 'purchase').length, 1);
  assert.equal(f.calls.filter(call => call.action === 'restore').length, 0);
  held.resolve({ premium: false }); await f.settle(); f.host.unmount();
});

test('signout fails closed on token cleanup error, unlocks, and retries in safe order', async () => {
  const f = await fixture(); await f.section('Account');
  f.api.removePush = async () => { throw new Error('offline'); };
  await f.press('Sign outEnd this session on this device.');
  assert.equal(f.calls.filter(call => call.action === 'signout').length, 0);
  assert.match(f.alerts.at(-1)[0], /safely sign out/);
  f.api.removePush = async () => {};
  await f.press('Sign outEnd this session on this device.');
  assert.equal(f.calls.filter(call => call.action === 'signout').length, 1);
  assert.deepEqual(f.calls.filter(call => ['tracking', 'removePush', 'signout'].includes(call.action)).slice(-3).map(call => call.action),
    ['tracking', 'removePush', 'signout']);
  f.host.unmount();
});

test('deletion warns about subscriptions and invokes checked Storage-aware cleanup, never the old SQL RPC', async () => {
  const f = await fixture(); await f.section('Account');
  await f.press('Delete accountPermanently remove your account and its data.');
  const confirmation = f.alerts.at(-1);
  assert.match(confirmation[1], /does NOT cancel an Apple subscription/);
  assert.ok(confirmation[2].find(action => action.text === 'Manage subscriptions'));
  const remove = confirmation[2].find(action => action.text === 'Delete account').onPress;
  remove(); remove(); await f.settle();
  const requests = f.calls.filter(call => call.action === 'invoke');
  assert.equal(requests.length, 1); assert.equal(requests[0].name, 'delete-account');
  assert.deepEqual(requests[0].args, { headers: { Authorization: 'Bearer token-A' } });
  assert.deepEqual(f.routes, ['/auth']);
  f.host.unmount();
});

test('pending deletion does not claim success or sign out and can be continued', async () => {
  const f = await fixture(); await f.section('Account');
  f.api.deletion = async () => ({ data: { deleted: false, code: 'cleanup_pending' }, error: null });
  await f.press('Delete accountPermanently remove your account and its data.');
  f.alerts.at(-1)[2].find(action => action.text === 'Delete account').onPress(); await f.settle();
  assert.equal(f.calls.filter(call => call.action === 'signout').length, 0);
  assert.match(f.alerts.at(-1)[0], /in progress/);
  f.api.deletion = async () => ({ data: { deleted: true }, error: null });
  await f.press('Delete accountPermanently remove your account and its data.');
  f.alerts.at(-1)[2].find(action => action.text === 'Delete account').onPress(); await f.settle();
  assert.deepEqual(f.routes, ['/auth']); f.host.unmount();
});

test('old deletion confirmations cannot delete the next signed-in account', async () => {
  const f = await fixture(); await f.section('Account');
  await f.press('Delete accountPermanently remove your account and its data.');
  const remove = f.alerts.at(-1)[2].find(action => action.text === 'Delete account').onPress;
  f.auth('B'); remove(); await f.settle();
  assert.equal(f.calls.filter(call => call.action === 'invoke').length, 0); f.host.unmount();
});

test('Settings exposes configured support and never fabricates an unconfigured destination', async () => {
  for (const supportUrl of [null, 'mailto:support@cruizr.test']) {
    const f = await fixture({ supportUrl }); await f.section('Account');
    const control = f.host.nodes(node => node.type === 'Pressable' && text(node).startsWith('Contact support'))[0];
    control.props.onPress(); await f.settle();
    assert.deepEqual(f.links, supportUrl ? [supportUrl] : []);
    if (!supportUrl) assert.match(f.alerts.at(-1)[0], /not configured/);
    f.host.unmount();
  }
});

test('authoritative cache hydration supersedes a held privacy read without leaving Save disabled', async () => {
  const f = await fixture({ profile: { home_privacy_loaded: false } });
  const held = deferred(); f.api.privacyRead = () => held.promise;
  await f.section('Privacy & Location');
  assert.equal(f.button('Save').props.disabled, true);
  f.cache({ home_privacy_loaded: true, home_privacy_lat: 30, home_privacy_lng: -90, home_privacy_radius_m: 200 });
  await f.settle();
  assert.equal(f.button('Save').props.disabled, false);
  held.resolve({ data: null, error: null }); await f.settle();
  assert.ok(f.button('Enabled')); assert.equal(f.button('Save').props.disabled, false);
  f.host.unmount();
});

test('Cancel invalidates a pending home-pin fix so reopening privacy cannot save the cancelled pin', async () => {
  const f = await fixture(); await f.section('Privacy & Location'); await f.press('Disabled');
  const held = deferred(); f.api.currentPosition = () => held.promise;
  await f.press('Set pin at my current location');
  await f.press('Cancel');
  held.resolve({ coords: { latitude: 20, longitude: -80 } }); await f.settle();
  await f.section('Privacy & Location'); assert.ok(f.button('Disabled'));
  await f.press('Save'); assert.equal(f.writes('user_home_privacy').length, 0);
  f.host.unmount();
});

test('logout suspends registration before cleanup and only resumes the same session on failure', async () => {
  const f = await fixture(); await f.section('Account');
  f.api.removePush = async () => { throw new Error('offline'); };
  await f.press('Sign outEnd this session on this device.');
  assert.deepEqual(f.calls.filter(call => ['suspendPush', 'tracking', 'removePush', 'resumePush'].includes(call.action))
    .map(call => call.action), ['suspendPush', 'tracking', 'removePush', 'resumePush']);
  f.api.removePush = async () => {}; await f.press('Sign outEnd this session on this device.');
  assert.equal(f.calls.filter(call => call.action === 'resumePush').length, 1, 'Successful logout keeps registration fenced');
  f.host.unmount();
});

test('confirmed deletion retries only session cleanup if the SDK logout transport fails', async () => {
  const f = await fixture(); await f.section('Account');
  f.api.signout = async () => ({ error: { name: 'AuthRetryableFetchError' } });
  await f.press('Delete accountPermanently remove your account and its data.');
  f.alerts.at(-1)[2].find(action => action.text === 'Delete account').onPress(); await f.settle();
  assert.match(f.alerts.at(-1)[0], /Account deleted; sign-out pending/);
  const cleanups = f.calls.filter(call => call.action === 'removePush').length;
  f.api.removePush = async () => { throw new Error('deleted user cannot authenticate'); };
  f.api.signout = async () => ({ error: null });
  await f.press('Finish signing outEnd this session on this device.');
  assert.equal(f.calls.filter(call => call.action === 'removePush').length, cleanups);
  assert.equal(f.calls.filter(call => call.action === 'invoke').length, 1);
  assert.equal(f.calls.filter(call => call.action === 'resumePush').length, 0);
  f.host.unmount();
});

test('a lost deletion response plus explicit deleted-user error can clear the invalid session', async () => {
  const f = await fixture(); await f.section('Account');
  f.api.deletion = async () => ({ data: null, error: new Error('lost response') });
  f.api.verifyUser = async () => ({ data: { user: null }, error: { code: 'user_not_found' } });
  await f.press('Delete accountPermanently remove your account and its data.');
  f.alerts.at(-1)[2].find(action => action.text === 'Delete account').onPress(); await f.settle();
  assert.equal(f.calls.filter(call => call.action === 'signout').length, 1);
  assert.deepEqual(f.routes, ['/auth']); f.host.unmount();
});

test('a failed deletion transport remains retryable without repeating completed push cleanup', async () => {
  const f = await fixture(); await f.section('Account');
  f.api.deletion = async () => ({ data: null, error: new Error('offline') });
  await f.press('Delete accountPermanently remove your account and its data.');
  f.alerts.at(-1)[2].find(action => action.text === 'Delete account').onPress(); await f.settle();
  assert.equal(f.calls.filter(call => call.action === 'signout').length, 0);
  f.api.removePush = async () => { throw new Error('must not rerun successful cleanup'); };
  f.api.deletion = async () => ({ data: { deleted: true }, error: null });
  await f.press('Delete accountPermanently remove your account and its data.');
  f.alerts.at(-1)[2].find(action => action.text === 'Delete account').onPress(); await f.settle();
  assert.deepEqual(f.routes, ['/auth']); f.host.unmount();
});
