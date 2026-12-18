import { z } from "zod";
import { callStructured } from "../core/claude.js";
import { getSettings } from "../core/control.js";
import { logEvent } from "../core/events.js";
import { factCheck } from "../core/factcheck.js";
import { contextBlock, verifiedCases } from "../core/memory.js";
import { runAgent } from "../core/runner.js";
import { renderSlide } from "../design/render.js";
import { uploadPublic } from "../integrations/storage.js";
import type { ContentDraft } from "./content.js";

const DesignSchema = z.object({
  rationale: z.string().describe("Коротко: визуальная идея и почему"),
  slides: z
    .array(
      z.object({
        template: z.enum(["cover", "statement", "list", "stat", "cta"]),
        theme: z.enum(["dark", "light"]),
        kicker: z.string().max(40).optional(),
        headline: z.string().max(110),
        body: z.string().max(220).optional(),
        points: z.array(z.string().max(70)).max(5).optional(),
        stat: z.object({ value: z.string().max(8), label: z.string().max(90) }).optional(),
      }),
    )
    .min(1)
    .max(10),
});
export type DesignSpec = z.infer<typeof DesignSchema>;

export function designTexts(spec: DesignSpec) {
  return spec.slides.flatMap((s) => [s.kicker ?? "", s.headline, s.body ?? "", ...(s.points ?? []), s.stat ? `${s.stat.value} ${s.stat.label}` : ""]);
}

export async function runDesign(taskId: string | null, contentId: string, format: string, draft: ContentDraft) {
  return runAgent("design", taskId, `Визуал (${format}, ${draft.slides.length} слайд.)`, async () => {
    const s = await getSettings();
    const cases = await verifiedCases();
    const ctx = await contextBlock(["brand", "learning"], 3);
    const spec = await callStructured({
      agent: "design",
      taskId,
      system: `Ты Design Agent ${s.brand.name}. Превращаешь тексты в макеты фирменного стиля: премиальный чёрно-белый минимализм,
крупная типографика, много воздуха.
Шаблоны: cover — первый слайд карусели; statement — одна мысль; list — заголовок + до 5 пунктов;
stat — крупная цифра (ТОЛЬКО если эта цифра есть в numeric_claims); cta — финальный слайд с призывом.
Тема: dark по умолчанию; light — для акцента, не более трети слайдов.
Сокращай длинные тексты. НЕ добавляй новых фактов, цифр, клиентов и обещаний — только то, что есть в текстах Content Agent.
Карусель: первый слайд cover, последний cta.
Типографика: без эмодзи и пиктограмм (✅, 👉, 🖤), без стрелок (→, ⇒) — шрифт их не содержит.
Вместо стрелки — «»» или тире; цены пиши со знаком ₸ (он поддерживается).

${ctx}`,
      prompt: `Формат: ${format}
Слайды от Content Agent:
${JSON.stringify(draft.slides, null, 1)}
Подтверждённые цифры (numeric_claims): ${JSON.stringify(draft.numeric_claims)}`,
      schema: DesignSchema,
      toolName: "submit_design",
      toolDescription: "Сдать спецификацию макетов",
      maxTokens: 3000,
      validate: (spec) => {
        const r = factCheck(
          { texts: designTexts(spec), case_refs: draft.case_refs, numeric_claims: draft.numeric_claims, stats: spec.slides.map((x) => x.stat?.value ?? "").filter(Boolean) },
          cases,
        );
        return r.ok ? null : `Макеты содержат неподтверждённые данные:\n- ${r.violations.join("\n- ")}`;
      },
    });

    const size = format === "story" ? "story" : "post";
    const urls: string[] = [];
    const stamp = Date.now();
    for (const [i, slide] of spec.slides.entries()) {
      const jpg = await renderSlide(slide, {
        size,
        theme: slide.theme,
        colors: s.brand.colors,
        brandName: s.brand.name,
        handle: s.brand.handle,
        index: i + 1,
        total: format === "carousel" ? spec.slides.length : 1,
      });
      urls.push(await uploadPublic(`${contentId}/${stamp}-${i + 1}.jpg`, jpg, "image/jpeg"));
    }
    await logEvent("design", `Сгенерировано и загружено ${urls.length} изображений`, { taskId, data: { urls } });
    return { spec, urls };
  });
}
