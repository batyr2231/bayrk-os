import type { AgentId } from "@bayrk/shared";
import { AgentDisabledError, HaltedError, assertCanRun } from "./control.js";
import { BudgetExceededError } from "./budget.js";
import { logEvent, setAgentStatus } from "./events.js";

/** Обёртка для любого шага агента: статус в панели, история действий, обработка ошибок. */
export async function runAgent<T>(agent: AgentId, taskId: string | null, label: string, fn: () => Promise<T>): Promise<T> {
  await assertCanRun(agent);
  await setAgentStatus(agent, "working", { detail: label, taskId });
  await logEvent(agent, `▶ ${label}`, { taskId });
  const started = Date.now();
  try {
    const result = await fn();
    await setAgentStatus(agent, "idle", { error: null });
    await logEvent(agent, `✓ ${label} (${((Date.now() - started) / 1000).toFixed(1)} с)`, { taskId, level: "success" });
    return result;
  } catch (e) {
    const err = e as Error;
    const blocked = e instanceof HaltedError || e instanceof BudgetExceededError || e instanceof AgentDisabledError;
    await setAgentStatus(agent, blocked ? "blocked" : "error", { detail: err.message, error: err.message });
    await logEvent(agent, `✗ ${label}: ${err.message}`, { taskId, level: blocked ? "warn" : "error" });
    throw e;
  }
}
