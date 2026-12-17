import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import ts from 'typescript';

// Evaluate the actual screen in memory with mocked native modules and injectable RPC builders.
const { outputText } = ts.transpileModule(
  await readFile(new URL('../../app/create.tsx', import.meta.url), 'utf8'),
  { fileName: 'app/create.tsx', compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } },
);
const evaluateScreen = new Function('exports', 'require', 'fetch', outputText);
const { outputText: pendingCode } = ts.transpileModule(
  await readFile(new URL('../../features/meets/pendingCreation.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } },
);
const user = { id: 'owner-A', email: 'driver@example.test' };
const account = { userId: user.id, email: user.email, isPremium: true };
const created = { id: 'meet-1', latitude: 30.2, longitude: -92.1 };
const authResult = () => ({ data: { user }, error: null });
const sessionResult = (id = user.id) => ({
  data: { session: id ? { user: { id }, access_token: `fake-access-token-${id}` } : null }, error: null,
});
const rpcResult = () => ({ data: { ...created }, error: null });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function nodes(tree, predicate) {
  if (!tree || typeof tree !== 'object') return [];
  if (Array.isArray(tree)) return tree.flatMap(child => nodes(child, predicate));
  return [...(predicate(tree) ? [tree] : []), ...nodes(tree.props?.children, predicate)];
}

function text(tree) {
  if (tree == null || typeof tree === 'boolean') return '';
  if (Array.isArray(tree)) return tree.map(text).join('');
  return typeof tree === 'object' ? text(tree.props?.children) : String(tree);
}

function pendingStore() {
  const values = new Map();
  const events = [];
  const api = {
    getItem: async key => values.get(key) ?? null,
    setItem: async (key, value) => { values.set(key, value); },
    removeItem: async key => { values.delete(key); },
  };
  const storage = Object.fromEntries(Object.keys(api).map(name => [name, (...args) => {
    events.push([name, ...args]);
    return api[name](...args);
  }]));
  const module = {};
  new Function('exports', 'require', pendingCode)(module, name => {
    assert.equal(name, '@react-native-async-storage/async-storage');
    return storage;
  });
  return { values, events, api, module, uuidCount: 0 };
}

async function fixture({ store = pendingStore(), recover = true, ownerId = user.id } = {}) {
  const hooks = [];
  const effects = [];
  const events = [];
  const calls = {};
  const rpcHeaders = [];
  let index = 0;
  let dirty = true;
  let tree;
  let focusCallback;
  let focusCleanup;
  let mounted = true;
  let providerUser = ownerId ? { ...user, id: ownerId } : null;
  let providerAccount = providerUser ? { ...account, userId: ownerId } : null;
  let mapUserId = ownerId;
  const api = {
    getUser: async () => ({ data: { user: providerUser }, error: null }),
    refreshAccount: async () => providerAccount,
    geocode: async () => [{ latitude: 30.2, longitude: -92.1 }],
    getSession: async () => sessionResult(providerUser?.id ?? null),
    rpc: async () => rpcResult(),
    rpcBuilder: (...args) => {
      const headers = new Headers();
      rpcHeaders.push(headers);
      return {
        setHeader(name, value) { headers.set(name, value); return this; },
        then(resolve, reject) {
          return Promise.resolve().then(() => call('rpc', ...args)).then(resolve, reject);
        },
      };
    },
    refreshMeets: async () => {},
    navigate: () => {},
    replace: () => {},
    uuid: () => `00000000-0000-4000-8000-${String(++store.uuidCount).padStart(12, '0')}`,
    locationPermission: async () => ({ status: 'granted' }),
    getPosition: async () => ({ coords: { latitude: 31, longitude: -93 } }),
    imagePermission: async () => ({ granted: true }),
    pickImage: async () => ({ canceled: false, assets: [{ uri: 'mock://cover.jpg', mimeType: 'image/jpeg' }] }),
    fetch: async () => ({ arrayBuffer: async () => new ArrayBuffer(4) }),
    upload: async () => ({ error: null }),
    alert: () => {},
  };
  function call(name, ...args) {
    events.push(name);
    (calls[name] ??= []).push(args);
    return api[name](...args);
  }
  function memo(calculate, deps) {
    const slot = index++;
    if (!hooks[slot] || deps.some((value, i) => !Object.is(value, hooks[slot].deps[i]))) {
      hooks[slot] = { value: calculate(), deps };
    }
    return hooks[slot].value;
  }
  const react = {
    useState(initial) {
      const slot = index++;
      if (!(slot in hooks)) {
        const state = { value: typeof initial === 'function' ? initial() : initial };
        state.set = next => {
          assert.ok(mounted, 'No state updates after unmount');
          const value = typeof next === 'function' ? next(state.value) : next;
          if (!Object.is(value, state.value)) { state.value = value; dirty = true; }
        };
        hooks[slot] = state;
      }
      return [hooks[slot].value, hooks[slot].set];
    },
    useRef(initial) {
      const slot = index++;
      if (!(slot in hooks)) hooks[slot] = { current: initial };
      return hooks[slot];
    },
    useMemo: memo,
    useCallback: (callback, deps) => memo(() => callback, deps),
    useEffect(callback, deps) {
      const slot = index++;
      if (!hooks[slot] || deps.some((value, i) => !Object.is(value, hooks[slot].deps[i]))) {
        const previous = hooks[slot];
        hooks[slot] = { deps, cleanup: undefined };
        effects.push(() => {
          previous?.cleanup?.();
          hooks[slot].cleanup = callback();
        });
      }
    },
  };
  const runtime = { jsx: (type, props) => ({ type, props }), Fragment: 'Fragment' };
  runtime.jsxs = runtime.jsx;
  const native = Object.fromEntries([
    'ActivityIndicator', 'Image', 'KeyboardAvoidingView', 'Modal', 'Pressable', 'ScrollView', 'Text', 'TextInput', 'View',
  ].map(name => [name, name]));
  Object.assign(native, { Platform: { OS: 'ios' }, Alert: { alert: (...args) => call('alert', ...args) } });
  const dependencies = {
    react, 'react/jsx-runtime': runtime, 'react-native': native,
    '@expo/vector-icons': { MaterialCommunityIcons: 'Icon' },
    '@/styles/themes': { colors: {} }, '@/styles/homestyles': {},
    '@/features/meets/pendingCreation': store.module,
    'expo-modules-core': { uuid: { v4: () => call('uuid') } },
    'expo-location': {
      Accuracy: { Balanced: 'balanced' },
      geocodeAsync: (...args) => call('geocode', ...args),
      requestForegroundPermissionsAsync: () => call('locationPermission'),
      getCurrentPositionAsync: (...args) => call('getPosition', ...args),
    },
    'expo-image-picker': {
      MediaTypeOptions: { Images: 'images' },
      requestMediaLibraryPermissionsAsync: () => call('imagePermission'),
      launchImageLibraryAsync: (...args) => call('pickImage', ...args),
    },
    'expo-router': { router: {
      navigate: (...args) => call('navigate', ...args), replace: (...args) => call('replace', ...args),
    } },
    // Initial focus auth is deliberately not run. Only focus() simulates focus/return.
    '@react-navigation/native': { useFocusEffect: callback => { focusCallback = callback; } },
    '@/components/MapDataProvider': { useMapData: () => ({
      myUserId: mapUserId, refreshMeets: (...args) => call('refreshMeets', ...args),
    }) },
    '@/components/UserAccountProvider': { useUserAccount: () => ({
      account: providerAccount, isPremium: true, accessScope: 'production',
      refreshAccount: (...args) => call('refreshAccount', ...args),
    }) },
    '@/database/supabase': { supabase: {
      auth: { getUser: () => call('getUser'), getSession: () => call('getSession') },
      rpc: (...args) => api.rpcBuilder(...args),
      from() { assert.fail('Creation must use the idempotent RPC, not a direct table insert'); },
      storage: { from(bucket) {
        assert.equal(bucket, 'avatars');
        return {
          upload: (...args) => call('upload', ...args),
          getPublicUrl: () => ({ data: { publicUrl: 'https://example.test/cover.jpg' } }),
        };
      } },
    } },
  };
  const exports = {};
  evaluateScreen(exports, name => {
    assert.ok(Object.hasOwn(dependencies, name), `Unexpected require: ${name}`);
    return dependencies[name];
  }, (...args) => call('fetch', ...args));
  function render({ flushEffects = true } = {}) {
    while ((dirty || effects.length) && mounted) {
      if (dirty) { dirty = false; index = 0; tree = exports.default(); }
      if (!flushEffects) break;
      for (const effect of effects.splice(0)) effect();
    }
    return tree;
  }
  async function drain() {
    // Drain promise continuations, including the screen's unreturned focus-auth IIFE.
    await new Promise(resolve => setImmediate(resolve));
    render();
  }
  function one(predicate, label) {
    const found = nodes(tree, predicate);
    assert.equal(found.length, 1, `Expected one ${label}`);
    return found[0];
  }
  function input(placeholder) {
    return one(node => node.type === 'TextInput' && node.props.placeholder === placeholder, placeholder);
  }
  function fill(title = 'Night cruise') {
    input('Cars and Coffee Lafayette').props.onChangeText(title);
    input('Night Shift Garage').props.onChangeText('Garage');
    input('5620 Johnston St, Lafayette, LA').props.onChangeText('123 Main St');
    render();
  }
  render();
  if (recover) await drain();
  return {
    api, calls, events, render, drain, input, fill, store, rpcHeaders,
    get tree() { return tree; },
    get focusCallback() { return focusCallback; },
    count: name => calls[name]?.length ?? 0,
    submit: () => one(node => node.type === 'Pressable' &&
      ['Create Meet', 'Retry creation', 'Open created meet'].includes(node.props.accessibilityLabel), 'submit button'),
    button: label => one(node => node.type === 'Pressable' && text(node) === label, `button ${label}`),
    async focus() {
      focusCleanup?.();
      focusCleanup = focusCallback();
      render();
      await drain();
    },
    blur() { focusCleanup?.(); focusCleanup = undefined; },
    async switchOwner(id, accountId = id, { flushEffects = true } = {}) {
      providerUser = id ? { ...user, id } : null;
      mapUserId = id;
      providerAccount = accountId ? { ...account, userId: accountId } : null;
      dirty = true;
      render({ flushEffects });
      if (flushEffects) await drain();
    },
    unmount() {
      focusCleanup?.();
      for (const hook of hooks) hook?.cleanup?.();
      mounted = false;
    },
  };
}

function assertBusy(f, busy) {
  const button = f.submit();
  assert.equal(button.props.disabled, busy);
  assert.deepEqual(button.props.accessibilityState, { disabled: busy, busy });
  assert.equal(nodes(button, node => node.type === 'ActivityIndicator').length, busy ? 1 : 0);
}

function assertError(f, message) {
  assert.ok(nodes(f.tree, node => node.type === 'Text' && text(node) === message).length,
    `Expected error: ${message}`);
}

test('busy state, spinner and disabled submit are set before the first auth call starts', async () => {
  const f = await fixture();
  f.fill();
  const auth = deferred();
  let busyAtAuthStart = false;
  f.api.getUser = () => {
    f.render();
    assertBusy(f, true);
    busyAtAuthStart = true;
    return auth.promise;
  };
  const pending = f.submit().props.onPress();
  assert.equal(busyAtAuthStart, true);
  assert.deepEqual(f.events, ['getUser']);
  auth.resolve(authResult());
  await pending;
});

test('rapid taps from old and rerendered handlers are ignored at every await boundary and after navigation', async () => {
  const f = await fixture();
  f.fill();
  const holds = Object.fromEntries(['getUser', 'refreshAccount', 'geocode', 'rpc', 'refreshMeets']
    .map(name => [name, deferred()]));
  for (const [name, hold] of Object.entries(holds)) f.api[name] = () => hold.promise;
  const oldHandler = f.submit().props.onPress;
  const pending = oldHandler();
  assert.ok(pending instanceof Promise);
  // No render or promise drain between the first two taps.
  const immediateSecondTap = oldHandler();
  assert.deepEqual(f.events, ['getUser']);
  await immediateSecondTap;
  f.render();
  assertBusy(f, true);
  await f.submit().props.onPress();
  assert.deepEqual(f.events, ['getUser']);
  const stages = [
    ['getUser', authResult(), 'refreshAccount'],
    ['refreshAccount', account, 'geocode'],
    ['geocode', [{ latitude: 30.2, longitude: -92.1 }], 'rpc'],
    ['rpc', rpcResult(), 'refreshMeets'],
  ];
  for (const [stage, result, next] of stages) {
    holds[stage].resolve(result);
    await f.drain();
    assert.equal(f.count(next), 1, `Reached held ${next}`);
    assertBusy(f, true);
    const before = [...f.events];
    await oldHandler();
    await f.submit().props.onPress();
    assert.deepEqual(f.events, before, `No new work while ${next} is held`);
  }
  assert.equal(f.submit().props.accessibilityLabel, 'Open created meet');
  holds.refreshMeets.resolve();
  await pending;
  f.render();
  assertBusy(f, true);
  const before = [...f.events];
  await oldHandler();
  await f.submit().props.onPress();
  assert.deepEqual(f.events, before, 'Successful navigation leaves the ref locked');
  assert.deepEqual(f.events, [
    'getUser', 'refreshAccount', 'geocode', 'uuid', 'getSession', 'rpc', 'refreshMeets', 'getSession', 'navigate',
  ]);
  assert.deepEqual(f.calls.refreshAccount, [[user.id, user.email]]);
  assert.deepEqual(f.rpcHeaders.map(headers => headers.get('Authorization')), [
    `Bearer ${sessionResult().data.session.access_token}`,
  ]);
  assert.deepEqual(f.calls.refreshMeets, [[user.id]]);
  assert.deepEqual(f.calls.navigate, [[{
    pathname: '/map', params: { focusMeetId: created.id, latitude: '30.2', longitude: '-92.1' },
  }]]);
});

const throws = message => () => { throw new Error(message); };
for (const scenario of [
  { name: 'auth throws', stage: 'getUser', fail: throws('Auth offline'), error: 'Auth offline' },
  { name: 'auth returns an error', stage: 'getUser', fail: () => ({ data: { user }, error: { message: 'Auth rejected' } }), error: 'Auth rejected' },
  { name: 'signed out', stage: 'getUser', fail: () => ({ data: { user: null }, error: null }), error: 'You must be signed in to create a meet.' },
  { name: 'auth owner changes', stage: 'getUser', fail: () => ({ data: { user: { ...user, id: 'owner-B' } } }), error: 'Your account changed. Please try again.' },
  { name: 'account refresh throws', stage: 'refreshAccount', fail: throws('Account offline'), error: 'Account offline' },
  { name: 'account refresh returns null', stage: 'refreshAccount', fail: () => null, error: 'Premium access could not be verified. Please try again.' },
  { name: 'account refresh denies Premium', stage: 'refreshAccount', fail: () => ({ isPremium: false }), error: 'Premium access could not be verified. Please try again.' },
  { name: 'geocoder throws', stage: 'geocode', fail: throws('Geocoder offline'), error: 'Geocoder offline' },
  { name: 'geocoder returns no results', stage: 'geocode', fail: () => [], error: 'Could not find that address. Try a more specific address.' },
  { name: 'session rejects', stage: 'getSession', fail: () => Promise.reject(new Error('Session offline')), error: 'Session offline' },
  { name: 'session returns an error', stage: 'getSession', fail: () => ({ ...sessionResult(), error: { message: 'Session rejected' } }), error: 'Session rejected' },
  { name: 'session signed out', stage: 'getSession', fail: () => sessionResult(null), error: 'Your account changed. Please try again.' },
  { name: 'session account switches', stage: 'getSession', fail: () => sessionResult('owner-B'), error: 'Your account changed. Please try again.' },
  { name: 'RPC throws', stage: 'rpc', fail: throws('Lost response'), error: 'Lost response' },
  { name: 'RPC returns an error', stage: 'rpc', fail: () => ({ data: null, error: { message: 'RPC rejected' } }), error: 'RPC rejected' },
  { name: 'RPC returns null', stage: 'rpc', fail: () => ({ data: null, error: null }), error: 'Creation could not be confirmed. Retry to check the same request.' },
  { name: 'RPC returns no id', stage: 'rpc', fail: () => ({ data: { latitude: 30, longitude: -92 } }), error: 'Creation could not be confirmed. Retry to check the same request.' },
  { name: 'RPC returns malformed coordinates', stage: 'rpc', fail: () => ({ data: { ...created, latitude: '30.2' } }), error: 'Creation could not be confirmed. Retry to check the same request.' },
  { name: 'RPC returns nonfinite coordinates', stage: 'rpc', fail: () => ({ data: { ...created, longitude: NaN } }), error: 'Creation could not be confirmed. Retry to check the same request.' },
]) {
  test(`${scenario.name} releases submission, shows an error and permits retry without claiming success`, async () => {
    const f = await fixture();
    f.fill();
    const original = f.api[scenario.stage];
    f.api[scenario.stage] = scenario.fail;
    await f.submit().props.onPress();
    f.render();
    assertBusy(f, false);
    assertError(f, scenario.error);
    const frozen = scenario.stage === 'rpc' || scenario.stage === 'getSession';
    assert.equal(f.submit().props.accessibilityLabel, frozen ? 'Retry creation' : 'Create Meet');
    assert.equal(f.count('rpc'), scenario.stage === 'rpc' ? 1 : 0);
    assert.equal(f.count('refreshMeets'), 0);
    assert.equal(f.count('navigate'), 0);
    assert.equal(f.input('Cars and Coffee Lafayette').props.value, 'Night cruise');
    assert.equal(f.input('Cars and Coffee Lafayette').props.editable, !frozen);
    f.api[scenario.stage] = original;
    await f.submit().props.onPress();
    f.render();
    assert.equal(f.count('navigate'), 1, 'The submission ref was released on failure');
    assertBusy(f, true);
    assertErrorAbsent(f, scenario.error);
  });
}

function assertErrorAbsent(f, message) {
  assert.equal(nodes(f.tree, node => node.type === 'Text' && text(node) === message).length, 0);
}

test('lost response replays the identical request id and payload without another SDK geocode', async () => {
  const f = await fixture();
  const expectedStart = new Date();
  expectedStart.setHours(19, 0, 0, 0);
  f.fill();
  f.input('Bring the daily, the project, or whatever is running.').props.onChangeText('  Bring a friend  ');
  f.input('Optional').props.onChangeText('12');
  f.render();
  f.api.rpc = () => Promise.reject(new Error('Response lost after commit'));
  await f.submit().props.onPress();
  f.render();
  assertBusy(f, false);
  const [name, payload] = f.calls.rpc[0];
  const snapshot = structuredClone(payload);
  assert.equal(name, 'create_meet');
  assert.deepEqual(payload, {
    p_title: 'Night cruise', p_description: 'Bring a friend', p_cover_image_url: null,
    p_location_name: 'Garage', p_address: '123 Main St', p_latitude: 30.2, p_longitude: -92.1,
    p_start_time: expectedStart.toISOString(),
    p_end_time: null, p_is_public: true, p_max_attendees: 12,
    p_request_id: '00000000-0000-4000-8000-000000000001',
  });
  assert.deepEqual(f.calls.geocode, [['123 Main St Garage']]);
  assert.doesNotMatch(text(f.tree), /Pin ready from/);
  f.api.geocode = async () => [{ latitude: 88, longitude: 99 }];
  f.api.rpc = async () => rpcResult();
  await f.submit().props.onPress();
  f.render();
  assert.equal(f.count('rpc'), 2);
  assert.equal(f.calls.rpc[1][1], payload, 'Replay uses the cached payload object');
  assert.deepEqual(f.calls.rpc[1], ['create_meet', snapshot]);
  assert.equal(f.count('uuid'), 1);
  assert.equal(f.count('geocode'), 1);
  assert.equal(f.count('refreshAccount'), 2);
  assert.equal(f.count('navigate'), 1);
});

for (const stage of ['refreshMeets', 'navigate']) {
  test(`confirmed create followed by ${stage} failure retries completion, not the RPC`, async () => {
    const f = await fixture();
    f.fill();
    f.api[stage] = throws(`${stage} failed`);
    await f.submit().props.onPress();
    f.render();
    assertBusy(f, false);
    assert.equal(f.submit().props.accessibilityLabel, 'Open created meet');
    assert.equal(text(f.submit()), 'Open created meet');
    assertError(f, 'Your meet was created. Tap Open created meet to finish opening it.');
    assert.equal(f.input('Cars and Coffee Lafayette').props.editable, false);
    assert.equal(f.button('Use current location').props.disabled, true);
    assert.equal(f.button('Choose image').props.disabled, true);
    const preflight = ['refreshAccount', 'geocode', 'uuid', 'rpc'].map(name => f.count(name));
    const hold = deferred();
    f.api.refreshMeets = () => hold.promise;
    f.api.navigate = () => {};
    const retryHandler = f.submit().props.onPress;
    const pending = retryHandler();
    await f.drain();
    assert.equal(f.count('refreshMeets'), 2, 'Completion retry reached held map refresh');
    f.render();
    assertBusy(f, true);
    await retryHandler();
    await f.submit().props.onPress();
    hold.resolve();
    await pending;
    f.render();
    assert.deepEqual(['refreshAccount', 'geocode', 'uuid', 'rpc'].map(name => f.count(name)), preflight);
    assert.equal(f.count('rpc'), 1);
    assert.equal(f.count('refreshMeets'), 2);
    assert.equal(f.count('navigate'), stage === 'navigate' ? 2 : 1);
    assertBusy(f, true);
  });
}

test('successful navigation preserves the draft and lock until real focus return resets it and permits a new request', async () => {
  const f = await fixture();
  const initialFocus = f.focusCallback;
  // Run and drain initial focus auth separately from submission preflight.
  await f.focus();
  assert.deepEqual(f.events, ['getUser']);
  f.fill();
  await f.submit().props.onPress();
  f.render();
  assert.equal(f.focusCallback, initialFocus, 'useCallback([]) preserves the first-render focus closure');
  assertBusy(f, true);
  assert.equal(f.input('Cars and Coffee Lafayette').props.value, 'Night cruise');
  const firstRequest = f.calls.rpc[0][1].p_request_id;
  f.blur();
  assertBusy(f, true);
  await f.focus();
  assert.equal(f.input('Cars and Coffee Lafayette').props.value, '');
  assert.equal(f.input('Night Shift Garage').props.value, '');
  assert.equal(f.input('5620 Johnston St, Lafayette, LA').props.value, '');
  assert.equal(f.submit().props.accessibilityLabel, 'Create Meet');
  assert.deepEqual(f.submit().props.accessibilityState, { disabled: true, busy: false });
  assert.equal(nodes(f.submit(), node => node.type === 'ActivityIndicator').length, 0);
  assert.equal(f.input('Cars and Coffee Lafayette').props.editable, true);
  f.fill('Night cruise');
  assertBusy(f, false);
  await f.submit().props.onPress();
  f.render();
  assert.equal(f.count('rpc'), 2);
  assert.equal(f.count('geocode'), 2);
  assert.notEqual(f.calls.rpc[1][1].p_request_id, firstRequest);
  assert.equal(f.calls.rpc[1][1].p_title, 'Night cruise');
  assert.equal(f.count('navigate'), 2);
});

test('an unconfirmed draft rejects old and current edit handlers and replays the frozen payload', async () => {
  const f = await fixture();
  f.fill();
  const oldEdit = f.input('Cars and Coffee Lafayette').props.onChangeText;
  f.api.rpc = throws('Lost response');
  await f.submit().props.onPress();
  f.render();
  assert.equal(f.submit().props.accessibilityLabel, 'Retry creation');
  assert.equal(f.input('Cars and Coffee Lafayette').props.editable, false);
  assert.equal(f.button('Use current location').props.disabled, true);
  assert.equal(f.button('Choose image').props.disabled, true);
  oldEdit('Old handler edit');
  f.fill('Changed draft');
  assert.equal(f.input('Cars and Coffee Lafayette').props.value, 'Night cruise');
  f.api.rpc = async () => rpcResult();
  await f.submit().props.onPress();
  assert.equal(f.count('geocode'), 1);
  assert.equal(f.count('uuid'), 1);
  assert.deepEqual(f.calls.rpc[0], f.calls.rpc[1]);
  assert.equal(f.calls.rpc[1][1].p_title, 'Night cruise');
});

for (const [value, error] of [
  ['0', 'Max attendees must be a positive whole number.'],
  ['1.5', 'Max attendees must be a positive whole number.'],
  ['not a number', 'Max attendees must be a positive whole number.'],
]) {
  test(`validation failure for max attendees ${value} releases the ref before geocode/insert`, async () => {
    const f = await fixture();
    f.fill();
    f.input('Optional').props.onChangeText(value);
    f.render();
    await f.submit().props.onPress();
    f.render();
    assertBusy(f, false);
    assertError(f, error);
    assert.equal(f.count('geocode'), 0);
    assert.equal(f.count('rpc'), 0);
    f.input('Optional').props.onChangeText('10');
    f.render();
    await f.submit().props.onPress();
    assert.equal(f.count('rpc'), 1);
  });
}

test('required-field validation releases the ref when the disabled button handler is invoked directly', async () => {
  const f = await fixture();
  // Calling the actual handler bypasses only the native disabled-button behavior.
  await f.submit().props.onPress();
  f.render();
  assertError(f, 'Title and location name are required.');
  assert.equal(f.submit().props.accessibilityState.busy, false);
  assert.equal(f.count('rpc'), 0);
  f.fill();
  await f.submit().props.onPress();
  assert.equal(f.count('rpc'), 1);
});

test('account switching while geocoding is held is rejected by the session check before insert', async () => {
  const f = await fixture();
  f.fill();
  const geocode = deferred();
  f.api.geocode = () => geocode.promise;
  const pending = f.submit().props.onPress();
  await f.drain();
  assert.equal(f.count('geocode'), 1);
  assert.equal(f.count('getSession'), 0);
  f.api.getSession = async () => sessionResult('owner-B');
  geocode.resolve([{ latitude: 30.2, longitude: -92.1 }]);
  await pending;
  f.render();
  assertBusy(f, false);
  assertError(f, 'Your account changed. Please try again.');
  assert.equal(f.count('getSession'), 1);
  assert.equal(f.count('rpc'), 0);
  assert.equal(f.count('refreshMeets'), 0);
  assert.equal(f.count('navigate'), 0);
});

for (const mode of ['locating', 'coverUploading']) {
  test(`${mode} disables submission and its rerendered handler ignores calls before auth`, async () => {
    const f = await fixture();
    f.fill();
    const hold = deferred();
    f.api[mode === 'locating' ? 'locationPermission' : 'upload'] = () => hold.promise;
    const pending = f.button(mode === 'locating' ? 'Use current location' : 'Choose image').props.onPress();
    await f.drain();
    assert.equal(f.count(mode === 'locating' ? 'locationPermission' : 'upload'), 1);
    assert.equal(f.submit().props.disabled, true);
    assert.equal(f.submit().props.accessibilityState.busy, false);
    await f.submit().props.onPress();
    assert.equal(f.count('getUser'), 0);
    assert.equal(f.count('rpc'), 0);
    hold.resolve(mode === 'locating' ? { status: 'granted' } : { error: null });
    await pending;
    f.render();
    assertBusy(f, false);
    await f.submit().props.onPress();
    assert.equal(f.count('rpc'), 1);
    assert.equal(f.count('geocode'), mode === 'locating' ? 0 : 1);
    assert.equal(f.calls.rpc[0][1].p_cover_image_url, mode === 'coverUploading' ? 'https://example.test/cover.jpg' : null);
  });
}

test('initial recovery disables creation and editing until the owner cache has loaded', async () => {
  const store = pendingStore();
  const read = deferred();
  store.api.getItem = () => read.promise;
  const f = await fixture({ store, recover: false });
  const oldHandler = f.submit().props.onPress;
  assert.equal(f.submit().props.disabled, true);
  assert.equal(f.input('Cars and Coffee Lafayette').props.editable, false);
  assert.ok(nodes(f.tree, node => node.type === 'ActivityIndicator').length);
  f.fill();
  await oldHandler();
  assert.equal(f.count('getUser'), 0);
  read.resolve(null);
  await f.drain();
  assert.equal(f.input('Cars and Coffee Lafayette').props.value, '');
  f.fill();
  await f.submit().props.onPress();
  assert.equal(f.count('rpc'), 1);
});

test('recovery read errors fail closed and can be retried without losing a saved attempt', async () => {
  const store = pendingStore();
  const read = store.api.getItem;
  store.api.getItem = throws('Storage unavailable');
  const f = await fixture({ store });
  assert.equal(f.submit().props.disabled, true);
  await f.submit().props.onPress();
  assert.equal(f.count('getUser'), 0);
  assertError(f, 'Storage unavailable');
  store.api.getItem = read;
  f.button('Retry recovery').props.onPress();
  f.render();
  await f.drain();
  f.fill();
  await f.submit().props.onPress();
  assert.equal(f.count('rpc'), 1);
});

test('pending request is persisted before dispatch and remains locked at storage and session awaits', async () => {
  const f = await fixture();
  f.fill();
  const oldHandler = f.submit().props.onPress;
  const preflightSession = deferred();
  const persist = deferred();
  const persistCreated = deferred();
  const completionSession = deferred();
  f.api.getSession = () => f.count('getSession') === 1 ? preflightSession.promise : completionSession.promise;
  const setItem = f.store.api.setItem;
  let writes = 0;
  f.store.api.setItem = async (...args) => {
    await (++writes === 1 ? persist.promise : persistCreated.promise);
    await setItem(...args);
  };
  const rpc = f.api.rpc;
  f.api.rpc = async (_name, payload) => {
    const saved = JSON.parse([...f.store.values.values()][0]);
    assert.equal(saved.ownerId, user.id);
    assert.equal(saved.status, 'pending');
    assert.deepEqual(saved.payload, payload);
    return rpc();
  };
  const pending = oldHandler();
  await f.drain();
  for (const [hold, result, check] of [
    [persist, undefined, () => assert.equal(f.count('getSession'), 0)],
    [preflightSession, sessionResult(), () => assert.equal(f.count('rpc'), 0)],
    [persistCreated, undefined, () => assert.equal(f.count('refreshMeets'), 0)],
    [completionSession, sessionResult(), () => assert.equal(f.count('navigate'), 0)],
  ]) {
    check();
    assertBusy(f, true);
    const before = [...f.events];
    await oldHandler();
    await f.submit().props.onPress();
    assert.deepEqual(f.events, before);
    hold.resolve(result);
    await f.drain();
  }
  await pending;
  assert.equal(f.count('rpc'), 1);
  assert.equal(f.count('navigate'), 1);
  assertBusy(f, true);
});

test('a failed persistence write sends no RPC and retries the same frozen request', async () => {
  const f = await fixture();
  f.fill();
  const write = f.store.api.setItem;
  f.store.api.setItem = throws('Disk full');
  await f.submit().props.onPress();
  f.render();
  assert.equal(f.count('rpc'), 0);
  assertBusy(f, false);
  assert.equal(f.submit().props.accessibilityLabel, 'Retry creation');
  assert.equal(f.input('Cars and Coffee Lafayette').props.editable, false);
  assertError(f, 'Disk full');
  f.store.api.setItem = write;
  await f.submit().props.onPress();
  assert.equal(f.count('rpc'), 1);
  assert.equal(f.count('uuid'), 1);
  assert.equal(f.count('geocode'), 1);
});

for (const code of ['23514', 'P0001', '42501', 'PGRST202', 'PGRST203']) {
  test(`definite ${code} failure permits correction and a new request`, async () => {
    const f = await fixture();
    f.fill();
    f.api.rpc = async () => ({ data: null, error: { code, message: 'Correct the draft' } });
    await f.submit().props.onPress();
    f.render();
    assertBusy(f, false);
    assert.equal(f.submit().props.accessibilityLabel, 'Create Meet');
    assert.equal(f.input('Cars and Coffee Lafayette').props.editable, true);
    assert.equal(f.store.values.size, 0);
    f.fill('Corrected draft');
    f.api.rpc = async () => rpcResult();
    await f.submit().props.onPress();
    assert.notEqual(f.calls.rpc[0][1].p_request_id, f.calls.rpc[1][1].p_request_id);
    assert.equal(f.calls.rpc[1][1].p_title, 'Corrected draft');
  });
}

for (const code of ['FETCH', 'NETWORK_ERROR', '08006', '40003', 'PGRST000', 'PGRST999', undefined]) {
  test(`unknown-outcome error ${code} retains the pending key across remount`, async () => {
    const f = await fixture();
    f.fill();
    f.api.rpc = async () => ({ data: null, error: { code, message: 'Response unknown' } });
    await f.submit().props.onPress();
    f.render();
    const payload = structuredClone(f.calls.rpc[0][1]);
    assert.equal(f.submit().props.accessibilityLabel, 'Retry creation');
    f.unmount();
    const next = await fixture({ store: f.store });
    assert.equal(next.input('Cars and Coffee Lafayette').props.value, 'Night cruise');
    assert.equal(next.input('Cars and Coffee Lafayette').props.editable, false);
    assert.equal(next.submit().props.accessibilityLabel, 'Retry creation');
    assertBusy(next, false);
    await next.submit().props.onPress();
    assert.deepEqual(next.calls.rpc[0][1], payload);
    assert.equal(next.count('uuid'), 0);
    assert.equal(next.count('geocode'), 0);
    assert.equal(next.count('navigate'), 1);
  });
}

test('a definite rejection on replay cannot erase an earlier unknown commit', async () => {
  const f = await fixture();
  f.fill();
  f.api.rpc = throws('Lost commit response');
  await f.submit().props.onPress();
  f.render();
  f.api.rpc = async () => ({ data: null, error: { code: 'P0001', message: 'Access expired' } });
  await f.submit().props.onPress();
  f.render();
  assert.equal(f.submit().props.accessibilityLabel, 'Retry creation');
  assert.equal(f.input('Cars and Coffee Lafayette').props.editable, false);
  assert.equal(f.store.values.size, 1);
  f.fill('Unsafe new draft');
  f.api.rpc = async () => rpcResult();
  await f.submit().props.onPress();
  assert.deepEqual(f.calls.rpc[0], f.calls.rpc[1]);
  assert.deepEqual(f.calls.rpc[0], f.calls.rpc[2]);
  assert.equal(f.count('uuid'), 1);
});

test('a thrown SQLSTATE failure also settles a first transaction and allows correction', async () => {
  const f = await fixture();
  f.fill();
  f.api.rpc = () => { throw { code: '23514', message: 'Invalid draft' }; };
  await f.submit().props.onPress();
  f.render();
  assert.equal(f.submit().props.accessibilityLabel, 'Create Meet');
  assert.equal(f.input('Cars and Coffee Lafayette').props.editable, true);
  assert.equal(f.store.values.size, 0);
  f.fill('Fixed draft');
  f.api.rpc = async () => rpcResult();
  await f.submit().props.onPress();
  assert.equal(f.calls.rpc[1][1].p_title, 'Fixed draft');
  assert.notEqual(f.calls.rpc[1][1].p_request_id, f.calls.rpc[0][1].p_request_id);
});

test('auth is rechecked after persistence before dispatch even if providers have not caught up', async () => {
  const f = await fixture();
  f.fill();
  const hold = deferred();
  const write = f.store.api.setItem;
  f.store.api.setItem = async (...args) => { await hold.promise; return write(...args); };
  const pending = f.submit().props.onPress();
  await f.drain();
  assert.equal(f.count('getSession'), 0);
  f.api.getSession = async () => sessionResult('owner-B');
  hold.resolve();
  await pending;
  f.render();
  assert.equal(f.count('rpc'), 0);
  assert.equal(f.count('navigate'), 0);
  assert.equal(f.submit().props.accessibilityLabel, 'Retry creation');
  assert.equal(JSON.parse([...f.store.values.values()][0]).ownerId, user.id);
});

test('missing checked-session access token rejects before constructing or dispatching the RPC', async () => {
  const f = await fixture();
  f.fill();
  f.api.getSession = async () => ({ data: { session: { user: { id: user.id } } }, error: null });
  await f.submit().props.onPress();
  f.render();
  assertBusy(f, false);
  assertError(f, 'Your account changed. Please try again.');
  assert.equal(f.count('getSession'), 1);
  assert.equal(f.rpcHeaders.length, 0);
  assert.equal(f.count('rpc'), 0);
  assert.equal(f.count('refreshMeets'), 0);
  assert.equal(f.count('navigate'), 0);
  assert.equal(f.submit().props.accessibilityLabel, 'Retry creation');
  assert.equal(f.input('Cars and Coffee Lafayette').props.editable, false);
  const saved = JSON.parse([...f.store.values.values()][0]);
  assert.equal(saved.ownerId, user.id);
  assert.equal(saved.status, 'pending');
});

test('installed Supabase SDK preserves checked A bearer when its async dispatch token resolves to B', async () => {
  const sdkToken = deferred();
  const requests = [];
  const rpcArgs = [];
  let tokenReads = 0;
  const aToken = sessionResult().data.session.access_token;
  const bToken = sessionResult('owner-B').data.session.access_token;
  const client = createClient('https://supabase.example.test', 'fake-public-anon-key', {
    accessToken: async () => {
      tokenReads++;
      await sdkToken.promise;
      return bToken;
    },
    global: {
      fetch: async (url, init) => {
        requests.push({ url: String(url), headers: new Headers(init.headers), method: init.method, body: JSON.parse(init.body) });
        return new Response(JSON.stringify(created), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    },
  });
  const f = await fixture();
  f.fill('A owner draft');
  f.api.rpcBuilder = (...args) => {
    rpcArgs.push(args);
    return client.rpc(...args);
  };
  const pending = f.submit().props.onPress();
  await f.drain();
  assertBusy(f, true);
  assert.equal(f.count('getSession'), 1, 'The screen has checked A before SDK token resolution');
  assert.equal(tokenReads, 1, 'The installed SDK is resolving its own dispatch token');
  assert.equal(requests.length, 0, 'HTTP dispatch waits for the SDK token provider');
  const saved = JSON.parse([...f.store.values.values()][0]);
  assert.equal(saved.ownerId, user.id);
  assert.equal(saved.status, 'pending');
  assert.equal(saved.payload.p_title, 'A owner draft');
  sdkToken.resolve();
  await pending;
  f.render();
  assert.equal(requests.length, 1, 'Only the custom fetch runs; no network fetch is used');
  const [request] = requests;
  assert.equal(request.url, 'https://supabase.example.test/rest/v1/rpc/create_meet');
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.get('Authorization'), `Bearer ${aToken}`);
  assert.notEqual(request.headers.get('Authorization'), `Bearer ${bToken}`);
  assert.equal(request.headers.get('apikey'), 'fake-public-anon-key');
  assert.deepEqual(rpcArgs, [['create_meet', saved.payload]]);
  assert.deepEqual(request.body, saved.payload);
  assert.equal(f.count('getSession'), 2);
  assert.deepEqual(f.calls.refreshMeets, [[user.id]]);
  assert.equal(f.count('navigate'), 1);
  assertBusy(f, true);
});

test('a failed created-cache write keeps the committed result in memory and never retries the RPC', async () => {
  const f = await fixture();
  f.fill();
  const write = f.store.api.setItem;
  f.store.api.setItem = async (key, raw) => {
    if (JSON.parse(raw).status === 'created') throw new Error('Created cache unavailable');
    return write(key, raw);
  };
  await f.submit().props.onPress();
  f.render();
  assert.equal(f.submit().props.accessibilityLabel, 'Open created meet');
  assert.equal(f.count('refreshMeets'), 0);
  assertError(f, 'Your meet was created. Tap Open created meet to finish opening it.');
  f.store.api.setItem = write;
  await f.submit().props.onPress();
  assert.equal(f.count('rpc'), 1);
  assert.equal(f.count('geocode'), 1);
  assert.equal(f.count('refreshAccount'), 1);
  assert.equal(f.count('navigate'), 1);
});

test('confirmed cached result survives remount and opens without another RPC or draft preflight', async () => {
  const f = await fixture();
  f.fill();
  f.api.refreshMeets = throws('Map offline');
  await f.submit().props.onPress();
  assert.equal(JSON.parse([...f.store.values.values()][0]).status, 'created');
  f.unmount();
  const next = await fixture({ store: f.store });
  assert.equal(next.submit().props.accessibilityLabel, 'Open created meet');
  await next.submit().props.onPress();
  for (const stage of ['refreshAccount', 'geocode', 'uuid', 'rpc']) assert.equal(next.count(stage), 0);
  assert.equal(next.count('navigate'), 1);
});

test('failed cache clearing after a definite DB failure keeps the same pending attempt', async () => {
  const f = await fixture();
  f.fill();
  f.api.rpc = async () => ({ data: null, error: { code: '23514', message: 'Invalid draft' } });
  f.store.api.removeItem = throws('Clear failed');
  await f.submit().props.onPress();
  f.render();
  assert.equal(f.submit().props.accessibilityLabel, 'Retry creation');
  assert.equal(f.input('Cars and Coffee Lafayette').props.editable, false);
  assert.equal(f.store.values.size, 1);
  assertError(f, 'Clear failed');
  f.api.rpc = async () => rpcResult();
  await f.submit().props.onPress();
  assert.deepEqual(f.calls.rpc[0], f.calls.rpc[1]);
});

test('failed clear on confirmed navigation recovers the created result instead of permitting a new key', async () => {
  const f = await fixture();
  await f.focus();
  f.fill();
  f.store.api.removeItem = throws('Clear failed');
  await f.submit().props.onPress();
  f.blur();
  await f.focus();
  assert.equal(f.submit().props.accessibilityLabel, 'Open created meet');
  assertBusy(f, false);
  await f.submit().props.onPress();
  assert.equal(f.count('rpc'), 1);
  assert.equal(f.count('uuid'), 1);
  assert.equal(f.count('navigate'), 2);
});

test('A created result cannot fall through into B creation, and A recovers its own result on return', async () => {
  const f = await fixture();
  f.fill();
  f.api.refreshMeets = throws('Map offline');
  await f.submit().props.onPress();
  f.render();
  const oldOpen = f.submit().props.onPress;
  assert.equal(f.submit().props.accessibilityLabel, 'Open created meet');
  await f.switchOwner('owner-B', user.id);
  await oldOpen();
  assert.equal(f.count('rpc'), 1);
  assert.equal(f.count('navigate'), 0);
  await f.switchOwner('owner-B');
  assert.equal(f.input('Cars and Coffee Lafayette').props.value, '');
  assert.equal(f.submit().props.accessibilityLabel, 'Create Meet');
  await oldOpen();
  assert.equal(f.count('rpc'), 1);
  assert.equal(f.count('navigate'), 0);
  await f.switchOwner(user.id);
  assert.equal(f.submit().props.accessibilityLabel, 'Open created meet');
  f.api.refreshMeets = async () => {};
  await f.submit().props.onPress();
  assert.equal(f.count('rpc'), 1);
  assert.equal(f.count('navigate'), 1);
});

test('A to B to signed-out to A retains isolated pending requests for both owners', async () => {
  const f = await fixture();
  f.fill('A draft');
  f.api.rpc = throws('Response lost');
  await f.submit().props.onPress();
  const aPayload = structuredClone(f.calls.rpc[0][1]);
  await f.switchOwner('owner-B');
  f.fill('B draft');
  await f.submit().props.onPress();
  const bPayload = structuredClone(f.calls.rpc[1][1]);
  assert.equal(f.store.values.size, 2);
  await f.switchOwner(null);
  assert.equal(f.store.values.size, 2);
  await f.switchOwner(user.id);
  assert.equal(f.input('Cars and Coffee Lafayette').props.value, 'A draft');
  f.api.rpc = async () => rpcResult();
  await f.submit().props.onPress();
  assert.deepEqual(f.calls.rpc[2][1], aPayload);
  await f.switchOwner('owner-B');
  assert.equal(f.input('Cars and Coffee Lafayette').props.value, 'B draft');
  await f.submit().props.onPress();
  assert.deepEqual(f.calls.rpc[3][1], bPayload);
  assert.deepEqual(f.calls.refreshMeets, [[user.id], ['owner-B']]);
});

test('a handler captured between an identity render and recovery cannot create the previous owner draft', async () => {
  const f = await fixture();
  f.fill('A draft');
  f.api.refreshMeets = throws('Map offline');
  await f.submit().props.onPress();
  f.render();
  await f.switchOwner('owner-B', 'owner-B', { flushEffects: false });
  const transientOpen = f.submit().props.onPress;
  assert.equal(f.submit().props.accessibilityLabel, 'Open created meet');
  assert.equal(f.submit().props.disabled, true);
  f.render();
  await f.drain();
  assert.equal(f.submit().props.accessibilityLabel, 'Create Meet');
  await transientOpen();
  assert.equal(f.count('rpc'), 1);
  assert.equal(f.count('navigate'), 0);
  assert.equal(f.input('Cars and Coffee Lafayette').props.value, '');
});

for (const stage of ['getUser', 'refreshAccount', 'geocode', 'rpc', 'refreshMeets']) {
  for (const change of ['unmount', 'switchOwner']) {
    test(`${change} during ${stage} prevents late state, navigation, and pending-store overwrites`, async () => {
      const f = await fixture();
      f.fill('Old A draft');
      const hold = deferred();
      f.api[stage] = () => hold.promise;
      const oldHandler = f.submit().props.onPress;
      const pending = oldHandler();
      await f.drain();
      assert.equal(f.count(stage), 1);
      let next;
      if (change === 'unmount') {
        f.unmount();
        next = await fixture({ store: f.store });
      } else {
        await f.switchOwner('owner-B');
        next = f;
      }
      // Leave the new owner/instance in an active submission while the old one settles.
      const nextAuth = deferred();
      next.api.getUser = () => nextAuth.promise;
      next.fill('Current draft');
      const current = next.submit().props.onPress();
      next.render();
      assertBusy(next, true);
      const snapshot = [...next.store.values];
      hold.resolve({
        getUser: authResult(), refreshAccount: account,
        geocode: [{ latitude: 30.2, longitude: -92.1 }], rpc: rpcResult(), refreshMeets: undefined,
      }[stage]);
      await pending;
      await next.drain();
      assertBusy(next, true);
      assert.deepEqual([...next.store.values], snapshot);
      assert.equal(f.count('navigate'), 0);
      await oldHandler();
      nextAuth.resolve({ data: { user: { ...user, id: change === 'unmount' ? user.id : 'owner-B' } }, error: null });
      if (change === 'switchOwner') {
        next.api[stage] = async () => ({
          getUser: authResult(), refreshAccount: { ...account, userId: 'owner-B' },
          geocode: [{ latitude: 30.2, longitude: -92.1 }], rpc: rpcResult(), refreshMeets: undefined,
        }[stage]);
      }
      await current;
      next.render();
      assert.equal(next.count('navigate'), 1);
      assertBusy(next, true);
    });
  }
}

for (const boundary of ['pending write', 'created write', 'preflight session', 'completion session']) {
  test(`remount during ${boundary} recovers the same request and ignores the old worker`, async () => {
    const f = await fixture();
    f.fill();
    const hold = deferred();
    const write = f.store.api.setItem;
    f.store.api.setItem = async (key, raw) => {
      const status = JSON.parse(raw).status;
      if (`${status} write` === boundary) await hold.promise;
      return write(key, raw);
    };
    f.api.getSession = async () => {
      const stage = f.count('getSession') === 1 ? 'preflight session' : 'completion session';
      if (stage === boundary) await hold.promise;
      return sessionResult();
    };
    const pending = f.submit().props.onPress();
    await f.drain();
    f.unmount();
    const next = await fixture({ store: f.store, recover: false });
    assert.equal(next.submit().props.disabled, true);
    await next.submit().props.onPress();
    assert.equal(next.count('getUser'), 0);
    hold.resolve();
    await pending;
    await next.drain();
    assert.equal(f.count('navigate'), 0);
    assert.equal(next.input('Cars and Coffee Lafayette').props.value, 'Night cruise');
    const committed = boundary === 'created write' || boundary === 'completion session';
    assert.equal(next.submit().props.accessibilityLabel, committed ? 'Open created meet' : 'Retry creation');
    const raw = JSON.parse([...f.store.values.values()][0]);
    await next.submit().props.onPress();
    assert.equal(next.count('navigate'), 1);
    assert.equal(next.count('uuid'), 0);
    assert.equal(next.count('geocode'), 0);
    assert.equal(next.count('rpc'), committed ? 0 : 1);
    if (!committed) assert.deepEqual(next.calls.rpc[0][1], raw.payload);
  });
}

test('malformed owner cache cannot be discarded through editing or direct submission', async () => {
  const store = pendingStore();
  const key = `carmeet:pending-creation:v1:${user.id}`;
  store.values.set(key, '{broken');
  const f = await fixture({ store });
  assert.equal(f.submit().props.disabled, true);
  assert.equal(f.input('Cars and Coffee Lafayette').props.editable, false);
  f.fill('New draft');
  await f.submit().props.onPress();
  assert.equal(f.count('getUser'), 0);
  assert.equal(f.count('rpc'), 0);
  assert.equal(store.values.get(key), '{broken');
  await f.switchOwner('owner-B');
  f.fill('B draft');
  await f.submit().props.onPress();
  assert.equal(f.count('rpc'), 1);
  assert.equal(store.values.get(key), '{broken');
});

test('confirmed navigation blur permits an intentional identical new meet after remount', async () => {
  const f = await fixture();
  await f.focus();
  f.fill();
  f.api.navigate = () => f.blur();
  await f.submit().props.onPress();
  const first = f.calls.rpc[0][1];
  f.unmount();
  const next = await fixture({ store: f.store });
  assert.equal(next.store.values.size, 0);
  assert.equal(next.submit().props.accessibilityLabel, 'Create Meet');
  next.fill();
  await next.submit().props.onPress();
  const second = next.calls.rpc[0][1];
  assert.notEqual(first.p_request_id, second.p_request_id);
  assert.deepEqual({ ...first, p_request_id: null }, { ...second, p_request_id: null });
  assert.equal(next.count('navigate'), 1);
});
