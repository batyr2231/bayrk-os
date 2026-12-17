/**
 * Контроль бюджета AI API с атомарным резервированием.
 *
 * Перед КАЖДЫМ запросом к Claude резервируется оценка его максимальной стоимости
 * (SQL-функция reserve_budget под advisory lock: сумма расходов + активных резервов + новый резерв
 * не может превысить дневной/месячный лимит даже при параллельных запросах).
 * После ответа резерв закрывается фактической стоимостью (settle_budget).
 * Если ответа нет (обрыв, таймаут, остановка) — записывается оценка с пометкой estimated,
 * потому что запрос мог быть уже оплачен. Если API вернул ошибку — резерв снимается (release).
 */
import { MODEL_PRICING, WEB_SEARCH_USD_PER_REQUEST, costOfUsage, type AgentId } from "@bayrk/shared";
import { db, q, qSoft, DbError } from "../db.js";
import { HaltedError, getSettings, updateSettings } from "./control.js";
import { logEvent } from "./events.js";

export class BudgetExceededError extends Error {
  constructor(public scope: "daily" | "monthly", message: string) {
    super(message);
    this.name = "BudgetExceededError";
  }
}

export interface UsageLike {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  server_tool_use?: { web_search_requests?: number | null } | null;
}

export const costOf = costOfUsage;

/**
 * Оценка верхней границы стоимости одного запроса.
 * Кириллица ≈ 2–3 символа на токен, берём 2 (с запасом). Выход — весь max_tokens.
 * Для веб-поиска добавляются стоимость поисков и до 20 000 токенов результатов на каждый поиск.
 */
export function estimateCost(model: string, promptChars: number, maxTokens: number, webSearches = 0) {
  if (!MODEL_PRICING[model]) throw new Error(`Нет тарифа для модели ${model}`);
  const inputTokens = Math.ceil(promptChars / 2) + webSearches * 20_000;
  return costOfUsage(model, { input_tokens: inputTokens, output_tokens: maxTokens }) + webSearches * WEB_SEARCH_USD_PER_REQUEST;
}

export async function getSpend(): Promise<{ today: number; month: number; reserved: number }> {
  const s = await getSettings();
  const rows = (await q("spend_summary", () => db.rpc("spend_summary", { tz: s.timezone }))) as {
    today_usd: number;
    month_usd: number;
    reserved_usd: number;
  }[];
  const r = rows?.[0];
  return { today: Number(r?.today_usd ?? 0), month: Number(r?.month_usd ?? 0), reserved: Number(r?.reserved_usd ?? 0) };
}

let lastNotified = 0;
async function onExceeded(err: BudgetExceededError) {
  // Автозапуск выключается всегда (без опоры на кэш настроек), чтобы планировщик не ставил новые задачи
  await updateSettings({ automation_enabled: false }).catch((e) => console.error("automation off:", (e as Error).message));
  if (Date.now() - lastNotified > 30 * 60_000) {
    lastNotified = Date.now();
    await logEvent("system", `${err.message}. Автозапуск выключен.`, { level: "warn" });
    const { notifyAdmin } = await import("../integrations/telegram.js");
    await notifyAdmin(`⛔️ ${err.message}\nАвтозапуск отключён. Поднимите лимит в панели, если нужно продолжить.`).catch(() => {});
  }
}

/** Атомарный резерв. Бросает BudgetExceededError / HaltedError. */
export async function reserve(agent: AgentId, taskId: string | null, model: string, amountUsd: number): Promise<string> {
  try {
    return (await q("reserve_budget", () =>
      db.rpc("reserve_budget", {
        p_agent: agent,
        p_task: taskId,
        p_model: model,
        p_amount: Number(amountUsd.toFixed(6)),
        p_ttl_seconds: 900,
      }),
    )) as string;
  } catch (e) {
    if (e instanceof DbError && (e.code === "BUD01" || e.code === "BUD02")) {
      const err = new BudgetExceededError(e.code === "BUD01" ? "daily" : "monthly", e.message.replace(/^Supabase: reserve_budget: /, ""));
      await onExceeded(err);
      throw err;
    }
    if (e instanceof DbError && e.code === "BUD03") throw new HaltedError();
    throw e;
  }
}

export async function settle(
  reservationId: string,
  agent: AgentId,
  taskId: string | null,
  model: string,
  u: UsageLike,
  estimated = false,
  overrideCost?: number,
) {
  const cost = overrideCost ?? costOfUsage(model, u);
  // Запись расхода критична: повторяется при сбоях; идемпотентна по reservation_id.
  await q(
    "settle_budget",
    () =>
      db.rpc("settle_budget", {
        p_reservation: reservationId,
        p_agent: agent,
        p_task: taskId,
        p_model: model,
        p_input: u.input_tokens,
        p_output: u.output_tokens,
        p_cache_write: u.cache_creation_input_tokens ?? 0,
        p_cache_read: u.cache_read_input_tokens ?? 0,
        p_searches: u.server_tool_use?.web_search_requests ?? 0,
        p_cost: Number(cost.toFixed(6)),
        p_estimated: estimated,
      }),
    5,
  );
  return cost;
}

export async function release(reservationId: string) {
  // Не критично: резерв истечёт сам через 15 минут.
  await qSoft("release_budget", () => db.rpc("release_budget", { p_reservation: reservationId }));
}
