/**
 * Планирование на LangGraph.
 *
 * monthlyPlanGraph:  manager_route ─┬─(тренды устарели)─▶ research ─┐
 *                                    └───────────────────────────────┴─▶ strategy_month ─▶ END
 *
 * planReviewGraph:   analytics ─▶ manager_route ─┬─▶ research ─┐
 *                                                 └─────────────┴─▶ strategy_revise ─▶ END
 *   (если активного плана нет — strategy_month вместо strategy_revise)
 */
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { runAnalyticsReport, syncInsights } from "../agents/analytics.js";
import { needResearch } from "../agents/manager.js";
import { runResearch } from "../agents/research.js";
import { createMonthlyPlan, getActivePlan, revisePlan } from "../agents/strategy.js";
import { features } from "../config.js";
import { logEvent } from "../core/events.js";
import { notifyAdmin, esc } from "../integrations/telegram.js";

const PlanState = Annotation.Root({
  taskId: Annotation<string>(),
  focus: Annotation<string | undefined>(),
  forceResearch: Annotation<boolean>(),
  doResearch: Annotation<boolean>(),
  hasPlan: Annotation<boolean>(),
  summary: Annotation<string>(),
});
type S = typeof PlanState.State;

async function managerRoute(s: S): Promise<Partial<S>> {
  const r = await needResearch(s.taskId, s.forceResearch);
  await logEvent("manager", r.reason, { taskId: s.taskId });
  const plan = await getActivePlan();
  return { doResearch: r.need, hasPlan: Boolean(plan) };
}

async function research(s: S): Promise<Partial<S>> {
  await runResearch(s.taskId, s.focus);
  return {};
}

async function strategyMonth(s: S): Promise<Partial<S>> {
  const r = await createMonthlyPlan(s.taskId, { focus: s.focus });
  return { summary: `План на 30 дней: ${r.items} публикаций (${r.start} — ${r.end})` };
}

async function analytics(s: S): Promise<Partial<S>> {
  if (!features.instagram) {
    await logEvent("analytics", "Instagram не подключён — корректировка без новых данных статистики", { taskId: s.taskId, level: "warn" });
    return {};
  }
  await syncInsights(s.taskId).catch((e) => logEvent("analytics", `Сбор статистики: ${(e as Error).message}`, { taskId: s.taskId, level: "warn" }));
  await runAnalyticsReport(s.taskId);
  return {};
}

async function strategyRevise(s: S): Promise<Partial<S>> {
  const r = await revisePlan(s.taskId);
  return { summary: `План скорректирован: изменено ${r.updated}, пропущено ${r.skipped}, добавлено ${r.added}. ${r.summary}` };
}

export const monthlyPlanGraph = new StateGraph(PlanState)
  .addNode("manager_route", managerRoute)
  .addNode("research", research)
  .addNode("strategy_month", strategyMonth)
  .addEdge(START, "manager_route")
  .addConditionalEdges("manager_route", (s) => (s.doResearch ? "research" : "strategy_month"), ["research", "strategy_month"])
  .addEdge("research", "strategy_month")
  .addEdge("strategy_month", END)
  .compile();

export const planReviewGraph = new StateGraph(PlanState)
  .addNode("analytics", analytics)
  .addNode("manager_route", managerRoute)
  .addNode("research", research)
  .addNode("strategy_month", strategyMonth)
  .addNode("strategy_revise", strategyRevise)
  .addEdge(START, "analytics")
  .addEdge("analytics", "manager_route")
  .addConditionalEdges(
    "manager_route",
    (s) => (s.doResearch ? "research" : s.hasPlan ? "strategy_revise" : "strategy_month"),
    ["research", "strategy_revise", "strategy_month"],
  )
  .addConditionalEdges("research", (s) => (s.hasPlan ? "strategy_revise" : "strategy_month"), ["strategy_revise", "strategy_month"])
  .addEdge("strategy_month", END)
  .addEdge("strategy_revise", END)
  .compile();

const initial = (taskId: string, input: { focus?: string; forceResearch?: boolean }) => ({
  taskId,
  focus: input.focus,
  forceResearch: Boolean(input.forceResearch),
  doResearch: false,
  hasPlan: false,
  summary: "",
});

export async function runMonthlyPlan(taskId: string, input: { focus?: string; forceResearch?: boolean }) {
  const r = await monthlyPlanGraph.invoke(initial(taskId, input));
  await notifyAdmin(`🗓 ${esc(r.summary)}\nПроверьте план в панели → «План».`).catch(() => {});
  return { summary: r.summary };
}

export async function runPlanReview(taskId: string, input: { focus?: string }) {
  const r = await planReviewGraph.invoke(initial(taskId, input));
  await notifyAdmin(`🔁 ${esc(r.summary)}`).catch(() => {});
  return { summary: r.summary };
}
