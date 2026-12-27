import { createClient } from "@supabase/supabase-js";

export function createRecoveryAuth() {
  return createClient(process.env.EXPO_PUBLIC_SUPABASE_URL!, process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { flowType: "implicit", detectSessionInUrl: false, persistSession: false,
      autoRefreshToken: false, storageKey: "cruizr-isolated-recovery" },
  }).auth;
}
