/**
 * Publishing Agent — публикация через официальный Instagram Graph API без дублей.
 *
 * Гарантии:
 *  1. Захват публикации атомарный (claim_publication, FOR UPDATE SKIP LOCKED) с арендой 3 мин,
 *     которая продлевается во время работы. Два воркера не публикуют одно и то же.
 *  2. Каждая «единица» публикации (фото, карусель, кадр Stories, Reels) хранит в базе свой контейнер
 *     Instagram и фазу. Перед media_publish в базу ЗАРАНЕЕ пишется publish_requested_at (write-ahead).
 *  3. После сбоя/перезапуска аренда истекает, публикацию подхватывает сверка: статус контейнера
 *     PUBLISHED → публикация засчитывается (повторно не публикуется); FINISHED → публикуется тот же
 *     контейнер (Instagram не создаст второй пост из одного контейнера); ERROR/EXPIRED → новый контейнер.
 *  4. Аварийная остановка прерывает всё ДО media_publish; начатый media_publish дожидается ответа.
 *     Прерванная публикация возвращается на повторное согласование, а не публикуется сама после возобновления.
 */
import type { Settings } from "@bayrk/shared";
import { env, features } from "../config.js";
import { HaltedError, assertCanRun, getSettings, isAbortLike, isHalted, sleep } from "../core/control.js";
import { logEvent, setAgentStatus } from "../core/events.js";
import { db, q, qSoft } from "../db.js";
import {
  GraphApiError,
  createContainer,
  findPublishedMedia,
  getContainerStatus,
  getPermalink,
  getPublishingQuota,
  publishContainer,
} from "../integrations/instagram.js";
import { esc, notifyAdmin } from "../integrations/telegram.js";

// ─────────────────────────── Время ───────────────────────────

/** Локальное время в часовом поясе → UTC. */
export function zonedToUtc(dateYmd: string, timeHm: string, timeZone: string): Date {
  const guess = new Date(`${dateYmd}T${timeHm}:00Z`);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(guess);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asLocal = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return new Date(guess.getTime() - (asLocal - guess.getTime()));
}

export function localDate(d: Date, timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone }).format(d);
}

export function addDays(ymd: string, days: number) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ─────────────────────────── Модель публикации ───────────────────────────

export interface PublishUnit {
  kind: "image" | "carousel" | "story" | "reel";
  urls: string[];
  children?: string[] | null;
  container_id?: string | null;
  publish_requested_at?: string | null;
  interrupted?: boolean;
  media_id?: string | null;
  permalink?: string | null;
  published_at?: string | null;
  verified?: boolean;
}

class LeaseLostError extends Error {
  name = "LeaseLostError";
}
class NeedsReapprovalError extends Error {
  name = "NeedsReapprovalError";
}
class OutcomeUnknownError extends Error {
  name = "OutcomeUnknownError";
}
class PermanentPublishError extends Error {
  name = "PermanentPublishError";
}
class QuotaError extends Error {
  name = "QuotaError";
}

const isVideo = (u: string) => /\.(mp4|mov)(\?|$)/i.test(u);

export function buildUnits(format: string, mediaUrls: string[]): PublishUnit[] {
  const images = mediaUrls.filter((u) => !isVideo(u));
  const video = mediaUrls.find(isVideo);
  switch (format) {
    case "reel":
      if (!video) throw new PermanentPublishError("Для Reels нужен видеофайл (MP4). Снимите ролик по сценарию и добавьте URL в карточке публикации.");
      return [{ kind: "reel", urls: [video] }];
    case "story":
      if (!images.length) throw new PermanentPublishError("Нет изображений для Stories");
      return images.map((u) => ({ kind: "story", urls: [u] }));
    case "carousel":
      if (images.length >= 2) return [{ kind: "carousel", urls: images.slice(0, 10) }];
      if (!images.length) throw new PermanentPublishError("Нет изображений для карусели");
      return [{ kind: "image", urls: [images[0]] }];
    default:
      if (!images.length) throw new PermanentPublishError("Нет изображения для публикации");
      return [{ kind: "image", urls: [images[0]] }];
  }
}

function buildCaption(item: any) {
  const tags = (item.hashtags ?? []).map((h: string) => (h.startsWith("#") ? h : `#${h}`)).join(" ");
  return [item.caption ?? "", tags].filter(Boolean).join("\n\n");
}

// ─────────────────────────── Аренда ───────────────────────────

class Lease {
  constructor(public id: string, public owner: string) {}
  async renew() {
    const ok = (await q("renew_publication_lease", () =>
      db.rpc("renew_publication_lease", { p_id: this.id, p_owner: this.owner, p_lease_seconds: env.PUBLISH_LEASE_SECONDS }),
    )) as boolean;
    if (!ok) throw new LeaseLostError("Аренда публикации потеряна (её взял другой процесс или статус изменён)");
  }
  /** Запись с проверкой владельца: если аренду перехватили — ничего не пишем. */
  async save(patch: Record<string, unknown>, what: string, retries = 3) {
    const rows = (await q(
      what,
      () =>
        db
          .from("content_items")
          .update({ ...patch, updated_at: new Date().toISOString() })
          .eq("id", this.id)
          .eq("status", "publishing")
          .eq("publish_lease_owner", this.owner)
          .select("id"),
      retries,
    )) as { id: string }[];
    if (!rows?.length) throw new LeaseLostError("Аренда публикации потеряна при записи");
  }
}

// ─────────────────────────── Публикация одной единицы ───────────────────────────

async function waitReady(containerId: string, kind: PublishUnit["kind"], lease: Lease) {
  const deadline = Date.now() + (kind === "reel" ? 10 : 5) * 60_000;
  const pauses = [3000, 5000, 10_000, 15_000, 30_000];
  for (let i = 0; Date.now() < deadline; i++) {
    const st = await getContainerStatus(containerId);
    if (st.status_code === "FINISHED") return;
    if (st.status_code === "PUBLISHED") return;
    if (st.status_code === "ERROR" || st.status_code === "EXPIRED") {
      throw new PermanentPublishError(`Instagram не обработал медиа: ${st.status_code} ${st.status ?? ""}`);
    }
    await lease.renew();
    await sleep(pauses[Math.min(i, pauses.length - 1)]);
  }
  throw new Error(`Контейнер ${containerId} не обработан вовремя — повторим позже`);
}

async function adoptPublished(u: PublishUnit, item: any, units: PublishUnit[]) {
  const taken = new Set(units.map((x) => x.media_id).filter(Boolean));
  const since = new Date(u.publish_requested_at ?? item.updated_at ?? Date.now() - 3600_000);
  const m = await findPublishedMedia({ since, caption: u.kind === "story" ? null : buildCaption(item), story: u.kind === "story" }).catch(() => null);
  const found = m && !taken.has(m.id) ? m : null;
  u.media_id = found?.id ?? null;
  u.permalink = found?.permalink ?? null;
  u.published_at = new Date().toISOString();
  u.verified = Boolean(found);
  u.interrupted = false;
}

async function publishUnit(item: any, units: PublishUnit[], i: number, lease: Lease, s: Settings) {
  const u = units[i];
  if (u.published_at) return;
  const caption = buildCaption(item);
  const saveUnits = (what: string, retries = 3) => lease.save({ publish_units: units }, what, retries);

  await assertCanRun("publishing", { fresh: true });
  await lease.renew();

  // 1. Сверка существующего контейнера (после сбоя, перезапуска или повторной попытки)
  if (u.container_id) {
    const st = await getContainerStatus(u.container_id);
    if (st.status_code === "PUBLISHED") {
      await adoptPublished(u, item, units);
      await saveUnits("publish_units: adopt published", 5);
      await logEvent("publishing", `Сверка: «${item.topic}» уже опубликовано ранее (${u.kind}) — повтор не нужен`, { level: "warn" });
      return;
    }
    if (st.status_code === "ERROR" || st.status_code === "EXPIRED") {
      u.container_id = null;
      u.children = null;
      u.publish_requested_at = null;
      u.interrupted = false;
      await saveUnits("publish_units: reset container");
    } else if (u.publish_requested_at && u.interrupted) {
      throw new NeedsReapprovalError("Публикация была прервана остановкой в момент отправки — требуется повторное согласование");
    }
    // FINISHED/IN_PROGRESS без публикации — безопасно публиковать этот же контейнер
  }

  // 2. Создание контейнера
  if (!u.container_id) {
    const ai = s.ig_ai_label || undefined;
    if (u.kind === "carousel") {
      const children: string[] = [];
      for (const url of u.urls) children.push(await createContainer({ image_url: url, is_carousel_item: true, is_ai_generated: ai }));
      for (const c of children) await waitReady(c, "image", lease);
      u.children = children;
      u.container_id = await createContainer({ media_type: "CAROUSEL", children: children.join(","), caption, is_ai_generated: ai });
    } else if (u.kind === "story") {
      u.container_id = await createContainer({ media_type: "STORIES", image_url: u.urls[0], is_ai_generated: ai });
    } else if (u.kind === "reel") {
      u.container_id = await createContainer({ media_type: "REELS", video_url: u.urls[0], caption, share_to_feed: true, is_ai_generated: ai });
    } else {
      u.container_id = await createContainer({ image_url: u.urls[0], caption, is_ai_generated: ai });
    }
    await saveUnits("publish_units: container created");
  }

  await waitReady(u.container_id, u.kind, lease);

  // 3. Последняя проверка остановки и запись намерения ДО публикации
  await assertCanRun("publishing", { fresh: true });
  await lease.renew();
  u.publish_requested_at = new Date().toISOString();
  u.interrupted = false;
  await saveUnits("publish_units: publish requested", 5); // если не записалось — не публикуем

  // 4. Публикация (не прерывается остановкой)
  let mediaId: string;
  try {
    mediaId = await publishContainer(u.container_id);
  } catch (e) {
    const st = await getContainerStatus(u.container_id).catch(() => null);
    if (st?.status_code === "PUBLISHED") {
      await adoptPublished(u, item, units);
      await saveUnits("publish_units: published (after error)", 5);
      return;
    }
    if (e instanceof GraphApiError && e.responded && st) {
      // Instagram ответил ошибкой и контейнер не опубликован — результат известен
      u.publish_requested_at = null;
      await saveUnits("publish_units: publish failed");
      throw e;
    }
    u.interrupted = isHalted();
    await lease.save({ publish_units: units }, "publish_units: unknown", 5).catch(() => {});
    throw new OutcomeUnknownError(`Нет ответа от Instagram на публикацию (${(e as Error).message}). Статус будет сверен автоматически.`);
  }

  u.media_id = mediaId;
  u.published_at = new Date().toISOString();
  u.verified = true;
  u.permalink = await getPermalink(mediaId);
  // Критичная запись. Если не удастся — после истечения аренды сверка увидит PUBLISHED и не опубликует повторно.
  await saveUnits("publish_units: published", 6);
}

// ─────────────────────────── Публикация целиком ───────────────────────────

const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 9, 368]);

async function processPublication(item: any, owner: string) {
  const lease = new Lease(item.id, owner);
  let units: PublishUnit[] = Array.isArray(item.publish_units) ? item.publish_units : [];
  await setAgentStatus("publishing", "working", { detail: `Публикация: ${item.topic}` });
  try {
    const s = await getSettings(true);
    if (!units.length) {
      units = buildUnits(item.format, item.media_urls ?? []);
      await lease.save({ publish_units: units }, "publish_units: init");
    }
    const pending = units.filter((u) => !u.published_at && !u.container_id).length;
    if (pending) {
      const quota = await getPublishingQuota().catch(() => null);
      if (quota && quota.quota_usage + pending > quota.config.quota_total) {
        throw new QuotaError(`Лимит публикаций Instagram API: ${quota.quota_usage}/${quota.config.quota_total} за 24 ч`);
      }
    }
    for (let i = 0; i < units.length; i++) await publishUnit(item, units, i, lease, s);

    const first = units.find((u) => u.media_id) ?? units[0];
    const unverified = units.some((u) => !u.verified);
    await lease.save(
      {
        status: "published",
        published_at: units.map((u) => u.published_at).filter(Boolean).sort()[0] ?? new Date().toISOString(),
        ig_media_id: first?.media_id ?? null,
        ig_permalink: first?.permalink ?? null,
        publish_lease_owner: null,
        publish_lease_until: null,
        error: unverified ? "Опубликовано (подтверждено статусом контейнера), ID медиа не найден автоматически" : null,
      },
      "content published",
      6,
    );
    await logEvent("publishing", `Опубликовано: ${item.topic}`, { level: "success", data: { units } });
    await notifyAdmin(`✅ Опубликовано: <b>${esc(item.topic)}</b>\n${first?.permalink ?? ""}`).catch(() => {});
    await setAgentStatus("publishing", "idle", { error: null });
  } catch (e) {
    await handleFailure(item, owner, units, e);
  }
}

async function handleFailure(item: any, owner: string, units: PublishUnit[], e: unknown) {
  const err = e as Error;
  const now = Date.now();
  const write = async (patch: Record<string, unknown>) => {
    await qSoft("publication failure state", () =>
      db
        .from("content_items")
        .update({ ...patch, publish_lease_owner: null, updated_at: new Date().toISOString() })
        .eq("id", item.id)
        .eq("status", "publishing")
        .eq("publish_lease_owner", owner),
    );
  };

  if (e instanceof LeaseLostError) {
    await logEvent("publishing", `«${item.topic}»: ${err.message}`, { level: "warn" });
    await setAgentStatus("publishing", "idle");
    return;
  }

  if (e instanceof HaltedError || isAbortLike(e) || e instanceof NeedsReapprovalError) {
    // Ни одна публикация в процессе не «додавливается» после остановки: нужно повторное согласование.
    await write({
      status: "pending_approval",
      approved_by: null,
      publish_lease_until: null,
      publish_units: units,
      error: e instanceof NeedsReapprovalError ? err.message : "Прервано аварийной остановкой до публикации. Требуется повторное согласование.",
    });
    await logEvent("publishing", `«${item.topic}» возвращено на согласование: ${err.message}`, { level: "warn" });
    await setAgentStatus("publishing", "blocked", { detail: "Остановлено" });
    return;
  }

  if (e instanceof OutcomeUnknownError) {
    await write({ publish_lease_until: new Date(now + Math.min(60, env.PUBLISH_LEASE_SECONDS) * 1000).toISOString(), error: err.message, publish_units: units });
    await logEvent("publishing", `«${item.topic}»: ${err.message}`, { level: "warn" });
    await notifyAdmin(`⚠️ Неизвестен результат публикации <b>${esc(item.topic)}</b>. Проверю статус в Instagram автоматически.`).catch(() => {});
    await setAgentStatus("publishing", "error", { detail: err.message, error: err.message });
    return;
  }

  if (e instanceof QuotaError) {
    await write({ status: "approved", scheduled_at: new Date(now + 3600_000).toISOString(), publish_lease_until: null, error: err.message });
    await logEvent("publishing", `«${item.topic}»: ${err.message}. Перенесено на час.`, { level: "warn" });
    await setAgentStatus("publishing", "idle");
    return;
  }

  const rateLimited = e instanceof GraphApiError && (RATE_LIMIT_CODES.has(e.code ?? -1) || e.status === 429);
  const permanent =
    e instanceof PermanentPublishError ||
    (e instanceof GraphApiError && e.responded && !rateLimited && (e.status ?? 500) < 500 && e.code !== 1 && e.code !== 2);
  const attempts = Number(item.publish_attempts ?? 1);

  if (permanent || attempts >= 5) {
    await write({ status: "failed", publish_lease_until: null, error: err.message, publish_units: units });
    await logEvent("publishing", `Ошибка публикации «${item.topic}»: ${err.message}`, { level: "error" });
    await notifyAdmin(`⚠️ Не удалось опубликовать <b>${esc(item.topic)}</b>\n${esc(err.message)}`).catch(() => {});
    await setAgentStatus("publishing", "error", { detail: err.message, error: err.message });
    return;
  }

  const delayMin = Math.min(60, 5 * attempts);
  await write({ status: "approved", scheduled_at: new Date(now + delayMin * 60_000).toISOString(), publish_lease_until: null, error: `${err.message} — повтор через ${delayMin} мин` });
  await logEvent("publishing", `«${item.topic}»: временная ошибка (${err.message}), повтор через ${delayMin} мин`, { level: "warn" });
  await setAgentStatus("publishing", "idle");
}

// ─────────────────────────── Планировщик публикаций ───────────────────────────

const inFlight = new Map<string, Promise<void>>();

/** Захватывает публикации (новые и «зависшие») и запускает их в фоне. Не блокирует цикл планировщика. */
export async function startDuePublications(max = 2) {
  if (!features.instagram || isHalted()) return;
  while (inFlight.size < max) {
    const rows = (await q("claim_publication", () => db.rpc("claim_publication", { p_owner: env.WORKER_ID, p_lease_seconds: env.PUBLISH_LEASE_SECONDS }))) as any[];
    const item = Array.isArray(rows) ? rows[0] : rows;
    if (!item?.id) return;
    const p = processPublication(item, env.WORKER_ID).finally(() => inFlight.delete(item.id));
    inFlight.set(item.id, p);
  }
}

export function publicationsInFlight() {
  return inFlight.size;
}

/** «Опубликовать сейчас» — переводит одобренную/ошибочную публикацию в очередь на немедленную публикацию. */
export async function requestPublishNow(contentId: string) {
  const rows = (await q("publish now", () =>
    db
      .from("content_items")
      .update({ status: "approved", scheduled_at: new Date().toISOString(), error: null, updated_at: new Date().toISOString() })
      .eq("id", contentId)
      .in("status", ["approved", "failed"])
      .select("id"),
  )) as { id: string }[];
  if (!rows?.length) throw new Error("Публиковать можно только одобренную публикацию или публикацию с ошибкой");
  return { queued: contentId };
}
