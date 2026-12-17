import { z } from "zod";
import { callStructured } from "../core/claude.js";
import { getSettings } from "../core/control.js";
import { factCheck, type FactCheckResult } from "../core/factcheck.js";
import { casesBlock, contextBlock, verifiedCases } from "../core/memory.js";
import { runAgent } from "../core/runner.js";
import { db, q } from "../db.js";
import { checkDraft, type ContentDraft } from "./content.js";
import { designTexts, type DesignSpec } from "./design.js";
import type { PlanItemRow } from "./strategy.js";

export const QA_PASS_SCORE = 75;

const ReviewSchema = z.object({
  score: z.number().int().min(0).max(100),
  verdict: z.enum(["approve", "revise"]),
  strengths: z.array(z.string()).max(5),
  issues: z.array(z.string()).max(8),
  revision_instructions: z.string().describe("Конкретные правки для Content Agent, если verdict = revise"),
});
export type Review = z.infer<typeof ReviewSchema> & { factCheck: FactCheckResult; passed: boolean };

/** Manager: решает, нужен ли Research перед планированием (без лишних расходов на LLM). */
export async function needResearch(taskId: string | null, force?: boolean) {
  return runAgent("manager", taskId, "Распределение задач", async () => {
    const rows = (await q("last trend", () =>
      db.from("knowledge").select("created_at").eq("kind", "trend").order("created_at", { ascending: false }).limit(1),
    )) as { created_at: string }[];
    const last = rows?.[0]?.created_at ? new Date(rows[0].created_at) : null;
    const stale = !last || Date.now() - last.getTime() > 5 * 86_400_000;
    const need = Boolean(force) || stale;
    return {
      need,
      reason: need
        ? force
          ? "Исследование запрошено явно — подключаю Research Agent"
          : "Данные о трендах устарели (старше 5 дней) — подключаю Research Agent"
        : `Свежие тренды есть (${last!.toISOString().slice(0, 10)}) — Research пропускаю`,
    };
  });
}

/**
 * Manager: контроль качества. Автоматическая проверка фактов выполняется в коде и имеет приоритет:
 * при нарушениях публикация возвращается на доработку независимо от оценки модели.
 */
export async function reviewContent(taskId: string | null, item: PlanItemRow, draft: ContentDraft, design: DesignSpec | null, attempt: number): Promise<Review> {
  return runAgent("manager", taskId, `QA: ${item.topic} (попытка ${attempt})`, async () => {
    const s = await getSettings();
    const cases = await verifiedCases();
    const fcDraft = checkDraft(draft, cases);
    const fcDesign = design
      ? factCheck({ texts: designTexts(design), case_refs: draft.case_refs, numeric_claims: draft.numeric_claims, stats: design.slides.map((x) => x.stat?.value ?? "").filter(Boolean) }, cases)
      : { ok: true, violations: [] };
    const fc: FactCheckResult = { ok: fcDraft.ok && fcDesign.ok, violations: [...fcDraft.violations, ...fcDesign.violations] };

    const ctx = await contextBlock(["brand", "strategy", "feedback"], 4);
    const review = await callStructured({
      agent: "manager",
      taskId,
      system: `Ты Manager Agent — руководитель команды AI-агентов ${s.brand.name}. Отвечаешь за качество перед тем, как контент увидит администратор.
Проверяй: соответствие задаче и стратегии, тон бренда, силу хука, ясность пользы, призыв к действию,
отсутствие выдуманных клиентов/кейсов/цифр (см. подтверждённые кейсы), грамматику, соответствие слайдов подписи, длину текста на слайдах.
Порог одобрения: ${QA_PASS_SCORE}/100.

${casesBlock(cases)}

${ctx}`,
      prompt: `Задача: ${JSON.stringify(item)}
Контент: ${JSON.stringify(draft)}
Макеты: ${design ? JSON.stringify(design) : "(ещё нет)"}
Автоматическая проверка фактов: ${fc.ok ? "пройдена" : `НАРУШЕНИЯ:\n- ${fc.violations.join("\n- ")}`}`,
      schema: ReviewSchema,
      toolName: "submit_review",
      toolDescription: "Вынести решение по качеству",
      maxTokens: 1500,
    });

    const passed = fc.ok && review.verdict === "approve" && review.score >= QA_PASS_SCORE;
    const instructions = fc.ok
      ? review.revision_instructions
      : `Обязательно исправить (проверка фактов):\n- ${fc.violations.join("\n- ")}\n${review.revision_instructions}`;
    return { ...review, revision_instructions: instructions, verdict: passed ? "approve" : "revise", factCheck: fc, passed };
  });
}
