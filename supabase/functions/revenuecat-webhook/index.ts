import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { billingConfig, createWebhookHandler } from "../_shared/billing.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(15000) }) },
});
Deno.serve(createWebhookHandler({ config: billingConfig((name) => Deno.env.get(name)), db }));
