import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

async function compile(path) {
  const { outputText } = ts.transpileModule(await readFile(new URL(path, import.meta.url), 'utf8'), {
    fileName: path, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  return dependencies => {
    const exports = {};
    new Function('exports', 'require', 'fetch', outputText)(exports, name => {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected import ${name}`);
      return dependencies[name];
    }, dependencies.fetch);
    return exports;
  };
}
const managerModule = await compile('../../components/CarManager.tsx');
const screenModule = await compile('../../app/edit-profile.tsx');
const { colors } = (await compile('../../styles/themes.tsx'))({});
const styles = (await compile('../../styles/profilestyles.tsx'))({
  'react-native': { StyleSheet: { create: value => value, hairlineWidth: 1 } }, './themes': { colors },
}).default;
const car = (id = 'car-1', extra = {}) => ({ id, user_id: 'A', year: 2020, make: 'Honda', model: 'Civic', trim: null, color: null,
  description: null, photo_url: null, is_primary: false, is_sandbox: false, ...extra });
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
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
const flatten = value => Object.assign({}, ...[value].flat(Infinity).filter(Boolean));

function fixture(options = {}) {
  const hooks = [], effects = [], calls = [], uploads = [], alerts = [], listeners = new Set(), routes = [];
  let cursor = 0, dirty = true, tree, mounted = true, focused = options.focused ?? true, rows = options.rows ?? [], authId = 'A', getSession = null;
  let props = { userId: 'A', isPremium: false, accessScope: 'none', onUpgrade: () => routes.push('subscription'), ...options.props };
  let params = { section: options.section };
  const map = { myUserId: 'A', profilesById: { A: { id: 'A', username: 'driver', display_name: 'Driver' } }, loading: false,
    refresh: async () => { throw new Error('Profile hydration must not refresh the whole map'); } };
  let account = { account: { userId: 'A', membership: { plan: 'free', status: 'inactive' } }, isPremium: false, accessScope: 'none' };
  function memo(calculate, deps) {
    const slot = cursor++;
    if (!hooks[slot] || deps.some((item, i) => !Object.is(item, hooks[slot].deps[i]))) hooks[slot] = { value: calculate(), deps };
    return hooks[slot].value;
  }
  const react = {
    useState(initial) {
      const slot = cursor++;
      if (!(slot in hooks)) hooks[slot] = typeof initial === 'function' ? initial() : initial;
      return [hooks[slot], next => {
        if (!mounted) return;
        const value = typeof next === 'function' ? next(hooks[slot]) : next;
        if (!Object.is(value, hooks[slot])) { hooks[slot] = value; dirty = true; }
      }];
    },
    useRef(initial) {
      const slot = cursor++;
      if (!(slot in hooks)) hooks[slot] = { current: initial };
      return hooks[slot];
    },
    useMemo: memo, useCallback: (fn, deps) => memo(() => fn, deps),
    useEffect(callback, deps) {
      const slot = cursor++;
      const previous = hooks[slot];
      if (!previous || deps.some((item, i) => !Object.is(item, previous.deps[i]))) {
        hooks[slot] = { deps, cleanup: previous?.cleanup };
        effects.push(() => { hooks[slot].cleanup?.(); hooks[slot].cleanup = callback(); });
      }
    },
  };
  const runtime = { jsx: (type, props) => ({ type, props }), Fragment: 'Fragment' };
  runtime.jsxs = runtime.jsx;
  const native = Object.fromEntries(['ActivityIndicator', 'Image', 'KeyboardAvoidingView', 'Pressable', 'ScrollView', 'Text', 'TextInput', 'View'].map(name => [name, name]));
  Object.assign(native, { Alert: { alert: (...args) => alerts.push(args) }, Platform: { OS: 'ios' }, Linking: {}, Share: {} });
  const session = () => ({ data: { session: authId ? { user: { id: authId }, access_token: `token-${authId}` } : null }, error: null });
  function from(table) {
    const request = { table, operation: 'select', filters: [], headers: {}, payload: null, single: false };
    const query = {
      select(value) { request.columns = value; return query; },
      insert(payload) { request.operation = 'insert'; request.payload = payload; return query; },
      update(payload) { request.operation = 'update'; request.payload = payload; return query; },
      delete() { request.operation = 'delete'; return query; },
      eq(key, value) { request.filters.push([key, value]); return query; },
      in(key, values) { request.filters.push([key, values]); return query; },
      order() { return query; },
      setHeader(key, value) { request.headers[key] = value; return query; },
      single() { request.single = true; return query; },
      maybeSingle() { request.single = true; return query; },
      then(resolve, reject) {
        calls.push(request);
        return Promise.resolve().then(async () => {
          if (table === 'profile_customizations') return { data: null, error: null };
          const custom = await options.query?.(request);
          if (custom) return custom;
          let matches = rows.filter(row => request.filters.every(([key, value]) => Array.isArray(value) ? value.includes(row[key]) : row[key] === value));
          if (request.operation === 'insert') {
            matches = [car(`new-${calls.length}`, { ...request.payload, is_sandbox: props.accessScope === 'sandbox' })];
            rows = [...rows, ...matches];
          } else if (request.operation === 'update') {
            matches = matches.map(row => ({ ...row, ...request.payload }));
            rows = rows.map(row => matches.find(next => next.id === row.id) ?? row);
          } else if (request.operation === 'delete') rows = rows.filter(row => !matches.includes(row));
          return { data: request.single ? matches[0] ?? null : matches, error: null };
        }).then(resolve, reject);
      },
    };
    return query;
  }
  const supabase = {
    auth: {
      getSession: () => getSession ? getSession() : Promise.resolve(session()),
      getUser: async () => ({ data: { user: authId ? { id: authId, email: 'driver@example.test' } : null } }),
      onAuthStateChange(callback) { listeners.add(callback); return { data: { subscription: { unsubscribe: () => listeners.delete(callback) } } }; },
    }, from,
    storage: { from(bucket) { assert.equal(bucket, 'avatars'); return {
      upload: async (...args) => { uploads.push(args); return options.upload ? options.upload(...args) : { error: null }; },
      getPublicUrl: path => ({ data: { publicUrl: `https://storage.test/avatars/${path}` } }),
      remove() { throw new Error('Never delete arbitrary or shared Storage objects'); },
    }; } },
  };
  function Manager() {}
  const dependencies = {
    react, 'react/jsx-runtime': runtime, 'react-native': native,
    '@/database/supabase': { supabase }, '../database/supabase': { supabase },
    '@/styles/profilestyles': styles, '@/styles/themes': { colors },
    'expo-image-picker': {
      requestMediaLibraryPermissionsAsync: async () => ({ status: 'granted' }),
      launchImageLibraryAsync: () => options.picker ? options.picker() : Promise.resolve({ canceled: false, assets: [{ uri: 'file:///photo.jpg', mimeType: 'image/jpeg' }] }),
    },
    'expo-image': { Image: 'Image' },
    'expo-location': {
      Accuracy: { High: 'high' },
      requestForegroundPermissionsAsync: async () => ({ status: 'granted' }),
      getCurrentPositionAsync: async () => ({ coords: { latitude: 30, longitude: -92 } }),
    },
    fetch: async () => ({ arrayBuffer: async () => new ArrayBuffer(4) }),
    '@expo/vector-icons': { MaterialCommunityIcons: 'Icon' },
    '@/components/CarManager': { default: Manager, __esModule: true },
    '@/components/MapDataProvider': { useMapData: () => map },
    '@/components/UserAccountProvider': { useUserAccount: () => account },
    '@react-navigation/native': { useFocusEffect: callback => react.useEffect(() => focused ? callback() : undefined, [focused, callback]) },
    'expo-router': { useLocalSearchParams: () => params, router: { replace: route => routes.push(route), push: route => routes.push(route) } },
    '@/utils/profileReadiness': { ensureMinimalProfileExists: async uid => { calls.push({ operation: 'ensure', userId: uid }); return options.ensure ? options.ensure(uid) : { id: uid, username: 'ensured' }; } },
    '@/features/location/locationTracking': { getLocationTrackingMode: async () => 'while_using' },
    '@/features/notifications/pushNotifications': {}, '@/features/billing/billingService': {},
    '@/features/support/supportLinks': { getSupportLinks: () => ({ supportUrl: null }) },
    '@/features/billing/premiumFeatures': { PREMIUM_FEATURES: [], PREMIUM_PRODUCTS: {} }, '@/features/billing/purchaseFlow': {},
  };
  const Screen = (options.screen ? screenModule : managerModule)(dependencies).default;
  function render() {
    if (!mounted) return tree;
    for (let pass = 0; dirty || effects.length; pass++) {
      assert.ok(pass < 30, 'Effects must settle without a feedback loop');
      cursor = 0; dirty = false;
      tree = Screen(props);
      effects.splice(0).forEach(effect => effect());
    }
    return tree;
  }
  async function settle() { for (let i = 0; i < 8; i++) { await new Promise(resolve => setImmediate(resolve)); render(); } }
  render();
  return {
    calls, uploads, alerts, routes, map, Manager, render, settle,
    get tree() { return tree; }, get rows() { return rows; },
    button(label) {
      const result = nodes(tree, node => node.type === 'Pressable' && node.props.accessibilityLabel === label);
      assert.equal(result.length, 1, `Expected one button: ${label}. Rendered: ${text(tree)}`);
      return result[0];
    },
    press(label) { const button = this.button(label); assert.ok(!button.props.disabled, `${label} is enabled`); button.props.onPress(); render(); },
    field(label, value) {
      const [field] = nodes(tree, node => node.type === 'TextInput' && node.props.accessibilityLabel === label);
      assert.ok(field, `Expected input ${label}`);
      if (value !== undefined) { field.props.onChangeText(value); render(); }
      return field.props.value;
    },
    fill() { this.field('Year *', '2021'); this.field('Make *', ' Toyota '); this.field('Model *', ' GR86 '); },
    setProps(next) { props = { ...props, ...next }; dirty = true; render(); },
    setAuth(id, notify = true) { authId = id; if (notify) listeners.forEach(callback => callback('SIGNED_IN', session().data.session)); render(); },
    setSession(fn) { getSession = fn; },
     updateScreen({ section, userId, cache, account: nextAccount } = {}) {
      if (section !== undefined) params = { section };
      if (userId !== undefined) map.myUserId = userId;
      if (cache) map.profilesById = cache;
      if (nextAccount) account = nextAccount;
       dirty = true; render();
     },
     focus(value) { focused = value; dirty = true; render(); },
     unmount() { mounted = false; hooks.forEach(hook => hook?.cleanup?.()); },
  };
}

test('actual Settings row opens cars, shared header returns to Settings, and direct cars param mounts the manager with scoped access', async () => {
  const f = fixture({ screen: true }); await f.settle();
  f.press('Open My cars settings');
  assert.match(text(f.tree), /My carsManage the cars in your garage/);
  let child = nodes(f.tree, node => node.type === f.Manager)[0];
  assert.equal(child.props.userId, 'A'); assert.equal(child.props.isPremium, false);
  assert.equal(child.props.accessScope, 'none');
  assert.equal(flatten(f.button('Back to settings').props.style).width, 48);
  f.press('Back to settings'); f.button('Open My cars settings');
  f.updateScreen({ section: 'cars', account: { account: { userId: 'B' }, isPremium: true, accessScope: 'sandbox' } });
  child = nodes(f.tree, node => node.type === f.Manager)[0];
  assert.equal(child.props.isPremium, false); assert.equal(child.props.accessScope, 'none');
  f.updateScreen({ account: { account: { userId: 'A' }, isPremium: true, accessScope: 'sandbox' } });
  assert.equal(nodes(f.tree, node => node.type === f.Manager)[0].props.accessScope, 'sandbox');
});

test('leaving Settings resets the next visit to the main section', async () => {
  const f = fixture({ screen: true }); await f.settle();
  f.press('Open Account settings');
  assert.match(text(f.tree), /AccountManage your signed-in account/);
  f.focus(false);
  f.focus(true);
  assert.match(text(f.tree), /Edit ProfileChoose a section to update your Cruizr profile/);
});

test('unrelated map cache changes do not rehydrate dirty profile fields or ensure/refresh the map', async () => {
  const f = fixture({ screen: true }); await f.settle(); f.press('Open Profile settings');
  const input = nodes(f.tree, node => node.type === 'TextInput' && node.props.placeholder === 'username')[0];
  input.props.onChangeText('unsaved'); f.render();
  f.updateScreen({ cache: { ...f.map.profilesById, B: { id: 'B', username: 'other' } } });
  assert.equal(nodes(f.tree, node => node.type === 'TextInput' && node.props.placeholder === 'username')[0].props.value, 'unsaved');
  assert.equal(f.calls.filter(call => call.operation === 'ensure').length, 0);
});

test('missing self profile ensures once without full refresh; late A hydration cannot populate B', async () => {
  const pending = deferred();
  const f = fixture({ screen: true, ensure: uid => uid === 'A' ? pending.promise : Promise.resolve({ id: uid, username: 'new-driver' }) });
  await f.settle(); f.updateScreen({ cache: {} }); await f.settle();
  f.updateScreen({ userId: 'B' }); await f.settle();
  pending.resolve({ id: 'A', username: 'old-driver' }); await f.settle();
  f.press('Open Profile settings');
  assert.equal(nodes(f.tree, node => node.type === 'TextInput' && node.props.placeholder === 'username')[0].props.value, 'new-driver');
  assert.equal(f.calls.filter(call => call.operation === 'ensure').length, 2);
});

test('free first car supports every field, owned photo upload, primary, edit, and confirmed delete', async () => {
  const f = fixture(); await f.settle(); f.press('Add car'); f.fill();
  f.field('Trim', ' Premium '); f.field('Color', ' Red '); f.field('Notes', ' Track build ');
  f.press('Choose photo'); await f.settle();
  assert.equal(f.uploads.length, 1);
  assert.match(f.uploads[0][0], /^A\/cars\/[a-z0-9]+-[a-z0-9]+\.jpg$/);
  assert.equal(f.uploads[0][2].upsert, false);
  assert.equal(f.uploads[0][2].headers.Authorization, 'Bearer token-A');
  f.press('Primary car'); f.press('Save car'); await f.settle();
  const insert = f.calls.find(call => call.operation === 'insert');
  assert.deepEqual({ ...insert.payload, photo_url: null }, { user_id: 'A', year: 2021, make: 'Toyota', model: 'GR86', trim: 'Premium', color: 'Red', description: 'Track build', photo_url: null, is_primary: true });
  assert.equal(insert.headers.Authorization, 'Bearer token-A');
  assert.match(insert.payload.photo_url, /avatars\/A\/cars\//);
  assert.ok(!Object.hasOwn(insert.payload, 'is_sandbox'));
  f.press('Edit Toyota GR86'); f.field('Notes', 'Updated'); f.press('Change photo'); await f.settle();
  assert.notEqual(f.uploads[0][0], f.uploads[1][0]);
  f.press('Update car'); await f.settle();
  const update = f.calls.find(call => call.operation === 'update');
  assert.ok(update.filters.some(([key, value]) => key === 'user_id' && value === 'A'));
  assert.equal(f.rows[0].description, 'Updated');
  f.press('Delete Toyota GR86'); assert.equal(f.calls.filter(call => call.operation === 'delete').length, 0);
  assert.equal(f.alerts[0][2][0].text, 'Cancel');
  const confirm = f.alerts[0][2][1]; assert.equal(confirm.style, 'destructive'); confirm.onPress(); await f.settle();
  assert.equal(f.rows.length, 0); assert.match(text(f.tree), /No cars added yet/);
  assert.equal(f.calls.filter(call => call.operation === 'insert').length, 1);
});

test('free extra car is gated while existing expired Premium extras remain editable and deletable', async () => {
  const f = fixture({ rows: [car(), car('car-2', { make: 'Ford', model: 'Mustang' })] }); await f.settle();
  assert.match(text(f.tree), /Premium is required to add another car/); f.press('View Premium');
  assert.deepEqual(f.routes, ['subscription']);
  f.press('Edit Ford Mustang'); f.field('Color', 'Blue'); f.press('Update car'); await f.settle();
  assert.equal(f.rows[1].color, 'Blue'); f.press('Delete Honda Civic');
});

test('verified Premium allows extra cars; sandbox additions are server stamped, labelled and capped at five total', async () => {
  for (const scope of ['production', 'sandbox']) {
    const f = fixture({ rows: [car()], props: { isPremium: true, accessScope: scope } }); await f.settle();
    f.press('Add car'); f.fill(); f.press('Save car'); await f.settle();
    assert.equal(f.rows.length, 2);
    assert.equal(f.rows[1].is_sandbox, scope === 'sandbox');
    assert.equal(/Sandbox test car/.test(text(f.tree)), scope === 'sandbox');
    assert.ok(!Object.hasOwn(f.calls.find(call => call.operation === 'insert').payload, 'is_sandbox'));
  }
  const capped = fixture({ rows: Array.from({ length: 5 }, (_, i) => car(`car-${i}`, { model: `Civic${i}` })), props: { isPremium: true, accessScope: 'sandbox' } });
  await capped.settle(); assert.match(text(capped.tree), /Sandbox garage limit reached \(5 cars total\)/);
  capped.press('Edit Honda Civic0');
});

test('sandbox primary changes never demote existing production cars or promote test cars', async () => {
  const f = fixture({ rows: [car('real', { is_primary: true }), car('test', { make: 'Mazda', model: 'MX5', is_primary: true, is_sandbox: true })], props: { isPremium: true, accessScope: 'sandbox' } });
  await f.settle(); f.press('Add car'); f.fill(); f.press('Primary car'); f.press('Save car'); await f.settle();
  assert.equal(f.rows.find(row => row.id === 'real').is_primary, true);
  assert.equal(f.rows.find(row => row.id === 'test').is_primary, false);
  const followup = f.calls.find(call => call.operation === 'update');
  assert.deepEqual(followup.filters.find(([key]) => key === 'is_sandbox'), ['is_sandbox', true]);
  f.setProps({ isPremium: false, accessScope: 'none' });
  assert.equal(f.button('Edit Mazda MX5').props.disabled, true);
  assert.equal(f.button('Delete Mazda MX5').props.disabled, false);
  assert.equal(f.button('Edit Honda Civic').props.disabled, false);
  assert.match(text(f.tree), /cannot be converted to a production car/);
});

test('all car actions have flexible 48-point targets and readable red/black themed labels', async () => {
  const f = fixture({ rows: [car()] }); await f.settle(); f.press('Edit Honda Civic');
  for (const button of nodes(f.tree, node => node.type === 'Pressable')) {
    const style = flatten(button.props.style);
    assert.ok(style.minHeight >= 48); assert.equal(style.height, undefined);
    assert.ok(button.props.accessibilityLabel); assert.ok(button.props.accessibilityRole);
  }
  assert.equal(styles.carsManagerStack.gap, 12);
  assert.equal(styles.carsManagerSecondary.backgroundColor, colors.gunmetal);
  assert.equal(styles.carsManagerButtonText.color, colors.offwhite);
  assert.equal(styles.primaryBtn.backgroundColor, colors.primary);
});

test('validation and upload errors retain fields, unlock actions, and permit retry', async () => {
  let fail = true;
  const f = fixture({ upload: async () => ({ error: fail ? new Error('offline') : null }) }); await f.settle();
  f.press('Add car'); f.field('Year *', '2020junk'); f.field('Make *', 'Honda'); f.press('Save car');
  assert.match(text(f.tree), /valid four-digit year/); assert.equal(f.calls.filter(call => call.operation === 'insert').length, 0);
  f.fill(); f.press('Choose photo'); await f.settle();
  assert.match(text(f.tree), /Photo upload failed.*offline/); assert.equal(f.field('Make *'), ' Toyota ');
  assert.equal(f.button('Save car').props.disabled, false);
  fail = false; f.press('Choose photo'); await f.settle(); f.press('Save car'); await f.settle(); assert.equal(f.rows.length, 1);
});

test('same-render double taps lock before auth and create exactly one car', async () => {
  const pending = deferred(); const f = fixture(); await f.settle(); f.press('Add car'); f.fill();
  f.setSession(() => pending.promise);
  const save = f.button('Save car').props.onPress; save(); save(); f.render();
  assert.equal(f.button('Save car').props.disabled, true);
  assert.ok(nodes(f.tree, node => node.type === 'ActivityIndicator').length);
  pending.resolve({ data: { session: { user: { id: 'A' }, access_token: 'pinned-A' } } }); await f.settle();
  assert.equal(f.calls.filter(call => call.operation === 'insert').length, 1);
  assert.equal(f.calls.find(call => call.operation === 'insert').headers.Authorization, 'Bearer pinned-A');
});

test('failed initial load blocks adding until a successful retry', async () => {
  let fail = true;
  const f = fixture({ query: async request => request.operation === 'select' && fail ? { data: null, error: new Error('offline') } : null });
  await f.settle(); assert.match(text(f.tree), /offline/);
  assert.equal(nodes(f.tree, node => node.type === 'Pressable' && node.props.accessibilityLabel === 'Add car').length, 0);
  fail = false; f.press('Retry loading cars'); await f.settle(); f.press('Add car');
});

test('SQL insert failure retains every field and unlocks save without claiming success', async () => {
  let fail = true;
  const f = fixture({ query: async request => request.operation === 'insert' && fail ? { data: null, error: new Error('Sandbox access required') } : null });
  await f.settle(); f.press('Add car'); f.fill(); f.field('Notes', 'Keep this build'); f.press('Save car'); await f.settle();
  assert.match(text(f.tree), /Sandbox access required/); assert.equal(f.rows.length, 0);
  assert.equal(f.field('Notes'), 'Keep this build'); assert.equal(f.button('Save car').props.disabled, false);
  fail = false; f.press('Save car'); await f.settle(); assert.equal(f.rows.length, 1);
});

test('delete confirmations lock synchronously and clear a form opened after the confirmation', async () => {
  const auth = deferred(); const f = fixture({ rows: [car()] }); await f.settle();
  f.press('Delete Honda Civic'); f.press('Edit Honda Civic');
  f.setSession(() => auth.promise);
  const confirm = f.alerts[0][2][1].onPress; confirm(); confirm(); f.render();
  auth.resolve({ data: { session: { user: { id: 'A' }, access_token: 'token-A' } } }); await f.settle();
  assert.equal(f.calls.filter(call => call.operation === 'delete').length, 1);
  assert.doesNotMatch(text(f.tree), /Edit car|Update car/); assert.equal(f.rows.length, 0);
});

test('expired sandbox still permits a free production car when no production car exists', async () => {
  const f = fixture({ rows: [car('test', { is_sandbox: true })] }); await f.settle();
  assert.equal(f.button('Edit Honda Civic').props.disabled, true);
  f.press('Add car'); f.fill(); f.press('Save car'); await f.settle();
  assert.equal(f.rows.length, 2); assert.equal(f.rows[1].is_sandbox, false);
});

for (const operation of ['update', 'delete']) test(`RLS zero-row ${operation} is a failure, not success`, async () => {
  const f = fixture({ rows: [car()], query: async request => request.operation === operation ? { data: request.single ? null : [], error: null } : null });
  await f.settle();
  if (operation === 'update') { f.press('Edit Honda Civic'); f.field('Color', 'Blue'); f.press('Update car'); }
  else { f.press('Delete Honda Civic'); f.alerts[0][2][1].onPress(); }
  await f.settle(); assert.match(text(f.tree), operation === 'update' ? /No car was saved/ : /No car was deleted/);
  assert.equal(f.rows.length, 1);
  if (operation === 'update') { assert.equal(f.field('Color'), 'Blue'); assert.equal(f.button('Update car').props.disabled, false); }
});

for (const zeroRows of [false, true]) test(`failed primary follow-up (${zeroRows ? 'zero rows' : 'SQL error'}) retains inserted ID; retry updates, never inserts again`, async () => {
  let fail = true;
  const f = fixture({ rows: [car('primary', { is_primary: true })], props: { isPremium: true, accessScope: 'production' }, query: async request => {
    if (request.operation === 'update' && request.payload.is_primary === false && fail) return { data: [], error: zeroRows ? null : new Error('primary blocked') };
  } });
  await f.settle(); f.press('Add car'); f.fill(); f.press('Primary car'); f.press('Save car'); await f.settle();
  assert.match(text(f.tree), /Car saved, but the primary change was not completed/);
  assert.equal(f.button('Update car').props.disabled, false);
  fail = false; f.press('Update car'); await f.settle();
  assert.equal(f.calls.filter(call => call.operation === 'insert').length, 1);
  assert.equal(f.rows.filter(row => row.is_primary).length, 1);
  assert.doesNotMatch(text(f.tree), /Car saved, but/);
});

test('signout and A-to-B reset the list/form; old save, delete confirmation and photo callbacks cannot mutate B', async () => {
  const picker = deferred();
  const f = fixture({ rows: [car()], picker: () => picker.promise }); await f.settle();
  f.press('Delete Honda Civic'); const confirm = f.alerts[0][2][1].onPress;
  f.press('Edit Honda Civic'); const oldSave = f.button('Update car').props.onPress;
  f.press('Choose photo'); await f.settle();
  f.setAuth(null); assert.match(text(f.tree), /Sign in to manage your cars/);
  f.setAuth('B'); f.setProps({ userId: 'B' }); await f.settle();
  picker.resolve({ canceled: false, assets: [{ uri: 'file:///late.jpg' }] }); oldSave(); confirm(); await f.settle();
  assert.doesNotMatch(text(f.tree), /Honda|Civic|Edit car/);
  assert.equal(f.uploads.length, 0);
  assert.equal(f.calls.filter(call => ['insert', 'update', 'delete'].includes(call.operation)).length, 0);
  f.press('Add car'); assert.equal(f.field('Make *'), '');
});

test('auth changes before getSession resolves prevent writes even before provider identity catches up', async () => {
  const auth = deferred(); const f = fixture(); await f.settle(); f.press('Add car'); f.fill();
  f.setSession(() => auth.promise); f.press('Save car');
  f.setAuth('B', false); auth.resolve({ data: { session: { user: { id: 'B' }, access_token: 'token-B' } } }); await f.settle();
  assert.equal(f.calls.filter(call => call.operation === 'insert').length, 0);
  assert.match(text(f.tree), /Your account changed/); assert.equal(f.button('Save car').props.disabled, false);
});

test('late A load and mutation responses cannot populate B or clear its form', async () => {
  for (const operation of ['select', 'insert']) {
    const pending = deferred(); let delay = operation === 'select';
    const f = fixture({ query: request => request.operation === operation && (operation === 'insert' || delay) ? pending.promise : null });
    if (operation === 'insert') { await f.settle(); f.press('Add car'); f.fill(); f.press('Save car'); await f.settle(); }
    else await f.settle();
    delay = false; f.setAuth('B'); f.setProps({ userId: 'B' }); await f.settle();
    f.press('Add car'); f.field('Make *', 'B draft');
    pending.resolve({ data: operation === 'select' ? [car()] : car(), error: null }); await f.settle();
    assert.equal(f.field('Make *'), 'B draft'); assert.doesNotMatch(text(f.tree), /Honda|Civic/);
  }
});

test('late photo upload and unmounted mutation completions are ignored without cleanup deletions', async () => {
  const pending = deferred(); const f = fixture({ upload: () => pending.promise }); await f.settle();
  f.press('Add car'); f.fill(); f.press('Choose photo'); await f.settle(); assert.equal(f.uploads.length, 1);
  f.setAuth('B'); f.setProps({ userId: 'B' }); await f.settle(); f.press('Add car'); f.field('Color', 'B color');
  pending.resolve({ error: null }); await f.settle();
  assert.equal(nodes(f.tree, node => node.type === 'Image').length, 0); assert.equal(f.field('Color'), 'B color');
  const write = deferred(); const g = fixture({ query: request => request.operation === 'insert' ? write.promise : null }); await g.settle();
  g.press('Add car'); g.fill(); g.press('Save car'); await g.settle(); g.unmount();
  write.resolve({ data: car(), error: null }); await g.settle(); assert.equal(g.alerts.length, 0);
});
