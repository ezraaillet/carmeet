import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const { outputText } = ts.transpileModule(
  await readFile(new URL('../../features/meets/pendingCreation.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } },
);
const key = owner => `carmeet:pending-creation:v1:${encodeURIComponent(owner)}`;
const created = { id: 'meet-1', latitude: 30, longitude: -92 };
function record(ownerId = 'owner-A', request = '00000000-0000-4000-8000-000000000001') {
  return {
    version: 1, ownerId, status: 'pending', created: null,
    payload: {
      p_request_id: request, p_title: 'Cruise', p_description: null, p_cover_image_url: null,
      p_location_name: 'Garage', p_address: '123 Main St', p_latitude: 30, p_longitude: -92,
      p_start_time: '2026-12-13T19:00:00Z', p_end_time: null, p_is_public: true, p_max_attendees: null,
    },
  };
}
function fixture(values = new Map()) {
  const api = {
    getItem: async k => values.get(k) ?? null,
    setItem: async (k, v) => { values.set(k, v); },
    removeItem: async k => { values.delete(k); },
  };
  const storage = Object.fromEntries(Object.keys(api).map(name => [name, (...args) => api[name](...args)]));
  const module = {};
  new Function('exports', 'require', outputText)(module, name => {
    assert.equal(name, '@react-native-async-storage/async-storage');
    return storage;
  });
  return { values, api, ...module };
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('owner-scoped records survive a fresh module instance and never leak across keys', async () => {
  const f = fixture();
  const a = record();
  const b = record('owner-B');
  await f.savePendingCreation(a, () => true);
  await f.savePendingCreation(b, () => true);
  const restarted = fixture(f.values);
  assert.deepEqual(await restarted.loadPendingCreation(a.ownerId), a);
  assert.deepEqual(await restarted.loadPendingCreation(b.ownerId), b);
  assert.equal(await restarted.loadPendingCreation('owner-C'), null);
  assert.equal(f.values.size, 2);
});

test('concurrent instances adopt the first persisted request instead of overwriting its key', async () => {
  const f = fixture();
  const first = record();
  const second = record('owner-A', '00000000-0000-4000-8000-000000000002');
  const saved = await Promise.all([
    f.savePendingCreation(first, () => true), f.savePendingCreation(second, () => true),
  ]);
  assert.deepEqual(saved, [first, first]);
  assert.deepEqual(await f.loadPendingCreation('owner-A'), first);
});

test('created records cannot be downgraded by a late pending save', async () => {
  const f = fixture();
  const pending = record();
  const confirmed = { ...pending, status: 'created', created };
  await f.savePendingCreation(pending, () => true);
  await f.savePendingCreation(confirmed, () => true);
  assert.deepEqual(await f.savePendingCreation(pending, () => true), confirmed);
  assert.deepEqual(await f.loadPendingCreation('owner-A'), confirmed);
});

test('late saves and clears cannot replace or delete a newer stable request id', async () => {
  const f = fixture();
  const old = record();
  const next = record('owner-A', '00000000-0000-4000-8000-000000000002');
  await f.savePendingCreation(old, () => true);
  await f.clearPendingCreation('owner-A', old.payload.p_request_id, () => true);
  await f.savePendingCreation(next, () => true);
  assert.deepEqual(await f.savePendingCreation({ ...old, status: 'created', created }, () => true), next);
  assert.equal(await f.clearPendingCreation('owner-A', old.payload.p_request_id, () => true), false);
  assert.deepEqual(await f.loadPendingCreation('owner-A'), next);
});

test('queued storage operations recheck the worker lifetime before mutating', async () => {
  const f = fixture();
  const firstRead = deferred();
  const read = f.api.getItem;
  f.api.getItem = () => firstRead.promise;
  let active = true;
  const pending = f.savePendingCreation(record(), () => active);
  await new Promise(resolve => setImmediate(resolve));
  active = false;
  firstRead.resolve(null);
  assert.equal(await pending, null);
  assert.equal(f.values.size, 0);
  f.api.getItem = read;
  await f.savePendingCreation(record(), () => true);
  assert.equal(await f.clearPendingCreation('owner-A', record().payload.p_request_id, () => false), false);
  assert.equal(f.values.size, 1);
});

test('a slow owner write serializes same-owner recovery but does not block another owner', async () => {
  const f = fixture();
  const hold = deferred();
  const write = f.api.setItem;
  f.api.setItem = async (k, v) => {
    if (k === key('owner-A')) await hold.promise;
    await write(k, v);
  };
  const saving = f.savePendingCreation(record(), () => true);
  let loaded = false;
  const recovery = f.loadPendingCreation('owner-A').then(value => { loaded = true; return value; });
  const b = record('owner-B');
  await f.savePendingCreation(b, () => true);
  assert.deepEqual(await f.loadPendingCreation('owner-B'), b);
  assert.equal(loaded, false);
  hold.resolve();
  await saving;
  assert.deepEqual(await recovery, record());
});

test('storage failures reject and do not poison later serialized recovery', async () => {
  const f = fixture();
  const write = f.api.setItem;
  f.api.setItem = async () => { throw new Error('Disk full'); };
  await assert.rejects(f.savePendingCreation(record(), () => true), /Disk full/);
  f.api.setItem = write;
  await f.savePendingCreation(record(), () => true);
  f.api.removeItem = async () => { throw new Error('Clear failed'); };
  await assert.rejects(f.clearPendingCreation('owner-A', record().payload.p_request_id, () => true), /Clear failed/);
  assert.deepEqual(await f.loadPendingCreation('owner-A'), record());
});

for (const [name, mutate] of [
  ['wrong owner', value => { value.ownerId = 'owner-B'; }],
  ['unknown version', value => { value.version = 2; }],
  ['unknown status', value => { value.status = 'done'; }],
  ['missing payload', value => { delete value.payload; }],
  ['unexpected RPC argument', value => { value.payload.p_owner_id = 'owner-B'; }],
  ['invalid request id', value => { value.payload.p_request_id = 'new-key'; }],
  ['blank title', value => { value.payload.p_title = ' '; }],
  ['blank location', value => { value.payload.p_location_name = ''; }],
  ['invalid nullable field', value => { value.payload.p_description = {}; }],
  ['missing nullable field', value => { delete value.payload.p_cover_image_url; }],
  ['out of range latitude', value => { value.payload.p_latitude = 91; }],
  ['out of range longitude', value => { value.payload.p_longitude = -181; }],
  ['string coordinates', value => { value.payload.p_latitude = '30'; }],
  ['invalid start', value => { value.payload.p_start_time = 'not a date'; }],
  ['invalid end', value => { value.payload.p_end_time = '2026-12-13T18:00:00Z'; }],
  ['invalid visibility', value => { value.payload.p_is_public = 'true'; }],
  ['fractional capacity', value => { value.payload.p_max_attendees = 1.5; }],
  ['negative capacity', value => { value.payload.p_max_attendees = -1; }],
  ['pending with result', value => { value.created = created; }],
  ['created without result', value => { value.status = 'created'; }],
  ['malformed result', value => { value.status = 'created'; value.created = { ...created, longitude: 'bad' }; }],
]) {
  test(`invalid cache (${name}) is retained and fails closed instead of becoming a new attempt`, async () => {
    const value = record();
    mutate(value);
    const raw = JSON.stringify(value);
    const f = fixture(new Map([[key('owner-A'), raw]]));
    await assert.rejects(f.loadPendingCreation('owner-A'), /could not be recovered/);
    await assert.rejects(f.savePendingCreation(record(), () => true), /could not be recovered/);
    await assert.rejects(f.clearPendingCreation('owner-A', record().payload.p_request_id, () => true), /could not be recovered/);
    assert.equal(f.values.get(key('owner-A')), raw);
  });
}

test('malformed JSON fails closed without erasing the saved request', async () => {
  const f = fixture(new Map([[key('owner-A'), '{broken']]));
  await assert.rejects(f.loadPendingCreation('owner-A'), /could not be recovered/);
  assert.equal(f.values.get(key('owner-A')), '{broken');
});

test('invalid new records cannot be persisted', async () => {
  const f = fixture();
  const invalid = record();
  invalid.payload.p_latitude = Infinity;
  await assert.rejects(f.savePendingCreation(invalid, () => true), /could not be recovered/);
  assert.equal(f.values.size, 0);
});

test('only recognized transaction or missing-RPC errors are definite failures', () => {
  const f = fixture();
  for (const code of ['23514', '23505', 'P0001', '42501', '40001', 'PGRST202', 'PGRST203']) {
    assert.equal(f.isDefiniteCreationFailure({ code }), true, code);
  }
  for (const error of [null, new Error('offline'), {}, { code: 500 }, ...[
    'FETCH', 'ERROR', '500', 'NETWORK_ERROR', '08006', '08007', '40003', 'PGRST000', 'PGRST999', 'ZZZZZ',
  ].map(code => ({ code }))]) {
    assert.equal(f.isDefiniteCreationFailure(error), false, String(error?.code));
  }
});
