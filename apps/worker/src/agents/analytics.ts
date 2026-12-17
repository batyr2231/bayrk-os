import { z } from "zod";
import { callStructured } from "../core/claude.js";
import { getSettings } from "../core/control.js";
import { logEvent, setAgentStatus } from "../core/events.js";
import { contextBlock, remember } from "../core/memory.js";
import { runAgent } from "../core/runner.js";
import { db, q } from "../db.js";
import { features } from "../config.js";
import { getAccount, getAccountInsightsForDay, getMediaInsights, listMedia } from "../integrations/instagram.js";
import { esc, notifyAdmin } from "../integrations/telegram.js";
import { addDays, localDate, zonedToUtc } from "./publishing.js";

/** Сбор статистики Instagram без LLM: аккаунт за вчера + последние публикации. */
export async function syncInsights(taskId: string | null) {
  if (!features.instagram) throw new Error("Instagram не подключён — статистика недоступна.");
  await setAgentStatus("analytics", "working", { detail: "Сбор статистики Instagram", taskId });
  try {
    const s = await getSettings();
    const account = await getAccount();
    const yesterday = addDays(localDate(new Date(), s.timezone), -1);
    const dayStart = Math.floor(zonedToUtc(yesterday, "00:00", s.timezone).getTime() / 1000);
    const { result: acc, errors } = await getAccountInsightsForDay(dayStart);
    await q("ig_account_daily upsert", () =>
      db.from("ig_account_daily").upsert({
        day: yesterday,
        followers: account.followers_count,
        views: acc.views ?? null,
        reach: acc.reach ?? null,
        interactions: acc.total_interactions ?? null,
        accounts_engaged: acc.accounts_engaged ?? null,
        raw: { ...acc, errors },
      }),
    );

    const media = await listMedia(25);
    const linked = (await q("linked content", () => db.from("content_items").select("id,ig_media_id").not("ig_media_id", "is", null))) as {
      id: string;
      ig_media_id: string;
    }[];
    const byMedia = new Map(linked.map((r) => [r.ig_media_id, r.id]));
    for (const m of media) {
      const { result: ins } = await getMediaInsights(m.id);
      await q("ig_media_stats upsert", () =>
        db.from("ig_media_stats").upsert({
          ig_media_id: m.id,
          content_id: byMedia.get(m.id) ?? null,
          media_type: m.media_product_type ?? m.media_type,
          caption: m.caption ?? null,
          permalink: m.permalink,
          posted_at: m.timestamp,
          like_count: m.like_count ?? null,
          comments_count: m.comments_count ?? null,
          views: ins.views ?? null,
          reach: ins.reach ?? null,
          saved: ins.saved ?? null,
          shares: ins.shares ?? null,
          reposts: ins.reposts ?? null,
          total_interactions: ins.total_interactions ?? null,
          raw: ins,
          updated_at: new Date().toISOString(),
        }),
      );
    }
    await logEvent("analytics", `Статистика обновлена: ${account.followers_count} подписчиков, ${media.length} публикаций`, {
      taskId,
      level: "success",
      data: Object.keys(errors).length ? { unavailable_metrics: errors } : undefined,
    });
    await setAgentStatus("analytics", "idle", { error: null });
    return { followers: account.followers_count, media: media.length };
  } catch (e) {
    await setAgentStatus("analytics", "error", { detail: (e as Error).message, error: (e as Error).message });
    throw e;
  }
}

const ReportSchema = z.object({
  summary: z.string(),
  what_works: z.array(z.string()).max(6),
  what_doesnt: z.array(z.string()).max(6),
  recommendations: z.array(z.string()).min(1).max(8).describe("Конкретные корректировки плана для Strategy Agent"),
  best_posting_times: z.array(z.string()).max(4).describe("HH:MM по Алматы, если данных достаточно"),
  sample_note: z.string().describe("Насколько надёжны выводы (размер выборки)"),
});

/** Анализ и рекомендации: выводы сохраняются в общую базу знаний (learning) — их читает Strategy. */
export async function runAnalyticsReport(taskId: string | null) {
  return runAgent("analytics", taskId, "Анализ эффективности контента", async () => {
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const media = (await q("media stats", () => db.from("ig_media_stats").select("*").gte("posted_at", since).order("posted_at", { ascending: false }))) as any[];
    const days = (await q("account days", () => db.from("ig_account_daily").select("*").order("day", { ascending: false }).limit(30))) as any[];
    const leads = (await q("leads count", () => db.from("leads").select("created_at,service,score").gte("created_at", since))) as any[];
    if (!media?.length) {
      await logEvent("analytics", "Недостаточно данных для анализа (нет публикаций за 30 дней)", { taskId, level: "warn" });
      return null;
    }
    const ctx = await contextBlock(["strategy", "learning"], 3);
    const report = await callStructured({
      agent: "analytics",
      taskId,
      system: `Ты Analytics Agent. Анализируешь статистику Instagram и даёшь корректировки контент-плана, опираясь только на данные.
ER = (лайки + комментарии + сохранения + репосты + пересылки) / охват. Не делай сильных выводов на малой выборке — так и пиши.

${ctx}`,
      prompt: `Публикации за 30 дней:\n${JSON.stringify(
        media.map((m) => ({
          date: m.posted_at,
          type: m.media_type,
          caption: (m.caption ?? "").slice(0, 120),
          likes: m.like_count,
          comments: m.comments_count,
          views: m.views,
          reach: m.reach,
          saved: m.saved,
          shares: m.shares,
          reposts: m.reposts,
        })),
      )}\n\nАккаунт по дням:\n${JSON.stringify(days)}\n\nЛиды за 30 дней: ${leads?.length ?? 0}`,
      schema: ReportSchema,
      toolName: "submit_report",
      toolDescription: "Сохранить аналитический отчёт",
      maxTokens: 3000,
    });
    await remember({
      kind: "learning",
      title: `Аналитика ${new Date().toISOString().slice(0, 10)}`,
      content: [
        report.summary,
        `Работает: ${report.what_works.join("; ")}`,
        `Не работает: ${report.what_doesnt.join("; ")}`,
        `Рекомендации: ${report.recommendations.join("; ")}`,
        report.best_posting_times.length ? `Лучшее время: ${report.best_posting_times.join(", ")}` : "",
        `Надёжность: ${report.sample_note}`,
      ]
        .filter(Boolean)
        .join("\n"),
      agent: "analytics",
      taskId,
      data: report,
      ttlDays: 60,
    });
    await notifyAdmin(`📊 <b>Аналитический отчёт</b>\n${esc(report.summary)}\n\n${report.recommendations.map((r) => `• ${esc(r)}`).join("\n")}`).catch(() => {});
    return report;
  });
}
