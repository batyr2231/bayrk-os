import { logEvent } from "../core/events.js";
import { remember } from "../core/memory.js";
import { db, q } from "../db.js";

/**
 * Согласование публикации (из Telegram). Панель делает то же самое через свои server actions.
 * Обновление условное (по текущему статусу), поэтому двойное нажатие кнопки ничего не дублирует.
 */
export async function approveContent(id: string, by: string) {
  const item = (await q("content", () => db.from("content_items").select("id,topic,format,media_urls,scheduled_at,status").eq("id", id).single())) as any;
  if (item.format === "reel" && !(item.media_urls ?? []).some((u: string) => /\.(mp4|mov)(\?|$)/i.test(u))) {
    return { ok: false, reason: "для Reels сначала добавьте видео в панели" };
  }
  const scheduled_at =
    item.scheduled_at && new Date(item.scheduled_at) > new Date() ? item.scheduled_at : new Date(Date.now() + 10 * 60_000).toISOString();
  const rows = (await q("approve", () =>
    db
      .from("content_items")
      .update({ status: "approved", approved_by: by, scheduled_at, error: null, updated_at: new Date().toISOString() })
      .eq("id", id)
      .in("status", ["pending_approval", "rejected"])
      .select("id"),
  )) as { id: string }[];
  if (!rows.length) return { ok: false, reason: `статус уже «${item.status}»` };
  await logEvent("publishing", `Одобрено (${by}): ${item.topic}`, { level: "success" });
  return { ok: true };
}

export async function rejectContent(id: string, by: string, reason?: string) {
  const rows = (await q("reject", () =>
    db
      .from("content_items")
      .update({ status: "rejected", updated_at: new Date().toISOString() })
      .eq("id", id)
      .in("status", ["pending_approval", "approved", "failed", "draft"])
      .select("id,topic"),
  )) as { id: string; topic: string }[];
  if (!rows.length) return { ok: false, reason: "публикация уже опубликована или публикуется" };
  await remember({
    kind: "feedback",
    title: `Отклонено: ${rows[0].topic}`,
    content: reason ? `Причина: ${reason}` : "Администратор отклонил публикацию без комментария. Избегать похожей подачи.",
    agent: "admin",
    ttlDays: 60,
  });
  await logEvent("manager", `Отклонено (${by}): ${rows[0].topic}`, { level: "warn" });
  return { ok: true };
}
