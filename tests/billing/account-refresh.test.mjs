import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';
import { createAccountSession } from '../../features/billing/accountSession.ts';
import * as membershipAccess from '../../features/billing/membershipAccess.ts';
import * as purchaseFlow from '../../features/billing/purchaseFlow.ts';

const cacheKey = 'carmeet:user-account:v1';
const none = { isPremium: false, environment: 'PRODUCTION', productId: null, expiresAt: null, accessScope: 'none' };
const { outputText } = ts.transpileModule(
  await readFile(new URL('../../components/UserAccountProvider.tsx', import.meta.url), 'utf8'),
  {
    fileName: 'UserAccountProvider.tsx',
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
  },
);
const evaluateProvider = new Function('exports', 'require', outputText);

function fixture(response) {
  const lease = {
    isPremium: true, environment: 'SANDBOX', productId: 'monthly', accessScope: 'sandbox',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  };
  const membership = { user_id: 'A', plan: 'free', status: 'active' };
  const initialAccount = {
    userId: 'A', email: null, membershipPlan: 'free', membershipStatus: 'active',
    membership, sandboxAccess: lease, isPremium: true, updatedAt: new Date().toISOString(),
  };
  const initialCache = JSON.stringify(initialAccount);
  const cache = new Map([[cacheKey, initialCache]]);
  const accountWrites = [];
  const storageWrites = [];
  const states = [];
  let stateIndex = 0;
  let value;
  let rpcCalls = 0;
  const context = { Provider: Symbol('UserAccountContext.Provider') };
  const react = {
    createContext: () => context,
    useContext: () => value,
    useState(initial) {
      const index = stateIndex++;
      states[index] = index === 0 ? initialAccount : initial;
      return [states[index], next => {
        states[index] = typeof next === 'function' ? next(states[index]) : next;
        if (index === 0) accountWrites.push(states[index]);
      }];
    },
    useRef: current => ({ current }),
    useCallback: callback => callback,
    useMemo: calculate => calculate(),
    // Skip hydration, auth subscriptions and timers; exercise only the captured refresh callback.
    useEffect() {},
    createElement(type, props) {
      assert.equal(type, context.Provider);
      value = props.value;
      return null;
    },
  };
  const dependencies = {
    react,
    'react-native': { AppState: {} },
    '@react-native-async-storage/async-storage': {
      async setItem(key, item) { storageWrites.push(['set', key, item]); cache.set(key, item); },
      async removeItem(key) { storageWrites.push(['remove', key]); cache.delete(key); },
    },
    '@/utils/profileReadiness': {
      async ensureProfileAndMembershipExists(uid) {
        assert.equal(uid, 'A');
        return { membership };
      },
    },
    '@/database/supabase': {
      supabase: {
        auth: { async getSession() { return { data: { session: { user: { id: 'A' } } } }; } },
        async rpc(name) {
          assert.equal(name, 'get_my_billing_access');
          rpcCalls++;
          return response;
        },
      },
    },
    '@/features/billing/billingService': {},
    '@/features/billing/membershipAccess': membershipAccess,
    '@/features/billing/purchaseFlow': purchaseFlow,
    '@/features/billing/accountSession': {
      createAccountSession() {
        const session = createAccountSession();
        session.setUser('A');
        return session;
      },
    },
  };
  const exports = {};
  evaluateProvider(exports, name => {
    assert.ok(Object.hasOwn(dependencies, name), `Unexpected require: ${name}`);
    return dependencies[name];
  });
  exports.UserAccountProvider({ children: null });
  assert.equal(value.account, initialAccount);
  assert.equal(value.accessScope, 'sandbox');
  return {
    refresh: value.refreshAccount, initialAccount, initialCache, cache, accountWrites, storageWrites,
    get account() { return states[0]; },
    get refreshing() { return states[2]; },
    get rpcCalls() { return rpcCalls; },
  };
}

test('access RPC errors propagate unchanged without overwriting the previous bounded lease or cache', async () => {
  const error = { code: 'XX000', message: 'Billing access database failure', details: '', hint: '' };
  for (const data of [null, none]) {
    const f = fixture({ data, error });
    await assert.rejects(f.refresh(), failure => failure === error);
    assert.equal(f.rpcCalls, 1);
    assert.equal(f.account, f.initialAccount);
    assert.equal(membershipAccess.hasSandboxAccess(f.account.sandboxAccess), true);
    assert.equal(f.cache.get(cacheKey), f.initialCache);
    assert.deepEqual(f.accountWrites, []);
    assert.deepEqual(f.storageWrites, []);
    assert.equal(f.refreshing, false);
  }
});

test('successful explicit none clears the previous sandbox access in account and cache', async () => {
  const f = fixture({ data: none, error: null });
  const next = await f.refresh();
  assert.equal(f.rpcCalls, 1);
  assert.equal(next.userId, 'A');
  assert.equal(next.sandboxAccess, null);
  assert.equal(next.isPremium, false);
  assert.equal(f.account, next);
  assert.deepEqual(f.accountWrites, [next]);
  assert.deepEqual(f.storageWrites, [['set', cacheKey, JSON.stringify(next)]]);
  assert.deepEqual(JSON.parse(f.cache.get(cacheKey)), next);
  assert.equal(f.refreshing, false);
});

test('successful valid sandbox access publishes the new bounded lease to account and cache', async () => {
  const lease = {
    isPremium: true, environment: 'SANDBOX', productId: 'yearly', accessScope: 'sandbox',
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
  };
  const f = fixture({ data: lease, error: null });
  const next = await f.refresh();
  assert.equal(f.rpcCalls, 1);
  assert.deepEqual(next.sandboxAccess, lease);
  assert.equal(next.isPremium, true);
  assert.equal(next.membershipPlan, 'free');
  assert.equal(membershipAccess.hasSandboxAccess(next.sandboxAccess), true);
  assert.equal(f.account, next);
  assert.deepEqual(f.accountWrites, [next]);
  assert.deepEqual(f.storageWrites, [['set', cacheKey, JSON.stringify(next)]]);
  assert.deepEqual(JSON.parse(f.cache.get(cacheKey)), next);
  assert.equal(f.refreshing, false);
});

test('refreshBillingAccount does not retry a real provider access database failure', async () => {
  const error = { code: 'XX000', message: 'Billing access database failure' };
  const f = fixture({ data: null, error });
  await assert.rejects(purchaseFlow.refreshBillingAccount({
    userId: 'A', authenticatedUserId: async () => 'A', refresh: f.refresh,
  }), failure => failure === error);
  assert.equal(f.rpcCalls, 1);
  assert.equal(f.account, f.initialAccount);
  assert.equal(f.cache.get(cacheKey), f.initialCache);
  assert.deepEqual(f.accountWrites, []);
  assert.deepEqual(f.storageWrites, []);
});
