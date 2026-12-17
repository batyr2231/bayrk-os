import { z } from "zod";
import { callStructured } from "../core/claude.js";
import { assertCanRun, getSettings } from "../core/control.js";
import { logEvent } from "../core/events.js";
import { factCheck } from "../core/factcheck.js";
import { casesBlock, contextBlock, verifiedCases } from "../core/memory.js";
import { runAgent } from "../core/runner.js";
import { db, q, qSoft } from "../db.js";
import { env, features } from "../config.js";
import { replyToComment, sendDirectMessage } from "../integrations/instagram.js";
import { sendLeadCard } from "../integrations/telegram.js";

const QualifySchema = z.object({
  is_lead: z.boolean().describe("Есть ли интерес к услугам/покупке"),
  is_spam: z.boolean(),
  intent: z.string().describe("Чего хочет человек, одной фразой"),
  service: z.string().optional().describe("Подходящая услуга из предложения бренда"),
  budget: z.string().optional().describe("Только если человек сам указал"),
  score: z.number().int().min(0).max(100).describe("Вероятность сделки"),
  summary: z.string().describe("Сводка для менеджера по продажам"),
  reply: z.string().max(900).describe("Вежливый ответ клиенту: ответ по сути + предложение перейти в Telegram"),
});

/** Sales Agent: квалифицирует обращение, создаёт лид (один на обращение) и передаёт его в Telegram. */
export async function handleInbound(taskId: string | null, inboundId: string) {
  const msg = (await q("inbound", () => db.from("inbound_messages").select("*").eq("id", inboundId).single())) as any;
  if (msg.processed) return { skipped: "already processed" };
  return runAgent("sales", taskId, `Обращение ${msg.channel} от ${msg.sender_username ?? msg.sender_id}`, async () => {
    const s = await getSettings();
    const cases = await verifiedCases();
    const ctx = await contextBlock(["brand", "faq"], 6);
    const history = (await q("history", () =>
      db.from("inbound_messages").select("direction,text,created_at").eq("sender_id", msg.sender_id).order("created_at", { ascending: false }).limit(10),
    )) as any[];

    const qf = await callStructured({
      agent: "sales",
      taskId,
      system: `Ты Sales Agent ${s.brand.name}. Разбираешь входящие сообщения из Instagram (Direct и комментарии).
Определи, потенциальный ли это клиент, оцени вероятность сделки и подготовь ответ.
Не обещай сроки и цены, которых нет в предложении бренда. Не упоминай клиентов, проекты и результаты, кроме подтверждённых кейсов.
Контакт для продолжения: Telegram-бот @bayrkcoo_bot.

${casesBlock(cases)}

${ctx}`,
      prompt: `Канал: ${msg.channel}\nОт: ${msg.sender_username ?? msg.sender_id}\nСообщение: «${msg.text}»\n\nИстория (новые сверху):\n${(history ?? [])
        .map((h) => `${h.direction === "in" ? "Клиент" : "Мы"}: ${h.text}`)
        .join("\n")}`,
      schema: QualifySchema,
      toolName: "submit_qualification",
      toolDescription: "Сохранить квалификацию обращения",
      maxTokens: 1200,
    });
    const replyCheck = factCheck({ texts: [qf.reply], case_refs: [], numeric_claims: [] }, cases);

    if (qf.is_spam) {
      await q("inbound processed", () => db.from("inbound_messages").update({ processed: true }).eq("id", inboundId));
      await logEvent("sales", `Спам отфильтрован: ${msg.sender_username ?? msg.sender_id}`, { taskId });
      return qf;
    }

    if (qf.is_lead) {
      // inbound_id уникален: повтор задачи не создаст второй лид
      const lead = (await q("lead upsert", () =>
        db
          .from("leads")
          .upsert(
            {
              inbound_id: inboundId,
              source: msg.channel,
              sender_id: msg.sender_id,
              username: msg.sender_username,
              message: msg.text,
              intent: qf.intent,
              service: qf.service ?? null,
              budget: qf.budget ?? null,
              score: qf.score,
              summary: qf.summary + (replyCheck.ok ? "" : "\n⚠️ Черновик ответа не прошёл проверку фактов — отредактируйте перед отправкой."),
              suggested_reply: qf.reply,
            },
            { onConflict: "inbound_id" },
          )
          .select("*")
          .single(),
      )) as any;
      if (!lead.telegram_message_id) {
        const sent = await sendLeadCard(lead).catch(async (e) => {
          await logEvent("sales", `Не удалось отправить лид в Telegram: ${(e as Error).message}`, { taskId, level: "warn" });
          return null;
        });
        if (sent) await qSoft("lead telegram id", () => db.from("leads").update({ status: "sent_to_telegram", telegram_message_id: sent.message_id }).eq("id", lead.id));
      }
      await logEvent("sales", `Лид ${qf.score}/100: ${qf.intent}`, { taskId, level: "success" });
    }
    await q("inbound processed", () => db.from("inbound_messages").update({ processed: true }).eq("id", inboundId));

    // Автоответ — только при SALES_AUTO_REPLY=true, авто-режиме и пройденной проверке фактов
    if (env.SALES_AUTO_REPLY === "true" && s.auto_mode && replyCheck.ok) {
      try {
        await assertCanRun("sales", { fresh: true });
        if (msg.channel === "instagram_dm" && features.instagramMessaging) await sendDirectMessage(msg.sender_id, qf.reply);
        else if (msg.channel === "instagram_comment" && msg.external_id) await replyToComment(msg.external_id, qf.reply);
        await qSoft("outbound log", () => db.from("inbound_messages").insert({ channel: msg.channel, sender_id: msg.sender_id, text: qf.reply, direction: "out" }));
        await logEvent("sales", "Автоответ отправлен", { taskId });
      } catch (e) {
        await logEvent("sales", `Автоответ не отправлен: ${(e as Error).message}`, { taskId, level: "warn" });
      }
    }
    return qf;
  });
}
