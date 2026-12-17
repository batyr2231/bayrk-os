import "server-only";
import type { Settings } from "@bayrk/shared";
import { db } from "./db";

export async function getSettings(): Promise<Settings> {
  const { data, error } = await db.from("settings").select("*").eq("id", 1).single();
  if (error || !data) throw new Error(`Нет настроек: ${error?.message}. Примените миграции и seed.sql.`);
  return { ...data, daily_limit_usd: Number(data.daily_limit_usd), monthly_limit_usd: Number(data.monthly_limit_usd) } as Settings;
}

export async function getSpend() {
  const { data } = await db.rpc("spend_summary", { tz: "Asia/Almaty" });
  const row = Array.isArray(data) ? data[0] : data;
  return { today: Number(row?.today_usd ?? 0), month: Number(row?.month_usd ?? 0), reserved: Number(row?.reserved_usd ?? 0) };
}

export async function getAgents() {
  const { data } = await db.from("agents").select("*");
  return data ?? [];
}

export async function getSystemStatus() {
  const { data } = await db.from("system_status").select("*");
  return Object.fromEntries((data ?? []).map((r) => [r.key, r])) as Record<
    string,
    { key: string; ok: boolean; detail: string; data: any; updated_at: string } | undefined
  >;
}

export async function getEvents(limit = 30, agent?: string) {
  let q = db.from("agent_events").select("*").order("created_at", { ascending: false }).limit(limit);
  if (agent) q = q.eq("agent_id", agent);
  const { data } = await q;
  return data ?? [];
}

export async function countBy(table: string, column: string, value: string) {
  const { count } = await db.from(table).select("*", { count: "exact", head: true }).eq(column, value);
  return count ?? 0;
}
