import { env, features } from "./config.js";
import { anthropic } from "./core/claude.js";
import { triggerHalt } from "./core/control.js";
import { logEvent, setSystemStatus } from "./core/events.js";
import { startHaltWatcher, startScheduler } from "./core/scheduler.js";
import { db, q } from "./db.js";
import { getAccount } from "./integrations/instagram.js";
import { startTelegramBot } from "./integrations/telegramBot.js";
import { startServer } from "./server.js";

async function checkIntegrations() {
  try {
    await anthropic.models.retrieve("claude-haiku-5-5");
    await setSystemStatus("claude", true, "API-ключ действителен");
  } catch (e) {
    await setSystemStatus("claude", false, `Ошибка Claude API: ${(e as Error).message}`);
  }
  if (!features.instagram) {
    await setSystemStatus("instagram", false, "Требуется подключение: IG_USER_ID и IG_ACCESS_TOKEN (Meta App + разрешения)");
  } else {
    try {
      const a = await getAccount();
      await setSystemStatus("instagram", true, `@${a.username} · ${a.followers_count} подписчиков · Graph API ${env.IG_API_VERSION}`, {
        messaging: features.instagramMessaging ? "IG_PAGE_ID задан (нужен instagram_manage_messages)" : "Direct не настроен: нет IG_PAGE_ID",
        webhooks: features.instagramWebhooks ? `${env.PUBLIC_URL ?? "<PUBLIC_URL>"}/webhooks/instagram` : "Не настроены: IG_WEBHOOK_VERIFY_TOKEN и IG_APP_SECRET",
      });
    } catch (e) {
      await setSystemStatus("instagram", false, `Токен/разрешения: ${(e as Error).message}`);
    }
  }
  await setSystemStatus(
    "telegram",
    features.telegram,
    features.telegram ? "Бот запущен (long polling)" : "Требуется подключение: TELEGRAM_BOT_TOKEN и TELEGRAM_ADMIN_CHAT_ID",
  );
}

/**
 * Восстановление после перезапуска. Задачи, которые выполнялись, помечаются как прерванные;
 * пункты плана, взятые ими в производство, возвращаются в план. Публикации НЕ трогаем:
 * их аренда истечёт и сверка проверит статус контейнеров в Instagram (без повторной публикации).
 */
async function recoverAfterRestart() {
  const stale = (await q("stale tasks", () => db.from("tasks").select("id,type").eq("status", "running"))) as { id: string; type: string }[];
  for (const t of stale) {
    if (t.type === "sales_inbound") {
      await q("requeue inbound", () => db.from("tasks").update({ status: "queued", started_at: null, error: "Воркер перезапущен" }).eq("id", t.id));
    } else {
      await q("stale task", () =>
        db.from("tasks").update({ status: "failed", error: "Воркер перезапущен во время выполнения", finished_at: new Date().toISOString() }).eq("id", t.id),
      );
    }
    await q("release items", () =>
      db.from("plan_items").update({ status: "planned", producing_task_id: null }).eq("producing_task_id", t.id).eq("status", "producing"),
    );
  }
  await q("agents reset", () => db.from("agents").update({ status: "idle", current_task_id: null }).eq("status", "working"));
  if (stale.length) await logEvent("system", `После перезапуска восстановлено задач: ${stale.length}`, { level: "warn" });
}

async function main() {
  console.log(`BAYRK OS worker ${env.WORKER_ID} запускается…`);
  const settings = (await q("settings", () => db.from("settings").select("halted").eq("id", 1).single()).catch((e) => {
    console.error("Нет доступа к таблице settings. Примените supabase/migrations и seed.sql.", (e as Error).message);
    process.exit(1);
  })) as { halted: boolean };
  if (settings.halted) triggerHalt();

  await recoverAfterRestart();
  startServer();
  await checkIntegrations();
  startHaltWatcher();
  startScheduler();
  void startTelegramBot();
  await logEvent("system", `Воркер запущен (${env.WORKER_ID})`, { level: "success", data: features });

  const shutdown = async (sig: string) => {
    console.log(`${sig}: завершение…`);
    triggerHalt(); // прерываем операции; начатый media_publish дождётся ответа в пределах таймаута
    await setSystemStatus("worker", false, "Остановлен").catch(() => {});
    setTimeout(() => process.exit(0), 3000);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
