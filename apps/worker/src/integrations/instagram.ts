/**
 * Instagram Graph API (Instagram API with Facebook Login), версия по умолчанию v27.0.
 *
 * ТРЕБУЕТ ПОДКЛЮЧЕНИЯ:
 *  - Instagram Business/Creator аккаунт, привязанный к Facebook Page
 *  - Meta App с разрешениями:
 *      instagram_basic, instagram_content_publish        — публикация
 *      instagram_manage_insights                         — статистика
 *      instagram_manage_comments                         — комментарии (вебхуки, ответы)
 *      instagram_manage_messages, pages_messaging        — Direct (Advanced Access / App Review)
 *      pages_show_list, pages_read_engagement, business_management
 *  - Business Discovery (конкуренты) работает только через Facebook Login.
 *
 * Все запросы, кроме media_publish, прерываются аварийной остановкой. media_publish намеренно
 * не прерывается: если запрос ушёл, дожидаемся ответа, чтобы точно знать, опубликовано ли.
 */
import crypto from "node:crypto";
import { env, features } from "../config.js";
import { opSignal } from "../core/control.js";

export class InstagramNotConfiguredError extends Error {
  constructor(what = "IG_USER_ID и IG_ACCESS_TOKEN") {
    super(`Instagram не подключён: задайте ${what} в окружении воркера.`);
    this.name = "InstagramNotConfiguredError";
  }
}

export class GraphApiError extends Error {
  constructor(
    message: string,
    public code?: number,
    public subcode?: number,
    public status?: number,
    /** true — сервер ответил (результат известен); false — ответа не было (сеть/таймаут) */
    public responded = true,
  ) {
    super(message);
    this.name = "GraphApiError";
  }
}

const base = () => `${env.IG_GRAPH_HOST}/${env.IG_API_VERSION}`;

interface GraphOpts {
  method?: "GET" | "POST";
  body?: unknown;
  /** false — не прерывать остановкой (только для media_publish) */
  haltable?: boolean;
  timeoutMs?: number;
}

async function graph<T = any>(path: string, params: Record<string, string | number | boolean | undefined> = {}, o: GraphOpts = {}): Promise<T> {
  if (!env.IG_ACCESS_TOKEN) throw new InstagramNotConfiguredError();
  const url = new URL(`${base()}/${path.replace(/^\//, "")}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v));
  url.searchParams.set("access_token", env.IG_ACCESS_TOKEN);
  let res: Response;
  try {
    res = await fetch(url, {
      method: o.method ?? "GET",
      headers: o.body ? { "content-type": "application/json" } : undefined,
      body: o.body ? JSON.stringify(o.body) : undefined,
      signal: opSignal(o.timeoutMs ?? 60_000, o.haltable !== false),
    });
  } catch (e) {
    const err = e as Error;
    if (err.name === "AbortError" || err.name === "TimeoutError") throw e;
    throw new GraphApiError(`Graph API: нет ответа (${err.message})`, undefined, undefined, undefined, false);
  }
  const json = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || json.error) {
    const e = json.error ?? {};
    throw new GraphApiError(
      `Graph API ${res.status}: ${e.message ?? res.statusText}${e.error_user_msg ? ` — ${e.error_user_msg}` : ""}`,
      e.code,
      e.error_subcode,
      res.status,
      true,
    );
  }
  return json as T;
}

export function igUser() {
  if (!features.instagram || !env.IG_USER_ID) throw new InstagramNotConfiguredError();
  return env.IG_USER_ID;
}

// ─────────────────────────── Аккаунт ───────────────────────────

export async function getAccount() {
  return graph<{ id: string; username: string; followers_count: number; media_count: number; name?: string }>(igUser(), {
    fields: "id,username,name,followers_count,media_count",
  });
}

export async function getPublishingQuota() {
  const r = await graph<{ data: { quota_usage: number; config: { quota_total: number } }[] }>(`${igUser()}/content_publishing_limit`, {
    fields: "quota_usage,config",
  });
  return r.data?.[0];
}

// ─────────────────────────── Публикация: шаги ───────────────────────────

export type ContainerStatus = "IN_PROGRESS" | "FINISHED" | "PUBLISHED" | "ERROR" | "EXPIRED";

export async function getContainerStatus(containerId: string): Promise<{ status_code: ContainerStatus; status?: string }> {
  return graph(containerId, { fields: "status_code,status" });
}

interface CreateParams {
  image_url?: string;
  video_url?: string;
  caption?: string;
  media_type?: "CAROUSEL" | "STORIES" | "REELS";
  is_carousel_item?: boolean;
  children?: string;
  share_to_feed?: boolean;
  is_ai_generated?: boolean;
}

/** Создание контейнера (без публикации). Повтор безопасен: неопубликованный контейнер истекает через 24 ч. */
export async function createContainer(p: CreateParams): Promise<string> {
  const params: Record<string, string | boolean | undefined> = { ...p } as any;
  if (!p.is_ai_generated) delete params.is_ai_generated;
  const r = await graph<{ id: string }>(`${igUser()}/media`, params, { method: "POST" });
  return r.id;
}

/** Публикация контейнера. НЕ прерывается остановкой — результат должен быть известен. */
export async function publishContainer(containerId: string): Promise<string> {
  const r = await graph<{ id: string }>(`${igUser()}/media_publish`, { creation_id: containerId }, { method: "POST", haltable: false, timeoutMs: 90_000 });
  return r.id;
}

export async function getPermalink(mediaId: string): Promise<string | null> {
  const r = await graph<{ permalink?: string }>(mediaId, { fields: "permalink" }).catch(() => null);
  return r?.permalink ?? null;
}

/**
 * Поиск уже опубликованного медиа для сверки после сбоя (контейнер в статусе PUBLISHED,
 * но ID медиа не был сохранён). Сопоставление по времени и подписи.
 */
export async function findPublishedMedia(opts: { since: Date; caption?: string | null; story?: boolean }) {
  const edge = opts.story ? "stories" : "media";
  const r = await graph<{ data: { id: string; caption?: string; timestamp: string; permalink?: string }[] }>(`${igUser()}/${edge}`, {
    fields: "id,caption,timestamp,permalink",
    limit: 25,
  });
  const from = opts.since.getTime() - 5 * 60_000;
  const norm = (s?: string | null) => (s ?? "").replace(/\s+/g, " ").trim();
  return (
    (r.data ?? []).find(
      (m) => new Date(m.timestamp).getTime() >= from && (opts.story || !opts.caption || norm(m.caption) === norm(opts.caption)),
    ) ?? null
  );
}

// ─────────────────────────── Статистика ───────────────────────────

/** Метрики меняются между версиями API, поэтому каждая запрашивается отдельно; недоступные не ломают сбор. */
async function tolerantInsights(path: string, metrics: string[], params: Record<string, string | number>) {
  const result: Record<string, number> = {};
  const errors: Record<string, string> = {};
  for (const metric of metrics) {
    try {
      const r = await graph<{ data: { name: string; values?: { value: number }[]; total_value?: { value: number } }[] }>(path, { metric, ...params });
      const d = r.data?.[0];
      if (!d) continue;
      result[metric] = d.total_value?.value ?? d.values?.reduce((s, v) => s + (Number(v.value) || 0), 0) ?? 0;
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      errors[metric] = (e as Error).message;
    }
  }
  return { result, errors };
}

/** Метрики аккаунта (IG User Insights, v27.0): views, reach, total_interactions, accounts_engaged. */
export async function getAccountInsightsForDay(dayStartUnix: number) {
  return tolerantInsights(`${igUser()}/insights`, ["views", "reach", "total_interactions", "accounts_engaged"], {
    period: "day",
    metric_type: "total_value",
    since: dayStartUnix,
    until: dayStartUnix + 86_400,
  });
}

export interface IgMedia {
  id: string;
  caption?: string;
  media_type: string;
  media_product_type?: string;
  permalink: string;
  timestamp: string;
  like_count?: number;
  comments_count?: number;
}

export async function listMedia(limit = 25) {
  const r = await graph<{ data: IgMedia[] }>(`${igUser()}/media`, {
    fields: "id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count",
    limit,
  });
  return r.data ?? [];
}

/** Метрики публикации (IG Media Insights, v27.0). */
export async function getMediaInsights(mediaId: string) {
  return tolerantInsights(`${mediaId}/insights`, ["views", "reach", "saved", "shares", "reposts", "total_interactions"], {});
}

// ─────────────────────────── Конкуренты (Business Discovery) ───────────────────────────

export async function businessDiscovery(username: string) {
  const u = username.replace(/^@/, "");
  const fields =
    `business_discovery.username(${u})` +
    `{username,name,biography,followers_count,media_count,` +
    `media.limit(12){caption,like_count,comments_count,media_type,media_product_type,timestamp,permalink}}`;
  const r = await graph<{ business_discovery: any }>(igUser(), { fields });
  return r.business_discovery as {
    username: string;
    name?: string;
    biography?: string;
    followers_count: number;
    media_count: number;
    media?: { data: IgMedia[] };
  };
}

// ─────────────────────────── Direct и комментарии ───────────────────────────

/** Ответ в Direct. Требует instagram_manage_messages (Advanced Access) и окно 24 ч с последнего сообщения клиента. */
export async function sendDirectMessage(recipientId: string, text: string) {
  if (!env.IG_PAGE_ID) throw new InstagramNotConfiguredError("IG_PAGE_ID");
  return graph(`${env.IG_PAGE_ID}/messages`, {}, {
    method: "POST",
    body: { recipient: { id: recipientId }, message: { text }, messaging_type: "RESPONSE" },
  });
}

export async function replyToComment(commentId: string, message: string) {
  return graph(`${commentId}/replies`, { message }, { method: "POST" });
}

// ─────────────────────────── Вебхуки ───────────────────────────

export function verifyWebhookSignature(rawBody: Buffer, header: string | undefined): boolean {
  if (!env.IG_APP_SECRET || !header) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", env.IG_APP_SECRET).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(header);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
