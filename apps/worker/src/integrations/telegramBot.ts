/** Telegram-бот управления: long polling, только для TELEGRAM_ADMIN_CHAT_ID (и чата лидов для кнопок лидов). */
import { env, features } from "../config.js";
import { getSpend } from "../core/budget.js";
import { getSettings, updateSettings } from "../core/control.js";
import { logEvent } from "../core/events.js";
import { enqueue } from "../core/queue.js";
import { db, q as dbq } from "../db.js";
import { approveContent, rejectContent } from "../services/content.js";
import { esc, notifyAdmin, tg } from "./telegram.js";

const HELP = `<b>BAYRK OS</b> — команды:
/status — состояние агентов и расходы
/plan [фокус] — новый контент-план на 30 дней
/review — корректировка плана по статистике
/run [дней] — произвести контент из плана на N дней
/research [фокус] — исследование трендов
/report — аналитический отчёт
/pending — публикации на согласовании
/auto_on · /auto_off — авто-публикация без согласования
/schedule_on · /schedule_off — автозапуск по расписанию
/stop — аварийная остановка всех агентов
/resume — возобновить работу`;

function allowed(chatId: number | string) {
  return String(chatId) === env.TELEGRAM_ADMIN_CHAT_ID || String(chatId) === env.TELEGRAM_LEADS_CHAT_ID;
}

async function statusText() {
  const s = await getSettings(true);
  const spend = await getSpend();
  const agents = (await dbq("agents", () => db.from("agents").select("id,status,status_detail,enabled").order("id"))) as any[];
  const icon: Record<string, string> = { idle: "⚪️", working: "🟢", error: "🔴", blocked: "🟠", disabled: "⚫️" };
  return [
    `<b>BAYRK OS</b> ${s.halted ? "⛔ ОСТАНОВЛЕН" : "работает"}`,
    `Авто-публикация: ${s.auto_mode ? "вкл" : "выкл (ручное согласование)"} · Автозапуск: ${s.automation_enabled ? "вкл" : "выкл"}`,
    `Расходы: сегодня $${spend.today.toFixed(2)} / $${s.daily_limit_usd} · месяц $${spend.month.toFixed(2)} / $${s.monthly_limit_usd} · в резерве $${spend.reserved.toFixed(2)}`,
    "",
    ...(agents ?? []).map((a) => `${icon[a.enabled ? a.status : "disabled"] ?? "⚪️"} ${a.id}${a.status_detail ? ` — ${esc(a.status_detail).slice(0, 80)}` : ""}`),
  ].join("\n");
}

async function handleCommand(text: string) {
  const [cmd, ...rest] = text.trim().split(/\s+/);
  const arg = rest.join(" ");
  switch (cmd.split("@")[0]) {
    case "/start":
    case "/help":
      return notifyAdmin(HELP);
    case "/status":
      return notifyAdmin(await statusText());
    case "/stop":
      await updateSettings({ halted: true });
      return notifyAdmin("⛔ Команда остановки принята. Агенты прерываются…");
    case "/resume":
      await updateSettings({ halted: false });
      return notifyAdmin("▶ Работа возобновлена.");
    case "/auto_on":
      await updateSettings({ auto_mode: true });
      return notifyAdmin("Авто-публикация включена: контент, прошедший QA, публикуется без согласования.");
    case "/auto_off":
      await updateSettings({ auto_mode: false });
      return notifyAdmin("Авто-публикация выключена: всё идёт через ручное согласование.");
    case "/schedule_on":
      await updateSettings({ automation_enabled: true });
      return notifyAdmin("Автозапуск по расписанию включён (понедельник: отчёт + недельный план).");
    case "/schedule_off":
      await updateSettings({ automation_enabled: false });
      return notifyAdmin("Автозапуск выключен.");
    case "/plan": {
      const id = await enqueue("monthly_plan", `План на 30 дней (Telegram)${arg ? `: ${arg}` : ""}`, { focus: arg || undefined }, "telegram", "strategy");
      return notifyAdmin(`🗓 Задача поставлена: <code>${id?.slice(0, 8)}</code>`);
    }
    case "/review": {
      await enqueue("plan_review", "Корректировка плана (Telegram)", {}, "telegram", "analytics");
      return notifyAdmin("🔁 Analytics → Strategy: корректировка плана запущена.");
    }
    case "/run": {
      const n = Number(rest[0]);
      const days = Number.isFinite(n) && n > 0 ? Math.min(30, n) : undefined;
      const id = await enqueue("content_pipeline", `Производство контента (Telegram)${days ? ` на ${days} дн.` : ""}`, { days }, "telegram", "manager");
      return notifyAdmin(`🧩 Задача поставлена: <code>${id?.slice(0, 8)}</code>`);
    }
    case "/research": {
      await enqueue("research", `Исследование (Telegram)${arg ? `: ${arg}` : ""}`, { focus: arg || undefined }, "telegram", "research");
      return notifyAdmin("🔎 Research Agent запущен.");
    }
    case "/report":
      await enqueue("analytics_report", "Аналитический отчёт (Telegram)", {}, "telegram", "analytics");
      return notifyAdmin("📊 Analytics Agent запущен.");
    case "/pending": {
      const data = (await dbq("pending", () =>
        db.from("content_items").select("id,topic,format,scheduled_at").eq("status", "pending_approval").order("scheduled_at").limit(10),
      )) as any[];
      if (!data?.length) return notifyAdmin("Нет публикаций на согласовании.");
      return notifyAdmin(
        "<b>На согласовании:</b>\n" + data.map((d) => `• ${esc(d.topic)} (${d.format})`).join("\n"),
        data.map((d) => [
          { text: `✅ ${d.topic.slice(0, 24)}`, callback_data: `approve:${d.id}` },
          { text: "✖️", callback_data: `reject:${d.id}` },
        ]),
      );
    }
    default:
      return notifyAdmin("Неизвестная команда. /help");
  }
}

async function handleCallback(q: any) {
  const [action, a, b] = String(q.data ?? "").split(":");
  const by = `telegram:${q.from?.username ?? q.from?.id}`;
  let answer = "Готово";
  if (action === "approve") {
    const r = await approveContent(a, by);
    answer = r.ok ? "Одобрено и поставлено в расписание" : `Нельзя: ${r.reason}`;
  } else if (action === "reject") {
    const r = await rejectContent(a, by);
    answer = r.ok ? "Отклонено. Агенты учтут это в следующих публикациях." : `Нельзя: ${r.reason}`;
  } else if (action === "lead") {
    if (!["contacted", "spam"].includes(a)) return;
    await dbq("lead status", () => db.from("leads").update({ status: a, updated_at: new Date().toISOString() }).eq("id", b));
    answer = a === "spam" ? "Помечено как спам" : "Лид взят в работу";
  }
  await tg("answerCallbackQuery", { callback_query_id: q.id, text: answer });
  if (q.message) {
    await tg("editMessageReplyMarkup", { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    await tg("sendMessage", { chat_id: q.message.chat.id, reply_to_message_id: q.message.message_id, text: answer }).catch(() => {});
  }
}

export async function startTelegramBot() {
  if (!features.telegram) {
    console.log("Telegram не подключён — бот управления не запущен.");
    return;
  }
  await tg("setMyCommands", {
    commands: [
      { command: "status", description: "Состояние агентов и расходы" },
      { command: "plan", description: "Контент-план на 30 дней" },
      { command: "run", description: "Произвести контент из плана" },
      { command: "pending", description: "Публикации на согласовании" },
      { command: "stop", description: "Остановить всех агентов" },
      { command: "resume", description: "Возобновить работу" },
      { command: "help", description: "Все команды" },
    ],
  }).catch(() => {});
  let offset = 0;
  for (;;) {
    try {
      const updates = await tg<any[]>("getUpdates", { offset, timeout: 25, allowed_updates: ["message", "callback_query"] });
      for (const u of updates) {
        offset = u.update_id + 1;
        const chatId = u.message?.chat?.id ?? u.callback_query?.message?.chat?.id;
        if (!chatId || !allowed(chatId)) continue;
        try {
          if (u.callback_query) await handleCallback(u.callback_query);
          else if (u.message?.text?.startsWith("/")) await handleCommand(u.message.text);
        } catch (e) {
          await logEvent("system", `Telegram-команда: ${(e as Error).message}`, { level: "error" });
          await notifyAdmin(`Ошибка: ${esc((e as Error).message)}`).catch(() => {});
        }
      }
    } catch (e) {
      console.error("telegram polling:", (e as Error).message);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}
