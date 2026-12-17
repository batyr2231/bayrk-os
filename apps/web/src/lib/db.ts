import "server-only";
import { createClient } from "@supabase/supabase-js";

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

/** Серверный клиент Supabase (service role). Никогда не импортируйте в клиентские компоненты. */
export const db = createClient(url ?? "http://missing.supabase", key ?? "missing", {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { fetch: (input, init) => fetch(input, { ...init, cache: "no-store" }) },
});

export const dbConfigured = Boolean(url && key);
