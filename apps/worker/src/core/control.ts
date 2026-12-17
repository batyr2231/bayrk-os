import type { AgentId, Settings } from "@bayrk/shared";
import { db, q } from "../db.js";

export class HaltedError extends Error {
  constructor() {
    super("Работа агентов остановлена администратором (аварийная остановка).");
    this.name = "HaltedError";
  }
}

export class AgentDisabledError extends Error {
  constructor(agent: AgentId) {
    super(`Агент ${agent} отключён в панели.`);
    this.name = "AgentDisabledError";
  }
}

let cached: { at: number; value: Settings } | null = null;

export async function getSettings(fresh = false): Promise<Settings> {
  if (!fresh && cached && Date.now() - cached.at < 3000) return cached.value;
  const row = (await q("settings", () => db.from("settings").select("*").eq("id", 1).single())) as Settings;
  row.daily_limit_usd = Number(row.daily_limit_usd);
  row.monthly_limit_usd = Number(row.monthly_limit_usd);
  cached = { at: Date.now(), value: row };
  if (row.halted) triggerHalt();
  return row;
}

export async function updateSettings(patch: Partial<Settings>) {
  await q("settings update", () => db.from("settings").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", 1));
  cached = null;
}

// ─── Глобальный сигнал остановки ───
// Все внешние операции (Claude, Instagram, ожидания) получают этот сигнал и прерываются сразу,
// не дожидаясь следующего цикла планировщика.
let haltCtrl = new AbortController();

export function haltSignal(): AbortSignal {
  return haltCtrl.signal;
}

export function isHalted() {
  return haltCtrl.signal.aborted;
}

export function triggerHalt() {
  if (!haltCtrl.signal.aborted) haltCtrl.abort(new HaltedError());
}

export function resetHalt() {
  if (haltCtrl.signal.aborted) haltCtrl = new AbortController();
}

/** Сигнал, который срабатывает при остановке ИЛИ по таймауту. */
export function opSignal(timeoutMs: number, withHalt = true): AbortSignal {
  const t = AbortSignal.timeout(timeoutMs);
  return withHalt ? AbortSignal.any([haltSignal(), t]) : t;
}

/** Пауза, прерываемая остановкой. */
export function sleep(ms: number, signal: AbortSignal = haltSignal()): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new HaltedError());
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new HaltedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function isAbortLike(e: unknown) {
  const err = e as Error;
  return e instanceof HaltedError || err?.name === "AbortError" || err?.name === "APIUserAbortError" || err?.name === "TimeoutError";
}

/**
 * Проверка перед действием агента. fresh=true — читать флаг остановки прямо из базы
 * (используется перед необратимыми операциями: публикация, отправка сообщения клиенту).
 */
export async function assertCanRun(agent?: AgentId, opts: { fresh?: boolean } = {}) {
  if (isHalted() && !opts.fresh) throw new HaltedError();
  const s = await getSettings(opts.fresh);
  if (s.halted) throw new HaltedError();
  if (agent) {
    const row = await q("agent enabled", () => db.from("agents").select("enabled").eq("id", agent).single());
    if (row && (row as { enabled: boolean }).enabled === false) throw new AgentDisabledError(agent);
  }
}
