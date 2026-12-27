import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { createDeleteAccountHandler } from "../_shared/deleteAccount.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(8_000) }) },
});

// Deploy with gateway verify_jwt=false for current signing keys; getUser verifies every caller.
Deno.serve(createDeleteAccountHandler({ db, log: (code) => console.error(JSON.stringify({ code })) }));
