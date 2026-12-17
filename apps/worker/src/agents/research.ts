import { z } from "zod";
import { callStructured } from "../core/claude.js";
import { checkSources } from "../core/sources.js";
import { getSettings } from "../core/control.js";
import { logEvent } from "../core/events.js";
import { contextBlock, remember } from "../core/memory.js";
import { runAgent } from "../core/runner.js";
import { features } from "../config.js";
import { businessDiscovery } from "../integrations/instagram.js";

const Sources = z
  .array(z.string().regex(/^(https?:\/\/\S+|instagram:@[\w.]+)$/, "Источник: ссылка https://… или instagram:@аккаунт"))
  .min(1)
  .max(4)
  .describe("Ссылки ИЗ РЕЗУЛЬТАТОВ веб-поиска этого исследования (или instagram:@аккаунт для данных Business Discovery)");

const ResearchSchema = z.object({
  trends: z
    .array(
      z.object({
        title: z.string(),
        insight: z.string().describe("Что происходит и почему это важно для бренда"),
        content_idea: z.string().describe("Как обыграть в контенте"),
        sources: Sources,
      }),
    )
    .min(3)
    .max(8),
  audience_insights: z
    .array(z.object({ insight: z.string().describe("Боль, вопрос или мотив целевой аудитории"), sources: Sources }))
    .min(3)
    .max(8),
  competitor_takeaways: z
    .array(z.object({ takeaway: z.string().describe("Что работает у конкурентов и чем отличиться"), sources: Sources }))
    .max(8),
  content_angles: z.array(z.string()).min(3).max(10).describe("Конкретные углы подачи для ближайших публикаций (идеи, источники не нужны)"),
});
export type ResearchResult = z.infer<typeof ResearchSchema>;

/** Реальные данные о конкурентах через Instagram Business Discovery API (если Instagram подключён). */
async function competitorData(usernames: string[], fetched: Set<string>) {
  if (!features.instagram || usernames.length === 0) return "Данные Instagram по конкурентам недоступны (Instagram не подключён или список пуст).";
  const blocks: string[] = [];
  for (const u of usernames.slice(0, 5)) {
    try {
      const bd = await businessDiscovery(u);
      const posts = (bd.media?.data ?? [])
        .map((m) => {
          const er = bd.followers_count ? (((m.like_count ?? 0) + (m.comments_count ?? 0)) / bd.followers_count) * 100 : 0;
          return `  - ${m.timestamp.slice(0, 10)} ${m.media_product_type ?? m.media_type} ❤${m.like_count ?? "?"} 💬${m.comments_count ?? "?"} ER ${er.toFixed(2)}% — ${(m.caption ?? "").replace(/\s+/g, " ").slice(0, 160)}`;
        })
        .join("\n");
      fetched.add(bd.username.toLowerCase());
      blocks.push(`@${bd.username} · ${bd.followers_count} подписчиков · ${bd.media_count} публикаций\nBio: ${bd.biography ?? ""}\n${posts}`);
    } catch (e) {
      blocks.push(`@${u}: не удалось получить (${(e as Error).message})`);
    }
  }
  return blocks.join("\n\n");
}

export async function runResearch(taskId: string | null, focus?: string): Promise<ResearchResult> {
  return runAgent("research", taskId, "Исследование трендов, аудитории и конкурентов", async () => {
    const s = await getSettings();
    const ctx = await contextBlock(["brand", "audience", "competitor", "learning"], 4);
    const igFetched = new Set<string>();
    const competitors = await competitorData(s.competitors, igFetched);
    await logEvent("research", `Собраны данные по ${s.competitors.length} конкурентам`, { taskId });

    const result = await callStructured({
      agent: "research",
      taskId,
      system: `Ты Research Agent в команде AI-агентов, ведущих Instagram ${s.brand.handle}.
Твоя задача — находить актуальные тренды, интересы аудитории и инсайты о конкурентах.
Используй веб-поиск для свежих данных (рынок Казахстана/СНГ, бизнес, AI, автоматизация, Instagram-форматы).
Не выдумывай факты и цифры: если данных нет — так и пиши.
ИСТОЧНИКИ ОБЯЗАТЕЛЬНЫ: у каждого тренда, инсайта аудитории и вывода о конкурентах укажи 1–4 ссылки,
которые ДЕЙСТВИТЕЛЬНО пришли в результатах твоего веб-поиска в этом исследовании. Это проверяется автоматически:
ссылка, которой нет в результатах поиска, отклоняется. Вывод без подтверждения — не включай.

${ctx}`,
      prompt: `Проведи исследование на сегодня (${new Date().toISOString().slice(0, 10)}).
${focus ? `Фокус от менеджера: ${focus}\n` : ""}
Данные конкурентов из Instagram API:
${competitors}

Верни тренды, инсайты аудитории, выводы по конкурентам и углы подачи для контента.`,
      schema: ResearchSchema,
      toolName: "submit_research",
      toolDescription: "Сохранить итоговый отчёт исследования",
      maxTokens: 6000,
      webSearch: true,
      validate: (r, ctx) => checkSources(r, ctx, igFetched),
    });

    const src = (list: string[]) => list.join(", ");
    for (const t of result.trends) {
      await remember({
        kind: "trend",
        title: t.title,
        content: `${t.insight}\nИдея: ${t.content_idea}\nИсточник: ${src(t.sources)}`,
        agent: "research",
        taskId,
        data: { sources: t.sources },
        ttlDays: 14,
      });
    }
    await remember({
      kind: "audience",
      title: "Инсайты аудитории",
      content: result.audience_insights.map((a) => `• ${a.insight} (Источник: ${src(a.sources)})`).join("\n"),
      agent: "research",
      taskId,
      data: { items: result.audience_insights },
      ttlDays: 45,
    });
    if (result.competitor_takeaways.length) {
      await remember({
        kind: "competitor",
        title: "Выводы по конкурентам",
        content: result.competitor_takeaways.map((c) => `• ${c.takeaway} (Источник: ${src(c.sources)})`).join("\n"),
        agent: "research",
        taskId,
        data: { items: result.competitor_takeaways },
        ttlDays: 30,
      });
    }
    const all = new Set([...result.trends, ...result.audience_insights, ...result.competitor_takeaways].flatMap((x) => x.sources));
    await logEvent("research", `Источников в исследовании: ${all.size} (все подтверждены результатами веб-поиска)`, { taskId, level: "success" });
    return result;
  });
}

