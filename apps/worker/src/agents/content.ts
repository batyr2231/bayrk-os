import { z } from "zod";
import { callStructured } from "../core/claude.js";
import { getSettings } from "../core/control.js";
import { factCheck } from "../core/factcheck.js";
import { casesBlock, contextBlock, verifiedCases, type VerifiedCase } from "../core/memory.js";
import { runAgent } from "../core/runner.js";
import type { PlanItemRow } from "./strategy.js";

const SlideTextSchema = z.object({
  kicker: z.string().max(40).optional().describe("Рубрика над заголовком, 1-3 слова"),
  headline: z.string().max(110).describe("Короткий сильный заголовок слайда"),
  body: z.string().max(220).optional(),
  points: z.array(z.string().max(70)).max(5).optional().describe("Пункты списка"),
  stat: z.object({ value: z.string().max(8), label: z.string().max(90) }).optional().describe("Только цифра из numeric_claims"),
});

export const ContentDraftSchema = z.object({
  hook: z.string().describe("Первая строка, цепляющая внимание"),
  caption: z.string().max(2100).describe("Полный текст подписи с абзацами и призывом к действию"),
  hashtags: z.array(z.string()).max(12),
  slides: z.array(SlideTextSchema).min(1).max(8).describe("Тексты на изображениях: post — 1, carousel — 4-8, story — 1-3, reel — 1 (обложка)"),
  reel_script: z
    .object({
      duration_sec: z.number(),
      audio: z.string().describe("Тип звука/музыки"),
      scenes: z.array(z.object({ seconds: z.string(), visual: z.string(), voiceover: z.string(), on_screen_text: z.string() })).min(3).max(12),
    })
    .optional(),
  story_frames: z.array(z.object({ text: z.string(), interactive: z.string().optional().describe("Опрос, вопрос, ссылка") })).optional(),
  case_refs: z.array(z.string()).describe("id подтверждённых кейсов, на которые опирается текст; пусто, если кейсов нет"),
  numeric_claims: z
    .array(
      z.object({
        text: z.string().describe("Фрагмент с цифрой ровно как в тексте, например «до 40%»"),
        source: z.string().describe("case:<id> | url:<https://...> | knowledge:<id> | estimate"),
      }),
    )
    .describe("Каждая цифра результата (%, «в N раз», xN) из всех текстов"),
});
export type ContentDraft = z.infer<typeof ContentDraftSchema>;

export function draftTexts(d: Partial<ContentDraft>): string[] {
  return [
    d.hook ?? "",
    d.caption ?? "",
    ...(d.slides ?? []).flatMap((s) => [s.kicker ?? "", s.headline, s.body ?? "", ...(s.points ?? []), s.stat ? `${s.stat.value} ${s.stat.label}` : ""]),
    ...(d.reel_script?.scenes ?? []).flatMap((s) => [s.voiceover, s.on_screen_text, s.visual]),
    ...(d.story_frames ?? []).map((f) => f.text),
  ];
}

export function checkDraft(d: ContentDraft, cases: VerifiedCase[]) {
  return factCheck(
    {
      texts: draftTexts(d),
      case_refs: d.case_refs,
      numeric_claims: d.numeric_claims,
      stats: d.slides.map((s) => s.stat?.value ?? "").filter(Boolean),
    },
    cases,
  );
}

export async function runContent(taskId: string | null, item: PlanItemRow, revisionNotes?: string, previous?: ContentDraft) {
  return runAgent("content", taskId, `${revisionNotes ? "Доработка" : "Текст"}: ${item.topic}`, async () => {
    const s = await getSettings();
    const cases = await verifiedCases();
    const ctx = await contextBlock(["brand", "strategy", "audience", "trend", "learning", "feedback", "faq"], 4);
    return callStructured({
      agent: "content",
      taskId,
      system: `Ты Content Agent ${s.brand.name}. Пишешь тексты для Instagram на русском: посты, карусели, Stories, сценарии Reels.
Правила: конкретика вместо общих слов, короткие абзацы, без канцелярита и клише.

ЖЁСТКИЕ ПРАВИЛА ДОСТОВЕРНОСТИ (проверяются автоматически, нарушение = возврат на доработку):
1. Не выдумывай клиентов, проекты, отзывы, кейсы и результаты внедрений. Упоминать можно только подтверждённые кейсы
   из списка ниже и только со ссылкой на их id в case_refs.
2. Типовая ситуация допустима, если она явно помечена «Пример:» или «Представим:», без названий компаний и без цифр результата.
3. Каждая цифра результата (%, «в N раз», xN) должна быть в numeric_claims с источником: case:<id>, url:<источник из базы знаний>,
   knowledge:<id> или estimate (только с оговоркой «примерно/около/до/в среднем» и не про клиентов).
4. Цены и сроки — только из предложения бренда.
Эмодзи умеренно. Хэштеги релевантные, до 12. Призыв к действию: ${s.brand.cta}

${casesBlock(cases)}

${ctx}`,
      prompt: `Задача из контент-плана:
Формат: ${item.format}
Рубрика: ${item.pillar}
Тема: ${item.topic}
Угол: ${item.angle}
Цель: ${item.goal}
${item.format === "reel" ? "Обязательно добавь reel_script (сцены по секундам) и 1 слайд-обложку." : ""}
${item.format === "story" ? "Добавь story_frames (2-4 кадра) и по слайду с текстом на каждый кадр." : ""}
${revisionNotes ? `\nМенеджер вернул на доработку. Замечания:\n${revisionNotes}\n\nПредыдущая версия:\n${JSON.stringify(previous, null, 1)}` : ""}`,
      schema: ContentDraftSchema,
      toolName: "submit_content",
      toolDescription: "Сдать готовый контент",
      maxTokens: 6000,
      validate: (d) => {
        const r = checkDraft(d, cases);
        return r.ok ? null : `Проверка фактов не пройдена:\n- ${r.violations.join("\n- ")}`;
      },
    });
  });
}
