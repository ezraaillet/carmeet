import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDeleteAccountHandler } from '../../supabase/functions/_shared/deleteAccount.ts';

const request = (body, authorization = 'Bearer verified-user', method = 'POST') => new Request('https://local/delete-account', {
  method, headers: { authorization }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

function fixture(options = {}) {
  const objects = options.objects ?? [];
  const calls = []; const diagnostics = [];
  const db = {
    auth: { async getUser(token) {
      calls.push(['auth', token]);
      return options.auth ?? { data: { user: { id: 'verified-id' } }, error: null };
    } },
    async rpc(name, args) {
      calls.push([name, args]);
      if (options.rpc) { const result = await options.rpc(name, args); if (result) return result; }
      return { data: name === 'list_account_storage_objects' ? objects.slice(0, args.p_limit) : null, error: null };
    },
    storage: { from(bucket) { return { async remove(paths) {
      calls.push(['remove', bucket, paths]);
      const error = await options.remove?.(bucket, paths);
      if (error) return { error };
      for (let i = objects.length - 1; i >= 0; i--) {
        if (objects[i].bucket_id === bucket && paths.includes(objects[i].name)) objects.splice(i, 1);
      }
      return { error: null };
    } }; } },
  };
  return { handler: createDeleteAccountHandler({ db, now: options.now, log: code => diagnostics.push(code) }), calls, objects, diagnostics };
}

test('deletion verifies JWT, ignores supplied identities and accepts no-body requests', async () => {
  for (const body of [undefined, { user_id: 'victim', id: 'victim' }]) {
    const f = fixture(); const response = await f.handler(request(body));
    assert.equal(response.status, 200); assert.deepEqual(await response.json(), { deleted: true });
    assert.deepEqual(f.calls, [
      ['auth', 'verified-user'], ['begin_account_deletion', { p_user_id: 'verified-id' }],
      ['list_account_storage_objects', { p_user_id: 'verified-id', p_limit: 100 }],
      ['delete_account_data', { p_user_id: 'verified-id' }],
    ]);
  }
  for (const auth of [{ data: { user: null }, error: null }, { data: { user: { id: 'forged' } }, error: { message: 'invalid' } }]) {
    const f = fixture({ auth }); assert.equal((await f.handler(request())).status, 401);
    assert.equal(f.calls.length, 1);
  }
  const f = fixture();
  assert.equal((await f.handler(request(undefined, ''))).status, 401);
  assert.equal((await f.handler(request(undefined, '', 'GET'))).status, 405);
  const preflight = await f.handler(request(undefined, '', 'OPTIONS'));
  assert.equal(preflight.status, 204); assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(f.calls.length, 0);
});

test('storage API drains all paginated owned paths across buckets before finalization', async () => {
  const objects = Array.from({ length: 243 }, (_, n) => ({ bucket_id: n % 2 ? 'avatars' : 'cars', name: `nested/folder/${n}.jpg` }));
  const f = fixture({ objects });
  assert.equal((await f.handler(request())).status, 200);
  assert.equal(f.objects.length, 0);
  assert.equal(f.calls.filter(call => call[0] === 'list_account_storage_objects').length, 4);
  const removed = f.calls.filter(call => call[0] === 'remove');
  assert.equal(removed.flatMap(call => call[2]).length, 243);
  assert.ok(removed.every(call => call[2].length <= 100));
  assert.equal(f.calls.at(-1)[0], 'delete_account_data');
});

test('storage failure leaves Auth untouched; idempotent retry resumes partial cleanup', async () => {
  let fail = true;
  const f = fixture({ objects: [{ bucket_id: 'avatars', name: 'done' }, { bucket_id: 'cars', name: 'retry' }],
    remove: async bucket => fail && bucket === 'cars' ? { message: 'secret content' } : null });
  const response = await f.handler(request());
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /secret content|verified-user|verified-id/);
  assert.equal(f.calls.some(call => call[0] === 'delete_account_data'), false);
  assert.deepEqual(f.objects, [{ bucket_id: 'cars', name: 'retry' }]);
  assert.deepEqual(f.diagnostics, ['account_deletion_failed']);
  fail = false;
  assert.equal((await f.handler(request())).status, 200);
  assert.equal(f.calls.filter(call => call[0] === 'remove' && call[1] === 'avatars').length, 1);
  assert.equal(f.calls.at(-1)[0], 'delete_account_data');
});

test('guard, metadata and finalizer database errors never report deletion success', async () => {
  for (const stage of ['begin_account_deletion', 'list_account_storage_objects', 'delete_account_data']) {
    const f = fixture({ rpc: async name => name === stage ? { data: null, error: { message: 'private database error' } } : undefined });
    const response = await f.handler(request()); assert.equal(response.status, 503);
    if (stage !== 'delete_account_data') assert.equal(f.calls.some(call => call[0] === 'delete_account_data'), false);
    assert.doesNotMatch(await response.text(), /private database error/);
  }
});

test('work/page and wall-clock bounds return retryable pending, never busy-loop or finalize early', async () => {
  const f = fixture({ rpc: async name => name === 'list_account_storage_objects'
    ? { data: [{ bucket_id: 'bucket', name: 'eventually-consistent' }], error: null } : undefined });
  const response = await f.handler(request());
  assert.equal(response.status, 202); assert.equal((await response.json()).retryable, true);
  assert.equal(f.calls.filter(call => call[0] === 'remove').length, 20);
  assert.equal(f.calls.some(call => call[0] === 'delete_account_data'), false);
  let tick = 0;
  const timed = fixture({ now: () => tick++ ? 35_000 : 0 });
  assert.equal((await timed.handler(request())).status, 202);
  assert.equal(timed.calls.some(call => call[0] === 'list_account_storage_objects'), false);
});

test('hung authentication is bounded before cleanup and diagnostics cannot leak or mask the response', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const h = createDeleteAccountHandler({
    db: { auth: { getUser() { entered(); return new Promise(() => {}); } }, rpc() { assert.fail('must authenticate first'); } },
    log() { throw new Error('private diagnostic failure'); },
  });
  const pending = h(request()); await started;
  t.mock.timers.tick(8_001);
  const response = await pending;
  assert.equal(response.status, 503); assert.doesNotMatch(await response.text(), /private diagnostic/);
});
