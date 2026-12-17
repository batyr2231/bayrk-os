/**
 * Telegram Bot API: уведомления, согласование публикаций, лиды и управление агентами.
 * ТРЕБУЕТ: TELEGRAM_BOT_TOKEN (от @BotFather) и TELEGRAM_ADMIN_CHAT_ID.
 * Работает через long polling — вебхук и публичный URL не нужны.
 */
import { env, features } from "../config.js";

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export async function tg<T = any>(method: string, body: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("Telegram не подключён: задайте TELEGRAM_BOT_TOKEN");
  // Telegram — канал управления: он не блокируется аварийной остановкой (иначе нельзя отправить /resume).
  const res = await fetch(`${env.TELEGRAM_API_BASE}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(method === "getUpdates" ? 40_000 : 20_000),
  });
  const json = (await res.json()) as { ok: boolean; result: T; description?: string };
  if (!json.ok) throw new Error(`Telegram ${method}: ${json.description}`);
  return json.result;
}

export type InlineKeyboard = { text: string; callback_data?: string; url?: string }[][];

export async function notifyAdmin(text: string, keyboard?: InlineKeyboard) {
  if (!features.telegram) return null;
  return tg<{ message_id: number }>("sendMessage", {
    chat_id: env.TELEGRAM_ADMIN_CHAT_ID,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: keyboard ? { inline_keyboard: keyboard } : undefined,
  });
}

export async function sendLeadCard(lead: {
  id: string;
  username?: string | null;
  source: string;
  message?: string | null;
  intent?: string | null;
  service?: string | null;
  budget?: string | null;
  score?: number | null;
  summary?: string | null;
  suggested_reply?: string | null;
}) {
  if (!env.TELEGRAM_BOT_TOKEN) return null;
  const chat = env.TELEGRAM_LEADS_CHAT_ID ?? env.TELEGRAM_ADMIN_CHAT_ID;
  if (!chat) return null;
  const profile = lead.username ? `https://instagram.com/${lead.username.replace(/^@/, "")}` : undefined;
  const text = [
    `🟢 <b>Новый лид</b> · ${lead.score ?? "?"}/100`,
    `Источник: ${esc(lead.source)}${lead.username ? ` · @${esc(lead.username)}` : ""}`,
    lead.service ? `Услуга: ${esc(lead.service)}` : "",
    lead.budget ? `Бюджет: ${esc(lead.budget)}` : "",
    "",
    `<i>«${esc((lead.message ?? "").slice(0, 600))}»</i>`,
    "",
    lead.summary ? `📝 ${esc(lead.summary)}` : "",
    lead.suggested_reply ? `\n💬 Предлагаемый ответ:\n${esc(lead.suggested_reply)}` : "",
  ]
    .filter((l) => l !== "")
    .join("\n");
  const keyboard: InlineKeyboard = [
    [
      { text: "✅ Взял в работу", callback_data: `lead:contacted:${lead.id}` },
      { text: "🚫 Спам", callback_data: `lead:spam:${lead.id}` },
    ],
  ];
  if (profile) keyboard.push([{ text: "Открыть профиль", url: profile }]);
  return tg<{ message_id: number }>("sendMessage", {
    chat_id: chat,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: keyboard },
  });
}

export async function sendApprovalRequest(item: {
  id: string;
  topic: string;
  format: string;
  caption: string | null;
  media_urls: string[];
  scheduled_at: string | null;
  qa_score: number | null;
}) {
  if (!features.telegram) return;
  const when = item.scheduled_at
    ? new Date(item.scheduled_at).toLocaleString("ru-RU", { timeZone: "Asia/Almaty", dateStyle: "short", timeStyle: "short" })
    : "по расписанию";
  const caption = [
    `🗂 <b>На согласование</b> · ${esc(item.format)} · QA ${item.qa_score ?? "—"}/100`,
    `<b>${esc(item.topic)}</b>`,
    `Публикация: ${when}`,
    "",
    esc((item.caption ?? "").slice(0, 700)),
  ].join("\n");
  const keyboard: InlineKeyboard = [
    [
      { text: "✅ Одобрить", callback_data: `approve:${item.id}` },
      { text: "✖️ Отклонить", callback_data: `reject:${item.id}` },
    ],
  ];
  const photo = item.media_urls[0];
  if (photo) {
    await tg("sendPhoto", {
      chat_id: env.TELEGRAM_ADMIN_CHAT_ID,
      photo,
      caption: caption.slice(0, 1024),
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: keyboard },
    });
  } else {
    await notifyAdmin(caption, keyboard);
  }
}
