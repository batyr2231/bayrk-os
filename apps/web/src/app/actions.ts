"use server";

import { AGENT_IDS, MODEL_PRICING, type TaskType } from "@bayrk/shared";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { checkPassword, createSession, destroySession, isAuthed } from "@/lib/auth";
import { db } from "@/lib/db";
import { fromLocalInput } from "@/lib/format";

export type ActionResult = { ok: true; message?: string } | { ok: false; error: string };

const now = () => new Date().toISOString();

class UserError extends Error {}

type Res<T> = { data: T; error: { message: string; code?: string } | null };

/** Запрос к Supabase с проверкой ошибки и повтором при сетевом сбое. */
async function w<T>(what: string, make: () => PromiseLike<Res<T>>): Promise<NonNullable<T>> {
  let last = "";
  for (let i = 0; i < 3; i++) {
    try {
      const r = await make();
      if (!r.error) return r.data as NonNullable<T>;
      last = r.error.message;
      if (r.error.code && !/fetch failed|network|timeout/i.test(r.error.message)) break;
    } catch (e) {
      last = (e as Error).message;
    }
    await new Promise((res) => setTimeout(res, 300 * 2 ** i));
  }
  console.error(`[panel] ${what}: ${last}`);
  throw new UserError(`Не удалось сохранить (${what}). Проверьте подключение к базе и повторите.`);
}

/**
 * Обёртка для всех действий: проверка сессии, перехват ошибок, понятное сообщение в интерфейсе.
 * (В production Next.js скрывает текст брошенных ошибок, поэтому возвращаем его явно.)
 */
async function act(fn: () => Promise<string | void>): Promise<ActionResult> {
  if (!(await isAuthed())) return { ok: false, error: "Сессия истекла — войдите снова" };
  try {
    const message = await fn();
    revalidatePath("/", "layout");
    return { ok: true, message: message ?? undefined };
  } catch (e) {
    if (e instanceof UserError) return { ok: false, error: e.message };
    console.error("[panel action]", e);
    return { ok: false, error: "Внутренняя ошибка панели. Подробности в логах сервера." };
  }
}

async function log(message: string, level: "info" | "success" | "warn" = "info", agent = "system") {
  // Журнал некритичен — ошибку не показываем пользователю
  const { error } = await db.from("agent_events").insert({ agent_id: agent, level, message: `[панель] ${message}` });
  if (error) console.error("[panel] log:", error.message);
}

const setSettings = (patch: Record<string, unknown>) => w("настройки", () => db.from("settings").update({ ...patch, updated_at: now() }).eq("id", 1));

// ─────────────────────────── Вход с защитой от перебора ───────────────────────────

/** IP клиента. За прокси Render берём адрес, добавленный самим прокси (последний в X-Forwarded-For). */
async function clientIp() {
  const h = await headers();
  const hops = Math.max(1, Number(process.env.TRUSTED_PROXY_HOPS ?? 1));
  const xff = (h.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return xff.length ? xff[Math.max(0, xff.length - hops)] : (h.get("x-real-ip") ?? "unknown");
}

export async function login(_: unknown, form: FormData): Promise<{ error?: string }> {
  const password = String(form.get("password") ?? "");
  const key = `ip:${await clientIp()}`;
  // Попытка засчитывается ДО проверки пароля (атомарно в базе) — параллельные запросы не обходят лимит
  const { data, error } = await db.rpc("auth_begin", { p_key: key });
  if (error) {
    console.error("[panel] auth_begin:", error.message);
    return { error: "Вход временно недоступен: нет связи с базой данных" };
  }
  const row = (Array.isArray(data) ? data[0] : data) as { allowed: boolean; retry_after_s: number } | null;
  if (!row?.allowed) {
    const min = Math.ceil((row?.retry_after_s ?? 900) / 60);
    await log(`Вход заблокирован для ${key}: слишком много попыток (на ${min} мин)`, "warn");
    return { error: `Слишком много попыток. Повторите через ${min} мин.` };
  }
  if (!checkPassword(password)) {
    await new Promise((r) => setTimeout(r, 400 + Math.random() * 400)); // замедление перебора
    return { error: "Неверный пароль" };
  }
  await db.rpc("auth_success", { p_key: key });
  await createSession();
  await log(`Вход администратора (${key})`, "info");
  redirect("/");
}

export async function logout() {
  await destroySession();
  redirect("/login");
}

// ─────────────────────────── Управление системой ───────────────────────────

export async function setHalted(halted: boolean) {
  return act(async () => {
    await setSettings({ halted });
    await log(halted ? "Аварийная остановка всех агентов" : "Работа агентов возобновлена", halted ? "warn" : "success");
    return halted ? "Агенты останавливаются" : "Работа возобновлена";
  });
}

export async function setAutoMode(auto_mode: boolean) {
  return act(async () => {
    await setSettings({ auto_mode });
    await log(auto_mode ? "Авто-публикация включена" : "Авто-публикация выключена (ручное согласование)");
  });
}

export async function setAutomation(automation_enabled: boolean) {
  return act(async () => {
    await setSettings({ automation_enabled });
    await log(automation_enabled ? "Автозапуск по расписанию включён" : "Автозапуск по расписанию выключен");
  });
}

export async function setAiLabel(ig_ai_label: boolean) {
  return act(async () => {
    await setSettings({ ig_ai_label });
    await log(ig_ai_label ? "Метка AI-контента при публикации включена" : "Метка AI-контента выключена");
  });
}

// ─────────────────────────── Задачи ───────────────────────────

const TASKS: Partial<Record<TaskType, { agent: string; title: (i: { focus?: string; days?: number }) => string }>> = {
  monthly_plan: { agent: "strategy", title: (i) => `План на 30 дней${i.focus ? ` · ${i.focus}` : ""}` },
  plan_review: { agent: "analytics", title: () => "Корректировка плана" },
  content_pipeline: { agent: "manager", title: (i) => `Производство контента${i.days ? ` на ${i.days} дн.` : ""}` },
  research: { agent: "research", title: (i) => `Исследование${i.focus ? ` · ${i.focus}` : ""}` },
  analytics_report: { agent: "analytics", title: () => "Аналитический отчёт" },
  analytics_sync: { agent: "analytics", title: () => "Сбор статистики Instagram" },
};

export async function createTask(form: FormData) {
  return act(async () => {
    const type = String(form.get("type")) as TaskType;
    const def = TASKS[type];
    if (!def) throw new UserError("Недопустимый тип задачи");
    const focus = String(form.get("focus") ?? "").trim() || undefined;
    const daysRaw = Number(form.get("days") ?? 0);
    const days = daysRaw > 0 ? Math.min(30, daysRaw) : undefined;
    if (type === "content_pipeline" || type === "plan_review") {
      const plans = await w("план", () => db.from("content_plans").select("id").eq("status", "active").limit(1));
      if (!plans.length) throw new UserError("Нет активного плана. Сначала создайте «План на 30 дней».");
    }
    const title = def.title({ focus, days });
    await w("задача", () => db.from("tasks").insert({ type, title, input: { focus, days }, requested_by: "admin", agent_id: def.agent }));
    await log(`Создана задача: ${title}`, "info", "manager");
    return `Задача поставлена: ${title}`;
  });
}

export async function cancelTask(id: string) {
  return act(async () => {
    const rows = await w("отмена задачи", () =>
      db.from("tasks").update({ status: "cancelled", error: "Отменено администратором", finished_at: now() }).eq("id", id).eq("status", "queued").select("id"),
    );
    if (!rows.length) throw new UserError("Задача уже выполняется или завершена");
  });
}

// ─────────────────────────── План ───────────────────────────

export async function updatePlanItem(id: string, form: FormData) {
  return act(async () => {
    const patch: Record<string, unknown> = { updated_at: now(), revised_at: now(), notes: "Изменено администратором" };
    for (const k of ["topic", "angle", "pillar", "format", "goal"] as const) {
      const v = String(form.get(k) ?? "").trim();
      if (v) patch[k] = v;
    }
    const when = String(form.get("planned_at") ?? "");
    if (when) patch.planned_at = fromLocalInput(when);
    const rows = await w("пункт плана", () => db.from("plan_items").update(patch).eq("id", id).eq("status", "planned").select("id"));
    if (!rows.length) throw new UserError("Пункт уже в производстве или завершён — изменить нельзя");
  });
}

export async function setPlanItemStatus(id: string, status: "skipped" | "planned") {
  return act(async () => {
    const from = status === "skipped" ? "planned" : "skipped";
    const rows = await w("пункт плана", () =>
      db.from("plan_items").update({ status, notes: status === "skipped" ? "Пропущено администратором" : "Восстановлено администратором", updated_at: now() }).eq("id", id).eq("status", from).select("id"),
    );
    if (!rows.length) throw new UserError("Статус пункта уже изменился");
  });
}

// ─────────────────────────── Контент и согласование ───────────────────────────

export async function approveContent(id: string) {
  return act(async () => {
    const item = await w("публикация", () => db.from("content_items").select("topic,format,media_urls,scheduled_at,status").eq("id", id).single());
    if (item.format === "reel" && !(item.media_urls as string[]).some((u) => /\.(mp4|mov)(\?|$)/i.test(u))) {
      throw new UserError("Для Reels сначала добавьте URL видео (MP4)");
    }
    const scheduled_at = item.scheduled_at && new Date(item.scheduled_at) > new Date() ? item.scheduled_at : new Date(Date.now() + 10 * 60_000).toISOString();
    const rows = await w("согласование", () =>
      db
        .from("content_items")
        .update({ status: "approved", approved_by: "admin:panel", scheduled_at, error: null, updated_at: now() })
        .eq("id", id)
        .in("status", ["pending_approval", "rejected"])
        .select("id"),
    );
    if (!rows.length) throw new UserError(`Нельзя одобрить: текущий статус «${item.status}»`);
    await log(`Одобрено: ${item.topic}`, "success", "publishing");
    return "Одобрено и поставлено в расписание";
  });
}

export async function rejectContent(id: string, form: FormData) {
  return act(async () => {
    const reason = String(form.get("reason") ?? "").trim();
    const rows = await w("отклонение", () =>
      db.from("content_items").update({ status: "rejected", updated_at: now() }).eq("id", id).in("status", ["pending_approval", "approved", "failed", "draft"]).select("topic"),
    );
    if (!rows.length) throw new UserError("Нельзя отклонить: публикация уже публикуется или опубликована");
    await w("отзыв в базу знаний", () =>
      db.from("knowledge").insert({
        kind: "feedback",
        title: `Отклонено: ${rows[0].topic}`,
        content: reason ? `Причина: ${reason}` : "Администратор отклонил публикацию без комментария.",
        source_agent: "admin",
        expires_at: new Date(Date.now() + 60 * 86_400_000).toISOString(),
      }),
    );
    await log(`Отклонено: ${rows[0].topic}${reason ? ` — ${reason}` : ""}`, "warn", "manager");
    return "Отклонено. Агенты учтут причину.";
  });
}

export async function updateContent(id: string, form: FormData) {
  return act(async () => {
    const patch: Record<string, unknown> = { updated_at: now() };
    if (form.has("caption")) patch.caption = String(form.get("caption"));
    if (form.has("hashtags"))
      patch.hashtags = String(form.get("hashtags"))
        .split(/[\s,]+/)
        .map((h) => h.trim())
        .filter(Boolean);
    const when = String(form.get("scheduled_at") ?? "");
    if (when) patch.scheduled_at = fromLocalInput(when);
    const video = String(form.get("video_url") ?? "").trim();
    if (video) {
      if (!/^https:\/\/\S+\.(mp4|mov)(\?\S*)?$/i.test(video)) throw new UserError("URL видео должен быть публичной ссылкой https на .mp4 или .mov");
      const cur = await w("публикация", () => db.from("content_items").select("media_urls").eq("id", id).single());
      patch.media_urls = [...((cur.media_urls as string[]) ?? []).filter((u) => !/\.(mp4|mov)(\?|$)/i.test(u)), video];
    }
    // Публикуемое/опубликованное не редактируется — иначе подпись разойдётся с уже созданным контейнером
    const rows = await w("публикация", () =>
      db.from("content_items").update(patch).eq("id", id).in("status", ["draft", "pending_approval", "approved", "rejected", "failed"]).select("id,status"),
    );
    if (!rows.length) throw new UserError("Публикация уже публикуется или опубликована");
    // Изменение текста одобренной публикации сбрасывает подготовленные контейнеры
    if (patch.caption !== undefined || patch.hashtags !== undefined || patch.media_urls !== undefined) {
      await w("сброс контейнеров", () => db.from("content_items").update({ publish_units: [] }).eq("id", id).neq("status", "publishing"));
    }
    return "Сохранено";
  });
}

export async function publishNow(id: string) {
  return act(async () => {
    const rows = await w("публикация", () =>
      db.from("content_items").update({ status: "approved", scheduled_at: now(), error: null, updated_at: now() }).eq("id", id).in("status", ["approved", "failed"]).select("topic"),
    );
    if (!rows.length) throw new UserError("Сначала согласуйте публикацию");
    await log(`Публикация сейчас: ${rows[0].topic}`, "info", "publishing");
    return "Поставлено на публикацию — воркер начнёт в течение нескольких секунд";
  });
}

export async function deleteContent(id: string) {
  const r = await act(async () => {
    const rows = await w("удаление", () => db.from("content_items").delete().eq("id", id).in("status", ["draft", "pending_approval", "rejected", "failed"]).select("id"));
    if (!rows.length) throw new UserError("Удалить можно только неопубликованную публикацию вне расписания");
  });
  if (r.ok) redirect("/content");
  return r;
}

// ─────────────────────────── Агенты ───────────────────────────

export async function toggleAgent(id: string, enabled: boolean) {
  return act(async () => {
    if (!AGENT_IDS.includes(id as never)) throw new UserError("Нет такого агента");
    await w("агент", () => db.from("agents").update({ enabled, status: enabled ? "idle" : "disabled", status_detail: null }).eq("id", id));
    await log(`${enabled ? "Включён" : "Отключён"} агент ${id}`, "info", id);
  });
}

export async function setAgentModel(id: string, form: FormData) {
  return act(async () => {
    const model = String(form.get("model"));
    if (!MODEL_PRICING[model]) throw new UserError("Неизвестная модель");
    await w("модель агента", () => db.from("agents").update({ model }).eq("id", id));
    return `Модель: ${model}`;
  });
}

// ─────────────────────────── Лиды ───────────────────────────

export async function setLeadStatus(id: string, status: string) {
  return act(async () => {
    if (!["new", "sent_to_telegram", "contacted", "won", "lost", "spam"].includes(status)) throw new UserError("Неизвестный статус");
    await w("лид", () => db.from("leads").update({ status, updated_at: now() }).eq("id", id));
  });
}

// ─────────────────────────── Настройки ───────────────────────────

export async function saveLimits(form: FormData) {
  return act(async () => {
    const daily = Number(form.get("daily_limit_usd"));
    const monthly = Number(form.get("monthly_limit_usd"));
    if (!(daily >= 0) || !(monthly >= 0)) throw new UserError("Лимиты должны быть неотрицательными числами");
    if (daily > monthly) throw new UserError("Дневной лимит не может быть больше месячного");
    await setSettings({ daily_limit_usd: daily, monthly_limit_usd: monthly });
    await log(`Лимиты AI API: $${daily}/день, $${monthly}/месяц`);
    return "Лимиты сохранены";
  });
}

export async function saveSettings(form: FormData) {
  return act(async () => {
    const s = await w("настройки", () => db.from("settings").select("brand").eq("id", 1).single());
    const brand = {
      ...((s.brand as object) ?? {}),
      name: String(form.get("brand_name")),
      handle: String(form.get("brand_handle")),
      tone: String(form.get("brand_tone")),
      audience: String(form.get("brand_audience")),
      offer: String(form.get("brand_offer")),
      cta: String(form.get("brand_cta")),
    };
    await setSettings({
      brand,
      niche: String(form.get("niche")),
      posts_per_week: Math.min(14, Math.max(1, Number(form.get("posts_per_week")) || 4)),
      production_horizon_days: Math.min(14, Math.max(1, Number(form.get("production_horizon_days")) || 7)),
      competitors: String(form.get("competitors") ?? "")
        .split(/[\s,]+/)
        .map((c) => c.replace(/^@/, "").trim())
        .filter(Boolean),
    });
    await log("Обновлены настройки бренда");
    return "Сохранено";
  });
}

export async function addKnowledge(form: FormData) {
  return act(async () => {
    const kind = String(form.get("kind"));
    const title = String(form.get("title") ?? "").trim();
    const content = String(form.get("content") ?? "").trim();
    if (!title || !content) throw new UserError("Заполните заголовок и содержание");
    if (kind === "case" && form.get("confirm_real") !== "on") {
      throw new UserError("Подтвердите, что кейс реальный и клиент согласен на упоминание");
    }
    await w("база знаний", () =>
      db.from("knowledge").insert({ kind, title, content, source_agent: "admin", pinned: form.get("pinned") === "on", verified: kind === "case" }),
    );
    return "Добавлено";
  });
}

export async function deleteKnowledge(id: string) {
  return act(async () => {
    await w("база знаний", () => db.from("knowledge").delete().eq("id", id));
  });
}
