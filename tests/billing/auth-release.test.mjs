import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deferred, harness, loadTs, native, text } from '../map/harness.mjs';

const clock = { setTimeout, clearTimeout };
const recovery = await loadTs('features/auth/recovery.ts', {}, clock);
const session = (id = 'A', token = `app-${id}`) => ({ user: { id }, access_token: token });
const link = (token = 'recovery-A') => `cruizr://reset-password#type=recovery&access_token=${token}&refresh_token=refresh-${token}`;
const claims = (extra = {}) => ({ sub: 'A', session_id: 'recovery-session', exp: 2000,
  amr: [{ method: 'recovery', timestamp: 900 }], ...extra });

function recoveryFixture(options = {}) {
  let account = options.account ?? null;
  const listeners = new Set(), states = [], clients = [], calls = [];
  const accountAuth = {
    getSession: async () => ({ data: { session: account }, error: null }),
    onAuthStateChange(callback) {
      listeners.add(callback);
      return { data: { subscription: { unsubscribe() { listeners.delete(callback); } } } };
    },
  };
  function createAuth() {
    const index = clients.length;
    let stored = null;
    const auth = {
      async getClaims(token) {
        calls.push(['claims', token, index]);
        return options.getClaims ? options.getClaims(token, index) : { data: { claims: claims() }, error: null };
      },
      async getUser(token) {
        calls.push(['user', token, index]);
        return options.getUser ? options.getUser(token, index) : { data: { user: { id: 'A' } }, error: null };
      },
      async setSession(tokens) {
        calls.push(['set', tokens.access_token, index]);
        stored = session('A', tokens.access_token);
        if (options.setSession) return options.setSession(tokens, index);
        return { data: { session: stored }, error: null };
      },
      async getSession() { return { data: { session: stored }, error: null }; },
      async updateUser(value) {
        calls.push(['update', index]);
        assert.equal(value.password, 'new-password');
        return options.updateUser ? options.updateUser(index) : { data: { user: { id: 'A' } }, error: null };
      },
    };
    clients.push(auth);
    return auth;
  }
  let now = 1000000;
  const controller = recovery.createRecoveryController({ accountAuth, createAuth,
    onChange: state => states.push(state), now: () => now });
  return {
    controller, accountAuth, clients, calls, states,
    get state() { return states.at(-1) ?? { status: 'request' }; },
    get account() { return account; },
    get listeners() { return listeners.size; },
    time(value) { now = value; },
    identity(next, event = next ? 'SIGNED_IN' : 'SIGNED_OUT') {
      account = next;
      for (const callback of listeners) callback(event, next);
    },
  };
}

test('recovery parses native implicit query/fragments, rejects ambiguous routes and unsupported PKCE', () => {
  assert.equal(recovery.parseRecoveryLink(link()).access_token, 'recovery-A');
  assert.equal(recovery.parseRecoveryLink(link().replace('#', '?')).access_token, 'recovery-A');
  assert.equal(recovery.parseRecoveryLink(link().replace('://', ':///')).access_token, 'recovery-A');
  for (const raw of [link().replace('cruizr:', 'https:'), link().replace('reset-password', 'auth'),
    `${link()}&access_token=other`, link().replace('#', '?type=signup#'),
    link().replace('type=recovery', 'type=signup'), 'cruizr://reset-password',
    `${link()}&error_code=expired`, link().replace('recovery-A&', 'bad%0Atoken&')]) {
    assert.throws(() => recovery.parseRecoveryLink(raw), /invalid or expired/);
  }
  assert.throws(() => recovery.parseRecoveryLink('cruizr://reset-password?code=secret'), /does not support PKCE/);
  assert.equal(recovery.resetReturnPath(['/auth']), '/map');
  assert.equal(recovery.resetReturnPath('https://other.test'), '/map');
  assert.equal(recovery.resetReturnPath('/edit-profile'), '/edit-profile');
  assert.equal(recovery.recoveryLinkFromParams({ returnTo: '/auth' }), null);
  assert.deepEqual(recovery.parseRecoveryLink(recovery.recoveryLinkFromParams({ '#': link().split('#')[1] })),
    recovery.parseRecoveryLink(link()));
  assert.throws(() => recovery.recoveryLinkFromParams({ access_token: ['one', 'two'], type: 'recovery' }));
  assert.throws(() => recovery.parseRecoveryLink(recovery.recoveryLinkFromParams({ '#': link().split('#')[1], type: 'signup' })));
});

test('existing app session alone never authorizes recovery; verified same-account recovery is isolated', async () => {
  const app = session();
  const f = recoveryFixture({ account: app });
  await f.controller.update('new-password');
  assert.equal(f.calls.length, 0);
  f.identity(app, 'PASSWORD_RECOVERY');
  assert.equal(f.state.status, 'request', 'An event without an explicitly verified link is insufficient');
  await f.controller.open(link());
  assert.equal(f.state.status, 'ready');
  assert.equal(f.account, app);
  await f.controller.update('new-password');
  assert.equal(f.state.status, 'complete');
  assert.equal(f.account, app, 'Recovery never sets or replaces the persisted app session');
  await f.controller.update('new-password');
  assert.equal(f.calls.filter(([name]) => name === 'update').length, 1);
  f.controller.dispose();
  assert.equal(f.listeners, 0);
});

for (const invalid of [
  { name: 'signature failure', getClaims: async () => ({ data: null, error: new Error('secret-token') }) },
  { name: 'ordinary password session with forged URL marker', getClaims: async () => ({ data: { claims: claims({ amr: [{ method: 'password' }] }) } }) },
  { name: 'expired recovery', getClaims: async () => ({ data: { claims: claims({ exp: 999 }) } }) },
  { name: 'missing recovery session identity', getClaims: async () => ({ data: { claims: claims({ session_id: null }) } }) },
  { name: 'server rejected recovery user', getUser: async () => ({ data: { user: null }, error: new Error('secret-token') }) },
  { name: 'user mismatch', getUser: async () => ({ data: { user: { id: 'B' } }, error: null }) },
  { name: 'unrelated signed-in account', account: session('B') },
  { name: 'session establishment failed', setSession: async () => ({ data: { session: null }, error: new Error('secret-token') }) },
  { name: 'session refreshed while establishing', setSession: async () => ({ data: { session: session('A', 'other-token') }, error: null }) },
]) test(`recovery rejects ${invalid.name} without enabling password writes or leaking SDK errors`, async () => {
  const f = recoveryFixture(invalid);
  await f.controller.open(link());
  assert.equal(f.state.status, 'invalid');
  await f.controller.update('new-password');
  assert.equal(f.calls.some(([name]) => name === 'update'), false);
  assert.doesNotMatch(JSON.stringify(f.states), /secret-token|recovery-A|refresh-/);
  f.controller.dispose();
});

test('expired ready proof and server update failures fail closed', async () => {
  const f = recoveryFixture();
  await f.controller.open(link()); f.time(2000000);
  await f.controller.update('new-password');
  assert.equal(f.state.status, 'invalid');
  assert.equal(f.calls.some(([name]) => name === 'update'), false);
  f.controller.dispose();
  const g = recoveryFixture({ updateUser: async () => { throw new Error('secret-token'); } });
  await g.controller.open(link()); await g.controller.update('new-password');
  assert.equal(g.state.status, 'invalid');
  assert.doesNotMatch(JSON.stringify(g.states), /secret-token/);
  g.controller.dispose();
});

test('duplicate recovery deliveries and updates do not start concurrent writes; changed bootstrap identity invalidates proof', async () => {
  const pending = deferred();
  const f = recoveryFixture({ updateUser: () => pending.promise });
  await f.controller.open(link()); await f.controller.open(link());
  assert.equal(f.clients.length, 1);
  const update = f.controller.update('new-password');
  await new Promise(resolve => setImmediate(resolve));
  await f.controller.update('new-password');
  assert.equal(f.calls.filter(([name]) => name === 'update').length, 1);
  pending.resolve({ data: { user: { id: 'A' } }, error: null }); await update;
  assert.equal(f.state.status, 'complete'); f.controller.dispose();
  const g = recoveryFixture();
  await g.controller.open(link()); g.identity(session('B'), 'INITIAL_SESSION');
  await g.controller.update('new-password');
  assert.equal(g.state.status, 'invalid');
  assert.equal(g.calls.some(([name]) => name === 'update'), false); g.controller.dispose();
});

test('new links supersede verification and late isolated setSession; identity A-B-A invalidates all old proof', async () => {
  const pending = deferred();
  const f = recoveryFixture({ setSession: (_, index) => index === 0 ? pending.promise :
    { data: { session: session('A', 'new-link') }, error: null } });
  const old = f.controller.open(link());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.status, 'verifying');
  await f.controller.open(link('new-link'));
  assert.equal(f.state.status, 'ready');
  pending.resolve({ data: { session: session('A', 'recovery-A') }, error: null });
  await old;
  await f.controller.update('new-password');
  assert.deepEqual(f.calls.filter(([name]) => name === 'update'), [['update', 1]]);
  f.controller.dispose();
  const g = recoveryFixture({ account: session() });
  await g.controller.open(link());
  g.identity(session('B')); g.identity(session());
  await g.controller.update('new-password');
  assert.equal(g.state.status, 'invalid');
  assert.equal(g.calls.some(([name]) => name === 'update'), false);
  g.controller.dispose();
});

test('session transition or disposal during server verification/update suppresses stale completions', async () => {
  for (const stage of ['claims', 'update']) {
    const pending = deferred();
    const f = recoveryFixture(stage === 'claims' ? { getClaims: () => pending.promise } : { updateUser: () => pending.promise });
    const task = f.controller.open(link());
    if (stage === 'update') await task;
    const completion = stage === 'update' ? f.controller.update('new-password') : task;
    await new Promise(resolve => setImmediate(resolve));
    f.identity(session('B'));
    const count = f.states.length;
    f.controller.dispose();
    pending.resolve(stage === 'claims' ? { data: { claims: claims() }, error: null } : { data: { user: { id: 'A' } }, error: null });
    await completion;
    assert.equal(f.states.length, count);
    assert.equal(f.states.some(state => state.status === 'complete'), false);
  }
});

function button(host, label, last = false) {
  const matches = host.nodes(node => node.type === 'Pressable' && text(node) === label);
  assert.ok(matches.length, `Missing button ${label}: ${text(host.tree)}`);
  return matches[last ? matches.length - 1 : 0];
}
function input(host, placeholder, value) {
  const matches = host.nodes(node => node.type === 'TextInput' && node.props.placeholder === placeholder);
  assert.equal(matches.length, 1, placeholder);
  matches[0].props.onChangeText(value); host.render();
}

async function authFixture(options = {}) {
  const host = harness(), routes = [], calls = [], listeners = new Set();
  let currentSession = session(), focused = true;
  const auth = {
    onAuthStateChange(callback) { listeners.add(callback); return { data: { subscription: { unsubscribe() { listeners.delete(callback); } } } }; },
    getSession: async () => ({ data: { session: currentSession }, error: null }),
    signUp: async () => options.signUp ? options.signUp() : { data: { user: { id: 'A' }, session: currentSession }, error: null },
    signInWithPassword: async () => ({ data: { user: { id: 'A' }, session: currentSession }, error: null }),
  };
  const { default: Screen } = await loadTs('app/auth.tsx', {
    react: host.react, 'react/jsx-runtime': host.runtime, 'react-native': native,
    'expo-router': { useLocalSearchParams: () => options.params ?? {}, router: { replace: route => routes.push(route) } },
    '@react-navigation/native': { useIsFocused: () => focused },
    '@/components/MapDataProvider': { useMapData: () => ({ refresh: async id => { calls.push(['refresh', id]); } }) },
    '@/database/supabase': { supabase: { auth } }, '@/styles/homestyles': {},
    '@/utils/profileReadiness': { hasMapProfileData: row => Boolean((row?.username || row?.display_name) && row?.location_visibility), ensureProfileAndMembershipExists: async id => {
      calls.push(['ensure', id]);
      return options.ensure ? options.ensure() : { profile: { username: null, display_name: null, location_visibility: 'none' } };
    } },
  }, host.clock);
  host.setRoot(Screen);
  return { host, routes, calls,
    focus(value) { focused = value; host.invalidate(); },
    identity(next) { currentSession = next; for (const callback of listeners) callback(next ? 'SIGNED_IN' : 'SIGNED_OUT', next); host.render(); },
    async submit(signUp = true) {
      if (signUp) { button(host, 'Create account').props.onPress(); host.render(); }
      input(host, 'Email', 'same@example.test'); input(host, 'Password', 'new-password');
      if (signUp) input(host, 'Confirm password', 'new-password');
      const task = button(host, signUp ? 'Create account' : 'Sign in', true).props.onPress(); host.render();
      return task;
    },
  };
}

test('signup user without session only shows confirmation guidance, never initializes profile or navigates', async () => {
  const f = await authFixture({ signUp: async () => ({ data: { user: { id: 'A' }, session: null }, error: null }) });
  await f.submit(); await f.host.drain();
  assert.match(text(f.host.tree), /Check your email to confirm your account, then sign in/);
  assert.deepEqual(f.calls, []); assert.deepEqual(f.routes, []);
  f.host.unmount();
});

test('session signup initializes a private incomplete profile and explicitly enters onboarding', async () => {
  const f = await authFixture();
  await f.submit(); await f.host.drain();
  assert.deepEqual(f.calls, [['ensure', 'A'], ['refresh', 'A']]);
  assert.deepEqual(f.routes, ['/profile?onboarding=1']);
  f.host.unmount();
});

test('existing profile sign-in respects safe return paths; duplicate or external route params cannot redirect', async () => {
  for (const [redirectTo, destination] of [['/create', '/create'], [['/create'], '/map'], ['https://other.test', '/map']]) {
    const f = await authFixture({ params: { redirectTo }, ensure: () => ({ profile: { username: 'saved', location_visibility: 'none' } }) });
    await f.submit(false); await f.host.drain();
    assert.deepEqual(f.routes, [destination]); f.host.unmount();
  }
});

test('signup/profile failures and account switching while initializing never refresh or navigate a stale account', async () => {
  const pending = deferred();
  const f = await authFixture({ ensure: () => pending.promise });
  const task = f.submit(); await new Promise(resolve => setImmediate(resolve));
  f.identity(session('B')); f.identity(session());
  pending.resolve({ profile: { username: 'old' } }); await task; await f.host.drain();
  assert.deepEqual(f.calls, [['ensure', 'A']]); assert.deepEqual(f.routes, []);
  f.host.unmount();
  const g = await authFixture({ ensure: async () => { throw new Error('Profile unavailable'); } });
  await g.submit(); await g.host.drain();
  assert.match(text(g.host.tree), /Profile unavailable/); assert.deepEqual(g.routes, []); g.host.unmount();
  const h = await authFixture({ signUp: async () => ({ data: {}, error: new Error('Signup failed') }) });
  await h.submit(); await h.host.drain();
  assert.match(text(h.host.tree), /Signup failed/); assert.deepEqual(h.calls, []); h.host.unmount();
});

test('leaving auth while sign-in/profile initialization is pending suppresses navigation', async () => {
  const pending = deferred();
  const f = await authFixture({ ensure: () => pending.promise });
  const task = f.submit(false); await new Promise(resolve => setImmediate(resolve));
  f.focus(false);
  pending.resolve({ profile: { username: 'saved', location_visibility: 'none' } });
  await task; await f.host.drain();
  assert.deepEqual(f.calls, [['ensure', 'A']]); assert.deepEqual(f.routes, []); f.host.unmount();
});

async function resetFixture(options = {}) {
  const host = harness(), routes = [], requests = [], listeners = new Set();
  const f = recoveryFixture({ account: options.account });
  let focused = true, params = options.params ?? {}, urlCallback;
  const { default: Screen } = await loadTs('app/reset-password.tsx', {
    react: host.react, 'react/jsx-runtime': host.runtime,
    'react-native': { ...native, Linking: {
      getInitialURL: async () => options.initial ? options.initial() : null,
      addEventListener: (_, callback) => { urlCallback = callback; listeners.add(callback); return { remove() { listeners.delete(callback); } }; },
    } },
    'expo-router': { useLocalSearchParams: () => params, router: { replace: route => routes.push(route) } },
    '@react-navigation/native': { useIsFocused: () => focused },
    '@/features/auth/recovery': recovery,
    '@/features/auth/recoveryClient': { createRecoveryAuth: () => {
      const index = f.clients.length;
      // Obtain the same test auth behavior used by unit tests via an injected wrapper.
      let stored;
      const auth = {
        getClaims: async () => ({ data: { claims: claims({ exp: Math.floor(Date.now() / 1000) + 600 }) }, error: null }),
        getUser: async () => ({ data: { user: { id: 'A' } }, error: null }),
        setSession: async tokens => { stored = session('A', tokens.access_token); return { data: { session: stored }, error: null }; },
        getSession: async () => ({ data: { session: stored }, error: null }),
        updateUser: async () => { requests.push(['update', index]); return { data: { user: { id: 'A' } }, error: null }; },
      };
      f.clients.push(auth); return auth;
    } },
    '@/database/supabase': { supabase: { auth: { ...f.accountAuth,
      resetPasswordForEmail: async (email, config) => {
        requests.push(['email', email, config]);
        return options.request ? options.request() : { error: null };
      },
      updateUser() { assert.fail('Must never update the persisted app session'); },
    } } },
  }, host.clock);
  host.setRoot(Screen);
  return { host, routes, requests, f,
    get listeners() { return listeners.size; },
    warm(url) { urlCallback({ url }); host.render(); },
    params(next) { params = next; host.invalidate(); },
    focus(value) { focused = value; host.invalidate(); },
  };
}

test('reset signed in from Settings still requests email; thrown email failures recover and validate return route', async () => {
  const f = await resetFixture({ account: session(), params: { returnTo: ['/auth'] }, request: async () => { throw new Error('secret-token'); } });
  await f.host.drain();
  assert.doesNotMatch(text(f.host.tree), /Set a new password/);
  input(f.host, 'Email', 'same@example.test'); button(f.host, 'Send reset link').props.onPress(); await f.host.drain();
  assert.match(text(f.host.tree), /Could not send a reset email/);
  assert.doesNotMatch(text(f.host.tree), /secret-token/);
  assert.deepEqual(f.requests, [['email', 'same@example.test', { redirectTo: 'cruizr://reset-password' }]]);
  assert.equal(button(f.host, 'Send reset link').props.disabled, false);
  button(f.host, 'Go back').props.onPress(); assert.deepEqual(f.routes, ['/map']);
  f.host.unmount(); f.f.controller.dispose();
});

test('reset processes cold links, warm links, and warm-mount Expo fragment params; never accepts a generic event', async () => {
  for (const mode of ['cold', 'warm', 'params']) {
    const f = await resetFixture(mode === 'cold' ? { initial: () => link() } : mode === 'params' ? { params: { '#': link().split('#')[1] } } : {});
    if (mode === 'warm') f.warm(link());
    await f.host.drain();
    assert.match(text(f.host.tree), /Set a new password/);
    input(f.host, 'New password', 'short'); input(f.host, 'Confirm password', 'short');
    button(f.host, 'Update password').props.onPress(); f.host.render();
    assert.match(text(f.host.tree), /at least 8 characters/);
    input(f.host, 'New password', 'new-password'); input(f.host, 'Confirm password', 'new-password');
    button(f.host, 'Update password').props.onPress(); await f.host.drain();
    assert.match(text(f.host.tree), /Password updated/);
    assert.equal(f.requests.filter(([name]) => name === 'update').length, 1);
    f.host.unmount(); assert.equal(f.listeners, 0); f.f.controller.dispose();
  }
});

test('warm delivery supersedes delayed initial URL and blur invalidates proof without replay on refocus', async () => {
  const initial = deferred();
  const f = await resetFixture({ initial: () => initial.promise });
  f.warm(link('latest')); await f.host.drain();
  initial.resolve('cruizr://reset-password?code=unsupported'); await f.host.drain();
  assert.match(text(f.host.tree), /Set a new password/);
  assert.doesNotMatch(text(f.host.tree), /PKCE/);
  f.focus(false); f.focus(true); await f.host.drain();
  assert.doesNotMatch(text(f.host.tree), /Set a new password/);
  assert.equal(f.listeners, 1);
  f.host.unmount(); f.f.controller.dispose();
});

test('route recovery params are not replayed on refocus; invalid params and unsupported code never enable update', async () => {
  const f = await resetFixture({ params: { '#': link().split('#')[1] } });
  await f.host.drain(); assert.match(text(f.host.tree), /Set a new password/);
  f.focus(false); f.focus(true); await f.host.drain();
  assert.doesNotMatch(text(f.host.tree), /Set a new password/);
  f.params({ code: 'unsupported' }); await f.host.drain();
  assert.match(text(f.host.tree), /does not support PKCE/);
  f.params({ type: 'recovery', access_token: ['one', 'two'], refresh_token: 'three' }); await f.host.drain();
  assert.match(text(f.host.tree), /invalid or expired/);
  assert.equal(f.requests.some(([name]) => name === 'update'), false);
  f.host.unmount(); f.f.controller.dispose();
});

test('email reset response cannot overwrite a subsequently verified recovery link or an unfocused screen', async () => {
  const pending = deferred();
  const f = await resetFixture({ request: () => pending.promise });
  input(f.host, 'Email', 'same@example.test'); button(f.host, 'Send reset link').props.onPress();
  f.warm(link()); await f.host.drain();
  pending.resolve({ error: null }); await f.host.drain();
  assert.match(text(f.host.tree), /Set a new password/);
  assert.doesNotMatch(text(f.host.tree), /If an account exists/);
  f.focus(false); f.host.unmount(); f.f.controller.dispose();
});

test('profile initialization uses nullable usernames without email access, private defaults, preserves existing and concurrent rows', async () => {
  for (const mode of ['new', 'existing', 'concurrent', 'select-failure', 'insert-failure']) {
    const calls = [];
    const saved = { id: 'A', username: 'saved', location_visibility: 'friends' };
    const { ensureMinimalProfileExists, hasMapProfileData } = await loadTs('utils/profileReadiness.ts', {
      '@/database/supabase': { supabase: {
        auth: new Proxy({}, { get() { assert.fail('Email must not be consulted to create a public identifier'); } }),
        from(table) {
          assert.equal(table, 'profiles');
          const query = {
            select() { return query; }, eq(_, id) { assert.equal(id, 'A'); return query; },
            maybeSingle: async () => ({ data: mode === 'existing' ? saved : null,
              error: mode === 'select-failure' ? new Error('select failed') : null }),
            upsert: async (payload, options) => {
              calls.push([payload, options]); return { error: mode === 'insert-failure' ? new Error('insert failed') : null };
            },
            single: async () => ({ data: mode === 'concurrent' ? saved : calls[0][0], error: null }),
          };
          return query;
        },
      } },
    }, clock);
    if (mode.endsWith('failure')) {
      await assert.rejects(ensureMinimalProfileExists('A', 'same@example.test'), /failed/); continue;
    }
    const row = await ensureMinimalProfileExists('A', 'same@example.test');
    if (mode === 'existing') { assert.equal(row, saved); assert.equal(calls.length, 0); }
    else {
      assert.deepEqual(calls[0], [{ id: 'A', username: null, display_name: null, location_visibility: 'none', photo_url: null },
        { onConflict: 'id', ignoreDuplicates: true }]);
      assert.equal(hasMapProfileData(row), mode === 'concurrent');
      if (mode === 'concurrent') assert.equal(row, saved);
    }
  }
});
