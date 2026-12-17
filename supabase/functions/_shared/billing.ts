export type Environment = "PRODUCTION" | "SANDBOX";
export type BillingSnapshot = {
  isPremium: boolean;
  environment: Environment;
  productId: "monthly" | "yearly" | "lifetime" | null;
  // Verified access deadline, not necessarily the store billing-period end:
  // gives_access without a future period boundary uses a five-minute lease.
  expiresAt: string | null;
};
type EffectiveSnapshot = BillingSnapshot & { accessScope: "production" | "sandbox" | "none" };
type VerifiedSnapshot = BillingSnapshot & { user_id: string; sandboxAccess: BillingSnapshot | null };
type Config = {
  environment: Environment;
  apiKey: string;
  projectId: string;
  webhookAuth: string;
  appId?: string;
};
type Database = {
  rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{ data: any; error: unknown }>;
  auth: { getUser: (token: string) => PromiseLike<{ data: { user: { id: string } | null }; error: unknown }> };
};
type DiagnosticContext = { requestId: string; endpoint: "reconcile" | "webhook" | "internal"; startedAt: number };
type Diagnostic = {
  event: "billing_reconciliation";
  request_id?: string;
  endpoint: DiagnosticContext["endpoint"];
  code: string;
  stage?: "request" | "auth" | "reserve" | "provider" | "apply";
  attempt?: number;
  user_count?: number;
  elapsed_ms: number;
  http_status?: number;
  provider_http_status?: number;
  provider_operation?: "subscriptions" | "purchases" | "product" | "customer" | "aliases" | "entitlements" | "unknown";
  provider_environment?: Environment;
  database_code?: string;
};
type FailureDetails = Pick<Diagnostic, "provider_http_status" | "provider_operation" | "provider_environment" | "database_code">;
type Dependencies = {
  config: Config; db: Database; fetch?: typeof fetch; now?: () => number; signal?: AbortSignal;
  wait?: (milliseconds: number) => Promise<void>;
  log?: (level: "info" | "warn" | "error", diagnostic: Diagnostic) => void;
  diagnosticContext?: DiagnosticContext;
};
class BillingFailure extends Error {
  readonly code: string;
  readonly stage: NonNullable<Diagnostic["stage"]>;
  readonly details: FailureDetails;
  constructor(code: string, stage: NonNullable<Diagnostic["stage"]>, details: FailureDetails = {}) {
    super(code);
    this.code = code;
    this.stage = stage;
    this.details = details;
  }
}
class ReconciliationBusy extends Error {}

function diagnostic(deps: Dependencies, level: "info" | "warn" | "error", code: string,
  fields: Omit<Partial<Diagnostic>, "event" | "request_id" | "endpoint" | "elapsed_ms" | "code"> = {}) {
  // Only explicitly selected metadata is accepted here. Never log Error.message,
  // URLs, RPC arguments, account/event IDs, receipts, headers or provider bodies.
  const record: Diagnostic = { event: "billing_reconciliation", request_id: deps.diagnosticContext?.requestId,
    endpoint: deps.diagnosticContext?.endpoint ?? "internal", code,
    elapsed_ms: Math.max(0, Date.now() - (deps.diagnosticContext?.startedAt ?? Date.now())), ...fields };
  try {
    if (deps.log) deps.log(level, record);
    else console[level](JSON.stringify(record));
  } catch {
    // Diagnostics must not change a committed result or mask the original failure.
  }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const API = "https://api.revenuecat.com";
const STORES = new Set(["app_store", "mac_app_store", "play_store", "amazon"]);
const MAX_SANDBOX_LEASE_MS = 15 * 60 * 1000;
const ENVIRONMENT_OPTIONAL_EVENTS = new Set(["TRANSFER", "SUBSCRIBER_ALIAS"]);
const SUBSCRIPTION_EVENTS = new Set(["INITIAL_PURCHASE", "NON_RENEWING_PURCHASE", "RENEWAL", "CANCELLATION", "UNCANCELLATION", "PRODUCT_CHANGE", "BILLING_ISSUE", "SUBSCRIPTION_PAUSED", "SUBSCRIPTION_EXTENDED", "EXPIRATION"]);

export function billingConfig(get: (name: string) => string | undefined): Config {
  const environment = get("REVENUECAT_ENVIRONMENT") ?? "PRODUCTION";
  const apiKey = get("REVENUECAT_SECRET_API_KEY") ?? "";
  const projectId = get("REVENUECAT_PROJECT_ID") ?? "";
  const appId = get("REVENUECAT_APP_ID");
  if ((environment !== "PRODUCTION" && environment !== "SANDBOX") ||
    !apiKey.startsWith("sk_") || !/^proj[a-zA-Z0-9_-]{1,100}$/.test(projectId) ||
    (appId !== undefined && !/^app[a-zA-Z0-9_-]{1,100}$/.test(appId))) {
    throw new Error("Billing configuration unavailable");
  }
  return { environment, apiKey, projectId, webhookAuth: get("REVENUECAT_WEBHOOK_AUTH") ?? "", appId };
}

async function abortable<T>(operation: PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return await operation;
  return await new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(operation).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

function record(value: any): asserts value is Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid provider response");
}

function text(value: unknown, max = 255): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000;
}

async function boundedJson(response: Response, max: number, allowEmpty = false, signal?: AbortSignal): Promise<any> {
  signal?.throwIfAborted();
  if (Number(response.headers.get("content-length")) > max) throw new Error("Payload too large");
  const reader = response.body?.getReader();
  if (!reader) {
    if (allowEmpty) return {};
    throw new Error("Missing body");
  }
  let length = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      length += value.length;
      if (length > max) throw new Error("Payload too large");
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return allowEmpty && length === 0 ? {} : JSON.parse(new TextDecoder().decode(bytes));
}

// Use the environment-scoped transaction lists, not v1's merged entitlement or
// v2's unscoped active_entitlements. Canonical owners require current API alias
// equivalence; original_customer_id and webhook alias arrays prove no ownership.
export async function fetchBillingSnapshot(userId: string, deps: Dependencies): Promise<BillingSnapshot> {
  if (!UUID.test(userId)) throw new Error("Invalid identity");
  try {
    const { config } = deps;
    const fetcher = deps.fetch ?? fetch;
    const signal = AbortSignal.any([AbortSignal.timeout(12000), ...(deps.signal ? [deps.signal] : [])]);
    const root = `/v2/projects/${encodeURIComponent(config.projectId)}`;
    const environment = config.environment.toLowerCase();
    const now = (deps.now ?? Date.now)();
    const empty: BillingSnapshot = { isPremium: false, environment: config.environment, productId: null, expiresAt: null };
    async function get(path: string): Promise<any> {
      const url = new URL(path, API);
      if (url.origin !== API || !url.pathname.startsWith(`${root}/`)) throw new BillingFailure('provider_pagination', 'provider', { provider_environment: config.environment });
      const operation: Diagnostic["provider_operation"] = url.pathname.includes('/products/') ? 'product'
        : url.pathname.endsWith('/subscriptions') ? 'subscriptions' : url.pathname.endsWith('/purchases') ? 'purchases'
        : url.pathname.endsWith('/aliases') ? 'aliases' : url.pathname.endsWith('/entitlements') ? 'entitlements'
        : /\/customers\/[^/]+$/.test(url.pathname) ? 'customer' : 'unknown';
      const details = { provider_operation: operation, provider_environment: config.environment };
      let response: Response;
      try {
        signal.throwIfAborted();
        response = await abortable(fetcher(url, {
          headers: { Authorization: `Bearer ${config.apiKey}`, Accept: "application/json" },
          signal,
          redirect: "error",
        }), signal);
      } catch {
        throw new BillingFailure(signal.aborted ? 'provider_timeout' : 'provider_network', 'provider', details);
      }
      // 404 can also mean a wrong project/configuration. Never revoke on errors.
      if (!response.ok) throw new BillingFailure('provider_http', 'provider', { ...details, provider_http_status: response.status });
      try { return await boundedJson(response, 1024 * 1024, false, signal); }
      catch { throw new BillingFailure(signal.aborted ? 'provider_timeout' : 'provider_response', 'provider', details); }
    }
    function list(value: any): any[] {
      record(value);
      if (value.object !== "list" || !Array.isArray(value.items) || value.items.length > 100 ||
        !(value.next_page == null || text(value.next_page, 5000))) throw new Error("Invalid provider list");
      return value.items;
    }
    async function pages(path: string, scoped = false): Promise<any[]> {
      const result: any[] = [];
      const first = new URL(path, API);
      let next: string | null = path;
      const visited = new Set<string>();
      while (next) {
        const url = new URL(next, API);
        if (url.pathname !== first.pathname || visited.has(url.href) || visited.size >= 20 ||
          (scoped && url.searchParams.get("environment") !== environment)) throw new BillingFailure('provider_pagination', 'provider', { provider_environment: config.environment });
        visited.add(url.href);
        const value = await get(url.href);
        result.push(...list(value));
        next = value.next_page ?? null;
        // RevenueCat cursors may omit the original filters. Pin them again.
        if (next && scoped) {
          const pinned = new URL(next, API);
          pinned.searchParams.set("environment", environment);
          next = pinned.href;
        }
      }
      return result;
    }
    const customer = `${root}/customers/${encodeURIComponent(userId)}`;
    const [subscriptions, purchases] = await Promise.all([
      pages(`${customer}/subscriptions?environment=${environment}&limit=100`, true),
      pages(`${customer}/purchases?environment=${environment}&limit=100`, true),
    ]);
    const products = new Map<string, Promise<any>>();
    let currentAliases: Set<string> | undefined;
    async function owns(owner: string): Promise<boolean> {
      if (owner === userId) return true;
      if (!currentAliases) {
        const current = await get(customer);
        record(current);
        if (current.object !== "customer" || !text(current.id, 1500) || current.project_id !== config.projectId) throw new Error("Invalid customer");
        const aliases = await pages(`${root}/customers/${encodeURIComponent(current.id)}/aliases?limit=100`);
        currentAliases = new Set([current.id]);
        for (const alias of aliases) {
          record(alias);
          if (alias.object !== "customer.alias" || !text(alias.id, 1500) || !timestamp(alias.created_at)) throw new Error("Invalid alias");
          currentAliases.add(alias.id);
        }
      }
      return currentAliases.has(userId) && currentAliases.has(owner);
    }
    const candidates: BillingSnapshot[] = [];
    for (const [kind, items] of [["subscription", subscriptions], ["purchase", purchases]] as const) {
      for (const item of items) {
        record(item);
        if (item.object !== kind || !text(item.id) || !text(item.customer_id, 1500) ||
          !["production", "sandbox"].includes(item.environment) || !text(item.store)) throw new Error("Invalid transaction");
        if (kind === "subscription" ? typeof item.gives_access !== "boolean" : !["owned", "refunded"].includes(item.status)) {
          throw new Error("Invalid access status");
        }
        if (item.environment !== environment ||
          !(config.environment === "SANDBOX" ? item.store === "app_store" : STORES.has(item.store)) ||
          (kind === "subscription" ? !item.gives_access : item.status !== "owned")) continue;
        if (!await owns(item.customer_id)) continue;
        if (!text(item.product_id)) throw new Error("Missing product");
        const embedded = list(item.entitlements);
        const entitlements = item.entitlements.next_page
          ? await pages(`${root}/${kind === "subscription" ? "subscriptions" : "purchases"}/${encodeURIComponent(item.id)}/entitlements?limit=100`)
          : embedded;
        let premium = false;
        for (const entitlement of entitlements) {
          record(entitlement);
          if (entitlement.object !== "entitlement" || !text(entitlement.lookup_key, 200) ||
            entitlement.project_id !== config.projectId || !["active", "inactive"].includes(entitlement.state)) {
            throw new Error("Invalid entitlement");
          }
          if (entitlement.lookup_key === "premium" && entitlement.state === "active") premium = true;
        }
        if (!premium) continue;
        if (!products.has(item.product_id)) products.set(item.product_id, get(`${root}/products/${encodeURIComponent(item.product_id)}`));
        const product = await products.get(item.product_id);
        record(product);
        if (product.object !== "product" || product.id !== item.product_id || !text(product.store_identifier) ||
          !["subscription", "one_time", "consumable", "non_consumable", "non_renewing_subscription"].includes(product.type)) throw new Error("Invalid product");
        if (config.appId) {
          if (!text(product.app_id)) throw new Error("Missing source app");
          if (product.app_id !== config.appId) continue;
        }
        if (product.type === "non_consumable" && product.one_time?.is_consumable === true) throw new Error("Conflicting product type");
        if (product.type === "one_time" && typeof product.one_time?.is_consumable !== "boolean") throw new Error("Unverified consumability");
        if (kind === "purchase") {
          if (product.store_identifier === "lifetime" && (product.type === "non_consumable" ||
            (product.type === "one_time" && product.one_time?.is_consumable === false))) {
            candidates.push({ ...empty, isPremium: true, productId: "lifetime" });
          }
        } else if ((product.store_identifier === "monthly" || product.store_identifier === "yearly") && product.type === "subscription") {
          if ((item.current_period_ends_at !== null && !timestamp(item.current_period_ends_at)) ||
            (item.ends_at !== null && !timestamp(item.ends_at))) throw new Error("Invalid expiration");
          // ends_at includes an already-paid next renewal. gives_access remains
          // authoritative during grace even when billing timestamps have elapsed;
          // absent a future boundary, expire the verification lease in five minutes.
          const expires = timestamp(item.ends_at) && item.ends_at > now ? item.ends_at
            : timestamp(item.current_period_ends_at) && item.current_period_ends_at > now ? item.current_period_ends_at
            : now + 5 * 60 * 1000;
          candidates.push({ ...empty, isPremium: true, productId: product.store_identifier, expiresAt: new Date(expires).toISOString() });
        }
      }
    }
    candidates.sort((a, b) => (b.expiresAt ? Date.parse(b.expiresAt) : Infinity) - (a.expiresAt ? Date.parse(a.expiresAt) : Infinity));
    const snapshot = candidates[0] ?? empty;
    // Even a verified sandbox lifetime purchase is only a renewable test lease.
    if (snapshot.isPremium && config.environment === "SANDBOX") {
      snapshot.expiresAt = new Date(Math.min(snapshot.expiresAt ? Date.parse(snapshot.expiresAt) : Infinity,
        now + MAX_SANDBOX_LEASE_MS)).toISOString();
    }
    return snapshot;
  } catch (error) {
    if (error instanceof BillingFailure) throw error;
    throw new BillingFailure('provider_response', 'provider', { provider_environment: deps.config.environment });
  }
}

async function rpc(deps: Dependencies, name: string, args: Record<string, unknown>) {
  deps.signal?.throwIfAborted();
  let result;
  try { result = await abortable(deps.db.rpc(name, args), deps.signal); }
  catch { throw new BillingFailure('database_transport', name === 'reserve_billing_reconciliation' ? 'reserve' : 'apply'); }
  const { data, error } = result;
  if (error || !data) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    const database_code = typeof code === 'string' && /^(?:[A-Z0-9]{5}|PGRST\d{3})$/.test(code) ? code : undefined;
    throw new BillingFailure('database_rpc', name === 'reserve_billing_reconciliation' ? 'reserve' : 'apply', { database_code });
  }
  return data;
}

export async function reconcileBilling(ids: string[], deps: Dependencies, event: Record<string, unknown> | null = null) {
  deps = { ...deps, signal: AbortSignal.any([AbortSignal.timeout(45000), ...(deps.signal ? [deps.signal] : [])]),
    diagnosticContext: deps.diagnosticContext ?? { requestId: crypto.randomUUID(), endpoint: 'internal', startedAt: Date.now() } };
  // A losing reservation is expected concurrency, not an infrastructure failure.
  // Every retry reserves again and re-fetches provider state; stale snapshots are
  // never reused or reported as verified. All attempts share the original deadline.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const reservation = await rpc(deps, "reserve_billing_reconciliation", {
      p_user_ids: ids, p_environment: deps.config.environment, p_event_id: event?.id ?? null,
    });
    if (reservation.duplicate === true) {
      diagnostic(deps, 'info', 'duplicate', { stage: 'reserve', attempt });
      return { duplicate: true, snapshots: [] };
    }
    if (!Array.isArray(reservation.reservations) || reservation.reservations.length > 50) throw new BillingFailure('database_response', 'reserve');
    const snapshots: VerifiedSnapshot[] = [];
    let sandboxUnavailable = false;
    // Bound provider concurrency and fan-out. Every production source must verify
    // before the batch applies; sandbox availability must never prevent a refund.
    for (let offset = 0; offset < reservation.reservations.length; offset += 5) {
      snapshots.push(...await Promise.all(reservation.reservations.slice(offset, offset + 5).map(async (entry: any) => {
        if (!UUID.test(entry.user_id) || !ids.includes(entry.user_id)) throw new BillingFailure('database_response', 'reserve');
        const production = await fetchBillingSnapshot(entry.user_id, { ...deps, config: { ...deps.config, environment: "PRODUCTION" } });
        let sandboxAccess: BillingSnapshot | null = null;
        // Active production restores never depend on sandbox availability. Sandbox
        // events still refresh both sources, including revocations and transfers.
        if (reservation.sandboxEnabled !== false && (!production.isPremium || deps.config.environment === "SANDBOX" || event?.environment === "SANDBOX" ||
          ENVIRONMENT_OPTIONAL_EVENTS.has(String(event?.type)))) {
          try {
            sandboxAccess = await fetchBillingSnapshot(entry.user_id, { ...deps, config: { ...deps.config, environment: "SANDBOX" } });
          } catch (error) {
            deps.signal?.throwIfAborted();
            sandboxUnavailable = true;
            diagnostic(deps, 'warn', 'sandbox_verification_deferred', { stage: 'provider', attempt,
              ...(error instanceof BillingFailure ? error.details : { provider_environment: 'SANDBOX' as const }) });
          }
          if (sandboxAccess?.isPremium) {
            const seconds = Number(reservation.sandboxLeaseSeconds ?? 900);
            if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("Invalid sandbox lease");
            sandboxAccess.expiresAt = new Date(Math.min(Date.parse(sandboxAccess.expiresAt!),
              (deps.now ?? Date.now)() + Math.min(900, seconds) * 1000)).toISOString();
          }
        }
        return { user_id: entry.user_id, ...production, sandboxAccess };
      })));
    }
    // Never grant one side of a sandbox transfer while the other side is unknown.
    // null preserves existing bounded leases, without issuing or renewing any.
    if (sandboxUnavailable) for (const snapshot of snapshots) snapshot.sandboxAccess = null;
    const applied = await rpc(deps, "apply_billing_reconciliation", {
      p_environment: deps.config.environment, p_reservations: reservation.reservations, p_snapshots: snapshots, p_event: event,
    });
    if (applied.duplicate === true) {
      diagnostic(deps, 'info', 'duplicate', { stage: 'apply', attempt });
      return { duplicate: true, snapshots: [] };
    }
    if (applied.applied === false) {
      diagnostic(deps, 'info', 'generation_superseded', { stage: 'apply', attempt, user_count: ids.length });
      if (attempt === 3) throw new ReconciliationBusy();
      const milliseconds = 150 * attempt + Math.floor(Math.random() * 100);
      await abortable((deps.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(milliseconds), deps.signal);
      continue;
    }
    if (applied.applied !== true) throw new BillingFailure('database_response', 'apply');
    // Purchase/restore confirmation reports verified RevenueCat scopes only, not
    // legacy/manual paid access. get_my_billing_access is session hydration, not
    // proof of a restored purchase. SQL also checks lease and lock-time expiry.
    if (!Array.isArray(applied.snapshots) || applied.snapshots.length !== snapshots.length) throw new BillingFailure('database_response', 'apply');
    const effective: (EffectiveSnapshot & { user_id: string })[] = applied.snapshots.map((snapshot: any) => {
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new BillingFailure('database_response', 'apply');
      if (!snapshots.some(source => source.user_id === snapshot.user_id) || typeof snapshot.isPremium !== "boolean" ||
        !["PRODUCTION", "SANDBOX"].includes(snapshot.environment) || !["production", "sandbox", "none"].includes(snapshot.accessScope)) {
        throw new BillingFailure('database_response', 'apply');
      }
      return snapshot as EffectiveSnapshot & { user_id: string };
    });
    diagnostic(deps, 'info', 'applied', { stage: 'apply', attempt, user_count: snapshots.length });
    return { duplicate: false, snapshots: effective };
  }
  throw new ReconciliationBusy();
}

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Expose-Headers": "X-Billing-Request-Id, Retry-After" };
function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { ...CORS, "Cache-Control": "no-store" } });
}

function verificationFailure(deps: Dependencies, error: unknown) {
  const busy = error instanceof ReconciliationBusy && !deps.signal?.aborted;
  const failure = error instanceof BillingFailure ? error : null;
  diagnostic(deps, busy ? 'info' : 'error', busy ? 'reconciliation_busy' : deps.signal?.aborted ? 'request_deadline'
    : failure?.code ?? 'unexpected_failure', { stage: failure?.stage ?? 'request', ...failure?.details, http_status: busy ? 409 : 503 });
  const response = json(busy ? { error: "Billing verification is in progress. Please retry.", code: "reconciliation_in_progress" }
    : { error: "Billing verification unavailable. Please retry." }, busy ? 409 : 503);
  response.headers.set('Retry-After', '1');
  return response;
}

function withDeadline(handler: (request: Request, deps: Dependencies) => Promise<Response>, deps: Dependencies,
  endpoint: DiagnosticContext['endpoint']) {
  return async (request: Request): Promise<Response> => {
    const signal = AbortSignal.any([AbortSignal.timeout(45000), ...(deps.signal ? [deps.signal] : [])]);
    const scoped = { ...deps, signal, diagnosticContext: { requestId: crypto.randomUUID(), endpoint, startedAt: Date.now() } };
    let response: Response;
    try {
      signal.throwIfAborted();
      response = await abortable(handler(request, scoped), signal);
    }
    catch (error) { response = verificationFailure(scoped, error); }
    response.headers.set('X-Billing-Request-Id', scoped.diagnosticContext.requestId);
    diagnostic(scoped, 'info', 'request_completed', { stage: 'request', http_status: response.status });
    return response;
  };
}

export function createReconcileHandler(deps: Dependencies) {
  return withDeadline(async (request, deps) => {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "POST") return json({ error: "POST required" }, 405);
    const bearer = /^Bearer ([^\s]{1,8192})$/i.exec(request.headers.get("authorization") ?? "");
    if (!bearer) return json({ error: "Unauthorized" }, 401);
    try {
      let auth;
      try { auth = await abortable(deps.db.auth.getUser(bearer[1]), deps.signal); }
      catch { throw new BillingFailure('auth_unavailable', 'auth'); }
      const { data, error } = auth;
      if (error && typeof error === 'object' &&
        (('name' in error && error.name === 'AuthRetryableFetchError') ||
          ('status' in error && typeof error.status === 'number' && (error.status === 0 || error.status === 429 || error.status >= 500)))) {
        throw new BillingFailure('auth_unavailable', 'auth');
      }
      if (error || !data.user || !UUID.test(data.user.id)) return json({ error: "Unauthorized" }, 401);
      try {
        const body = await boundedJson(new Response(request.body), 1024, true, deps.signal);
        record(body);
        if (Object.keys(body).length) return json({ error: "Empty object required" }, 400);
      } catch { return json({ error: "Empty object required" }, 400); }
      const result = await reconcileBilling([data.user.id], deps);
      const snapshot = result.snapshots[0];
      if (!snapshot) throw new Error("Local account unavailable");
      const { user_id: _, ...response } = snapshot;
      if (response.expiresAt && Date.parse(response.expiresAt) <= (deps.now ?? Date.now)()) {
        response.isPremium = false; response.productId = null; response.expiresAt = null; response.accessScope = "none";
      }
      return json(response);
    } catch (error) { return verificationFailure(deps, error); }
  }, deps, 'reconcile');
}

export function createWebhookHandler(deps: Dependencies) {
  return withDeadline(async (request, deps) => {
    if (request.method !== "POST") return json({ error: "POST required" }, 405);
    const expected = `Bearer ${deps.config.webhookAuth}`;
    const actual = request.headers.get("authorization") ?? "";
    // Compare fixed-size hashes to avoid leaking a shared-secret prefix.
    const digest = async (value: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
    const [a, b] = await Promise.all([digest(expected), digest(actual)]);
    let difference = 0;
    for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
    if (!deps.config.webhookAuth || difference !== 0) return json({ error: "Unauthorized" }, 401);
    let event: Record<string, any>;
    try {
      const body = await boundedJson(new Response(request.body), 65536, false, deps.signal);
      record(body); record(body.event); event = body.event;
      if (!text(event.id) || !text(event.type, 100)) throw new Error("Invalid event");
      if (["TEST", "TEMPORARY_ENTITLEMENT_GRANT"].includes(event.type)) return json({ ignored: true });
      if (event.environment == null) {
        if (!ENVIRONMENT_OPTIONAL_EVENTS.has(event.type)) {
          if (SUBSCRIPTION_EVENTS.has(event.type)) throw new Error("Missing environment");
          return json({ ignored: true, reason: "unsupported_environmentless_event" });
        }
      } else {
        if (!["PRODUCTION", "SANDBOX"].includes(event.environment)) throw new Error("Invalid environment");
      }
      if (event.app_id != null) {
        if (!text(event.app_id)) throw new Error("Invalid source app");
        if (deps.config.appId && event.app_id !== deps.config.appId) return json({ ignored: true });
      }
      const identities: string[] = [];
      for (const key of ["app_user_id", "original_app_user_id"]) {
        if (event[key] != null) {
          if (!text(event[key], 1500)) throw new Error("Invalid identity");
          identities.push(event[key]);
        }
      }
      for (const key of ["aliases", "transferred_from", "transferred_to"]) {
        if (event[key] != null) {
          if (!Array.isArray(event[key]) || event[key].length > 50 || event[key].some((id: unknown) => !text(id, 1500))) throw new Error("Invalid identities");
          identities.push(...event[key]);
        }
      }
      const ids = [...new Set(identities.filter((id) => UUID.test(id)).map((id) => id.toLowerCase()))].sort();
      if (ids.length > 50) throw new Error("Too many identities");
      try {
        const result = await reconcileBilling(ids, deps, event);
        return json(result.duplicate ? { duplicate: true } : { processed: true });
      } catch (error) { return verificationFailure(deps, error); }
    } catch { return json({ error: "Invalid RevenueCat event" }, 400); }
  }, deps, 'webhook');
}
