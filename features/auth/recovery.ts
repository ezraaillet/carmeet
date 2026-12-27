import type { SupabaseClient } from "@supabase/supabase-js";

type Auth = SupabaseClient["auth"];
export type RecoveryState = {
  status: "request" | "verifying" | "ready" | "updating" | "complete" | "invalid";
  error?: string;
};
export const RECOVERY_REDIRECT = "cruizr://reset-password";
const INVALID_LINK = "This recovery link is invalid or expired. Request a new email and open its latest link.";

export function resetReturnPath(value: unknown) {
  return value === "/auth" || value === "/edit-profile" ? value : "/map";
}

export function recoveryLinkFromParams(params: Record<string, unknown>): string | null {
  const keys = ["access_token", "refresh_token", "type", "code", "error", "error_code", "error_description", "token_hash", "#"];
  if (!keys.some((key) => params[key] !== undefined)) return null;
  const query = new URLSearchParams();
  for (const key of keys) {
    if (params[key] === undefined) continue;
    if (typeof params[key] !== "string") throw new Error(INVALID_LINK);
    if (key !== "#") query.append(key, params[key]);
  }
  // Expo Router 6 preserves native fragments as its '#' search parameter.
  return `${RECOVERY_REDIRECT}?${query}${params["#"] ? `#${params["#"]}` : ""}`;
}

export function parseRecoveryLink(raw: string) {
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new Error(INVALID_LINK); }
  if (url.protocol !== "cruizr:" || url.username || url.password || url.port ||
    !((url.hostname === "reset-password" && (url.pathname === "" || url.pathname === "/")) ||
      (!url.hostname && url.pathname === "/reset-password"))) throw new Error(INVALID_LINK);
  const values = new URLSearchParams(url.search);
  new URLSearchParams(url.hash.slice(1)).forEach((value, key) => values.append(key, value));
  for (const key of new Set(values.keys())) {
    if (values.getAll(key).length !== 1) throw new Error(INVALID_LINK);
  }
  // database/supabase.ts uses the SDK's default implicit flow, not PKCE.
  if (values.has("code")) throw new Error("This app does not support PKCE recovery links. Request a new reset email from this app.");
  if (values.has("error") || values.has("error_code") || values.has("error_description")) throw new Error(INVALID_LINK);
  const access_token = values.get("access_token");
  const refresh_token = values.get("refresh_token");
  if (values.get("type") !== "recovery" || !access_token || !refresh_token ||
    /\s/.test(access_token + refresh_token)) throw new Error(INVALID_LINK);
  return { access_token, refresh_token };
}

// Each attempt owns an isolated, non-persisted auth client. A late setSession must
// never replace the app's session or the session belonging to a newer link.
export function createRecoveryController({ accountAuth, createAuth, onChange, now = Date.now }: {
  accountAuth: Pick<Auth, "getSession" | "onAuthStateChange">;
  createAuth: () => Pick<Auth, "getClaims" | "getUser" | "setSession" | "getSession" | "updateUser">;
  onChange: (state: RecoveryState) => void;
  now?: () => number;
}) {
  let generation = 0;
  let disposed = false;
  let state: RecoveryState = { status: "request" };
  let proof: { auth: ReturnType<typeof createAuth>; token: string; userId: string;
    accountToken: string | null; expiresAt: number; ticket: number } | null = null;
  let lastLink: string | null = null;
  let expectedAccount: string | null | undefined;
  function publish(next: RecoveryState) {
    if (!disposed) { state = next; onChange(next); }
  }
  function invalidate(error: string) {
    generation++;
    proof = null;
    publish({ status: "invalid", error });
  }
  const subscription = accountAuth.onAuthStateChange((event, session) => {
    const initialChanged = event === "INITIAL_SESSION" && expectedAccount !== undefined &&
      (session?.access_token ?? null) !== expectedAccount;
    if ((event !== "INITIAL_SESSION" || initialChanged) && state.status !== "request" && state.status !== "complete") {
      invalidate("Your sign-in session changed. Reopen the recovery link to continue.");
    }
  }).data.subscription;
  const current = (ticket: number) => !disposed && ticket === generation;
  async function accountSession() {
    const result = await accountAuth.getSession();
    if (result.error) throw new Error(INVALID_LINK);
    return result.data.session;
  }
  async function open(raw: string) {
    if (disposed || (raw === lastLink && ["verifying", "ready", "updating", "complete"].includes(state.status))) return;
    lastLink = raw;
    const ticket = ++generation;
    proof = null;
    expectedAccount = undefined;
    publish({ status: "verifying" });
    try {
      const tokens = parseRecoveryLink(raw);
      const auth = createAuth();
      const account = await accountSession();
      if (!current(ticket)) return;
      expectedAccount = account?.access_token ?? null;
      const verified = await auth.getClaims(tokens.access_token);
      if (!current(ticket)) return;
      const claims = verified.data?.claims;
      if (verified.error || !claims || !claims.sub || !claims.session_id ||
        typeof claims.exp !== "number" || claims.exp * 1000 <= now() ||
        !Array.isArray(claims.amr) || !claims.amr.some((entry) => entry.method === "recovery")) {
        throw new Error(INVALID_LINK);
      }
      const user = await auth.getUser(tokens.access_token);
      if (!current(ticket)) return;
      if (user.error || user.data.user?.id !== claims.sub) throw new Error(INVALID_LINK);
      if (account && account.user.id !== claims.sub) {
        throw new Error("This link belongs to a different account. Sign out first, then reopen the recovery link.");
      }
      const latest = await accountSession();
      if (!current(ticket)) return;
      if ((latest?.access_token ?? null) !== (account?.access_token ?? null)) throw new Error(INVALID_LINK);
      const established = await auth.setSession(tokens);
      if (!current(ticket)) return;
      if (established.error || established.data.session?.access_token !== tokens.access_token ||
        established.data.session.user.id !== claims.sub) throw new Error(INVALID_LINK);
      proof = { auth, token: tokens.access_token, userId: claims.sub, accountToken: account?.access_token ?? null,
        expiresAt: claims.exp * 1000, ticket };
      publish({ status: "ready" });
    } catch (error) {
      if (current(ticket)) {
        proof = null;
        // Only our fixed validation messages can reach the UI, never SDK errors containing URLs/tokens.
        publish({ status: "invalid", error: error instanceof Error &&
          [INVALID_LINK, "This app does not support PKCE recovery links. Request a new reset email from this app.",
            "This link belongs to a different account. Sign out first, then reopen the recovery link."].includes(error.message)
          ? error.message : INVALID_LINK });
      }
    }
  }
  async function update(password: string) {
    const active = proof;
    if (state.status !== "ready" || !active || !current(active.ticket)) return;
    publish({ status: "updating" });
    try {
      const account = await accountSession();
      if (!current(active.ticket)) return;
      if ((account?.access_token ?? null) !== active.accountToken || active.expiresAt <= now()) throw new Error(INVALID_LINK);
      const session = await active.auth.getSession();
      if (!current(active.ticket)) return;
      if (session.error || session.data.session?.access_token !== active.token ||
        session.data.session.user.id !== active.userId) throw new Error(INVALID_LINK);
      const verified = await active.auth.getUser(active.token);
      if (!current(active.ticket)) return;
      if (verified.error || verified.data.user?.id !== active.userId || active.expiresAt <= now()) throw new Error(INVALID_LINK);
      const result = await active.auth.updateUser({ password });
      if (!current(active.ticket)) return;
      if (result.error || result.data.user?.id !== active.userId) throw new Error(INVALID_LINK);
      proof = null;
      publish({ status: "complete" });
    } catch {
      if (current(active.ticket)) invalidate("The password could not be updated. Request a new recovery link and try again.");
    }
  }
  return {
    open, update,
    dispose() { disposed = true; generation++; proof = null; lastLink = null; subscription.unsubscribe(); },
  };
}
