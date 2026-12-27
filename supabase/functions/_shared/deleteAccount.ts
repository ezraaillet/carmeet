type Database = {
  auth: { getUser(token: string): PromiseLike<{ data: { user: { id: string } | null }; error: unknown }> };
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
  storage: { from(bucket: string): { remove(paths: string[]): PromiseLike<{ error: unknown }> } };
};
type Dependencies = { db: Database; now?: () => number; log?: (code: string) => void };
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

export function createDeleteAccountHandler({ db, now = Date.now, log }: Dependencies) {
  return async (request: Request): Promise<Response> => {
    const respond = (body: unknown, status = 200) => Response.json(body, { status, headers: cors });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return respond({ error: 'POST required' }, 405);
    const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!bearer) return respond({ error: 'Unauthorized' }, 401);
    const deadline = now() + 40_000;
    const bounded = async <T>(action: () => PromiseLike<T>): Promise<T> => {
      const remaining = Math.min(8_000, deadline - now());
      if (remaining <= 0) throw new Error('account_deadline');
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([Promise.resolve().then(action), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('account_deadline')), remaining);
        })]);
      } finally { clearTimeout(timer); }
    };
    try {
      const { data, error } = await bounded(() => db.auth.getUser(bearer));
      if (error || !data.user) return respond({ error: 'Unauthorized' }, 401);
      // Never parse identity from the body. No-body requests are deliberately supported.
      const userId = data.user.id;
      const rpc = async (name: string, args: Record<string, unknown>) => {
        const result = await bounded(() => db.rpc(name, args));
        if (result.error) throw new Error('account_database_error');
        return result.data;
      };
      // Durable, idempotent guard must reject subsequent user uploads, including on retries.
      await rpc('begin_account_deletion', { p_user_id: userId });
      for (let page = 0; page < 20 && now() < deadline - 10_000; page++) {
        const objects = await rpc('list_account_storage_objects', { p_user_id: userId, p_limit: 100 }) as { bucket_id: string; name: string }[];
        if (!Array.isArray(objects) || objects.length > 100 || objects.some(o => !o.bucket_id || !o.name)) {
          throw new Error('invalid_storage_page');
        }
        if (!objects.length) {
          // Finalizer must recheck the durable upload guard and absence of owned objects.
          await rpc('delete_account_data', { p_user_id: userId });
          return respond({ deleted: true });
        }
        const buckets = new Map<string, string[]>();
        for (const object of objects) {
          const paths = buckets.get(object.bucket_id) ?? [];
          paths.push(object.name);
          buckets.set(object.bucket_id, paths);
        }
        for (const [bucket, paths] of buckets) {
          if (now() >= deadline - 10_000) return respond({ deleted: false, retryable: true, code: 'cleanup_pending' }, 202);
          const { error: storageError } = await bounded(() => db.storage.from(bucket).remove(paths));
          if (storageError) throw new Error('storage_cleanup_failed');
        }
      }
      return respond({ deleted: false, retryable: true, code: 'cleanup_pending' }, 202);
    } catch {
      try { log?.('account_deletion_failed'); } catch { /* Diagnostics must not change deletion results. */ }
      return respond({ deleted: false, retryable: true, code: 'account_deletion_failed' }, 503);
    }
  };
}
