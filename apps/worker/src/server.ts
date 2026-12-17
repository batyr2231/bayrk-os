/**
 * HTTP-сервер воркера: health-check для Render и вебхуки Instagram (Direct и комментарии).
 *
 * ТРЕБУЕТ ДЛЯ ВЕБХУКОВ: в Meta App → Webhooks → Instagram указать
 *   Callback URL: {PUBLIC_URL}/webhooks/instagram, Verify token: IG_WEBHOOK_VERIFY_TOKEN
 *   подписки: messages, comments. Для messages — instagram_manage_messages (Advanced Access).
 * Во время аварийной остановки обращения принимаются и сохраняются, а обрабатываются после возобновления.
 */
import http from "node:http";
import { env, features } from "./config.js";
import { logEvent } from "./core/events.js";
import { enqueue } from "./core/queue.js";
import { db, q, DbError } from "./db.js";
import { verifyWebhookSignature } from "./integrations/instagram.js";

function send(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain" : "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage, limit = 1_000_000): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error("payload too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

async function storeInbound(row: {
  channel: "instagram_dm" | "instagram_comment";
  external_id: string;
  sender_id: string;
  sender_username?: string;
  media_id?: string;
  text: string;
}) {
  let id: string;
  try {
    id = ((await q("inbound insert", () => db.from("inbound_messages").insert(row).select("id").single())) as { id: string }).id;
  } catch (e) {
    if (e instanceof DbError && e.code === "23505") return; // уже получено (повтор вебхука)
    throw e;
  }
  await enqueue("sales_inbound", `Обращение: ${row.text.slice(0, 50)}`, { inbound_id: id }, "webhook", "sales", `inbound:${id}`);
}

export async function handleInstagramEvent(payload: any) {
  for (const entry of payload.entry ?? []) {
    for (const m of entry.messaging ?? []) {
      if (!m.message?.text || m.message.is_echo) continue;
      if (m.sender?.id === env.IG_USER_ID) continue;
      await storeInbound({ channel: "instagram_dm", external_id: m.message.mid, sender_id: m.sender.id, text: m.message.text });
    }
    for (const ch of entry.changes ?? []) {
      if (ch.field !== "comments") continue;
      const v = ch.value ?? {};
      if (!v.text || v.from?.id === env.IG_USER_ID) continue;
      await storeInbound({
        channel: "instagram_comment",
        external_id: v.id,
        sender_id: v.from?.id,
        sender_username: v.from?.username,
        media_id: v.media?.id,
        text: v.text,
      });
    }
  }
}

export function startServer() {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/health") return send(res, 200, { ok: true, features });

      if (url.pathname === "/webhooks/instagram" && req.method === "GET") {
        const ok =
          url.searchParams.get("hub.mode") === "subscribe" &&
          env.IG_WEBHOOK_VERIFY_TOKEN &&
          url.searchParams.get("hub.verify_token") === env.IG_WEBHOOK_VERIFY_TOKEN;
        return ok ? send(res, 200, url.searchParams.get("hub.challenge") ?? "") : send(res, 403, "forbidden");
      }

      if (url.pathname === "/webhooks/instagram" && req.method === "POST") {
        const raw = await readBody(req);
        if (!verifyWebhookSignature(raw, req.headers["x-hub-signature-256"] as string | undefined)) {
          await logEvent("sales", "Вебхук Instagram отклонён: неверная подпись (проверьте IG_APP_SECRET)", { level: "warn" });
          return send(res, 401, "bad signature");
        }
        try {
          // Сначала сохраняем, потом отвечаем: при ошибке записи Meta повторит доставку
          await handleInstagramEvent(JSON.parse(raw.toString("utf8")));
          return send(res, 200, "EVENT_RECEIVED");
        } catch (e) {
          await logEvent("sales", `Ошибка сохранения вебхука: ${(e as Error).message}`, { level: "error" });
          return send(res, 500, "retry");
        }
      }

      return send(res, 404, "not found");
    } catch (e) {
      console.error(e);
      if (!res.headersSent) send(res, 500, "error");
    }
  });
  server.listen(env.PORT, () => console.log(`HTTP: :${env.PORT} (health, /webhooks/instagram)`));
  return server;
}
