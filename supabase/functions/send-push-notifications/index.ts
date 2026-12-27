import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { createPushHandler } from "../_shared/pushDelivery.ts";

const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const db = createClient(Deno.env.get("SUPABASE_URL")!, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(10_000) }) },
});

Deno.serve(createPushHandler({
  db, serviceRoleKey, expoAccessToken: Deno.env.get("EXPO_ACCESS_TOKEN"),
  log: (code) => console.error(JSON.stringify({ code })),
}));
