import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';
import { createClient } from '@supabase/supabase-js';

const source = await readFile(new URL('../../features/location/locationTracking.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
});
const key = 'cruizr:location-tracking-mode';
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = () => new Promise(resolve => setImmediate(resolve));
function session(user = 'A', id = `session-${user}`, revision = 1) {
  return { user: { id: user }, access_token: `e30.${Buffer.from(JSON.stringify({ session_id: id })).toString('base64url')}.${user}-${revision}` };
}
const saved = (user = 'A', id = `session-${user}`) => JSON.stringify({ version: 1, mode: 'always', userId: user, sessionId: id });
const position = (coords = {}) => ({ data: { locations: [{ coords: { latitude: 12, longitude: 34, heading: 90, speed: 2, ...coords } }] } });

function fixture(options = {}) {
  let auth = options.session === undefined ? session() : options.session;
  let listener, task, started = options.started ?? false, activeNative = 0, maxNative = 0;
  let sessionReads = 0;
  const store = new Map(options.preference === undefined ? [] : [[key, options.preference]]);
  const calls = [], dispatches = [], timers = new Map();
  const hooks = { ...options };
  async function native(name, action) {
    calls.push(name); activeNative++; maxNative = Math.max(maxNative, activeNative);
    try { await hooks[name]?.(); return action(); }
    finally { activeNative--; }
  }
  const deps = {
    '@react-native-async-storage/async-storage': {
      async getItem(k) { await hooks.read?.(); return store.get(k) ?? null; },
      async setItem(k, value) { calls.push(['save', JSON.parse(value)]); await hooks.write?.(value); store.set(k, value); },
    },
    'react-native': { Platform: { OS: options.platform ?? 'ios' } },
    'expo-task-manager': { isTaskDefined: () => false, defineTask(_name, callback) { task = callback; } },
    'expo-location': {
      PermissionStatus: { GRANTED: 'granted' }, Accuracy: { Balanced: 3 },
      async getForegroundPermissionsAsync() { calls.push('foreground'); return hooks.foreground ? hooks.foreground() : { status: 'granted' }; },
      async getBackgroundPermissionsAsync() { calls.push('background'); return hooks.background ? hooks.background() : { status: 'granted' }; },
      async requestBackgroundPermissionsAsync() { calls.push('permission'); return hooks.permission ? hooks.permission() : { status: 'granted' }; },
      hasStartedLocationUpdatesAsync: () => native('has', () => started),
      startLocationUpdatesAsync: () => native('start', () => { started = true; }),
      stopLocationUpdatesAsync: () => native('stop', () => { started = false; }),
    },
    '@/database/supabase': { supabase: {
      auth: {
        onAuthStateChange(callback) { assert.equal(listener, undefined); listener = callback; return { data: { subscription: { unsubscribe() {} } } }; },
        async getSession() {
          sessionReads++;
          if (hooks.getSession) return hooks.getSession(sessionReads, auth);
          return { data: { session: auth }, error: null };
        },
        async getUser(token) {
          calls.push(['verify', token]);
          if (hooks.getUser) return hooks.getUser(token);
          return { data: { user: auth?.access_token === token ? auth.user : null }, error: null };
        },
      },
      from(table) {
        if (hooks.from) return hooks.from(table);
        return { upsert(body) {
          const request = { table, body, headers: {}, signal: null };
          const builder = {
            setHeader(name, value) { request.headers[name] = value; return builder; },
            abortSignal(signal) { request.signal = signal; return builder; },
            then(resolve, reject) {
              assert.equal(request.headers.Authorization?.startsWith('Bearer '), true);
              assert.ok(request.signal);
              dispatches.push(request);
              Promise.resolve(hooks.dispatch ? hooks.dispatch(request) : { error: null }).then(resolve, reject);
            },
          };
          hooks.build?.(request);
          return builder;
        } };
      },
    } },
  };
  const exports = {};
  new Function('exports', 'require', 'setTimeout', 'clearTimeout', outputText)(exports, name => {
    assert.ok(Object.hasOwn(deps, name), name); return deps[name];
  }, (callback, delay) => {
    const timer = setTimeout(() => { timers.delete(timer); callback(); }, delay);
    timers.set(timer, callback); return timer;
  }, timer => { timers.delete(timer); clearTimeout(timer); });
  return { ...exports, hooks, calls, dispatches, store, timers,
    get started() { return started; }, get maxNative() { return maxNative; },
    get auth() { return auth; }, get task() { return task; },
    identity(next, event = next ? 'SIGNED_IN' : 'SIGNED_OUT') { auth = next; listener(event, next); },
    silentIdentity(next) { auth = next; },
    async timeout() {
      for (const [timer, callback] of [...timers]) {
        if (!timers.has(timer)) continue;
        clearTimeout(timer); timers.delete(timer); callback(); await flush();
      }
    },
  };
}

test('explicit consent binds exact user/session, survives cold boot and does not reprompt allowed permission', async () => {
  const f = fixture();
  f.syncLocationTrackingAccount('A', 'root-session-A');
  assert.deepEqual(await f.setLocationTrackingMode('always', 'A'), { mode: 'always', denied: false });
  assert.equal(await f.getLocationTrackingMode(), 'always');
  assert.equal(f.store.get(key), saved());
  assert.equal(f.started, true);
  assert.equal(f.calls.includes('permission'), false);
  await f.setLocationTrackingMode('always');
  assert.equal(f.calls.filter(call => call === 'start').length, 1);
  const cold = fixture({ preference: f.store.get(key), started: true });
  await cold.task(position());
  assert.equal(cold.dispatches.length, 1);
  assert.equal(cold.dispatches[0].body.user_id, 'A');
  assert.equal(cold.dispatches[0].headers.Authorization, `Bearer ${cold.auth.access_token}`);
  assert.equal(f.timers.size + cold.timers.size, 0);
});

test('legacy global always, invalid records and other owners never auto-share on cold task boot', async () => {
  for (const preference of ['always', '"always"', '{broken', saved('B'), saved('A', 'old-session')]) {
    const f = fixture({ preference, started: true });
    await f.task(position());
    assert.equal(f.dispatches.length, 0, preference);
    assert.equal(f.started, false, preference);
    assert.equal(await f.getLocationTrackingMode(), 'while_using');
    assert.equal(JSON.parse(f.store.get(key)).mode, 'while_using');
    assert.equal(f.timers.size, 0);
  }
  const unknown = fixture({ session: null, preference: 'always', started: true });
  await unknown.task(position());
  assert.equal(unknown.started, false);
  assert.equal(unknown.dispatches.length, 0);
});

test('while_using and public stop cancel pending permission without waiting for the prompt', async () => {
  for (const stop of ['set', 'stop']) {
    const permission = deferred();
    const f = fixture({ background: async () => ({ status: 'undetermined' }), permission: () => permission.promise });
    const enabling = f.setLocationTrackingMode('always', 'A');
    await flush();
    assert.ok(f.calls.includes('permission'));
    if (stop === 'set') await f.setLocationTrackingMode('while_using');
    else await f.stopBackgroundLocationTracking();
    assert.deepEqual(await enabling, { mode: 'while_using', denied: false });
    permission.resolve({ status: 'granted' }); await flush();
    assert.equal(f.calls.includes('start'), false);
    assert.equal(JSON.parse(f.store.get(key)).mode, 'while_using');
    assert.equal(f.timers.size, 0);
  }
});

test('auth events cancel pending starts before root catches up, including A-B-A and same UID new login', async () => {
  for (const transition of ['signout', 'A-B-A', 'same-user']) {
    const permission = deferred();
    const f = fixture({ background: async () => ({ status: 'undetermined' }), permission: () => permission.promise });
    f.syncLocationTrackingAccount('A', 1);
    const enabling = f.setLocationTrackingMode('always', 'A'); await flush();
    if (transition === 'signout') f.identity(null);
    else if (transition === 'A-B-A') { f.identity(session('B')); f.identity(session()); }
    else f.identity(session('A', 'new-login'));
    assert.equal((await enabling).mode, 'while_using');
    permission.resolve({ status: 'granted' }); await flush();
    assert.equal(f.started, false);
    assert.equal(f.calls.includes('start'), false);
    assert.equal(JSON.parse(f.store.get(key)).mode, 'while_using');
  }
});

test('root session epochs synchronously invalidate work even when auth still reports the same UID', async () => {
  const permission = deferred();
  const f = fixture({ background: async () => ({ status: 'undetermined' }), permission: () => permission.promise });
  f.syncLocationTrackingAccount('A', 1);
  const old = f.setLocationTrackingMode('always'); await flush();
  f.syncLocationTrackingAccount('A', 2);
  assert.equal((await old).mode, 'while_using');
  permission.resolve({ status: 'granted' }); await flush();
  assert.equal(f.started, false);
  f.hooks.background = async () => ({ status: 'granted' });
  assert.equal((await f.setLocationTrackingMode('always', 'A')).mode, 'always');
  f.syncLocationTrackingAccount('A', 2); await flush();
  assert.equal(f.started, true);
});

test('native start/stop are serialized and late start cannot undo newer stop or deletion', async () => {
  const start = deferred();
  const f = fixture({ start: () => start.promise });
  const enabling = f.setLocationTrackingMode('always'); await flush();
  assert.ok(f.calls.includes('start'));
  const stopping = f.stopBackgroundLocationTracking();
  await flush();
  assert.equal(JSON.parse(f.store.get(key)).mode, 'while_using');
  assert.equal(f.calls.includes('stop'), false);
  f.identity(null);
  start.resolve();
  assert.equal((await enabling).mode, 'while_using');
  await stopping; await flush();
  assert.equal(f.started, false);
  assert.equal(f.maxNative, 1);
  assert.equal(await f.getLocationTrackingMode(), 'while_using');
});

test('a timed-out native start revokes consent immediately and stops when native finally resolves', async () => {
  const start = deferred();
  const f = fixture({ start: () => start.promise });
  const enabling = f.setLocationTrackingMode('always'); await flush();
  assert.ok(f.calls.includes('start'));
  await f.timeout();
  assert.equal(JSON.parse(f.store.get(key)).mode, 'while_using');
  const delivery = f.task(position()); await flush();
  assert.equal(f.dispatches.length, 0);
  start.resolve();
  assert.equal((await enabling).mode, 'while_using');
  await delivery;
  await flush();
  assert.equal(f.started, false);
  assert.equal(f.maxNative, 1);
  assert.equal(f.timers.size, 0);
});

test('new account enable waits for old native work without inheriting consent', async () => {
  const start = deferred(); let attempts = 0;
  const f = fixture({ start: () => ++attempts === 1 ? start.promise : undefined });
  const first = f.setLocationTrackingMode('always', 'A'); await flush();
  f.identity(session('B')); f.syncLocationTrackingAccount('B', 2);
  const next = f.setLocationTrackingMode('always', 'B'); await flush();
  assert.equal(attempts, 1);
  start.resolve();
  assert.equal((await first).mode, 'while_using');
  assert.equal((await next).mode, 'always');
  assert.equal(f.started, true);
  assert.equal(f.store.get(key), saved('B'));
  assert.equal(f.maxNative, 1);
});

test('get/set verify actual auth rather than stale root account and reject wrong expected owner', async () => {
  const f = fixture({ preference: saved(), started: true });
  f.syncLocationTrackingAccount('A'); await flush();
  f.silentIdentity(session('B'));
  assert.equal(await f.getLocationTrackingMode(), 'while_using');
  assert.equal((await f.setLocationTrackingMode('always', 'A')).mode, 'while_using');
  assert.equal(f.started, false);
  f.syncLocationTrackingAccount('B');
  assert.equal((await f.setLocationTrackingMode('always', 'A')).mode, 'while_using');
  assert.equal(f.calls.includes('permission'), false);
  assert.equal((await f.setLocationTrackingMode('always', 'B')).mode, 'always');
});

test('same session token refresh preserves consent but a new login revokes it', async () => {
  const f = fixture({ preference: saved(), started: true }); await flush();
  f.identity(session('A', 'session-A', 2), 'TOKEN_REFRESHED');
  assert.equal(await f.getLocationTrackingMode(), 'always');
  await f.task(position());
  assert.equal(f.dispatches[0].headers.Authorization, `Bearer ${f.auth.access_token}`);
  f.identity(session('A', 'new-login')); await flush();
  assert.equal(await f.getLocationTrackingMode(), 'while_using');
  assert.equal(f.started, false);
});

test('token refresh during an auth read does not revoke same-session consent', async () => {
  const pending = deferred();
  const f = fixture({ preference: saved(), started: true }); await flush();
  const old = f.auth;
  f.hooks.getSession = () => pending.promise;
  f.hooks.getUser = async () => ({ data: { user: { id: 'A' } }, error: null });
  const reading = f.getLocationTrackingMode();
  f.identity(session('A', 'session-A', 2), 'TOKEN_REFRESHED');
  pending.resolve({ data: { session: old }, error: null });
  assert.equal(await reading, 'always');
  assert.equal(f.started, true);
  assert.equal(f.store.get(key), saved());
});

test('a bearer refresh at the final background preflight skips only that sample, not consent', async () => {
  const f = fixture({ preference: saved(), started: true }); await flush();
  let reads = 0;
  f.hooks.getSession = (_read, auth) => {
    if (++reads === 2) {
      f.identity(session('A', 'session-A', 2), 'TOKEN_REFRESHED');
      return { data: { session: f.auth }, error: null };
    }
    return { data: { session: auth }, error: null };
  };
  await f.task(position());
  assert.equal(f.dispatches.length, 0);
  assert.equal(f.started, true);
  assert.equal(await f.getLocationTrackingMode(), 'always');
  await f.task(position());
  assert.equal(f.dispatches.length, 1);
});

test('late cold hydration cannot overwrite a newer auth event or a newer checked session', async () => {
  for (const event of [true, false]) {
    const initial = deferred();
    const f = fixture({ preference: saved('B'), started: true,
      getSession: (read, auth) => read === 1 ? initial.promise : { data: { session: auth }, error: null } });
    if (event) f.identity(session('B'));
    else f.silentIdentity(session('B'));
    const first = await f.getLocationTrackingMode();
    initial.resolve({ data: { session: session() }, error: null }); await flush();
    assert.equal(await f.getLocationTrackingMode(), first);
    assert.equal(first, 'always');
    assert.equal(f.started, true);
  }
});

test('background uses finite coordinates and normalizes optional nonfinite values', async () => {
  const f = fixture({ preference: saved(), started: true });
  for (const coords of [{ latitude: NaN }, { longitude: Infinity }, { latitude: 91 }, { longitude: -181 }]) await f.task(position(coords));
  assert.equal(f.dispatches.length, 0);
  await f.task(position({ heading: NaN, speed: Infinity }));
  assert.equal(f.dispatches.length, 1);
  assert.equal(f.dispatches[0].body.heading, null);
  assert.equal(f.dispatches[0].body.speed, null);
});

test('background checks bearer and cannot dispatch after auth or preference awaits become stale', async () => {
  for (const stage of ['user', 'read', 'session']) {
    const pending = deferred();
    const f = fixture({ preference: saved(), started: true }); await flush();
    if (stage === 'user') f.hooks.getUser = () => pending.promise;
    if (stage === 'read') f.hooks.read = () => pending.promise;
    if (stage === 'session') f.hooks.getSession = () => pending.promise;
    const delivery = f.task(position()); await flush();
    f.identity(session('B'));
    await delivery;
    pending.resolve(stage === 'user' ? { data: { user: { id: 'A' } }, error: null }
      : { data: { session: session() }, error: null });
    await flush();
    assert.equal(f.dispatches.length, 0, stage);
    assert.equal(f.started, false, stage);
    assert.equal(f.timers.size, 0);
  }
  const wrong = fixture({ preference: saved(), started: true, getUser: async () => ({ data: { user: { id: 'B' } }, error: null }) });
  await wrong.task(position());
  assert.equal(wrong.dispatches.length, 0);
  assert.equal(wrong.started, false);
});

test('checked bearer is pinned even if the client auth provider changes at request construction', async () => {
  const f = fixture({ preference: saved(), started: true });
  const bearer = f.auth.access_token;
  f.hooks.build = () => f.silentIdentity(session('B'));
  await f.task(position());
  assert.equal(f.dispatches.length, 1);
  assert.equal(f.dispatches[0].body.user_id, 'A');
  assert.equal(f.dispatches[0].headers.Authorization, `Bearer ${bearer}`);
});

test('installed Supabase SDK preserves the checked bearer through an asynchronous cross-account provider race', async () => {
  const provider = deferred(), requests = [];
  const client = createClient('https://supabase.example.test', 'fake-public-key', {
    accessToken: () => provider.promise,
    global: { fetch: async (url, init) => {
      requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
      return new Response(null, { status: 201 });
    } },
  });
  const f = fixture({ preference: saved(), started: true, from: table => client.from(table) });
  const bearer = f.auth.access_token;
  const delivery = f.task(position()); await flush();
  assert.equal(requests.length, 0);
  provider.resolve(session('B').access_token);
  await delivery;
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers.get('Authorization'), `Bearer ${bearer}`);
  assert.equal(requests[0].body.user_id, 'A');
  assert.equal(f.timers.size, 0);
});

test('an auth event at request construction cancels dispatch before the builder executes', async () => {
  const f = fixture({ preference: saved(), started: true });
  f.hooks.build = () => f.identity(session('B'));
  await f.task(position()); await flush();
  assert.equal(f.dispatches.length, 0);
  assert.equal(f.started, false);
});

test('failed disable persistence cannot reauthorize background callbacks or getters', async () => {
  const f = fixture();
  await f.setLocationTrackingMode('always');
  f.hooks.write = async () => { throw new Error('storage unavailable'); };
  await assert.rejects(f.stopBackgroundLocationTracking(), /storage unavailable/);
  assert.equal(f.store.get(key), saved());
  assert.equal(f.started, false);
  await f.task(position());
  assert.equal(f.dispatches.length, 0);
  assert.equal(await f.getLocationTrackingMode(), 'while_using');
  delete f.hooks.write;
  assert.equal((await f.setLocationTrackingMode('always')).mode, 'always');
  await f.task(position());
  assert.equal(f.dispatches.length, 1);
});

test('empty headless callbacks still stop an unauthorized or unconsented task', async () => {
  for (const preference of ['always', saved('B')]) {
    const f = fixture({ preference, started: true });
    await f.task({ data: { locations: [] } });
    assert.equal(f.started, false);
    assert.equal(f.dispatches.length, 0);
  }
});

test('in-flight background dispatch is aborted on stop and bounded on timeout', async () => {
  for (const operation of ['stop', 'timeout']) {
    const f = fixture({ preference: saved(), started: true, dispatch: () => new Promise(() => {}) });
    const delivery = f.task(position()); await flush();
    assert.equal(f.dispatches.length, 1);
    if (operation === 'stop') await f.stopBackgroundLocationTracking();
    else await f.timeout();
    await delivery;
    assert.equal(f.dispatches[0].signal.aborted, true);
    assert.equal(f.started, false);
    assert.equal(JSON.parse(f.store.get(key)).mode, 'while_using');
    assert.equal(f.timers.size, 0);
  }
});

test('headless cleanup has a deadline even when a disable write never resolves', async () => {
  const write = deferred();
  const f = fixture({ preference: 'always', started: true, write: () => write.promise });
  const delivery = f.task(position()); await flush();
  assert.equal(f.started, false);
  await f.timeout();
  await delivery;
  assert.equal(f.timers.size, 0);
  assert.equal(f.dispatches.length, 0);
  write.resolve(); await flush();
  assert.equal(f.timers.size, 0);
});

test('a missing stable auth session ID cannot receive or restore consent', async () => {
  const f = fixture({ session: { user: { id: 'A' }, access_token: 'opaque-unknown-session' }, preference: saved(), started: true });
  assert.equal((await f.setLocationTrackingMode('always', 'A')).mode, 'while_using');
  await f.task(position()); await flush();
  assert.equal(f.dispatches.length, 0);
  assert.equal(f.started, false);
});

test('a failed native stop rejects, retains the revocation fence and permits retry', async () => {
  const f = fixture();
  await f.setLocationTrackingMode('always');
  f.hooks.stop = async () => { throw new Error('native stop failed'); };
  await assert.rejects(f.stopBackgroundLocationTracking(), /native stop failed/);
  await f.task(position());
  assert.equal(f.dispatches.length, 0);
  assert.equal(await f.getLocationTrackingMode(), 'while_using');
  delete f.hooks.stop;
  await f.stopBackgroundLocationTracking();
  assert.equal(f.started, false);
});

test('a revoked task retries a transient native stop failure without restoring sharing', async () => {
  const f = fixture();
  await f.setLocationTrackingMode('always');
  f.hooks.stop = async () => { throw new Error('transient stop failure'); };
  await assert.rejects(f.stopBackgroundLocationTracking(), /transient stop failure/);
  assert.equal(f.started, true);
  delete f.hooks.stop;
  await f.task(position());
  assert.equal(f.started, false);
  assert.equal(f.dispatches.length, 0);
});

test('permission, native, persistence and auth failures fail closed and allow explicit retry', async () => {
  for (const stage of ['foreground', 'background', 'permission', 'start', 'write', 'getUser', 'getSession']) {
    const f = fixture(); await flush();
    if (stage === 'permission') f.hooks.background = async () => ({ status: 'undetermined' });
    f.hooks[stage] = async () => { throw new Error(`${stage} failed`); };
    await assert.rejects(f.setLocationTrackingMode('always'), new RegExp(`${stage} failed`));
    assert.equal(f.started, false, stage);
    delete f.hooks[stage];
    assert.equal((await f.setLocationTrackingMode('always')).mode, 'always', stage);
    assert.equal(f.store.get(key), saved(), stage);
    assert.equal(f.timers.size, 0, stage);
  }
});

test('permission denial disables existing tracking and foreground denial never requests background permission', async () => {
  for (const foreground of ['denied', 'granted']) {
    const f = fixture({ preference: saved(), started: true,
      foreground: async () => ({ status: foreground }),
      background: async () => ({ status: 'denied' }), permission: async () => ({ status: 'denied' }) });
    assert.deepEqual(await f.setLocationTrackingMode('always'), { mode: 'while_using', denied: true });
    assert.equal(f.started, false);
    assert.equal(f.calls.includes('permission'), foreground === 'granted');
    assert.equal(await f.getLocationTrackingMode(), 'while_using');
  }
});

test('background auth, storage, dispatch and task errors stop tracking without throwing', async () => {
  for (const stage of ['read', 'getSession', 'getUser', 'dispatch', 'task']) {
    const f = fixture({ preference: saved(), started: true }); await flush();
    if (stage !== 'task') f.hooks[stage] = async () => { throw new Error('unavailable'); };
    await f.task(stage === 'task' ? { error: { message: 'native failure' } } : position());
    assert.equal(f.started, false, stage);
    assert.equal(JSON.parse(f.store.get(key)).mode, 'while_using', stage);
    assert.equal(f.timers.size, 0);
  }
});

test('web keeps the APIs callable but never starts a task', async () => {
  const f = fixture({ platform: 'web' });
  assert.equal(f.task, undefined);
  assert.deepEqual(await f.setLocationTrackingMode('always'), { mode: 'while_using', denied: false });
  await f.stopBackgroundLocationTracking();
  assert.equal(f.calls.includes('start'), false);
});
