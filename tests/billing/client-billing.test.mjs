import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBillingClient, platformBillingKey, BillingAccountChangedError } from '../../features/billing/billingClient.ts';
import { hasPremiumMembership, hasSandboxAccess } from '../../features/billing/membershipAccess.ts';
import { completeBillingAction, parseVerifiedBilling, refreshBillingAccount } from '../../features/billing/purchaseFlow.ts';
import { createReconciliationFlight } from '../../features/billing/reconciliationFlight.ts';
import { PREMIUM_PRODUCTS, premiumProductId } from '../../features/billing/premiumFeatures.ts';
import { createAccountSession } from '../../features/billing/accountSession.ts';

const future = '2099-01-01T00:00:00.000Z';
const paid = { isPremium: true, environment: 'PRODUCTION', productId: 'monthly', expiresAt: future, accessScope: 'production' };
const free = { isPremium: false, environment: 'PRODUCTION', productId: null, expiresAt: null, accessScope: 'none' };
const info = { entitlements: { active: { premium: {} } } };
const noPurchase = { entitlements: { active: {} } };
const hasPremium = value => Boolean(value.entitlements.active.premium);
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

function fixture() {
  const calls = [];
  let user = 'A';
  let sdkUser = null;
  const sdk = {
    async isConfigured() { return sdkUser !== null; },
    configure({ appUserID }) { calls.push(['configure', appUserID]); sdkUser = appUserID; },
    async getAppUserID() { return sdkUser; },
    async logIn(id) { calls.push(['login', id]); sdkUser = id; },
    async isAnonymous() { return sdkUser === 'anonymous'; },
    async logOut() { calls.push(['logout']); sdkUser = 'anonymous'; },
  };
  return {
    sdk, calls,
    client: createBillingClient(sdk, 'appl_test_fixture', async () => user),
    setAuth(id) { user = id; },
    get sdkUser() { return sdkUser; },
  };
}

test('platform keys never fall back across stores or accept Test Store keys', () => {
  assert.equal(platformBillingKey('ios', 'appl_fixture', 'goog_fixture'), 'appl_fixture');
  assert.equal(platformBillingKey('android', 'appl_fixture', 'goog_fixture'), 'goog_fixture');
  assert.equal(platformBillingKey('android', 'appl_fixture'), null);
  assert.equal(platformBillingKey('ios', undefined, 'goog_fixture'), null);
  assert.equal(platformBillingKey('web', 'appl_fixture', 'goog_fixture'), null);
  assert.equal(platformBillingKey('ios', 'test_fixture'), null);
  assert.equal(platformBillingKey('ios', ''), null);
});

test('concurrent setup and operations configure once before use', async () => {
  const f = fixture();
  const configure = f.client.setUser('A');
  const operation = () => { assert.equal(f.sdkUser, 'A'); f.calls.push(['store']); return Promise.resolve(info); };
  await Promise.all([configure, f.client.run('A', operation), f.client.run('A', operation), f.client.setUser('A')]);
  assert.deepEqual(f.calls, [['configure', 'A'], ['store'], ['store']]);
});

test('account switch uses login rather than configuring a second time; sign-out clears SDK identity', async () => {
  const f = fixture();
  await f.client.setUser('A');
  f.setAuth('B');
  await f.client.setUser('B');
  assert.equal(f.sdkUser, 'B');
  f.setAuth(null);
  await f.client.setUser(null);
  await f.client.setUser(null);
  assert.deepEqual(f.calls, [['configure', 'A'], ['login', 'B'], ['logout']]);
  f.setAuth('A');
  await f.client.setUser('A');
  assert.equal(f.sdkUser, 'A');
  assert.deepEqual(f.calls.at(-1), ['login', 'A']);
});

test('queued operations from the previous account never reach the store', async () => {
  const f = fixture();
  await f.client.setUser('A');
  const old = f.client.run('A', () => { throw new Error('must not reach store'); });
  f.setAuth('B');
  const next = f.client.setUser('B');
  await assert.rejects(old, BillingAccountChangedError);
  await next;
  assert.equal(f.sdkUser, 'B');
});

test('a stale identity request cannot invalidate the current authenticated purchase', async () => {
  const f = fixture();
  f.setAuth('B');
  await f.client.setUser('B');
  const started = deferred();
  const finish = deferred();
  const operation = f.client.run('B', async () => { started.resolve(); await finish.promise; return info; });
  await started.promise;
  await assert.rejects(f.client.setUser('A'), BillingAccountChangedError);
  finish.resolve();
  assert.equal(await operation, info);
  assert.equal(f.sdkUser, 'B');
});

test('session epochs reject old hydration/refreshes and stale refresh requests cannot invalidate the current account', () => {
  const session = createAccountSession();
  const initialEpoch = session.epoch;
  assert.equal(session.userId, undefined);
  session.setUser('A');
  const old = session.beginRefresh('A');
  session.setUser('B');
  const current = session.beginRefresh('B');
  assert.equal(session.canPublish(old), false);
  assert.equal(session.beginRefresh('A'), null);
  assert.equal(session.canPublish(current), true);
  assert.equal(session.userId, 'B');
  assert.ok(session.epoch > initialEpoch + 1);
  session.setUser('A');
  assert.equal(session.canPublish(old), false);
  session.setUser(null);
  assert.equal(session.beginRefresh('A'), null);
  assert.equal(session.canPublish(current), false);
});

test('switching during purchase waits for store completion but rejects its stale-account result', async () => {
  const f = fixture();
  await f.client.setUser('A');
  const started = deferred();
  const finish = deferred();
  const operation = f.client.run('A', async () => { started.resolve(); await finish.promise; return info; });
  await started.promise;
  f.setAuth('B');
  const switched = f.client.setUser('B');
  assert.equal(f.sdkUser, 'A');
  finish.resolve();
  await assert.rejects(operation, BillingAccountChangedError);
  await switched;
  assert.equal(f.sdkUser, 'B');
});

test('failed initialization does not poison the queue and can be retried', async () => {
  const f = fixture();
  const configure = f.sdk.configure;
  f.sdk.configure = () => { throw new Error('native setup failed'); };
  await assert.rejects(f.client.setUser('A'), /native setup failed/);
  f.sdk.configure = configure;
  await f.client.setUser('A');
  assert.equal(await f.client.run('A', async () => 42), 42);
});

test('missing key and absent authenticated user cannot purchase', async () => {
  const f = fixture();
  const missing = createBillingClient(f.sdk, null, async () => 'A');
  await assert.rejects(missing.setUser('A'), /not configured/);
  f.setAuth(null);
  await assert.rejects(f.client.setUser('A'), BillingAccountChangedError);
  assert.equal(f.calls.length, 0);
});

test('verified membership mirrors SQL expiry, lifetime, legacy and environment rules', () => {
  const membership = {
    plan: 'premium', status: 'active', provider: 'revenuecat',
    billing_entitlement_id: 'premium', billing_environment: 'PRODUCTION',
    provider_product_id: 'monthly', current_period_end: future,
  };
  assert.equal(hasPremiumMembership(membership), true);
  assert.equal(hasPremiumMembership({ ...membership, current_period_end: '2000-01-01' }), false);
  assert.equal(hasPremiumMembership({ ...membership, current_period_end: 'invalid' }), false);
  assert.equal(hasPremiumMembership({ ...membership, current_period_end: null }), false);
  assert.equal(hasPremiumMembership({ ...membership, provider_product_id: 'lifetime', current_period_end: null }), true);
  assert.equal(hasPremiumMembership({ ...membership, billing_environment: 'SANDBOX' }), false);
  assert.equal(hasPremiumMembership({ ...membership, billing_environment: null }), false);
  assert.equal(hasPremiumMembership({ ...membership, billing_entitlement_id: 'other' }), false);
  assert.equal(hasPremiumMembership({ ...membership, status: 'past_due' }), false);
  assert.equal(hasPremiumMembership({ plan: 'premium', status: 'active', provider: 'manual' }), true);
  assert.equal(hasPremiumMembership(null), false);
});

test('server confirmations reject inconsistent scope, malformed data and expired access', () => {
  assert.deepEqual(parseVerifiedBilling(paid), paid);
  assert.deepEqual(parseVerifiedBilling(free), free);
  for (const value of [null, {}, { ...paid, isPremium: 'true' }, { ...paid, environment: 'SANDBOX' },
    { ...paid, productId: 'other' }, { ...paid, expiresAt: null }, { ...paid, expiresAt: '2000-01-01' },
    { ...paid, productId: 'lifetime' }, { ...free, productId: 'monthly' }, { ...paid, accessScope: 'none' },
    { ...paid, accessScope: undefined }, { ...paid, accessScope: 'sandbox' }]) {
    assert.throws(() => parseVerifiedBilling(value));
  }
  assert.equal(parseVerifiedBilling({ ...paid, productId: 'lifetime', expiresAt: null }).isPremium, true);
});

test('the same production client accepts App Review and TestFlight sandbox purchases/restores only as finite test access', async () => {
  for (const productId of ['monthly', 'yearly', 'lifetime']) {
    const lease = { isPremium: true, environment: 'SANDBOX', productId,
      expiresAt: new Date(Date.now() + 900_000).toISOString(), accessScope: 'sandbox' };
    const parsed = parseVerifiedBilling(lease);
    assert.equal(hasSandboxAccess(parsed), true);
    assert.equal(hasPremiumMembership({ plan: 'premium', status: 'active', provider: 'revenuecat',
      billing_environment: 'SANDBOX', billing_entitlement_id: 'premium', provider_product_id: productId,
      current_period_end: lease.expiresAt }), false);
    let refreshed = false;
    const result = await completeBillingAction({
      store: async () => info, sdkHasPremium: hasPremium,
      reconcile: async () => parsed, refresh: async () => { refreshed = true; },
    });
    assert.equal(result.snapshot.accessScope, 'sandbox');
    assert.equal(refreshed, true);
    assert.equal(hasSandboxAccess(parsed, Date.parse(parsed.expiresAt)), false);
    assert.throws(() => parseVerifiedBilling({ ...lease, expiresAt: null }));
    assert.throws(() => parseVerifiedBilling({ ...lease, accessScope: 'production' }));
    assert.equal(hasSandboxAccess({ ...lease, accessScope: 'production' }), false);
  }
});

test('purchase and restore wait for verified server access and refresh before returning success', async () => {
  for (const productId of ['monthly', 'yearly', 'lifetime']) {
    const calls = [];
    const expected = { ...paid, productId, expiresAt: productId === 'lifetime' ? null : future };
    const result = await completeBillingAction({
      store: async () => { calls.push('store'); return info; },
      sdkHasPremium: hasPremium,
      reconcile: async () => { calls.push('verify'); return expected; },
      refresh: async () => { calls.push('refresh database and account'); },
    });
    assert.equal(result.snapshot.isPremium, true);
    assert.deepEqual(calls, ['store', 'verify', 'refresh database and account']);
  }
});

test('eventual confirmation is retried without repeating the store purchase', async () => {
  let purchases = 0;
  let attempts = 0;
  const delays = [];
  const result = await completeBillingAction({
    store: async () => { purchases++; return info; }, sdkHasPremium: hasPremium,
    reconcile: async () => { attempts++; if (attempts === 1) throw new Error('superseded'); return attempts === 2 ? free : paid; },
    refresh: async () => {}, wait: async ms => { delays.push(ms); },
  });
  assert.equal(result.snapshot.isPremium, true);
  assert.equal(purchases, 1);
  assert.deepEqual(delays, [1000, 2000]);
});

test('SDK premium alone never means restoration success; pending and no purchase stay negative', async () => {
  for (const storeInfo of [info, noPurchase]) {
    let refreshed = false;
    let attempts = 0;
    const result = await completeBillingAction({
      store: async () => storeInfo, sdkHasPremium: hasPremium,
      reconcile: async () => { attempts++; return free; },
      refresh: async () => { refreshed = true; }, wait: async () => {},
    });
    assert.equal(result.snapshot.isPremium, false);
    assert.equal(result.hadStoreEntitlement, storeInfo === info);
    assert.equal(attempts, storeInfo === info ? 4 : 1);
    assert.equal(refreshed, true);
  }
});

test('server failures still refresh UI and never return restoration success', async () => {
  let refreshed = false;
  await assert.rejects(completeBillingAction({
    store: async () => info, sdkHasPremium: hasPremium,
    reconcile: async () => { throw new Error('verification unavailable'); },
    refresh: async () => { refreshed = true; }, wait: async () => {},
  }), /verification unavailable/);
  assert.equal(refreshed, true);
  await assert.rejects(completeBillingAction({
    store: async () => info, sdkHasPremium: hasPremium, reconcile: async () => paid,
    refresh: async () => { throw new Error('database refresh failed'); },
  }), /database refresh failed/);
});

test('an SDK network error after a possible transaction recovers server and UI state without claiming success', async () => {
  const calls = [];
  await assert.rejects(completeBillingAction({
    store: async () => { throw new Error('store response lost'); }, sdkHasPremium: hasPremium,
    reconcile: async () => { calls.push('verify'); return paid; },
    refresh: async () => { calls.push('refresh'); },
  }), /store response lost/);
  assert.deepEqual(calls, ['verify', 'refresh']);
});

test('cancelled or stale-account store actions do not invoke reconciliation', async () => {
  let calls = 0;
  await assert.rejects(completeBillingAction({
    store: async () => { throw new BillingAccountChangedError(); }, sdkHasPremium: hasPremium,
    reconcile: async () => { calls++; return paid; }, refresh: async () => { calls++; },
  }), BillingAccountChangedError);
  assert.equal(calls, 0);
});

test('catalog distinguishes monthly/yearly auto-renewal from one-time lifetime and rejects unknown products', () => {
  assert.deepEqual(Object.keys(PREMIUM_PRODUCTS), ['monthly', 'yearly', 'lifetime']);
  assert.match(PREMIUM_PRODUCTS.monthly.detail, /monthly/);
  assert.match(PREMIUM_PRODUCTS.yearly.detail, /yearly/);
  assert.equal(PREMIUM_PRODUCTS.lifetime.detail, 'One-time purchase');
  assert.equal(premiumProductId('yearly'), 'yearly');
  for (const id of ['annual', 'monthly:unknown', 'toString', '__proto__']) assert.equal(premiumProductId(id), null);
});

function reconciliationFixture(invoke) {
  let session = { user: { id: 'A' }, access_token: 'session-one' };
  let authError = null;
  let sessionReads = 0;
  const reconcile = createReconciliationFlight({
    getSession: async () => { sessionReads++; return { data: { session }, error: authError }; },
    invoke,
  });
  return {
    reconcile: async userId => parseVerifiedBilling(await reconcile(userId)),
    setSession(userId, token = 'session-one') {
      session = userId === null ? null : { user: { id: userId }, access_token: token };
    },
    setAuthError(error) { authError = error; },
    get sessionReads() { return sessionReads; },
  };
}

test('provider and purchase share one pending HTTP operation, with auth checks for each caller', async () => {
  const started = deferred();
  const response = deferred();
  const joined = deferred();
  let calls = 0;
  const f = reconciliationFixture(async () => { calls++; started.resolve(); return response.promise; });
  const provider = f.reconcile('A');
  await started.promise;
  const sdk = fixture();
  const purchase = completeBillingAction({
    store: () => sdk.client.run('A', async () => info), sdkHasPremium: hasPremium,
    reconcile: () => { const pending = f.reconcile('A'); joined.resolve(); return pending; },
    refresh: async () => {},
  });
  await joined.promise;
  response.resolve({ data: paid, error: null });
  assert.equal((await provider).isPremium, true);
  assert.equal((await purchase).snapshot.isPremium, true);
  assert.equal(calls, 1);
  assert.equal(f.sessionReads, 4);
  await f.reconcile('A');
  assert.equal(calls, 2, 'settled entitlement must not be cached');
});

test('HTTP reconciliation is independent of an unsettled SDK store operation', { timeout: 1000 }, async () => {
  const sdk = fixture();
  const started = deferred();
  const finish = deferred();
  const store = sdk.client.run('A', async () => { started.resolve(); await finish.promise; return info; });
  await started.promise;
  const f = reconciliationFixture(async () => ({ data: paid, error: null }));
  try {
    assert.equal((await f.reconcile('A')).isPremium, true);
  } finally {
    finish.resolve();
  }
  await store;
});

test('shared HTTP failure or rejection clears the flight for a fresh attempt', async () => {
  for (const rejects of [false, true]) {
    const started = deferred();
    const finish = deferred();
    let calls = 0;
    const f = reconciliationFixture(async () => {
      if (++calls > 1) return { data: paid, error: null };
      started.resolve();
      await finish.promise;
      if (rejects) throw new Error('HTTP 503');
      return { data: null, error: new Error('HTTP 503') };
    });
    const results = Promise.allSettled([f.reconcile('A'), f.reconcile('A')]);
    await started.promise;
    finish.resolve();
    assert.deepEqual((await results).map(value => value.status), ['rejected', 'rejected']);
    assert.equal(calls, 1);
    assert.equal((await f.reconcile('A')).isPremium, true);
    assert.equal(calls, 2);
  }
});

test('different users or session tokens never join, and stale auth results are rejected', async () => {
  for (const [nextUser, nextToken] of [['B', 'session-one'], ['A', 'session-two'], [null, 'session-one']]) {
    const started = deferred();
    const finish = deferred();
    const tokens = [];
    const f = reconciliationFixture(async token => {
      tokens.push(token);
      if (tokens.length > 1) return { data: paid, error: null };
      started.resolve();
      await finish.promise;
      return { data: paid, error: null };
    });
    const stale = assert.rejects(f.reconcile('A'), /account changed/);
    await started.promise;
    f.setSession(nextUser, nextToken);
    if (nextUser) {
      assert.equal((await f.reconcile(nextUser)).isPremium, true);
      assert.deepEqual(tokens, ['session-one', nextToken]);
    } else {
      await assert.rejects(f.reconcile('A'), /sign in again/);
      assert.equal(tokens.length, 1);
    }
    finish.resolve();
    await stale;
  }
});

const jwtUser = '11111111-1111-4111-8111-111111111111';
const jwtSession = '22222222-2222-4222-8222-222222222222';
const jwt = (claims, header = { alg: 'HS256', typ: 'JWT' }) =>
  [header, claims].map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.') + '.c2lnbmF0dXJl';

test('automatic token refresh in the same Supabase session accepts the response without joining across tokens', async () => {
  const started = deferred();
  const finish = deferred();
  const original = jwt({ sub: jwtUser, session_id: jwtSession, exp: 1000 });
  const refreshed = jwt({ sub: jwtUser, session_id: jwtSession, exp: 2000 });
  const tokens = [];
  const f = reconciliationFixture(async token => {
    tokens.push(token);
    if (tokens.length > 1) return { data: paid, error: null };
    started.resolve();
    return finish.promise;
  });
  f.setSession(jwtUser, original);
  const pending = f.reconcile(jwtUser);
  await started.promise;
  f.setSession(jwtUser, refreshed);
  assert.equal((await f.reconcile(jwtUser)).isPremium, true);
  assert.deepEqual(tokens, [original, refreshed], 'same-session refreshed tokens still use distinct HTTP flights');
  finish.resolve({ data: paid, error: null });
  assert.equal((await pending).isPremium, true);
});

test('a new session for the same user rejects the old response, including A to B to A', async () => {
  for (const switchAway of [false, true]) {
    const started = deferred();
    const finish = deferred();
    const f = reconciliationFixture(async () => { started.resolve(); return finish.promise; });
    f.setSession(jwtUser, jwt({ sub: jwtUser, session_id: jwtSession }));
    const pending = assert.rejects(f.reconcile(jwtUser), /account changed/);
    await started.promise;
    if (switchAway) f.setSession('other-user', 'another-session');
    f.setSession(jwtUser, jwt({ sub: jwtUser, session_id: '33333333-3333-4333-8333-333333333333' }));
    finish.resolve({ data: paid, error: null });
    await pending;
  }
});

test('changed tokens fail closed on malformed JWTs or invalid session identity; exact tokens still work', async () => {
  const valid = jwt({ sub: jwtUser, session_id: jwtSession });
  const invalid = [
    'opaque-token', 'a.b.c', '!!!.e30.c2ln',
    valid.split('.').slice(0, 2).join('.'), `${valid}.extra`,
    jwt(null), jwt([]), jwt({ sub: jwtUser }),
    jwt({ sub: jwtUser, session_id: 123 }),
    jwt({ sub: jwtUser, session_id: 'not-a-uuid' }),
    jwt({ sub: jwtUser, session_id: '22222222-2222-0222-0222-222222222222' }),
    jwt({ sub: 'other-user', session_id: jwtSession }),
    jwt({ session_id: jwtSession }),
    jwt({ sub: jwtUser, session_id: jwtSession }, { alg: 'none' }),
    jwt({ sub: jwtUser, session_id: jwtSession }, null),
    `e30.${Buffer.from('{invalid-json').toString('base64url')}.c2ln`,
  ];
  for (const malformed of invalid) {
    for (const [before, after] of [[valid, malformed], [malformed, valid]]) {
      const started = deferred();
      const finish = deferred();
      const f = reconciliationFixture(async () => { started.resolve(); return finish.promise; });
      f.setSession(jwtUser, before);
      const pending = assert.rejects(f.reconcile(jwtUser), /account changed/);
      await started.promise;
      f.setSession(jwtUser, after);
      finish.resolve({ data: paid, error: null });
      await pending;
    }
    const unchanged = reconciliationFixture(async () => ({ data: paid, error: null }));
    unchanged.setSession(jwtUser, malformed);
    assert.equal((await unchanged.reconcile(jwtUser)).isPremium, true);
  }
});

test('auth read failures reject before HTTP or before returning a shared result', async () => {
  const started = deferred();
  const finish = deferred();
  let calls = 0;
  const f = reconciliationFixture(async () => { calls++; started.resolve(); return finish.promise; });
  f.setAuthError(new Error('auth unavailable'));
  await assert.rejects(f.reconcile('A'), /sign in again/);
  assert.equal(calls, 0);
  f.setAuthError(null);
  const pending = assert.rejects(f.reconcile('A'), /account changed/);
  await started.promise;
  f.setAuthError(new Error('auth unavailable'));
  finish.resolve({ data: paid, error: null });
  await pending;
});

test('a pre-purchase negative shared with post-purchase verification allows a fresh retry', async () => {
  const started = deferred();
  const finish = deferred();
  const joined = deferred();
  let calls = 0;
  let purchases = 0;
  const f = reconciliationFixture(async () => {
    if (++calls > 1) return { data: paid, error: null };
    started.resolve();
    return finish.promise;
  });
  const provider = f.reconcile('A');
  await started.promise;
  const purchase = completeBillingAction({
    store: async () => { purchases++; return info; }, sdkHasPremium: hasPremium,
    reconcile: () => { const pending = f.reconcile('A'); joined.resolve(); return pending; },
    refresh: async () => {}, wait: async () => {},
  });
  await joined.promise;
  finish.resolve({ data: free, error: null });
  assert.equal((await provider).isPremium, false);
  assert.equal((await purchase).snapshot.isPremium, true);
  assert.equal(calls, 2);
  assert.equal(purchases, 1);
});

test('503 then 503 then sandbox 200 retries HTTP, not the SDK purchase', async () => {
  let calls = 0;
  let purchases = 0;
  let refreshes = 0;
  const sandbox = { ...paid, environment: 'SANDBOX', accessScope: 'sandbox' };
  const f = reconciliationFixture(async () => ++calls < 3
    ? { data: null, error: new Error('HTTP 503') }
    : { data: sandbox, error: null });
  const result = await completeBillingAction({
    store: async () => { purchases++; return info; }, sdkHasPremium: hasPremium,
    reconcile: () => f.reconcile('A'), refresh: async () => { refreshes++; }, wait: async () => {},
  });
  assert.equal(result.snapshot.accessScope, 'sandbox');
  assert.equal(calls, 3);
  assert.equal(purchases, 1);
  assert.equal(refreshes, 1);
});

test('a same-user superseded refresh retries and requires a non-null authoritative account', async () => {
  const session = createAccountSession();
  session.setUser('A');
  let refreshes = 0;
  const account = { userId: 'A', isPremium: true };
  const result = await refreshBillingAccount({
    userId: 'A', authenticatedUserId: async () => session.userId,
    refresh: async () => {
      const ticket = session.beginRefresh('A');
      if (++refreshes === 1) session.beginRefresh('A');
      return session.canPublish(ticket) ? account : null;
    },
  });
  assert.equal(result, account);
  assert.equal(refreshes, 2);
  refreshes = 0;
  await assert.rejects(refreshBillingAccount({
    userId: 'A', authenticatedUserId: async () => 'A',
    refresh: async () => { refreshes++; return null; },
  }), /superseded/);
  assert.equal(refreshes, 2);
});

test('a real account change does not retry refresh and DB errors propagate unchanged', async () => {
  for (const nextUser of ['B', null]) {
    let user = 'A';
    let refreshes = 0;
    await assert.rejects(refreshBillingAccount({
      userId: 'A', authenticatedUserId: async () => user,
      refresh: async () => { refreshes++; user = nextUser; return null; },
    }), /account changed/);
    assert.equal(refreshes, 1);
  }
  const databaseError = new Error('DB unavailable');
  let refreshes = 0;
  await assert.rejects(refreshBillingAccount({
    userId: 'A', authenticatedUserId: async () => 'A',
    refresh: async () => { refreshes++; throw databaseError; },
  }), error => error === databaseError);
  assert.equal(refreshes, 1);
  await assert.rejects(refreshBillingAccount({
    userId: 'A', authenticatedUserId: async () => 'A',
    refresh: async () => ({ userId: 'B', isPremium: true }),
  }), /account changed/);
});
