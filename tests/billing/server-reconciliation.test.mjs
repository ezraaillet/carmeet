import assert from 'node:assert/strict';
import { test } from 'node:test';
import { billingConfig, createReconcileHandler, createWebhookHandler, fetchBillingSnapshot, reconcileBilling } from '../../supabase/functions/_shared/billing.ts';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const NOW = Date.parse('2026-12-12T12:00:00Z');
const EXPIRY = NOW + 86_400_000;
const config = { environment: 'PRODUCTION', apiKey: 'sk_server_secret', projectId: 'projExample', webhookAuth: 'webhook-secret' };
const list = (items = [], next_page = null) => ({ object: 'list', items, next_page });
const premium = { object: 'entitlement', id: 'entPremium', lookup_key: 'premium', project_id: config.projectId, state: 'active' };
const subscription = (values = {}) => ({
  object: 'subscription', id: 'subExample', customer_id: A, original_customer_id: A,
  product_id: 'prodMonthly', gives_access: true, environment: 'production', store: 'app_store',
  status: 'active', auto_renewal_status: 'will_renew',
  current_period_ends_at: EXPIRY, ends_at: EXPIRY, entitlements: list([premium]), ...values,
});
const purchase = (values = {}) => ({
  object: 'purchase', id: 'purchExample', customer_id: A, original_customer_id: A,
  product_id: 'prodLifetime', status: 'owned', environment: 'production', store: 'app_store',
  entitlements: list([premium]), ...values,
});
const product = (id) => ({
  object: 'product', id, store_identifier: id === 'prodMonthly' ? 'monthly' : id === 'prodYearly' ? 'yearly' : 'lifetime',
  type: id === 'prodLifetime' ? 'one_time' : 'subscription', one_time: { is_consumable: false },
});
const free = (environment = 'PRODUCTION') => ({ isPremium: false, environment, productId: null, expiresAt: null });
const paid = (productId = 'monthly', environment = 'PRODUCTION') => ({
  isPremium: true, environment, productId, expiresAt: environment === 'SANDBOX'
    ? new Date(NOW + 900_000).toISOString() : productId === 'lifetime' ? null : new Date(EXPIRY).toISOString(),
});
const effective = snapshot => ({ ...snapshot, accessScope: snapshot.isPremium ? snapshot.environment === 'PRODUCTION' ? 'production' : 'sandbox' : 'none' });
const verified = (user_id, snapshot, sandboxAccess = snapshot.isPremium ? null : free('SANDBOX')) => ({ user_id, ...snapshot, sandboxAccess });

function provider({ subscriptions = [], purchases = [], customers = {}, aliases = {}, override } = {}) {
  const calls = [];
  const fetch = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, init });
    assert.equal(url.origin, 'https://api.revenuecat.com');
    assert.equal(init.headers.Authorization, `Bearer ${config.apiKey}`);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    const replacement = await override?.(url, init);
    if (replacement !== undefined) return replacement;
    if (url.pathname.includes('/products/')) return Response.json(product(url.pathname.split('/').at(-1)));
    if (/\/customers\/[^/]+$/.test(url.pathname)) {
      const requested = decodeURIComponent(url.pathname.split('/').at(-1));
      return Response.json({ object: 'customer', id: customers[requested] ?? requested, project_id: config.projectId });
    }
    const id = url.pathname.split('/').at(-2);
    if (url.pathname.endsWith('/aliases')) return Response.json(list((aliases[decodeURIComponent(id)] ?? [])
      .map(id => ({ object: 'customer.alias', id, created_at: NOW - 1000 }))));
    const values = url.pathname.endsWith('/subscriptions') ? subscriptions : purchases;
    return Response.json(list(typeof values === 'function' ? values(id) : values));
  };
  return { fetch, calls };
}

function dependencies(options = {}) {
  const api = provider(options);
  const calls = [];
  const diagnostics = [];
  const local = options.local ?? [A, B];
  const db = {
    auth: { async getUser(token) {
      calls.push({ auth: token });
      return options.auth ?? { data: { user: { id: A } }, error: null };
    } },
    async rpc(name, args) {
      calls.push({ name, args });
      const result = options.rpc ? await options.rpc(name, args) : { error: null, data: name === 'reserve_billing_reconciliation'
        ? { reservations: args.p_user_ids.filter(id => local.includes(id)).map(user_id => ({ user_id, generation: '1' })) }
        : { applied: true } };
      if (name === 'apply_billing_reconciliation' && result.data?.applied === true && !result.data.snapshots) {
        result.data.snapshots = args.p_snapshots.map(({ user_id, sandboxAccess, ...production }) => {
          const current = production.isPremium && args.p_environment === 'PRODUCTION' ? production
            : sandboxAccess?.isPremium ? sandboxAccess : free();
          return { user_id, ...effective(current) };
        });
      }
      return result;
    },
  };
  return { config: { ...config, ...options.config }, db, fetch: api.fetch, now: () => NOW, calls, apiCalls: api.calls,
    diagnostics, log: (level, record) => diagnostics.push({ level, ...record }), wait: async () => {} };
}

const request = (body = {}, authorization = 'Bearer valid-session', method = 'POST') => new Request('https://local/reconcile-billing', {
  method, headers: { authorization, 'Content-Type': 'application/json' },
  ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
});
const event = (values = {}) => ({ id: 'evtExample', type: 'INITIAL_PURCHASE', environment: 'PRODUCTION', app_user_id: A, ...values });
const webhook = (value, auth = `Bearer ${config.webhookAuth}`) => request({ event: value }, auth);

test('configuration defaults to production and rejects invalid configuration', () => {
  const env = { REVENUECAT_SECRET_API_KEY: config.apiKey, REVENUECAT_PROJECT_ID: config.projectId };
  assert.equal(billingConfig(name => env[name]).environment, 'PRODUCTION');
  assert.equal(billingConfig(name => ({ ...env, REVENUECAT_ENVIRONMENT: 'SANDBOX' })[name]).environment, 'SANDBOX');
  assert.equal(billingConfig(name => ({ ...env, REVENUECAT_APP_ID: 'appExample' })[name]).appId, 'appExample');
  for (const change of [ { REVENUECAT_ENVIRONMENT: 'sandbox' }, { REVENUECAT_ENVIRONMENT: '' }, { REVENUECAT_SECRET_API_KEY: 'public-key' }, { REVENUECAT_PROJECT_ID: '../other' }, { REVENUECAT_APP_ID: '../app' } ]) {
    assert.throws(() => billingConfig(name => ({ ...env, ...change })[name]), /configuration/);
  }
});

test('authoritative monthly/yearly subscriptions, cancellation, and expiry', async () => {
  for (const [values, expected] of [
    [{}, paid()],
    [{ product_id: 'prodYearly' }, paid('yearly')],
    [{ auto_renewal_status: 'will_not_renew' }, paid()],
    [{ status: 'trialing' }, paid()],
    [{ gives_access: false, status: 'in_billing_retry' }, free()],
    [{ current_period_ends_at: NOW, ends_at: NOW, gives_access: false }, free()],
    [{ entitlements: list([{ ...premium, lookup_key: 'other' }]) }, free()],
    [{ entitlements: list([{ ...premium, state: 'inactive' }]) }, free()],
    [{ customer_id: B, original_customer_id: A }, free()],
  ]) {
    const deps = dependencies({ subscriptions: [subscription(values)] });
    assert.deepEqual(await fetchBillingSnapshot(A, deps), expected);
    for (const { url } of deps.apiCalls.filter(call => /\/(subscriptions|purchases)$/.test(call.url.pathname))) {
      assert.equal(url.searchParams.get('environment'), 'production');
    }
  }
});

test('already-paid renewal uses ends_at; verified grace/access without a future boundary gets a finite five-minute lease', async () => {
  const next = EXPIRY + 31 * 86_400_000;
  const renewed = dependencies({ subscriptions: [subscription({ auto_renewal_status: 'has_already_renewed', ends_at: next })] });
  assert.deepEqual(await fetchBillingSnapshot(A, renewed), { ...paid(), expiresAt: new Date(next).toISOString() });
  for (const values of [
    { status: 'in_grace_period', current_period_ends_at: NOW - 1000, ends_at: NOW - 1000 },
    { status: 'in_grace_period', current_period_ends_at: null, ends_at: null },
    { current_period_ends_at: NOW - 1000, ends_at: NOW - 1000 },
    { current_period_ends_at: null, ends_at: null },
  ]) {
    const deps = dependencies({ subscriptions: [subscription(values)] });
    const snapshot = await fetchBillingSnapshot(A, deps);
    assert.deepEqual(snapshot, { ...paid(), expiresAt: new Date(NOW + 5 * 60_000).toISOString() });
    assert.equal(Date.parse(snapshot.expiresAt) - NOW, 300_000);
    const denied = dependencies({ subscriptions: [subscription({ ...values, gives_access: false })] });
    assert.deepEqual(await fetchBillingSnapshot(A, denied), free());
  }
  assert.deepEqual(await fetchBillingSnapshot(A, dependencies({ subscriptions: [subscription({ ends_at: null })] })), paid());
});

test('lifetime requires owned, nonconsumable purchase with premium, never TEST Store', async () => {
  for (const [values, expected] of [
    [{}, paid('lifetime')],
    [{ status: 'refunded' }, free()],
    [{ entitlements: list([]) }, free()],
    [{ store: 'test_store' }, free()],
    [{ store: 'promotional' }, free()],
    [{ customer_id: B }, free()],
  ]) {
    assert.deepEqual(await fetchBillingSnapshot(A, dependencies({ purchases: [purchase(values)] })), expected);
  }
  const deps = dependencies({ purchases: [purchase()], override: url => url.pathname.includes('/products/')
    ? Response.json({ ...product('prodLifetime'), one_time: { is_consumable: true } }) : undefined });
  assert.deepEqual(await fetchBillingSnapshot(A, deps), free());
  const explicit = dependencies({ purchases: [purchase()], override: url => url.pathname.includes('/products/')
    ? Response.json({ ...product('prodLifetime'), type: 'non_consumable', one_time: { is_consumable: null } }) : undefined });
  assert.deepEqual(await fetchBillingSnapshot(A, explicit), paid('lifetime'));
  const consumable = dependencies({ purchases: [purchase()], override: url => url.pathname.includes('/products/')
    ? Response.json({ ...product('prodLifetime'), type: 'consumable' }) : undefined });
  assert.deepEqual(await fetchBillingSnapshot(A, consumable), free());
});

test('sandbox lifetime cannot shadow production monthly; same-product environments cannot falsely revoke', async () => {
  const deps = dependencies({
    subscriptions: [subscription({ environment: 'sandbox', gives_access: false }), subscription()],
    purchases: [purchase({ environment: 'sandbox' })],
  });
  assert.deepEqual(await fetchBillingSnapshot(A, deps), paid());
  const sandbox = dependencies({ config: { environment: 'SANDBOX' }, subscriptions: [subscription()], purchases: [purchase({ environment: 'sandbox' })] });
  assert.deepEqual(await fetchBillingSnapshot(A, sandbox), paid('lifetime', 'SANDBOX'));
  assert.equal(sandbox.apiCalls[0].url.searchParams.get('environment'), 'sandbox');
  assert.deepEqual(await fetchBillingSnapshot(A, dependencies({ purchases: [purchase({ environment: 'sandbox' })] })), free());
  assert.deepEqual(await fetchBillingSnapshot(A, dependencies({ subscriptions: [
    subscription({ environment: 'sandbox' }), subscription({ gives_access: false }),
  ] })), free());
});

test('chooses lifetime or furthest valid subscription period', async () => {
  const deps = dependencies({ subscriptions: [subscription(), subscription({ id: 'sub2', product_id: 'prodYearly', current_period_ends_at: EXPIRY + 1000, ends_at: EXPIRY + 1000 })] });
  assert.equal((await fetchBillingSnapshot(A, deps)).productId, 'yearly');
  assert.deepEqual(await fetchBillingSnapshot(A, dependencies({ subscriptions: [subscription()], purchases: [purchase()] })), paid('lifetime'));
});

test('follows pagination, pins environment, and reads complete transaction entitlements', async () => {
  const deps = dependencies({ override(url) {
    if (url.pathname.endsWith('/subscriptions')) {
      assert.equal(url.searchParams.get('environment'), 'production');
      return Response.json(url.searchParams.has('starting_after')
        ? list([subscription({ entitlements: list([], '/more') })])
        : list([], `${url.pathname}?starting_after=sub0`));
    }
    if (url.pathname.endsWith('/entitlements')) return Response.json(list([premium]));
  } });
  assert.deepEqual(await fetchBillingSnapshot(A, deps), paid());
  assert.ok(deps.apiCalls.some(({ url }) => url.pathname.includes('/subscriptions/subExample/entitlements')));
});

test('rejects pagination loops and credential exfiltration without calling attacker origin', async () => {
  for (const next of ['https://attacker.invalid/v2/projects/projExample/customers/x/subscriptions', '/v2/projects/other/customers/x/subscriptions']) {
    const deps = dependencies({ override: url => url.pathname.endsWith('/subscriptions') ? Response.json(list([], next)) : undefined });
    await assert.rejects(fetchBillingSnapshot(A, deps), /pagination/);
  }
  const deps = dependencies({ override: url => url.pathname.endsWith('/subscriptions') ? Response.json(list([], url.href)) : undefined });
  await assert.rejects(fetchBillingSnapshot(A, deps), /pagination/);
});

test('production provider errors, malformed data, and timeouts never reach apply', async () => {
  const invalid = [
    () => new Response('secret internal error', { status: 500 }),
    () => new Response('not found', { status: 404 }),
    () => new Response('rate limit', { status: 429 }),
    () => new Response('{}', { headers: { 'Content-Length': String(2 * 1024 * 1024) } }),
    () => new Response('{invalid JSON'),
    () => Response.json({ items: [] }),
    () => Response.json(list([subscription({ gives_access: 'true' })])),
    () => Response.json(list([subscription({ environment: null })])),
    () => Response.json(list([subscription({ ends_at: undefined })])),
    () => Response.json(list([subscription({ current_period_ends_at: 'tomorrow' })])),
    () => Response.json(list([subscription({ entitlements: list([{ ...premium, project_id: 'other' }]) })])),
    () => { throw new DOMException('Timed out', 'TimeoutError'); },
  ];
  for (const broken of invalid) {
    const deps = dependencies({ override: url => url.pathname.endsWith('/subscriptions') ? broken() : undefined });
    const response = await createReconcileHandler(deps)(request());
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /secret|internal|Timed out|Provider/);
    assert.equal(deps.calls.filter(call => call.name === 'apply_billing_reconciliation').length, 0);
  }
});

test('authenticated endpoint verifies session and ignores no caller-controlled billing fields', async () => {
  const deps = dependencies({ subscriptions: [subscription()] });
  const response = await createReconcileHandler(deps)(request());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), effective(paid()));
  assert.deepEqual(deps.calls[0], { auth: 'valid-session' });
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const noBody = new Request('https://local/reconcile-billing', { method: 'POST', headers: { authorization: 'Bearer valid-session' } });
  assert.equal((await createReconcileHandler(deps)(noBody)).status, 200);
  for (const body of [{ isPremium: true }, { appUserId: B }, { environment: 'SANDBOX' }, { customerInfo: {} }, []]) {
    const isolated = dependencies();
    assert.equal((await createReconcileHandler(isolated)(request(body))).status, 400);
    assert.equal(isolated.apiCalls.length, 0);
  }
});

test('anonymous, forged or expired sessions cannot reserve, fetch, or apply', async () => {
  for (const authorization of ['', 'Basic abc', 'Bearer ', `Bearer ${'a'.repeat(8193)}`]) {
    const deps = dependencies();
    assert.equal((await createReconcileHandler(deps)(request({}, authorization))).status, 401);
    assert.equal(deps.calls.length, 0);
  }
  for (const auth of [{ data: { user: null }, error: null }, { data: { user: { id: A } }, error: { message: 'expired' } }, { data: { user: { id: 'anonymous' } }, error: null }]) {
    const deps = dependencies({ auth });
    assert.equal((await createReconcileHandler(deps)(request())).status, 401);
    assert.equal(deps.calls.length, 1);
    assert.equal(deps.apiCalls.length, 0);
  }
});

test('endpoint does not claim a manual membership or missing local account as restored', async () => {
  const deps = dependencies();
  assert.deepEqual(await (await createReconcileHandler(deps)(request())).json(), effective(free()));
  const missing = dependencies({ local: [] });
  assert.equal((await createReconcileHandler(missing)(request())).status, 503);
});

test('methods, CORS and payload lengths are bounded', async () => {
  const deps = dependencies();
  const handler = createReconcileHandler(deps);
  assert.equal((await handler(request({}, '', 'GET'))).status, 405);
  assert.equal((await handler(request({}, '', 'OPTIONS'))).status, 204);
  assert.equal((await handler(request({ padding: 'x'.repeat(2000) }))).status, 400);
  assert.equal((await createWebhookHandler(deps)(webhook(event({ padding: 'x'.repeat(66000) })))).status, 400);
  assert.equal(deps.apiCalls.length, 0);
});

test('webhook requires configured shared secret, not user JWT', async () => {
  for (const auth of ['', 'Bearer valid-session', 'Bearer webhook-secre', 'webhook-secret']) {
    const deps = dependencies();
    assert.equal((await createWebhookHandler(deps)(webhook(event(), auth))).status, 401);
    assert.equal(deps.calls.length, 0);
  }
  assert.equal((await createWebhookHandler(dependencies({ config: { webhookAuth: '' } }))(webhook(event()))).status, 401);
});

test('TEST and temporary grants never reserve or grant', async () => {
  for (const values of [{ type: 'TEST' }, { type: 'TEMPORARY_ENTITLEMENT_GRANT', environment: undefined }]) {
    const deps = dependencies({ purchases: [purchase()] });
    assert.deepEqual(await (await createWebhookHandler(deps)(webhook(event(values)))).json(), { ignored: true });
    assert.equal(deps.calls.length, 0);
    assert.equal(deps.apiCalls.length, 0);
  }
});

test('environment-less transfers and legacy alias events verify both sources independently of server pin', async () => {
  for (const environment of ['PRODUCTION', 'SANDBOX']) {
    for (const type of ['TRANSFER', 'SUBSCRIBER_ALIAS']) {
      const deps = dependencies({ config: { environment }, subscriptions: [subscription({ environment: environment.toLowerCase() })] });
      const response = await createWebhookHandler(deps)(webhook(event({ type, environment: undefined })));
      assert.equal(response.status, 200);
      const apply = deps.calls.find(call => call.name === 'apply_billing_reconciliation');
      assert.equal(apply.args.p_environment, environment);
      assert.equal(Object.hasOwn(apply.args.p_event, 'environment'), false);
      assert.deepEqual(apply.args.p_snapshots, [environment === 'PRODUCTION'
        ? verified(A, paid(), free('SANDBOX')) : verified(A, free(), paid('monthly', 'SANDBOX'))]);
    }
  }
  const deps = dependencies();
  assert.deepEqual(await (await createWebhookHandler(deps)(webhook(event({ type: 'UNKNOWN_NEW_EVENT', environment: undefined })))).json(),
    { ignored: true, reason: 'unsupported_environmentless_event' });
  assert.equal(deps.calls.length, 0);
});

test('optional source app pin ignores foreign webhooks and requires matching API product app', async () => {
  const deps = dependencies({ config: { appId: 'appExpected' }, subscriptions: [subscription()] });
  assert.deepEqual(await (await createWebhookHandler(deps)(webhook(event({ app_id: 'appOther' })))).json(), { ignored: true });
  assert.equal(deps.calls.length, 0);
  for (const [app_id, expected] of [['appExpected', paid()], ['appOther', free()]]) {
    const scoped = dependencies({ config: { appId: 'appExpected' }, subscriptions: [subscription()], override: url => url.pathname.includes('/products/')
      ? Response.json({ ...product('prodMonthly'), app_id }) : undefined });
    assert.deepEqual(await fetchBillingSnapshot(A, scoped), expected);
  }
  await assert.rejects(fetchBillingSnapshot(A, deps), error => error.code === 'provider_response' && error.stage === 'provider');
});

test('webhook event names/SDK entitlement and dates are hints, not authority', async () => {
  for (const type of ['INITIAL_PURCHASE', 'NON_RENEWING_PURCHASE', 'RENEWAL', 'CANCELLATION', 'EXPIRATION', 'BILLING_ISSUE', 'UNCANCELLATION', 'SUBSCRIPTION_PAUSED', 'PRODUCT_CHANGE', 'SUBSCRIPTION_EXTENDED', 'REFUND_REVERSED', 'NEW_UNKNOWN_EVENT']) {
    const deps = dependencies({ subscriptions: [subscription()] });
    const response = await createWebhookHandler(deps)(webhook(event({ type, entitlement_ids: [], expiration_at_ms: 1, product_id: 'untrusted' })));
    assert.equal(response.status, 200);
    const apply = deps.calls.find(call => call.name === 'apply_billing_reconciliation');
    assert.deepEqual(apply.args.p_snapshots, [verified(A, paid())]);
  }
  const deps = dependencies();
  await createWebhookHandler(deps)(webhook(event({ entitlement_ids: ['premium'], expiration_at_ms: EXPIRY, product_id: 'lifetime' })));
  assert.equal(deps.calls.find(call => call.name === 'apply_billing_reconciliation').args.p_snapshots[0].isPremium, false);
});

test('transfers and aliases query each local UUID independently, never blindly grant', async () => {
  const deps = dependencies({
    subscriptions: id => id === B ? [subscription({ customer_id: B })] : [],
  });
  const value = event({ type: 'TRANSFER', app_user_id: undefined, original_app_user_id: '$RCAnonymousID:old',
    transferred_from: [A, '$RCAnonymousID:old'], transferred_to: [B], aliases: [C, A, 'not-a-uuid'] });
  assert.equal((await createWebhookHandler(deps)(webhook(value))).status, 200);
  assert.deepEqual(deps.calls.find(call => call.name === 'reserve_billing_reconciliation').args.p_user_ids, [A, B, C]);
  assert.deepEqual(deps.calls.find(call => call.name === 'apply_billing_reconciliation').args.p_snapshots, [
    verified(A, free()), verified(B, paid(), free('SANDBOX')),
  ]);
  assert.equal(deps.apiCalls.filter(({ url }) => url.pathname.endsWith('/subscriptions')).length, 4);
});

test('explicit sandbox server pin still uses separate test grants and a raw production primary', async () => {
  const deps = dependencies({ config: { environment: 'SANDBOX' }, purchases: id => id === B ? [purchase({ customer_id: B, environment: 'sandbox' })] : [] });
  const response = await createWebhookHandler(deps)(webhook(event({ type: 'TRANSFER', environment: 'SANDBOX', transferred_from: [A], transferred_to: [B] })));
  assert.equal(response.status, 200);
  const apply = deps.calls.find(call => call.name === 'apply_billing_reconciliation');
  assert.equal(apply.args.p_environment, 'SANDBOX');
  assert.deepEqual(apply.args.p_snapshots, [verified(A, free()), verified(B, free(), paid('lifetime', 'SANDBOX'))]);
});

test('canonical customer ownership grants only after current API alias equivalence, never original_customer_id', async () => {
  const canonical = '$RCAnonymousID:canonical';
  const deps = dependencies({ subscriptions: [subscription({ customer_id: canonical })], customers: { [A]: canonical }, aliases: { [canonical]: [A] } });
  assert.deepEqual(await fetchBillingSnapshot(A, deps), paid());
  assert.ok(deps.apiCalls.some(({ url }) => url.pathname.endsWith(`/${encodeURIComponent(canonical)}/aliases`)));
  const transferred = dependencies({ subscriptions: [subscription({ customer_id: B, original_customer_id: A })], aliases: { [A]: [A] } });
  assert.deepEqual(await fetchBillingSnapshot(A, transferred), free());
  const missingSelf = dependencies({ subscriptions: [subscription({ customer_id: canonical })], customers: { [A]: canonical }, aliases: { [canonical]: [B] } });
  assert.deepEqual(await fetchBillingSnapshot(A, missingSelf), free());
  const lifetime = dependencies({ purchases: [purchase({ customer_id: canonical })], customers: { [A]: canonical }, aliases: { [canonical]: [A] } });
  assert.deepEqual(await fetchBillingSnapshot(A, lifetime), paid('lifetime'));
});

test('current API alias pagination is complete and malformed/failed alias proof cannot apply', async () => {
  const canonical = 'canonicalCustomer';
  const deps = dependencies({ subscriptions: [subscription({ customer_id: canonical })], customers: { [A]: canonical }, override(url) {
    if (url.pathname.endsWith('/aliases')) return Response.json(url.searchParams.has('starting_after')
      ? list([{ object: 'customer.alias', id: A, created_at: NOW }])
      : list([{ object: 'customer.alias', id: B, created_at: NOW }], `${url.pathname}?starting_after=${B}`));
  } });
  assert.deepEqual(await fetchBillingSnapshot(A, deps), paid());
  for (const broken of [Response.json(list([{ object: 'customer', id: A, created_at: NOW }])), new Response('not available', { status: 503 })]) {
    const invalid = dependencies({ subscriptions: [subscription({ customer_id: canonical })], customers: { [A]: canonical }, override: url => url.pathname.endsWith('/aliases') ? broken : undefined });
    assert.equal((await createReconcileHandler(invalid)(request())).status, 503);
    assert.ok(!invalid.calls.some(call => call.name === 'apply_billing_reconciliation'));
  }
});

test('webhook alias arrays do not grant an unrelated UUID, even if a current canonical customer is shared by others', async () => {
  const canonical = 'canonicalCustomer';
  const deps = dependencies({ subscriptions: [subscription({ customer_id: canonical })], customers: { [A]: canonical, [B]: canonical }, aliases: { [canonical]: [A] } });
  assert.equal((await createWebhookHandler(deps)(webhook(event({ aliases: [A, B] })))).status, 200);
  assert.deepEqual(deps.calls.find(call => call.name === 'apply_billing_reconciliation').args.p_snapshots,
    [verified(A, paid()), verified(B, free())]);
  assert.equal(deps.apiCalls.filter(({ url }) => url.pathname.endsWith('/aliases')).length, 2);
});

test('unconfirmed Android base-plan identifiers remain unsupported rather than guessed', async () => {
  const deps = dependencies({ subscriptions: [subscription({ store: 'play_store' })], override: url => url.pathname.includes('/products/')
    ? Response.json({ ...product('prodMonthly'), store_identifier: 'monthly:basePlan' }) : undefined });
  assert.deepEqual(await fetchBillingSnapshot(A, deps), free());
});

test('global 45-second deadline bounds a 50-account fanout and prevents late apply', async t => {
  const original = AbortSignal.timeout.bind(AbortSignal);
  const durations = [];
  t.mock.method(AbortSignal, 'timeout', milliseconds => {
    durations.push(milliseconds);
    return original(milliseconds === 45000 ? 25 : milliseconds);
  });
  const ids = Array.from({ length: 50 }, (_, i) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}`);
  const deps = dependencies({ local: ids, override: async () => {
    await new Promise(resolve => setTimeout(resolve, 70));
    return Response.json(list([]));
  } });
  const response = await createWebhookHandler(deps)(webhook(event({ app_user_id: ids[0], aliases: ids })));
  assert.equal(response.status, 503);
  assert.ok(durations.includes(45000));
  assert.ok(deps.apiCalls.length <= 10);
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.ok(!deps.calls.some(call => call.name === 'apply_billing_reconciliation'));
  assert.ok(deps.apiCalls.every(({ init }) => init.signal.aborted));
});

test('deadline also bounds slow authentication, reservations and request-body streams', async () => {
  for (const stage of ['auth', 'reserve', 'body']) {
    const controller = new AbortController();
    const deps = dependencies();
    deps.signal = controller.signal;
    if (stage === 'auth') deps.db.auth.getUser = () => new Promise(() => {});
    if (stage === 'reserve') deps.db.rpc = () => new Promise(() => {});
    let cancelled = false;
    const body = new ReadableStream({ cancel() { cancelled = true; } });
    const input = stage === 'body' ? new Request('https://local', { method: 'POST', headers: { authorization: 'Bearer valid-session' }, body, duplex: 'half' }) : request();
    const timer = setTimeout(() => controller.abort(new DOMException('Deadline', 'TimeoutError')), 10);
    try {
      assert.equal((await createReconcileHandler(deps)(input)).status, 503);
      assert.equal(deps.apiCalls.length, 0);
      if (stage === 'body') assert.equal(cancelled, true);
    } finally { clearTimeout(timer); }
  }
});

test('endpoint never reports positive if the verified period expires during database apply', async () => {
  let now = NOW;
  const deps = dependencies({ subscriptions: [subscription()], rpc: async name => {
    if (name === 'reserve_billing_reconciliation') return { data: { reservations: [{ user_id: A, generation: '1' }] }, error: null };
    now = EXPIRY;
    return { data: { applied: true }, error: null };
  } });
  deps.now = () => now;
  assert.deepEqual(await (await createReconcileHandler(deps)(request())).json(), effective(free()));
});

test('one production alias provider failure aborts whole batch and returns a retryable error', async () => {
  const deps = dependencies({ purchases: [purchase()], override: url => url.pathname.includes(`/customers/${B}/`)
    ? new Response('temporary failure', { status: 503 }) : undefined });
  assert.equal((await createWebhookHandler(deps)(webhook(event({ aliases: [B] })))).status, 503);
  assert.ok(!deps.calls.some(call => call.name === 'apply_billing_reconciliation'));
});

test('processed duplicates skip API; atomic apply duplicates succeed; stale reservations retry', async () => {
  const duplicate = dependencies({ rpc: async () => ({ data: { duplicate: true }, error: null }) });
  assert.deepEqual(await (await createWebhookHandler(duplicate)(webhook(event()))).json(), { duplicate: true });
  assert.equal(duplicate.apiCalls.length, 0);
  for (const [applyResult, status, expected] of [[{ duplicate: true }, 200, { duplicate: true }], [{ applied: false }, 409, null]]) {
    const deps = dependencies({ rpc: async name => ({ data: name === 'reserve_billing_reconciliation'
      ? { reservations: [{ user_id: A, generation: '7' }] } : applyResult, error: null }) });
    const response = await createWebhookHandler(deps)(webhook(event()));
    assert.equal(response.status, status);
    if (expected) assert.deepEqual(await response.json(), expected);
  }
});

test('RPC failures expose no database or provider secrets', async () => {
  const deps = dependencies({ rpc: async () => ({ data: null, error: { message: 'postgres secret connection string' } }) });
  const response = await createReconcileHandler(deps)(request());
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /postgres|secret|connection/);
});

test('malformed event identity lists, lengths, JSON, and environment are rejected', async () => {
  for (const value of [event({ id: '' }), event({ id: 'x'.repeat(256) }), event({ type: '' }), event({ environment: undefined }),
    event({ aliases: 'bad' }), event({ aliases: [4] }), event({ aliases: Array(51).fill(A) }), event({ app_user_id: 'x'.repeat(1501) })]) {
    const deps = dependencies();
    assert.equal((await createWebhookHandler(deps)(webhook(value))).status, 400);
    assert.equal(deps.calls.length, 0);
  }
  const bad = new Request('https://local', { method: 'POST', headers: { authorization: `Bearer ${config.webhookAuth}` }, body: '{' });
  assert.equal((await createWebhookHandler(dependencies())(bad)).status, 400);
});

test('reservation must precede every fetch and apply must follow every snapshot', async () => {
  const order = [];
  const deps = dependencies({ rpc: async (name, args) => {
    order.push(name);
    return { error: null, data: name === 'reserve_billing_reconciliation' ? { reservations: [{ user_id: A, generation: '9' }] } : { applied: true } };
  } });
  const fetch = deps.fetch;
  deps.fetch = async (...args) => { order.push('fetch'); return fetch(...args); };
  await reconcileBilling([A], deps);
  assert.equal(order[0], 'reserve_billing_reconciliation');
  assert.equal(order.at(-1), 'apply_billing_reconciliation');
  assert.equal(order.filter(value => value === 'fetch').length, 4);
});

test('App Review monthly/yearly/lifetime purchase and restore use an authenticated empty POST on production', async () => {
  for (const productId of ['monthly', 'yearly', 'lifetime']) {
    for (const restore of [false, true]) {
      const values = productId === 'lifetime'
        ? { purchases: [purchase({ environment: 'sandbox' })] }
        : { subscriptions: [subscription({ environment: 'sandbox', product_id: productId === 'yearly' ? 'prodYearly' : 'prodMonthly' })] };
      const deps = dependencies(values);
      const input = restore ? request() : new Request('https://local/reconcile-billing', {
        method: 'POST', headers: { authorization: 'Bearer valid-session' },
      });
      assert.deepEqual(await (await createReconcileHandler(deps)(input)).json(), effective(paid(productId, 'SANDBOX')));
      const applied = deps.calls.find(c => c.name === 'apply_billing_reconciliation').args;
      assert.equal(applied.p_environment, 'PRODUCTION');
      assert.deepEqual(applied.p_snapshots, [verified(A, free(), paid(productId, 'SANDBOX'))]);
      assert.deepEqual([...new Set(deps.apiCalls.filter(c => /\/(subscriptions|purchases)$/.test(c.url.pathname))
        .map(c => c.url.searchParams.get('environment')))], ['production', 'sandbox']);
    }
  }
});

test('sandbox qualification requires Apple store, exact product, premium, and current ownership', async () => {
  for (const values of [{ store: 'test_store' }, { store: 'play_store' }, { store: 'mac_app_store' },
    { customer_id: B }, { entitlements: list([]) }, { gives_access: false }]) {
    const deps = dependencies({ subscriptions: [subscription({ environment: 'sandbox', ...values })] });
    assert.deepEqual(await (await createReconcileHandler(deps)(request())).json(), effective(free()));
  }
  const deps = dependencies({ subscriptions: [subscription({ environment: 'sandbox' })], override: url => url.pathname.includes('/products/')
    ? Response.json({ ...product('prodMonthly'), store_identifier: 'monthly_other' }) : undefined });
  assert.deepEqual(await (await createReconcileHandler(deps)(request())).json(), effective(free()));
});

test('production priority and authoritative free verification are independent of sandbox outage', async () => {
  for (const active of [true, false]) {
    const deps = dependencies({ subscriptions: active ? [subscription()] : [], override: url => url.searchParams.get('environment') === 'sandbox'
      ? new Response('unavailable', { status: 503 }) : undefined });
    const response = await createReconcileHandler(deps)(request());
    assert.equal(response.status, 200);
    assert.equal(deps.calls.some(c => c.name === 'apply_billing_reconciliation'), true);
    assert.deepEqual(await response.json(), effective(active ? paid() : free()));
    if (active) {
      assert.equal(deps.apiCalls.some(c => c.url.searchParams.get('environment') === 'sandbox'), false);
    } else {
      assert.deepEqual(deps.calls.find(c => c.name === 'apply_billing_reconciliation').args.p_snapshots,
        [verified(A, free(), null)]);
    }
  }
});

test('verified production lifetime refunds apply despite sandbox errors, malformed responses or source timeouts', async () => {
  for (const broken of [
    () => new Response('unavailable', { status: 503 }),
    () => new Response('not found', { status: 404 }),
    () => new Response('limited', { status: 429 }),
    () => Response.json({ items: [] }),
    () => { throw new DOMException('Sandbox timed out', 'TimeoutError'); },
  ]) {
    for (const viaWebhook of [false, true]) {
      const deps = dependencies({ purchases: [purchase({ status: 'refunded' })], override: url => url.searchParams.get('environment') === 'sandbox'
        ? broken() : undefined });
      const response = viaWebhook
        ? await createWebhookHandler(deps)(webhook(event({ type: 'CANCELLATION' })))
        : await createReconcileHandler(deps)(request());
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), viaWebhook ? { processed: true } : effective(free()));
      assert.deepEqual(deps.calls.find(c => c.name === 'apply_billing_reconciliation').args.p_snapshots,
        [verified(A, free(), null)]);
    }
  }
});

test('a sandbox transfer lookup failure omits every sandbox change but applies the entire verified production batch', async () => {
  const deps = dependencies({
    subscriptions: id => id === B ? [subscription({ customer_id: B })] : [],
    purchases: id => id === A ? [purchase({ environment: 'sandbox' })] : [],
    override: url => url.pathname.includes(`/customers/${B}/`) && url.searchParams.get('environment') === 'sandbox'
      ? new Response('sandbox unavailable', { status: 503 }) : undefined,
  });
  const evt = event({ type: 'TRANSFER', environment: undefined, transferred_from: [A], transferred_to: [B] });
  const response = await createWebhookHandler(deps)(webhook(evt));
  assert.equal(response.status, 200);
  const applies = deps.calls.filter(c => c.name === 'apply_billing_reconciliation');
  assert.equal(applies.length, 1);
  assert.deepEqual(applies[0].args.p_snapshots, [verified(A, free(), null), verified(B, paid(), null)]);
  assert.ok(deps.apiCalls.some(c => c.url.pathname.includes(`/customers/${A}/purchases`) && c.url.searchParams.get('environment') === 'sandbox'));
});

test('sandbox webhook refund/expiry and environmentless transfer reconcile both sources without revoking production', async () => {
  for (const type of ['CANCELLATION', 'EXPIRATION', 'TRANSFER']) {
    const deps = dependencies({ subscriptions: id => id === A ? [subscription()] : [],
      purchases: id => id === B ? [purchase({ customer_id: B, environment: 'sandbox' })] : [purchase({ environment: 'sandbox', status: 'refunded' })] });
    const evt = event({ type, environment: type === 'TRANSFER' ? undefined : 'SANDBOX', transferred_from: [A], transferred_to: [B] });
    assert.equal((await createWebhookHandler(deps)(webhook(evt))).status, 200);
    const snapshots = deps.calls.find(c => c.name === 'apply_billing_reconciliation').args.p_snapshots;
    assert.deepEqual(snapshots[0], verified(A, paid(), free('SANDBOX')));
    assert.deepEqual(snapshots[1], verified(B, free(), paid('lifetime', 'SANDBOX')));
    for (const id of [A, B]) {
      for (const source of ['subscriptions', 'purchases']) {
        assert.deepEqual(deps.apiCalls.filter(c => c.url.pathname.endsWith(`/customers/${id}/${source}`))
          .map(c => c.url.searchParams.get('environment')), ['production', 'sandbox']);
      }
    }
  }
});

test('database configuration can disable sandbox or shorten its server-clamped lease', async () => {
  for (const seconds of [60, 900, 99999]) {
    const deps = dependencies({ purchases: [purchase({ environment: 'sandbox' })], rpc: async name => ({ error: null,
      data: name === 'reserve_billing_reconciliation'
        ? { reservations: [{ user_id: A, generation: '1' }], sandboxEnabled: true, sandboxLeaseSeconds: seconds } : { applied: true } }) });
    const snapshot = await (await createReconcileHandler(deps)(request())).json();
    assert.equal(Date.parse(snapshot.expiresAt), NOW + Math.min(seconds, 900) * 1000);
  }
  const deps = dependencies({ purchases: [purchase({ environment: 'sandbox' })], rpc: async name => ({ error: null,
    data: name === 'reserve_billing_reconciliation'
      ? { reservations: [{ user_id: A, generation: '1' }], sandboxEnabled: false } : { applied: true } }) });
  assert.deepEqual(await (await createReconcileHandler(deps)(request())).json(), effective(free()));
  assert.equal(deps.apiCalls.some(c => c.url.searchParams.get('environment') === 'sandbox'), false);
});

test('sandbox accelerated subscription periods and apply-time expiry cannot create an unbounded test grant', async () => {
  const deps = dependencies({ subscriptions: [subscription({ environment: 'sandbox', ends_at: NOW + 60_000, current_period_ends_at: NOW + 60_000 })] });
  assert.equal((await fetchBillingSnapshot(A, { ...deps, config: { ...config, environment: 'SANDBOX' } })).expiresAt,
    new Date(NOW + 60_000).toISOString());
  let now = NOW;
  const expiring = dependencies({ purchases: [purchase({ environment: 'sandbox' })], rpc: async name => {
    if (name === 'reserve_billing_reconciliation') return { data: { reservations: [{ user_id: A, generation: '1' }] }, error: null };
    now = NOW + 900_000;
    return { data: { applied: true }, error: null };
  } });
  expiring.now = () => now;
  assert.deepEqual(await (await createReconcileHandler(expiring)(request())).json(), effective(free('SANDBOX')));
});

test('endpoint uses the committed database snapshot, not a locally projected sandbox grant', async () => {
  const deps = dependencies({ purchases: [purchase({ environment: 'sandbox' })], rpc: async name => ({ error: null,
    data: name === 'reserve_billing_reconciliation' ? { reservations: [{ user_id: A, generation: '1' }], sandboxEnabled: true }
      : { applied: true, snapshots: [{ user_id: A, ...effective(free()) }] } }) });
  assert.deepEqual(await (await createReconcileHandler(deps)(request())).json(), effective(free()));
});

test('explicit sandbox pin verifies the production source but reports only its independent sandbox grant', async () => {
  const deps = dependencies({ config: { environment: 'SANDBOX' }, subscriptions: [subscription()], purchases: [purchase({ environment: 'sandbox' })] });
  assert.deepEqual(await (await createReconcileHandler(deps)(request())).json(), effective(paid('lifetime', 'SANDBOX')));
  assert.deepEqual(deps.calls.find(c => c.name === 'apply_billing_reconciliation').args.p_snapshots,
    [verified(A, paid(), paid('lifetime', 'SANDBOX'))]);
});

test('superseded reconciliation reserves and verifies fresh provider state before returning success', async () => {
  let generation = 0;
  let applies = 0;
  const waits = [];
  const deps = dependencies({
    subscriptions: () => generation === 1 ? [subscription()] : [],
    purchases: () => generation > 1 ? [purchase({ environment: 'sandbox' })] : [],
    rpc: async name => ({ error: null, data: name === 'reserve_billing_reconciliation'
      ? { reservations: [{ user_id: A, generation: String(++generation) }] }
      : ++applies === 1 ? { applied: false } : { applied: true } }),
  });
  deps.wait = async milliseconds => { waits.push(milliseconds); };
  const response = await createReconcileHandler(deps)(request());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), effective(paid('lifetime', 'SANDBOX')));
  const batches = deps.calls.filter(call => call.name === 'apply_billing_reconciliation');
  assert.equal(batches.length, 2);
  assert.equal(batches[0].args.p_snapshots[0].productId, 'monthly');
  assert.equal(batches[1].args.p_snapshots[0].isPremium, false);
  assert.equal(batches[1].args.p_snapshots[0].sandboxAccess.productId, 'lifetime');
  assert.equal(batches[1].args.p_reservations[0].generation, '2');
  assert.equal(waits.length, 1);
  assert.ok(waits[0] >= 150 && waits[0] < 250);
  assert.equal(deps.diagnostics.filter(log => log.code === 'generation_superseded').length, 1);
  assert.ok(!deps.diagnostics.some(log => log.level === 'error'));
});

test('two clients overlapping a webhook converge to three successful responses without stale writes', async () => {
  let generation = 0;
  let initialFetches = 0;
  let release;
  const together = new Promise(resolve => { release = resolve; });
  const processed = new Set();
  let committed;
  const rpc = async (name, args) => {
    if (name === 'reserve_billing_reconciliation') {
      if (processed.has(args.p_event_id)) return { error: null, data: { duplicate: true } };
      return { error: null, data: { reservations: [{ user_id: A, generation: String(++generation) }] } };
    }
    if (processed.has(args.p_event?.id)) return { error: null, data: { duplicate: true } };
    if (args.p_reservations[0].generation !== String(generation)) return { error: null, data: { applied: false } };
    committed = args.p_snapshots[0];
    if (args.p_event) processed.add(args.p_event.id);
    return { error: null, data: { applied: true } };
  };
  const override = async url => {
    if (url.pathname.endsWith('/subscriptions') && url.searchParams.get('environment') === 'production' && initialFetches < 3) {
      if (++initialFetches === 3) release();
      await together;
    }
  };
  const clients = [dependencies({ rpc, override, subscriptions: [subscription()] }), dependencies({ rpc, override, subscriptions: [subscription()] })];
  const callback = dependencies({ rpc, override, subscriptions: [subscription()] });
  const responses = await Promise.all([
    ...clients.map(deps => createReconcileHandler(deps)(request())),
    createWebhookHandler(callback)(webhook(event())),
  ]);
  assert.deepEqual(responses.map(response => response.status), [200, 200, 200]);
  assert.deepEqual(await responses[0].json(), effective(paid()));
  assert.deepEqual(await responses[1].json(), effective(paid()));
  assert.deepEqual(await responses[2].json(), { processed: true });
  assert.equal(processed.size, 1);
  assert.equal(committed.productId, 'monthly');
  assert.ok([...clients, callback].some(deps => deps.diagnostics.some(log => log.code === 'generation_superseded')));
});

test('repeated contention is bounded and returns retryable busy, never false verified access or 503', async () => {
  for (const viaWebhook of [false, true]) {
    const deps = dependencies({ subscriptions: [subscription()], rpc: async name => ({ error: null, data: name === 'reserve_billing_reconciliation'
      ? { reservations: [{ user_id: A, generation: '9' }] } : { applied: false } }) });
    const response = viaWebhook ? await createWebhookHandler(deps)(webhook(event())) : await createReconcileHandler(deps)(request());
    assert.equal(response.status, 409);
    assert.equal(response.headers.get('Retry-After'), '1');
    assert.deepEqual(await response.json(), { error: 'Billing verification is in progress. Please retry.', code: 'reconciliation_in_progress' });
    assert.equal(deps.calls.filter(call => call.name === 'reserve_billing_reconciliation').length, 3);
    assert.equal(deps.calls.filter(call => call.name === 'apply_billing_reconciliation').length, 3);
    assert.ok(!deps.diagnostics.some(log => log.level === 'error'));
    assert.ok(deps.diagnostics.some(log => log.code === 'reconciliation_busy' && log.http_status === 409));
  }
});

test('a webhook retry that finds its event completed acknowledges the duplicate without another fetch', async () => {
  let reserves = 0;
  const deps = dependencies({ subscriptions: [subscription()], rpc: async name => ({ error: null, data: name === 'reserve_billing_reconciliation'
    ? ++reserves === 1 ? { reservations: [{ user_id: A, generation: '1' }] } : { duplicate: true }
    : { applied: false } }) });
  const response = await createWebhookHandler(deps)(webhook(event()));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { duplicate: true });
  assert.equal(deps.calls.filter(call => call.name === 'apply_billing_reconciliation').length, 1);
  assert.equal(deps.apiCalls.filter(call => call.url.pathname.endsWith('/subscriptions')).length, 1);
});

test('a fresh provider failure after supersession remains a real 503 instead of busy or success', async () => {
  let generation = 0;
  const deps = dependencies({ subscriptions: [subscription()],
    override: url => generation > 1 && url.pathname.endsWith('/subscriptions') ? new Response('private provider body', { status: 500 }) : undefined,
    rpc: async name => ({ error: null, data: name === 'reserve_billing_reconciliation'
      ? { reservations: [{ user_id: A, generation: String(++generation) }] } : { applied: false } }),
  });
  const response = await createReconcileHandler(deps)(request());
  assert.equal(response.status, 503);
  assert.equal(deps.calls.filter(call => call.name === 'apply_billing_reconciliation').length, 1);
  assert.ok(deps.diagnostics.some(log => log.code === 'generation_superseded'));
  assert.ok(deps.diagnostics.some(log => log.level === 'error' && log.code === 'provider_http' && log.provider_http_status === 500));
});

test('database lock/serialization failures are not disguised as expected generation conflicts', async () => {
  for (const code of ['40P01', '40001', '55P03', '57014']) {
    const deps = dependencies({ subscriptions: [subscription()], rpc: async name => name === 'reserve_billing_reconciliation'
      ? { data: { reservations: [{ user_id: A, generation: '1' }] }, error: null }
      : { data: null, error: { code, message: `private database detail ${A}` } } });
    const response = await createReconcileHandler(deps)(request());
    assert.equal(response.status, 503);
    assert.equal(deps.calls.filter(call => call.name === 'reserve_billing_reconciliation').length, 1);
    assert.ok(deps.diagnostics.some(log => log.level === 'error' && log.stage === 'apply' && log.database_code === code));
    assert.ok(!deps.diagnostics.some(log => log.code === 'generation_superseded'));
  }
});

test('malformed apply responses fail rather than being retried or treated as contention', async () => {
  for (const result of [{}, { applied: 'false' }, { applied: true, snapshots: [{}] }]) {
    const deps = dependencies({ subscriptions: [subscription()], rpc: async name => ({ error: null, data: name === 'reserve_billing_reconciliation'
      ? { reservations: [{ user_id: A, generation: '1' }] } : result }) });
    const response = await createReconcileHandler(deps)(request());
    assert.equal(response.status, 503);
    assert.equal(deps.calls.filter(call => call.name === 'reserve_billing_reconciliation').length, 1);
    assert.ok(deps.diagnostics.some(log => log.code === 'database_response' && log.stage === 'apply'));
  }
});

test('contention retries cannot renew or escape the original deadline', async () => {
  const controller = new AbortController();
  const deps = dependencies({ subscriptions: [subscription()], rpc: async name => ({ error: null, data: name === 'reserve_billing_reconciliation'
    ? { reservations: [{ user_id: A, generation: '1' }] } : { applied: false } }) });
  deps.signal = controller.signal;
  deps.wait = async () => { controller.abort(new DOMException('private timeout message', 'TimeoutError')); };
  const response = await createReconcileHandler(deps)(request());
  assert.equal(response.status, 503);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(deps.calls.filter(call => call.name === 'reserve_billing_reconciliation').length, 1);
  assert.ok(deps.diagnostics.some(log => log.code === 'request_deadline'));
});

test('Auth infrastructure failures remain 503 while genuine invalid sessions remain 401', async () => {
  for (const error of [
    ...[0, 429, 500, 503].map(status => ({ status, message: 'private auth detail' })),
    { name: 'AuthRetryableFetchError', message: 'private transport detail' },
  ]) {
    const deps = dependencies({ auth: { data: { user: null }, error } });
    assert.equal((await createReconcileHandler(deps)(request())).status, 503);
    assert.ok(deps.diagnostics.some(log => log.code === 'auth_unavailable' && log.stage === 'auth'));
    assert.equal(deps.apiCalls.length, 0);
  }
  const invalid = dependencies({ auth: { data: { user: null }, error: { status: 401 } } });
  assert.equal((await createReconcileHandler(invalid)(request())).status, 401);
  assert.ok(!invalid.diagnostics.some(log => log.level === 'error'));
});

test('diagnostic failures cannot mask committed access, expected contention or a genuine provider error', async () => {
  for (const status of [200, 409, 503]) {
    const deps = dependencies({ subscriptions: [subscription()],
      ...(status === 409 ? { rpc: async name => ({ error: null, data: name === 'reserve_billing_reconciliation'
        ? { reservations: [{ user_id: A, generation: '1' }] } : { applied: false } }) } : {}),
      ...(status === 503 ? { override: () => new Response('private failure', { status: 500 }) } : {}),
    });
    deps.log = () => { throw new Error('private logger failure'); };
    const response = await createReconcileHandler(deps)(request());
    assert.equal(response.status, status);
    if (status === 200) assert.equal((await response.json()).isPremium, true);
    else assert.ok(!(await response.text()).includes('private'));
  }
});

test('sanitized diagnostics distinguish upstream errors without leaking request/provider/database data', async () => {
  const privateText = `${A} ${B} ${config.apiKey} ${config.webhookAuth} person@example.test transaction-private valid-session`;
  const deps = dependencies({ override: () => new Response(privateText, { status: 429 }) });
  const input = new Request('https://local/reconcile-billing', { method: 'POST',
    headers: { authorization: 'Bearer valid-session', 'X-Billing-Request-Id': privateText }, body: '{}' });
  const response = await createReconcileHandler(deps)(input);
  assert.equal(response.status, 503);
  const requestId = response.headers.get('X-Billing-Request-Id');
  assert.match(requestId, /^[a-f0-9-]{36}$/);
  assert.ok(deps.diagnostics.every(log => log.request_id === requestId && log.endpoint === 'reconcile'));
  assert.ok(deps.diagnostics.some(log => log.provider_http_status === 429 && log.provider_environment === 'PRODUCTION' && log.provider_operation === 'subscriptions'));
  const text = JSON.stringify(deps.diagnostics) + await response.text();
  for (const value of [A, B, config.apiKey, config.webhookAuth, 'person@example.test', 'transaction-private', 'valid-session']) assert.ok(!text.includes(value));
});

test('optional sandbox degradation is explicitly diagnosed without blocking verified production revocation', async () => {
  const deps = dependencies({ override: url => url.searchParams.get('environment') === 'sandbox'
    ? new Response('private sandbox failure', { status: 500 }) : undefined });
  const response = await createReconcileHandler(deps)(request());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), effective(free()));
  assert.ok(deps.diagnostics.some(log => log.level === 'warn' && log.code === 'sandbox_verification_deferred' && log.provider_http_status === 500));
  assert.ok(deps.calls.some(call => call.name === 'apply_billing_reconciliation' && call.args.p_snapshots[0].sandboxAccess === null));
});
