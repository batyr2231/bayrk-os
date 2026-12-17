import type { TaskType } from "@bayrk/shared";
import { runAnalyticsReport, syncInsights } from "../agents/analytics.js";
import { requestPublishNow } from "../agents/publishing.js";
import { runResearch } from "../agents/research.js";
import { handleInbound } from "../agents/sales.js";
import { db, q, qSoft } from "../db.js";
import { runContentPipeline } from "../graph/contentPipeline.js";
import { runMonthlyPlan, runPlanReview } from "../graph/planning.js";
import { BudgetExceededError } from "./budget.js";
import { AgentDisabledError, HaltedError, isAbortLike } from "./control.js";
import { logEvent } from "./events.js";

export interface TaskRow {
  id: string;
  type: TaskType;
  title: string;
  input: Record<string, any>;
  attempts: number;
}

/**
 * Постановка задачи. dedupeKey — защита от двойной постановки (например, плановые задачи
 * при перезапуске воркера): повтор с тем же ключом молча игнорируется.
 */
export async function enqueue(
  type: TaskType,
  title: string,
  input: Record<string, unknown> = {},
  requestedBy = "system",
  agentId?: string,
  dedupeKey?: string,
): Promise<string | null> {
  try {
    const row = (await q("enqueue", () =>
      db
        .from("tasks")
        .insert({ type, title, input, requested_by: requestedBy, agent_id: agentId ?? null, dedupe_key: dedupeKey ?? null })
        .select("id")
        .single(),
    )) as { id: string };
    await logEvent("manager", `Новая задача: ${title}`, { taskId: row.id });
    return row.id;
  } catch (e) {
    if ((e as { code?: string }).code === "23505" && dedupeKey) return null;
    throw e;
  }
}

const handlers: Record<TaskType, (t: TaskRow) => Promise<unknown>> = {
  monthly_plan: (t) => runMonthlyPlan(t.id, t.input),
  plan_review: (t) => runPlanReview(t.id, t.input),
  content_pipeline: (t) => runContentPipeline(t.id, t.input),
  research: (t) => runResearch(t.id, t.input.focus),
  publish: (t) => requestPublishNow(t.input.content_id),
  analytics_sync: (t) => syncInsights(t.id),
  analytics_report: async (t) => {
    await syncInsights(t.id).catch(() => null);
    return runAnalyticsReport(t.id);
  },
  sales_inbound: (t) => handleInbound(t.id, t.input.inbound_id),
};

export async function claimTask(): Promise<TaskRow | null> {
  const data = (await q("claim_next_task", () => db.rpc("claim_next_task"))) as TaskRow[] | TaskRow | null;
  return (Array.isArray(data) ? data[0] : data) ?? null;
}

export async function executeTask(t: TaskRow) {
  const handler = handlers[t.type];
  if (!handler) {
    await qSoft("task unknown", () => db.from("tasks").update({ status: "failed", error: `Неизвестный тип ${t.type}`, finished_at: new Date().toISOString() }).eq("id", t.id));
    return;
  }
  try {
    const output = await handler(t);
    await q("task done", () =>
      db.from("tasks").update({ status: "done", output: (output ?? null) as any, finished_at: new Date().toISOString() }).eq("id", t.id).eq("status", "running"),
    );
  } catch (e) {
    const err = e as Error;
    const cancelled = e instanceof HaltedError || isAbortLike(e) || e instanceof AgentDisabledError;
    // Входящие обращения при остановке не теряются: возвращаются в очередь и будут обработаны после возобновления
    const requeue = t.type === "sales_inbound" && (e instanceof HaltedError || isAbortLike(e));
    await qSoft("task failed", () =>
      db
        .from("tasks")
        .update(
          requeue
            ? { status: "queued", started_at: null, error: err.message }
            : { status: cancelled ? "cancelled" : "failed", error: err.message, finished_at: new Date().toISOString() },
        )
        .eq("id", t.id),
    );
    if (!(e instanceof BudgetExceededError) && !cancelled) {
      await logEvent("system", `Задача «${t.title}» завершилась ошибкой: ${err.message}`, { taskId: t.id, level: "error" });
    }
  }
}
