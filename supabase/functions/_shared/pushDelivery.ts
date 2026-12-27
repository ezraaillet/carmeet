export type PushJob = {
  id: string;
  recipient_user_id: string;
  expo_push_token: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  notification_type: string;
  ticket_id: string | null;
};

type Database = {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
};
type Dependencies = {
  db: Database;
  serviceRoleKey: string;
  expoAccessToken?: string;
  fetch?: typeof fetch;
  now?: () => number;
  workerId?: () => string;
  log?: (code: string) => void;
};
type ExpoResult = { status?: string; id?: string; details?: { error?: string } };

export function createPushHandler(deps: Dependencies) {
  const transport = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  return async (request: Request): Promise<Response> => {
    if (request.method !== 'POST') return Response.json({ error: 'POST required' }, { status: 405, headers: { Allow: 'POST' } });
    if (!deps.serviceRoleKey || request.headers.get('authorization') !== `Bearer ${deps.serviceRoleKey}`) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const deadline = now() + 45_000;
    const worker = deps.workerId?.() ?? crypto.randomUUID();
    let processed = 0;
    const bounded = async <T>(action: () => PromiseLike<T>, reserve: number, maximum: number): Promise<T> => {
      const remaining = Math.min(maximum, deadline - now() - reserve);
      if (remaining <= 0) throw new Error('push_deadline');
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([Promise.resolve().then(action), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('push_deadline')), remaining);
        })]);
      } finally { clearTimeout(timer); }
    };
    const rpc = async (name: string, args: Record<string, unknown>, reserve = 0) => {
      const result = await bounded(() => deps.db.rpc(name, args), reserve, 5_000);
      if (result.error) throw new Error('push_database_error');
      return result.data;
    };
    try {
      // Four bounded claims per invocation; receipts get a reserved share of work.
      for (const kind of ['receipt', 'send', 'receipt', 'send']) {
        if (now() >= deadline - 20_000) break;
        const jobs = await rpc('claim_push_jobs', { p_worker: worker, p_kind: kind, p_limit: 100 }, 15_000) as PushJob[];
        if (!Array.isArray(jobs) || jobs.length > 100) throw new Error('invalid_push_claim');
        if (!jobs.length) continue;
        let results: unknown;
        let httpFailure = '';
        try {
          const response = await bounded(() => transport(`https://exp.host/--/api/v2/push/${kind === 'send' ? 'send' : 'getReceipts'}`, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Math.min(10_000, deadline - now())),
            headers: { 'Content-Type': 'application/json', ...(deps.expoAccessToken ? { Authorization: `Bearer ${deps.expoAccessToken}` } : {}) },
            body: JSON.stringify(kind === 'receipt' ? { ids: jobs.map(job => job.ticket_id) } : jobs.map(job => ({
              to: job.expo_push_token, sound: 'default', title: job.title, body: job.body,
              data: { ...job.data, notification_type: job.notification_type, recipient_user_id: job.recipient_user_id },
            }))),
          }), 5_000, 10_000);
          if (!response.ok) httpFailure = response.status === 429 || response.status >= 500 ? 'retry' : 'error';
          else results = (await bounded(() => response.json(), 5_000, 10_000)).data;
        } catch {
          // A timed-out send may already be accepted. Persist uncertainty, never blindly resend.
          httpFailure = kind === 'send' ? 'unknown' : 'wait';
        }
        const outcomes = [];
        for (let index = 0; index < jobs.length; index++) {
          const job = jobs[index];
          const result = (kind === 'send' ? (Array.isArray(results) ? results[index] : undefined)
            : results && typeof results === 'object' ? (results as Record<string, unknown>)[job.ticket_id!] : undefined) as ExpoResult | undefined;
          let outcome = kind === 'receipt' && httpFailure ? 'wait' : httpFailure;
          let error = httpFailure ? `expo_${httpFailure}` : '';
          if (!outcome) {
            if (result?.status === 'ok' && (kind === 'receipt' || (typeof result.id === 'string' && result.id.length > 0))) {
              outcome = kind === 'send' ? 'ticket' : 'delivered';
            } else if (result?.status === 'error') {
              const code = result.details?.error;
              error = code === 'DeviceNotRegistered' ? code : code === 'MessageRateExceeded' ? code : 'expo_ticket_error';
              outcome = code === 'DeviceNotRegistered' ? code
                : code === 'MessageRateExceeded' ? 'retry' : 'error';
            } else {
              outcome = kind === 'receipt' ? 'wait' : 'unknown';
              error = 'expo_missing_or_invalid_result';
            }
          }
          outcomes.push({
            id: job.id, outcome,
            ticket_id: outcome === 'ticket' ? result!.id : null, error: error || null,
          });
        }
        const applied = await rpc('finish_push_jobs', { p_worker: worker, p_results: outcomes });
        if (applied !== jobs.length) throw new Error('push_lease_lost');
        processed += jobs.length;
      }
      return Response.json({ processed });
    } catch {
      try { deps.log?.('push_worker_failed'); } catch { /* Diagnostics cannot mask retryable work. */ }
      return Response.json({ error: 'Push processing failed; inspect durable delivery states' }, { status: 503 });
    }
  };
}
