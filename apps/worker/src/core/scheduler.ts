import { AGENT_IDS } from "@bayrk/shared";
import { publicationsInFlight, startDuePublications } from "../agents/publishing.js";
import { getActivePlan } from "../agents/strategy.js";
import { env, features } from "../config.js";
import { db, qSoft } from "../db.js";
import { notifyAdmin } from "../integrations/telegram.js";
import { getSpend } from "./budget.js";
import { getSettings, isHalted, resetHalt, triggerHalt } from "./control.js";
import { logEvent, setSystemStatus } from "./events.js";
import { claimTask, enqueue, executeTask } from "./queue.js";

const MAX_CONCURRENCY = 2;
const running = new Set<Promise<void>>();
let lastHeartbeat = 0;
let knownHalted: boolean | null = null;

function localParts(tz: string) {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(new Date());
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return { date: `${g("year")}-${g("month")}-${g("day")}`, hour: Number(g("hour")), weekday: g("weekday") };
}

// ─────────────────────────── Аварийная остановка ───────────────────────────

async function onHalt() {
  triggerHalt(); // мгновенно прерывает запросы к Claude, Instagram и ожидания
  // Очередь очищается, кроме входящих обращений клиентов — они будут обработаны после возобновления
  await qSoft("cancel queued", () =>
    db
      .from("tasks")
      .update({ status: "cancelled", error: "Аварийная остановка", finished_at: new Date().toISOString() })
      .eq("status", "queued")
      .neq("type", "sales_inbound"),
  );
  await qSoft("agents blocked", () =>
    db.from("agents").update({ status: "blocked", status_detail: "Аварийная остановка", current_task_id: null }).neq("status", "disabled"),
  );
  await logEvent("system", "⛔ Аварийная остановка: внешние операции прерваны, очередь очищена (входящие обращения сохранены)", { level: "warn" });
  await notifyAdmin("⛔ Все агенты остановлены. Возобновить: /resume или кнопка в панели.").catch(() => {});
}

async function onResume() {
  resetHalt();
  await qSoft("agents idle", () => db.from("agents").update({ status: "idle", status_detail: null }).in("status", ["blocked", "error"]));
  await logEvent("system", "▶ Работа агентов возобновлена", { level: "success" });
}

/** Проверка флага остановки раз в секунду — независимо от занятости основного цикла. */
export function startHaltWatcher() {
  let busy = false;
  return setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const s = await getSettings(true);
      if (knownHalted === null) {
        knownHalted = s.halted;
        if (s.halted) triggerHalt();
      } else if (s.halted && !knownHalted) {
        knownHalted = true;
        await onHalt();
      } else if (!s.halted && knownHalted) {
        knownHalted = false;
        await onResume();
      } else if (s.halted && !isHalted()) {
        triggerHalt();
      }
    } catch (e) {
      console.error("halt watcher:", (e as Error).message);
    } finally {
      busy = false;
    }
  }, 1000);
}

// ─────────────────────────── Плановые задачи ───────────────────────────

/**
 * Расписание (часовой пояс из настроек). Идемпотентно: каждая задача ставится с dedupe_key,
 * поэтому перезапуск воркера не создаёт дублей.
 *  - ежедневно 06:00 — сбор статистики Instagram (без LLM);
 *  - понедельник 07:00 — корректировка плана (Analytics → Strategy) или новый план на 30 дней;
 *  - ежедневно 08:00 — производство контента из плана на горизонт production_horizon_days.
 */
async function scheduledJobs() {
  const s = await getSettings();
  const now = localParts(s.timezone);

  if (features.instagram && now.hour >= 6) {
    await enqueue("analytics_sync", "Ежедневный сбор статистики Instagram", {}, "scheduler", "analytics", `analytics_sync:${now.date}`);
  }
  if (!s.automation_enabled) return;

  const plan = await getActivePlan();
  if (!plan) {
    await enqueue("monthly_plan", "План на 30 дней (автозапуск)", {}, "scheduler", "strategy", `monthly_plan:${now.date}`);
    return;
  }
  if (now.weekday === "Mon" && now.hour >= 7) {
    await enqueue("plan_review", "Еженедельная корректировка плана", {}, "scheduler", "analytics", `plan_review:${now.date}`);
  }
  if (now.hour >= 8) {
    await enqueue(
      "content_pipeline",
      `Производство контента на ${s.production_horizon_days} дн.`,
      { days: s.production_horizon_days },
      "scheduler",
      "manager",
      `content_pipeline:${now.date}`,
    );
  }
}

async function heartbeat() {
  if (Date.now() - lastHeartbeat < 30_000) return;
  lastHeartbeat = Date.now();
  const spend = await getSpend().catch(() => ({ today: 0, month: 0, reserved: 0 }));
  await setSystemStatus("worker", true, `Работает · задач: ${running.size}, публикаций: ${publicationsInFlight()}`, {
    worker_id: env.WORKER_ID,
    uptime_s: Math.round(process.uptime()),
    running: running.size,
    publishing: publicationsInFlight(),
    spend,
    features,
    agents: AGENT_IDS,
  });
}

export async function tick() {
  await heartbeat();
  if (isHalted()) return;
  const s = await getSettings();
  if (s.halted) return;

  await scheduledJobs();
  await startDuePublications(); // запускает публикации в фоне и не ждёт их

  while (running.size < MAX_CONCURRENCY && !isHalted()) {
    const task = await claimTask();
    if (!task) break;
    const p: Promise<void> = executeTask(task).finally(() => running.delete(p));
    running.add(p);
  }
}

export function startScheduler() {
  let busy = false;
  const loop = async () => {
    if (busy) return;
    busy = true;
    try {
      await tick();
    } catch (e) {
      console.error("scheduler tick:", (e as Error).message);
    } finally {
      busy = false;
    }
  };
  void loop();
  return setInterval(loop, env.LOOP_INTERVAL_MS);
}

/** Для тестов и корректного завершения. */
export async function drain() {
  await Promise.allSettled([...running]);
}

