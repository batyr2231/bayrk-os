// Общие константы и типы для панели и воркера BAYRK OS.

export const AGENT_IDS = [
  "manager",
  "research",
  "strategy",
  "content",
  "design",
  "publishing",
  "analytics",
  "sales",
] as const;

export type AgentId = (typeof AGENT_IDS)[number];

export const AGENT_META: Record<AgentId, { name: string; role: string }> = {
  manager: { name: "Manager", role: "Распределяет задачи и контролирует качество" },
  research: { name: "Research", role: "Тренды, конкуренты, интересы аудитории" },
  strategy: { name: "Strategy", role: "Стратегия и контент-план на 30 дней" },
  content: { name: "Content", role: "Тексты постов, Stories, сценарии Reels" },
  design: { name: "Design", role: "Визуалы в фирменном стиле BAYRK & CO" },
  publishing: { name: "Publishing", role: "Расписание и публикация через Instagram API" },
  analytics: { name: "Analytics", role: "Статистика и еженедельная корректировка" },
  sales: { name: "Sales", role: "Входящие обращения → лиды в Telegram" },
};

export type AgentStatus = "idle" | "working" | "error" | "disabled" | "blocked";

export type TaskType =
  | "monthly_plan" // Research (если нужно) → Strategy: контент-план на 30 дней
  | "plan_review" // Analytics → Strategy: еженедельная корректировка плана
  | "content_pipeline" // производство публикаций из плана на ближайшие дни
  | "research"
  | "publish"
  | "analytics_sync"
  | "analytics_report"
  | "sales_inbound";

export const TASK_TYPES: TaskType[] = [
  "monthly_plan",
  "plan_review",
  "content_pipeline",
  "research",
  "publish",
  "analytics_sync",
  "analytics_report",
  "sales_inbound",
];

export type TaskStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export type ContentStatus =
  | "draft"
  | "pending_approval"
  | "approved"
  | "publishing"
  | "published"
  | "rejected"
  | "failed";

export type ContentFormat = "post" | "carousel" | "story" | "reel";

export type PlanItemStatus = "planned" | "producing" | "produced" | "skipped" | "cancelled";

export type LeadStatus = "new" | "sent_to_telegram" | "contacted" | "won" | "lost" | "spam";

export const CONTENT_STATUS_LABEL: Record<ContentStatus, string> = {
  draft: "Черновик",
  pending_approval: "На согласовании",
  approved: "Одобрено",
  publishing: "Публикуется",
  published: "Опубликовано",
  rejected: "Отклонено",
  failed: "Ошибка",
};

export const PLAN_STATUS_LABEL: Record<PlanItemStatus, string> = {
  planned: "Запланировано",
  producing: "В производстве",
  produced: "Подготовлено",
  skipped: "Пропущено",
  cancelled: "Отменено",
};

export const TASK_TYPE_LABEL: Record<TaskType, string> = {
  monthly_plan: "План на 30 дней",
  plan_review: "Корректировка плана",
  content_pipeline: "Производство контента",
  research: "Исследование",
  publish: "Публикация",
  analytics_sync: "Сбор статистики",
  analytics_report: "Аналитический отчёт",
  sales_inbound: "Входящее обращение",
};

export interface Settings {
  id: number;
  auto_mode: boolean;
  automation_enabled: boolean;
  halted: boolean;
  daily_limit_usd: number;
  monthly_limit_usd: number;
  posts_per_week: number;
  production_horizon_days: number;
  timezone: string;
  niche: string;
  brand: BrandSettings;
  competitors: string[];
  ig_ai_label: boolean;
  updated_at: string;
}

export interface BrandSettings {
  name: string;
  handle: string;
  tone: string;
  audience: string;
  offer: string;
  colors: { bg: string; fg: string; accent: string };
  cta: string;
}

/**
 * Цены Claude API, USD за 1M токенов.
 * Источник: platform.claude.com/docs/en/about-claude/pricing (проверено 12.12.2026).
 * longContext — тариф для запросов, где промпт длиннее порога (у Haiku 5.5: > 100 000 токенов,
 * включая чтение и запись кэша).
 */
export interface ModelPrice {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheRead: number;
  longContext?: { thresholdTokens: number; input: number; output: number; cacheWrite5m: number; cacheRead: number };
}

export const MODEL_PRICING: Record<string, ModelPrice> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite5m: 5, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite5m: 2.5, cacheRead: 0.1 },
  "claude-haiku-5-5": {
    input: 0.1,
    output: 0.5,
    cacheWrite5m: 0.125,
    cacheRead: 0.01,
    longContext: { thresholdTokens: 100_000, input: 0.5, output: 2.5, cacheWrite5m: 0.625, cacheRead: 0.05 },
  },
};

export const DEFAULT_MODEL = "claude-sonnet-5-5";
export const WEB_SEARCH_USD_PER_REQUEST = 0.01;

/** Фактическая стоимость запроса по usage из ответа Claude API. */
export function costOfUsage(
  model: string,
  u: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
    server_tool_use?: { web_search_requests?: number | null } | null;
  },
): number {
  const base = MODEL_PRICING[model];
  if (!base) throw new Error(`Нет тарифа для модели ${model}. Добавьте её в MODEL_PRICING.`);
  const cw = u.cache_creation_input_tokens ?? 0;
  const cr = u.cache_read_input_tokens ?? 0;
  const promptTokens = u.input_tokens + cw + cr;
  const p = base.longContext && promptTokens > base.longContext.thresholdTokens ? base.longContext : base;
  const searches = u.server_tool_use?.web_search_requests ?? 0;
  return (u.input_tokens * p.input + u.output_tokens * p.output + cw * p.cacheWrite5m + cr * p.cacheRead) / 1_000_000 + searches * WEB_SEARCH_USD_PER_REQUEST;
}

/** Слова-маркеры клиентских кейсов и результатов: используются проверкой фактов. */
export const CASE_MARKERS = [
  "наш клиент",
  "наши клиенты",
  "нашему клиенту",
  "нашего клиента",
  "для клиента",
  "кейс",
  "мы внедрили",
  "мы автоматизировали",
  "мы помогли",
  "мы сделали для",
  "после внедрения",
  "результат клиента",
  "отзыв клиента",
];
