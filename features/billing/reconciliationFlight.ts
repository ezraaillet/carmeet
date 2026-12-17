type AuthSession = { user: { id: string }; access_token: string };
type ReconciliationResponse = { data: unknown; error: unknown };

function tokenSessionId(token: string, userId: string): string | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part) || part.length % 4 === 1)) return null;
    const decode = (part: string) => {
      const bytes = atob(part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - part.length % 4) % 4));
      return JSON.parse(decodeURIComponent(Array.from(bytes, byte =>
        `%${byte.charCodeAt(0).toString(16).padStart(2, "0")}`).join("")));
    };
    const header = decode(parts[0]);
    const claims = decode(parts[1]);
    if (!header || typeof header.alg !== "string" || !header.alg || header.alg.toLowerCase() === "none" ||
      !claims || claims.sub !== userId || typeof claims.session_id !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(claims.session_id)) return null;
    // These unverified claims identify a session only; server auth still verifies access.
    return claims.session_id.toLowerCase();
  } catch {
    return null;
  }
}

export function createReconciliationFlight(options: {
  getSession: () => Promise<{ data: { session: AuthSession | null }; error: unknown }>;
  invoke: (accessToken: string) => Promise<ReconciliationResponse>;
}) {
  const flights = new Map<string, Promise<ReconciliationResponse>>();

  return async (userId: string) => {
    const { data: auth, error: authError } = await options.getSession();
    if (authError || auth.session?.user.id !== userId) {
      throw new Error("Please sign in again before confirming purchases.");
    }
    const token = auth.session.access_token;
    const key = JSON.stringify([userId, token]);
    let flight = flights.get(key);
    if (!flight) {
      // Only the HTTP operation is shared, never the SDK queue or settled access.
      flight = Promise.resolve().then(() => options.invoke(token)).finally(() => {
        flights.delete(key);
      });
      flights.set(key, flight);
    }
    const { data, error } = await flight;
    // Every caller checks auth again, even when it joined another caller's HTTP.
    const { data: current, error: currentError } = await options.getSession();
    const originalSessionId = current.session?.access_token === token ? null : tokenSessionId(token, userId);
    if (currentError || current.session?.user.id !== userId ||
      (current.session.access_token !== token && (originalSessionId === null ||
        originalSessionId !== tokenSessionId(current.session.access_token, userId)))) {
      throw new Error("Your account changed. Please try again.");
    }
    if (error) throw new Error("Billing confirmation is pending or unavailable. Try Restore purchases shortly.");
    return data;
  };
}
