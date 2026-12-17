/**
 * Производство контента из плана на LangGraph.
 *
 *  claim_items ─┬─(нет плана)─▶ END (ошибка: нужен план)
 *               └─▶ next_item ─┬─▶ content ─▶ design ─▶ qa ─┬─(доработка, до 2 раз)─▶ content
 *                              │                             ├─(принято)──────────────▶ finalize ─▶ next_item
 *                              │                             └─(проверка фактов не пройдена)─▶ discard ─▶ next_item
 *                              └─(пункты закончились)─▶ END
 *
 * Пункты плана захватываются атомарно (claim_plan_items), поэтому два конвейера не делают одно и то же.
 */
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { runContent, type ContentDraft } from "../agents/content.js";
import { StructuredValidationError } from "../core/claude.js";
import { runDesign, type DesignSpec } from "../agents/design.js";
import { reviewContent, type Review } from "../agents/manager.js";
import { getActivePlan, type PlanItemRow } from "../agents/strategy.js";
import { getSettings } from "../core/control.js";
import { logEvent } from "../core/events.js";
import { db, q, qSoft } from "../db.js";
import { notifyAdmin, sendApprovalRequest } from "../integrations/telegram.js";

const MAX_REVISIONS = 2;

const PipelineState = Annotation.Root({
  taskId: Annotation<string>(),
  items: Annotation<PlanItemRow[]>(),
  index: Annotation<number>(),
  current: Annotation<PlanItemRow | null>(),
  contentId: Annotation<string | null>(),
  draft: Annotation<ContentDraft | null>(),
  designSpec: Annotation<DesignSpec | null>(),
  review: Annotation<Review | null>(),
  attempt: Annotation<number>(),
  created: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  discarded: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  rejectReason: Annotation<string | null>(),
});
type S = typeof PipelineState.State;

async function nextItem(s: S): Promise<Partial<S>> {
  const current = s.items[s.index] ?? null;
  return { current, contentId: null, draft: null, designSpec: null, review: null, attempt: 1, rejectReason: null };
}

async function content(s: S): Promise<Partial<S>> {
  const item = s.current!;
  const notes = s.review ? s.review.revision_instructions || s.review.issues.join("\n") : undefined;
  let draft: ContentDraft;
  try {
    draft = await runContent(s.taskId, item, notes, s.draft ?? undefined);
  } catch (e) {
    // Модель так и не убрала выдуманные факты — такой текст не должен попасть к администратору
    if (e instanceof StructuredValidationError) return { rejectReason: e.problem };
    throw e;
  }
  const row = {
    task_id: s.taskId,
    plan_item_id: item.id,
    format: item.format,
    pillar: item.pillar,
    topic: item.topic,
    hook: draft.hook,
    caption: draft.caption,
    hashtags: draft.hashtags,
    slides: draft.slides,
    reel_script: draft.reel_script ?? null,
    story_frames: draft.story_frames ?? null,
    status: "draft",
    updated_at: new Date().toISOString(),
  };
  // plan_item_id уникален → повтор после сбоя обновит тот же черновик, а не создаст второй
  const saved = (await q("content upsert", () => db.from("content_items").upsert(row, { onConflict: "plan_item_id" }).select("id").single())) as { id: string };
  return { draft, contentId: saved.id };
}

async function design(s: S): Promise<Partial<S>> {
  let res: Awaited<ReturnType<typeof runDesign>>;
  try {
    res = await runDesign(s.taskId, s.contentId!, s.current!.format, s.draft!);
  } catch (e) {
    if (e instanceof StructuredValidationError) return { rejectReason: e.problem };
    throw e;
  }
  const { spec, urls } = res;
  await q("content design", () => db.from("content_items").update({ design: spec, media_urls: urls }).eq("id", s.contentId!));
  return { designSpec: spec };
}

async function qa(s: S): Promise<Partial<S>> {
  const review = await reviewContent(s.taskId, s.current!, s.draft!, s.designSpec, s.attempt);
  await q("content qa", () =>
    db
      .from("content_items")
      .update({
        qa_score: review.score,
        qa_notes: [...review.issues, review.revision_instructions].filter(Boolean).join("\n"),
        fact_check: review.factCheck,
      })
      .eq("id", s.contentId!),
  );
  await logEvent(
    "manager",
    `QA ${review.score}/100 — ${review.passed ? "принято" : review.factCheck.ok ? "на доработку" : "нарушения проверки фактов, на доработку"}`,
    { taskId: s.taskId, level: review.passed ? "success" : "warn", data: { issues: review.issues, factCheck: review.factCheck } },
  );
  return { review, attempt: s.attempt + (review.passed ? 0 : 1) };
}

function afterQa(s: S) {
  if (s.review!.passed) return "finalize";
  if (s.attempt <= MAX_REVISIONS + 1) return "content";
  // Исчерпаны доработки: с нарушениями фактов в согласование не отправляем
  return s.review!.factCheck.ok ? "finalize" : "discard";
}

async function finalize(s: S): Promise<Partial<S>> {
  const settings = await getSettings();
  const item = s.current!;
  const scheduledAt = new Date(Math.max(new Date(item.planned_at).getTime(), Date.now() + 2 * 3600_000)).toISOString();
  // Ручное согласование по умолчанию. В авто-режиме сразу в расписание идёт только прошедшее QA.
  const status = settings.auto_mode && s.review!.passed ? "approved" : "pending_approval";
  const updated = (await q("finalize", () =>
    db
      .from("content_items")
      .update({ status, scheduled_at: scheduledAt, approved_by: status === "approved" ? "auto:manager" : null })
      .eq("id", s.contentId!)
      .select("*")
      .single(),
  )) as any;
  await q("plan item produced", () =>
    db.from("plan_items").update({ status: "produced", content_id: s.contentId, updated_at: new Date().toISOString() }).eq("id", item.id),
  );
  if (status === "pending_approval") {
    await sendApprovalRequest(updated).catch((e) => logEvent("system", `Telegram: ${(e as Error).message}`, { level: "warn" }));
  }
  await logEvent("manager", `«${item.topic}» → ${status === "approved" ? "одобрено автоматически" : "ждёт согласования"}`, { taskId: s.taskId });
  return { created: [s.contentId!], index: s.index + 1 };
}

async function discard(s: S): Promise<Partial<S>> {
  const item = s.current!;
  const details = s.rejectReason ?? s.review?.factCheck.violations.join("\n- ") ?? "";
  const reason = `Автоматически отклонено: проверка фактов не пройдена после доработок.\n- ${details}`;
  if (s.contentId) {
    await q("discard content", () => db.from("content_items").update({ status: "rejected", qa_notes: reason, fact_check: { ok: false, violations: [details] } }).eq("id", s.contentId!));
  }
  await q("plan item cancelled", () =>
    db.from("plan_items").update({ status: "cancelled", content_id: s.contentId, notes: reason, updated_at: new Date().toISOString() }).eq("id", item.id),
  );
  await logEvent("manager", `«${item.topic}» не отправлено на согласование: нарушения проверки фактов`, { taskId: s.taskId, level: "warn" });
  return { discarded: [s.contentId ?? `plan:${item.id}`], index: s.index + 1 };
}

export const contentPipeline = new StateGraph(PipelineState)
  .addNode("next_item", nextItem)
  .addNode("content", content)
  .addNode("design", design)
  .addNode("qa", qa)
  .addNode("finalize", finalize)
  .addNode("discard", discard)
  .addEdge(START, "next_item")
  .addConditionalEdges("next_item", (s) => (s.current ? "content" : END), ["content", END])
  .addConditionalEdges("content", (s) => (s.rejectReason ? "discard" : "design"), ["design", "discard"])
  .addConditionalEdges("design", (s) => (s.rejectReason ? "discard" : "qa"), ["qa", "discard"])
  .addConditionalEdges("qa", afterQa, ["content", "finalize", "discard"])
  .addEdge("finalize", "next_item")
  .addEdge("discard", "next_item")
  .compile();

/** Возвращает в план пункты, которые эта задача взяла, но не успела произвести (сбой, остановка). */
export async function releaseClaimedItems(taskId: string) {
  await qSoft("release plan items", () =>
    db
      .from("plan_items")
      .update({ status: "planned", producing_task_id: null, updated_at: new Date().toISOString() })
      .eq("producing_task_id", taskId)
      .eq("status", "producing"),
  );
}

export async function runContentPipeline(taskId: string, input: { days?: number; limit?: number }) {
  const settings = await getSettings();
  const plan = await getActivePlan();
  if (!plan) throw new Error("Нет активного контент-плана. Сначала запустите «План на 30 дней».");
  const days = Math.max(1, Math.min(30, input.days ?? settings.production_horizon_days));
  const until = new Date(Date.now() + days * 86_400_000).toISOString();
  const items = (await q("claim_plan_items", () =>
    db.rpc("claim_plan_items", { p_task: taskId, p_until: until, p_limit: Math.max(1, Math.min(20, input.limit ?? 14)) }),
  )) as PlanItemRow[];
  if (!items.length) {
    await logEvent("manager", `В плане нет пунктов на ближайшие ${days} дн. для производства`, { taskId });
    return { created: [], discarded: [] };
  }
  await logEvent("manager", `В производство: ${items.length} пунктов плана на ${days} дн. Передаю Content Agent.`, { taskId });
  try {
    const final = await contentPipeline.invoke(
      { taskId, items, index: 0, current: null, contentId: null, draft: null, designSpec: null, review: null, attempt: 1, rejectReason: null },
      { recursionLimit: 20 + items.length * 16 },
    );
    await notifyAdmin(
      `🧩 Подготовлено публикаций: ${final.created.length}${final.discarded.length ? `, отклонено проверкой фактов: ${final.discarded.length}` : ""}.\n${
        settings.auto_mode ? "Авто-режим: прошедшие QA поставлены в расписание." : "Ждут вашего согласования."
      }`,
    ).catch(() => {});
    return { created: final.created, discarded: final.discarded };
  } finally {
    await releaseClaimedItems(taskId);
  }
}
