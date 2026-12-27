import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';
import * as purchaseFlow from '../../features/billing/purchaseFlow.ts';
import * as premiumFeatures from '../../features/billing/premiumFeatures.ts';

async function compile(path) {
  const { outputText } = ts.transpileModule(
    await readFile(new URL(path, import.meta.url), 'utf8'),
    { fileName: path, compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
    } },
  );
  return dependencies => {
    const exports = {};
    new Function('exports', 'require', outputText)(exports, name => {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected require: ${name}`);
      return dependencies[name];
    });
    return exports;
  };
}

const evaluateScreen = await compile('../../app/edit-profile.tsx');
const evaluateStyles = await compile('../../styles/profilestyles.tsx');
const { colors } = (await compile('../../styles/themes.tsx'))({});
const styles = evaluateStyles({
  'react-native': { StyleSheet: { create: value => value, hairlineWidth: 1 } },
  './themes': { colors },
}).default;
const packages = ['monthly', 'yearly', 'lifetime'].map((id, index) => ({
  identifier: `$rc_${id}`, product: { identifier: id, priceString: ['$4.99', '$39.99', '$99.99'][index] },
}));
const none = { isPremium: false, environment: 'PRODUCTION', productId: null, expiresAt: null, accessScope: 'none' };
const verified = (scope = 'sandbox', productId = 'monthly') => ({
  isPremium: true, environment: scope === 'sandbox' ? 'SANDBOX' : 'PRODUCTION',
  productId, expiresAt: scope === 'production' && productId === 'lifetime' ? null : '2099-01-01T00:00:00.000Z',
  accessScope: scope,
});
const accountValue = (premium = false, scope = 'none', product = null) => ({
  userId: 'A', isPremium: premium, accessScope: scope,
  membership: { plan: premium && scope !== 'sandbox' ? 'premium' : 'free', status: 'active', provider_product_id: product },
});
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const flattenStyle = value => Object.assign({}, ...(Array.isArray(value) ? value.flat(Infinity) : [value]).filter(Boolean));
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

function fixture(options = {}) {
  const hooks = [];
  const effects = [];
  const events = [];
  const alerts = [];
  const links = [];
  const routes = [];
  const helperCalls = { complete: 0, refresh: 0 };
  let index = 0;
  let dirty = true;
  let tree;
  let authUser = 'A';
  let account = options.account ?? accountValue();
  let offeringCalls = 0;
  const profile = { id: 'A', username: 'driver', display_name: 'Driver' };
  const map = { myUserId: 'A', profilesById: { A: profile }, loading: false, refresh: async () => {} };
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
      if (!(slot in hooks)) hooks[slot] = typeof initial === 'function' ? initial() : initial;
      return [hooks[slot], next => {
        const value = typeof next === 'function' ? next(hooks[slot]) : next;
        if (!Object.is(value, hooks[slot])) { hooks[slot] = value; dirty = true; }
      }];
    },
    useMemo: memo,
    useRef(initial) { const slot = index++; return hooks[slot] ??= { current: initial }; },
    useCallback: (callback, deps) => memo(() => callback, deps),
    useEffect(callback, deps) {
      const slot = index++;
      const previous = hooks[slot];
      if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        hooks[slot] = { deps, cleanup: previous?.cleanup };
        effects.push(() => {
          hooks[slot].cleanup?.();
          hooks[slot].cleanup = callback();
        });
      }
    },
  };
  const runtime = { jsx: (type, props) => ({ type, props }), Fragment: 'Fragment' };
  runtime.jsxs = runtime.jsx;
  const native = Object.fromEntries([
    'ActivityIndicator', 'Image', 'KeyboardAvoidingView', 'Pressable', 'ScrollView', 'Text', 'TextInput', 'View',
  ].map(name => [name, name]));
  Object.assign(native, {
    Alert: { alert: (...args) => { events.push('alert'); alerts.push(args); } },
    Linking: { openURL: async url => { links.push(url); } },
    Platform: { OS: options.platform ?? 'ios' }, Share: {},
  });
  const dependencies = {
    react, 'react/jsx-runtime': runtime, 'react-native': native,
    'expo-image-picker': {}, '@expo/vector-icons': { MaterialCommunityIcons: 'Icon' },
    'expo-location': {
      Accuracy: { High: 'high' },
      requestForegroundPermissionsAsync: async () => ({ status: 'granted' }),
      getCurrentPositionAsync: async () => ({ coords: { latitude: 30, longitude: -92 } }),
    },
    '@/styles/themes': { colors }, '@/styles/profilestyles': styles,
    '@/utils/profileReadiness': {},
    '@/components/CarManager': { default: () => null, __esModule: true },
    '@/features/location/locationTracking': { getLocationTrackingMode: async () => 'while_using' },
    '@/features/notifications/pushNotifications': {},
    '@/features/support/supportLinks': { getSupportLinks: () => ({ supportUrl: null }) },
    '@/features/billing/premiumFeatures': premiumFeatures,
    '@/features/billing/purchaseFlow': {
      ...purchaseFlow,
      completeBillingAction(args) {
        helperCalls.complete++;
        return purchaseFlow.completeBillingAction({ ...args, wait: async () => {} });
      },
      refreshBillingAccount(args) {
        helperCalls.refresh++;
        return purchaseFlow.refreshBillingAccount(args);
      },
    },
    '@/features/billing/billingService': {
      async getPremiumOffering(uid) {
        assert.equal(uid, 'A');
        offeringCalls++;
        return options.offering ? options.offering() : { availablePackages: packages };
      },
      hasPremiumEntitlement: info => info.premium === true,
      async restorePremiumPurchases(uid) {
        assert.equal(uid, 'A');
        events.push('restore');
        return options.restore ? options.restore() : { premium: true };
      },
      async purchasePremiumPackage(uid, item) {
        assert.equal(uid, 'A');
        assert.ok(packages.includes(item));
        events.push('purchase');
        return { premium: true };
      },
      async reconcilePremium(uid) {
        assert.equal(uid, 'A');
        events.push('reconcile');
        return options.reconcile ? options.reconcile() : verified();
      },
    },
    '@react-navigation/native': { useFocusEffect: callback => react.useEffect(() => callback(), [callback]) },
    'expo-router': {
      useLocalSearchParams: () => ({ section: 'subscription' }),
      router: { push: route => routes.push(route) },
    },
    '@/components/MapDataProvider': { useMapData: () => map },
    '@/components/UserAccountProvider': { useUserAccount: () => ({
      account, isPremium: account.isPremium, accessScope: account.accessScope,
      async refreshAccount(uid, email) {
        assert.equal(uid, 'A');
        assert.equal(email, 'driver@example.test');
        events.push('refresh');
        const result = options.refresh ? await options.refresh() : accountValue(true, 'sandbox', 'monthly');
        if (result) { account = result; dirty = true; events.push('publish'); }
        return result;
      },
    }) },
    '../database/supabase': { supabase: {
      auth: {
        getUser: async () => ({ data: { user: { email: 'driver@example.test' } } }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
        getSession: async () => ({ data: { session: authUser ? { user: { id: authUser } } : null } }),
      },
      from(table) {
        assert.equal(table, 'profile_customizations');
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) };
      },
    } },
  };
  const Screen = evaluateScreen(dependencies).default;
  function render() {
    for (let pass = 0; dirty || effects.length; pass++) {
      assert.ok(pass < 30, 'Render should settle');
      dirty = false;
      index = 0;
      tree = Screen();
      effects.splice(0).forEach(effect => effect());
    }
    return tree;
  }
  async function settle() {
    // Drain mocked async effects and event handlers without native rendering or timers.
    for (let pass = 0; pass < 12; pass++) {
      await new Promise(resolve => setImmediate(resolve));
      render();
    }
  }
  render();
  return {
    events, alerts, links, routes, helperCalls, render, settle,
    get tree() { return tree; },
    get offeringCalls() { return offeringCalls; },
    setAccount(value) { account = value; dirty = true; render(); },
    setAuth(value) { authUser = value; },
    button(label) {
      const found = nodes(tree, node => node.type === 'Pressable' && text(node) === label);
      assert.equal(found.length, 1, `Expected one button: ${label}`);
      return found[0];
    },
  };
}

function assertNoChoices(f) {
  assert.equal(nodes(f.tree, node => node.type === 'ActivityIndicator').length, 0);
  assert.doesNotMatch(text(f.tree), /Retry subscription options|Could not load subscription options|Subscription options are unavailable|Auto-renews monthly|Auto-renews yearly|One-time purchase/);
  for (const label of ['Restore purchases', 'Manage Apple subscriptions', 'Terms of service', 'Privacy policy']) {
    assert.equal(f.button(label).props.disabled ?? false, false);
  }
  assert.match(text(f.tree), /Subscriptions renew automatically/);
}

test('free screen renders exact copy, red purchases, 12-point wrapper gaps and flexible 48-point touch targets', async () => {
  const f = fixture();
  await f.settle();
   assert.ok(nodes(f.tree, node => node.type === 'Text' && text(node) === 'Make more of every drive with Cruizr Premium.').length);
  assert.doesNotMatch(text(f.tree), /View premium status and gated features|Sandbox Premium active/);
  const purchaseButtons = packages.map(item => f.button(
    `${premiumFeatures.PREMIUM_PRODUCTS[item.product.identifier].title} - ${item.product.priceString}\n${premiumFeatures.PREMIUM_PRODUCTS[item.product.identifier].detail}`,
  ));
  const wrapper = nodes(f.tree, node => node.type === 'View' &&
    purchaseButtons.every(button => [node.props.children].flat(Infinity).includes(button)))[0];
  assert.ok(wrapper, 'Purchases must be siblings in a spacing wrapper');
  assert.equal(flattenStyle(wrapper.props.style).gap, 12);
  const management = nodes(f.tree, node => node.type === 'View' &&
    [node.props.children].flat(Infinity).includes(f.button('Restore purchases')))[0];
  assert.equal(flattenStyle(management.props.style).gap, 12);
  assert.equal(flattenStyle(management.props.style).marginTop, 12);
  for (const button of nodes(f.tree, node => node.type === 'Pressable' && text(node) !== '')) {
    const style = flattenStyle(button.props.style);
    assert.ok(style.minHeight >= 48);
    assert.equal(style.height, undefined);
    assert.equal(style.maxHeight, undefined);
    assert.equal(style.backgroundColor, purchaseButtons.includes(button) ? colors.primary : colors.gunmetal);
    for (const label of nodes(button, node => node.type === 'Text')) {
      assert.equal(flattenStyle(label.props.style).color, colors.offwhite);
      assert.equal(label.props.numberOfLines, undefined);
      assert.equal(label.props.adjustsFontSizeToFit, undefined);
      assert.equal(label.props.allowFontScaling, undefined);
    }
  }
  assert.equal(styles.placeholderText.color, colors.silver);
  assert.equal(styles.label.color, colors.offwhite);
  assert.equal(styles.screen.backgroundColor, colors.black);
  assert.equal(styles.secondaryBtn.backgroundColor, '#f7f7f7', 'Shared buttons are unchanged');
  assert.equal(styles.secondaryBtnText.color, colors.gunmetal);
  f.button('Manage Apple subscriptions').props.onPress();
  f.button('Terms of service').props.onPress();
  f.button('Privacy policy').props.onPress();
  assert.deepEqual(f.links, ['https://apps.apple.com/account/subscriptions']);
  assert.deepEqual(f.routes.map(route => route.params.document), ['terms', 'privacy']);
});

for (const scope of ['production', 'sandbox']) {
  for (const product of [null, 'monthly', 'yearly', 'lifetime']) {
    test(`active ${scope} ${product ?? 'manual'} hides loaded, loading and failed offerings but retains restore`, async () => {
      const pending = deferred();
      const active = accountValue(true, scope, product);
      const f = fixture({ offering: () => pending.promise, refresh: async () => active, reconcile: async () => verified(scope, product ?? 'monthly') });
      await f.settle();
      assert.equal(nodes(f.tree, node => node.type === 'ActivityIndicator').length, 1);
      f.setAccount(active);
      assertNoChoices(f);
      pending.resolve({ availablePackages: packages });
      await f.settle();
      assertNoChoices(f);
      const status = nodes(f.tree, node => node.type === 'Text' && text(node) === (scope === 'sandbox' ? 'Sandbox Premium active' : 'Premium active'));
      assert.equal(status.length, 1);
      const statusStyle = flattenStyle(status[0].props.style);
      assert.equal(statusStyle.color, colors.offwhite);
      assert.ok(statusStyle.fontSize >= 20);
      assert.equal(statusStyle.fontWeight, '800');
      if (scope === 'production') assert.doesNotMatch(text(f.tree), /Sandbox Premium active|Apple sandbox purchase verified/);
      f.button('Restore purchases').props.onPress();
      await f.settle();
      assert.deepEqual(f.events, ['restore', 'reconcile', 'refresh', 'publish', 'alert']);
      assert.equal(f.alerts[0][0], 'Purchases restored');
      assertNoChoices(f);

      const failed = fixture({ account: active, offering: async () => { throw new Error('offline'); } });
      await failed.settle();
      assertNoChoices(failed);
      failed.setAccount(accountValue());
      assert.match(text(failed.tree), /Could not load subscription options/);
      failed.setAccount(active);
      assertNoChoices(failed);
    });
  }
}

test('inactive, expired or mismatched accounts never claim sandbox verification or hide purchases', async () => {
  for (const account of [
    accountValue(false, 'sandbox', 'monthly'),
    { ...accountValue(false), membership: { plan: 'premium', status: 'expired' } },
    { ...accountValue(true, 'sandbox', 'lifetime'), userId: 'B' },
  ]) {
    const f = fixture({ account });
    await f.settle();
    assert.doesNotMatch(text(f.tree), /Sandbox Premium active|Apple sandbox purchase verified|verified test access/);
    assert.match(text(f.tree), /Auto-renews monthly/);
    assert.match(text(f.tree), /One-time purchase/);
  }
});

test('free offering failures expose a working retry; management remains available', async () => {
  let attempt = 0;
  const f = fixture({ offering: async () => {
    if (++attempt === 1) throw new Error('offline');
    return { availablePackages: packages };
  } });
  await f.settle();
  f.button('Restore purchases');
  f.button('Retry subscription options').props.onPress();
  await f.settle();
  assert.equal(f.offeringCalls, 2);
  assert.doesNotMatch(text(f.tree), /Retry subscription options|Could not load subscription options/);
  assert.match(text(f.tree), /Auto-renews monthly/);
});

for (const scope of ['sandbox', 'production']) {
  test(`restore waits for reconciliation and authoritative ${scope} account refresh before success and rerenders`, async () => {
    const reconciliation = deferred();
    const refresh = deferred();
    const f = fixture({ reconcile: () => reconciliation.promise, refresh: () => refresh.promise });
    await f.settle();
    f.button('Restore purchases').props.onPress();
    await f.settle();
    assert.deepEqual(f.events, ['restore', 'reconcile']);
    assert.equal(f.alerts.length, 0);
    assert.equal(f.button('Restore purchases').props.disabled, true);
    assert.doesNotMatch(text(f.tree), /Sandbox Premium active/);
    reconciliation.resolve(verified(scope));
    await f.settle();
    assert.deepEqual(f.events, ['restore', 'reconcile', 'refresh']);
    assert.equal(f.alerts.length, 0);
    assert.doesNotMatch(text(f.tree), /Sandbox Premium active/);
    refresh.resolve(accountValue(true, scope, 'monthly'));
    await f.settle();
    assert.deepEqual(f.helperCalls, { complete: 1, refresh: 1 });
    assert.deepEqual(f.events, ['restore', 'reconcile', 'refresh', 'publish', 'alert']);
    assert.equal(f.alerts[0][0], 'Purchases restored');
    assertNoChoices(f);
    assert.match(text(f.tree), scope === 'sandbox' ? /Sandbox Premium active/ : /Premium active/);
  });
}

for (const scenario of [
  { name: 'no eligible purchases', restore: async () => ({ premium: false }), reconcile: async () => none, title: 'No eligible purchases' },
  { name: 'SDK entitlement without server access', reconcile: async () => none, title: 'Confirmation pending' },
  { name: 'server access without database access', reconcile: async () => verified(), title: 'Confirmation pending' },
  { name: 'reconciliation failure', reconcile: async () => { throw new Error('server failed'); }, title: 'Billing could not be confirmed' },
  { name: 'store failure', restore: async () => { throw new Error('store failed'); }, title: 'Billing could not be confirmed' },
  { name: 'database refresh failure', refresh: async () => { throw new Error('database failed'); }, title: 'Billing could not be confirmed' },
  { name: 'superseded account refresh', refresh: async () => null, title: 'Billing could not be confirmed' },
]) {
  test(`restore ${scenario.name} never fabricates Premium access or success`, async () => {
    const f = fixture({ refresh: async () => accountValue(), ...scenario });
    await f.settle();
    f.button('Restore purchases').props.onPress();
    await f.settle();
    assert.ok(f.events.includes('refresh'));
    assert.equal(f.alerts.length, 1);
    assert.equal(f.alerts[0][0], scenario.title);
    assert.doesNotMatch(text(f.tree), /Sandbox Premium active|Apple sandbox purchase verified/);
    assert.match(text(f.tree), /Auto-renews monthly/);
    assert.equal(f.button('Restore purchases').props.disabled, false);
  });
}

test('same-account supersession retries authoritative refresh without premature success', async () => {
  let attempt = 0;
  const f = fixture({ refresh: async () => ++attempt === 1 ? null : accountValue(true, 'sandbox', 'yearly') });
  await f.settle();
  f.button('Restore purchases').props.onPress();
  await f.settle();
  assert.equal(attempt, 2);
  assert.deepEqual(f.events, ['restore', 'reconcile', 'refresh', 'refresh', 'publish', 'alert']);
  assert.equal(f.alerts[0][0], 'Purchases restored');
  assertNoChoices(f);
});

test('server denial cannot produce a restore success alert even when the account refresh reports Premium', async () => {
  const f = fixture({ reconcile: async () => none });
  await f.settle();
  f.button('Restore purchases').props.onPress();
  await f.settle();
  assert.equal(f.events.filter(event => event === 'reconcile').length, 4);
  assert.equal(f.events.includes('refresh'), true);
  assert.equal(f.alerts.length, 1);
  assert.equal(f.alerts[0][0], 'Confirmation pending');
  // The UI follows the authoritative account, not the SDK or reconciliation result.
  assertNoChoices(f);
});

test('free purchase uses the same verified flow and hides purchase options after account refresh', async () => {
  const f = fixture();
  await f.settle();
  f.button('Monthly - $4.99\nAuto-renews monthly').props.onPress();
  await f.settle();
  assert.deepEqual(f.events, ['purchase', 'reconcile', 'refresh', 'publish', 'alert']);
  assert.equal(f.alerts[0][0], 'Premium active');
  assertNoChoices(f);
});

test('account switch during restore cannot refresh the old account or report success', async () => {
  const reconciliation = deferred();
  const f = fixture({ reconcile: () => reconciliation.promise });
  await f.settle();
  f.button('Restore purchases').props.onPress();
  await f.settle();
  f.setAuth('B');
  reconciliation.resolve(verified());
  await f.settle();
  assert.equal(f.events.includes('refresh'), false);
  assert.equal(f.alerts[0][0], 'Billing could not be confirmed');
  assert.doesNotMatch(text(f.tree), /Sandbox Premium active/);
});

test('cancellation stays silent and Android omits only Apple management', async () => {
  const f = fixture({ platform: 'android', restore: async () => { throw { userCancelled: true }; } });
  await f.settle();
  assert.doesNotMatch(text(f.tree), /Manage Apple subscriptions/);
  f.button('Restore purchases').props.onPress();
  await f.settle();
  assert.deepEqual(f.events, ['restore']);
  assert.deepEqual(f.alerts, []);
  assert.equal(f.button('Restore purchases').props.disabled, false);
});
