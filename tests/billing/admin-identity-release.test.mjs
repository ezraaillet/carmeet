import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deferred, harness, loadTs, native, text } from '../map/harness.mjs';

async function fixture(options = {}) {
  const host = harness(), calls = [], alerts = [], renders = [];
  let map = { myUserId: 'A', sessionEpoch: 1, authHydrated: true };
  let focused = true;
  function query(request) {
    const q = {
      select() { return q; }, eq() { return q; }, order() { return q; },
      abortSignal(signal) { request.signal = signal; return q; },
      then(resolve, reject) {
        request.userId = map.myUserId; request.epoch = map.sessionEpoch;
        calls.push(request);
        return Promise.resolve().then(async () => {
          const custom = await options.query?.(request);
          if (custom !== undefined) return custom;
          return { error: null, data: request.name === 'is_moderator' ? true :
            request.name === 'content_reports' ? [{ id: `report-${request.userId}-${request.epoch}`,
              reporter_id: 'reporter', reported_user_id: 'target', reason: `PRIVATE REPORT ${request.userId}-${request.epoch}`, status: 'pending' }] :
            request.name === 'moderation_appeals' ? [{ id: `appeal-${request.userId}-${request.epoch}`,
              user_id: 'target', reason: `PRIVATE APPEAL ${request.userId}-${request.epoch}`, details: 'appeal detail' }] : null };
        }).then(resolve, reject);
      },
    };
    return q;
  }
  const { default: Screen } = await loadTs('app/admin.tsx', {
    react: host.react, 'react/jsx-runtime': host.runtime,
    'react-native': { ...native, Alert: { alert: (...args) => alerts.push(args) } },
    'expo-router': { useRouter: () => ({ back() {} }) },
    '@react-navigation/native': { useIsFocused: () => focused },
    '@/components/MapDataProvider': { useMapData: () => map },
    '@/database/supabase': { supabase: { rpc: (name, args) => query({ name, args }), from: name => query({ name }) } },
  }, host.clock);
  // Record the actual keyed child render, including the render before effects.
  const originalJsx = host.runtime.jsx;
  const record = (type, props, key) => {
    if (typeof type === 'function' && type.name === 'AdminQueue') {
      const Wrapped = wrapped.get(type) ?? function RecordQueue(p) { const result = type(p); renders.push(result); return result; };
      wrapped.set(type, Wrapped);
      return originalJsx(Wrapped, props, key);
    }
    return originalJsx(type, props, key);
  };
  const wrapped = new Map();
  host.runtime.jsx = record; host.runtime.jsxs = record;
  host.setRoot(Screen);
  return { host, calls, alerts, renders,
    async settle() { for (let i = 0; i < 4; i++) await host.drain(); },
    identity(myUserId, sessionEpoch) { renders.length = 0; map = { ...map, myUserId, sessionEpoch }; host.invalidate(); },
    focus(value) { renders.length = 0; focused = value; host.invalidate(); },
    button(label) {
      const matches = host.nodes(node => node.type === 'Pressable' && text(node) === label);
      assert.equal(matches.length, 1, `${label}: ${text(host.tree)}`);
      return matches[0];
    },
    hidden(pattern) { assert.doesNotMatch(text(host.tree), pattern); for (const render of renders) assert.doesNotMatch(text(render), pattern); },
  };
}

test('admin hides authorization, reports and appeals on first identity render, reauthorizes A-B-A and same-user epochs', async () => {
  const accessB = deferred();
  const f = await fixture({ query: request => request.name === 'is_moderator' && request.userId === 'B' ? accessB.promise : undefined });
  await f.settle(); assert.match(text(f.host.tree), /PRIVATE REPORT A-1/); assert.match(text(f.host.tree), /PRIVATE APPEAL A-1/);
  const staleAction = f.button('Ban').props.onPress;
  f.identity('B', 2); f.hidden(/PRIVATE REPORT A|PRIVATE APPEAL A|Moderation queue/);
  staleAction(); await f.settle();
  assert.equal(f.calls.some(call => call.name === 'moderate_report'), false);
  accessB.resolve({ data: false, error: null }); await f.settle();
  assert.match(text(f.host.tree), /Access denied/); f.hidden(/PRIVATE REPORT|PRIVATE APPEAL/);
  f.identity('A', 3); await f.settle();
  assert.match(text(f.host.tree), /PRIVATE REPORT A-3/); f.hidden(/PRIVATE REPORT A-1/);
  f.identity('A', 4); f.hidden(/PRIVATE REPORT A-3|PRIVATE APPEAL A-3/); await f.settle();
  assert.match(text(f.host.tree), /PRIVATE REPORT A-4/);
  assert.equal(f.calls.filter(call => call.name === 'is_moderator').length, 4);
  f.identity(null, 5); await f.settle(); f.hidden(/PRIVATE REPORT|PRIVATE APPEAL/);
  assert.equal(f.calls.filter(call => call.name === 'is_moderator').length, 4);
  f.host.unmount();
});

for (const stage of ['is_moderator', 'content_reports', 'moderation_appeals']) {
  test(`admin ignores delayed ${stage} from an earlier identity and aborts the old transport`, async () => {
    const pending = deferred();
    const f = await fixture({ query: request => request.name === stage && request.epoch === 1 ? pending.promise : undefined });
    await f.settle();
    const old = f.calls.find(call => call.name === stage);
    f.identity('B', 2); await f.settle();
    assert.equal(old.signal.aborted, true);
    pending.resolve({ data: stage === 'is_moderator' ? true : [{ id: 'STALE', reason: 'STALE sensitive data' }], error: null });
    await f.settle();
    f.hidden(/STALE|PRIVATE REPORT A|PRIVATE APPEAL A/);
    assert.match(text(f.host.tree), /PRIVATE REPORT B-2/);
    assert.equal(f.alerts.length, 0); f.host.unmount();
  });
}

for (const action of ['Ban', 'Approve']) {
  test(`admin suppresses stale ${action} success/failure and prevents duplicate submissions`, async () => {
    const pending = deferred();
    const actionName = action === 'Ban' ? 'moderate_report' : 'review_moderation_appeal';
    const f = await fixture({ query: request => request.name === actionName ? pending.promise : undefined });
    await f.settle();
    const press = f.button(action).props.onPress;
    press(); press(); f.host.render(); await f.settle();
    assert.equal(f.calls.filter(call => call.name === actionName).length, 1);
    f.identity('B', 2); await f.settle();
    pending.reject(new Error('late network failure')); await f.settle();
    assert.equal(f.alerts.length, 0); assert.match(text(f.host.tree), /PRIVATE REPORT B-2/);
    f.hidden(/PRIVATE REPORT A|PRIVATE APPEAL A/); f.host.unmount();
  });
}

test('admin focus return rechecks server authorization; failed queue or action loads fail closed', async () => {
  let moderator = true;
  const f = await fixture({ query: request => request.name === 'is_moderator' ? { data: moderator, error: null } : undefined });
  await f.settle();
  f.focus(false); f.hidden(/PRIVATE REPORT|PRIVATE APPEAL/);
  moderator = false; f.focus(true); await f.settle();
  assert.match(text(f.host.tree), /Access denied/);
  assert.equal(f.calls.filter(call => call.name === 'is_moderator').length, 2); f.host.unmount();
  const g = await fixture({ query: request => { if (request.name === 'moderation_appeals') throw new Error('offline'); } });
  await g.settle(); assert.match(text(g.host.tree), /Access denied/);
  g.hidden(/PRIVATE REPORT|PRIVATE APPEAL/); assert.equal(g.alerts.length, 1); g.host.unmount();
  const h = await fixture({ query: request => request.name === 'moderate_report' ? { data: null, error: new Error('permission denied') } : undefined });
  await h.settle(); h.button('Ban').props.onPress(); await h.settle();
  assert.equal(h.alerts.length, 1); assert.equal(h.calls.filter(call => call.name === 'is_moderator').length, 2); h.host.unmount();
});
