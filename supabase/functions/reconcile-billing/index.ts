import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { billingConfig, createReconcileHandler } from "../_shared/billing.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(15000) }) },
});
// Gateway JWT verification is disabled to support current Supabase signing keys.
// The shared handler validates the bearer with auth.getUser before any billing RPC.
Deno.serve(createReconcileHandler({ config: billingConfig((name) => Deno.env.get(name)), db }));
