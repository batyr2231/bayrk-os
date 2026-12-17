import { z } from "zod";

const optional = z.string().trim().min(1).optional();

const schema = z.object({
  // Обязательные
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20),
  ANTHROPIC_API_KEY: z.string().min(10),

  // Сервер
  PORT: z.coerce.number().default(8080),
  PUBLIC_URL: optional, // https://bayrk-os-worker.onrender.com — для вебхуков
  LOOP_INTERVAL_MS: z.coerce.number().default(5000),
  PUBLISH_LEASE_SECONDS: z.coerce.number().min(5).default(180), // аренда публикации; после сбоя сверка начнётся не позже этого срока
  WORKER_ID: z.string().default(`worker-${process.pid}-${Math.random().toString(36).slice(2, 8)}`),

  // Claude
  CLAUDE_WEB_SEARCH_TOOL: z.string().default("web_search_20260209"),
  CLAUDE_MAX_WEB_SEARCHES: z.coerce.number().default(5),
  CLAUDE_REQUEST_TIMEOUT_MS: z.coerce.number().default(300_000), // меньше срока жизни резерва бюджета (15 мин)
  // ANTHROPIC_BASE_URL читается SDK напрямую (используется в тестах)

  // Instagram Graph API (Instagram API with Facebook Login)
  IG_GRAPH_HOST: z.string().default("https://graph.facebook.com"),
  IG_API_VERSION: z.string().default("v27.0"), // актуальная версия Graph API на 12.12.2026
  IG_USER_ID: optional, // Instagram Business Account ID
  IG_ACCESS_TOKEN: optional, // долгоживущий Page access token
  IG_PAGE_ID: optional, // Facebook Page, привязанная к IG (для Direct)
  IG_APP_SECRET: optional, // проверка подписи вебхуков
  IG_WEBHOOK_VERIFY_TOKEN: optional,
  SALES_AUTO_REPLY: z.enum(["true", "false"]).default("false"),

  // Telegram
  TELEGRAM_API_BASE: z.string().default("https://api.telegram.org"),
  TELEGRAM_BOT_TOKEN: optional,
  TELEGRAM_ADMIN_CHAT_ID: optional, // ваш chat_id: уведомления, согласования, управление
  TELEGRAM_LEADS_CHAT_ID: optional, // чат/группа для лидов (по умолчанию = admin)

  // Supabase Storage
  STORAGE_BUCKET: z.string().default("content"),
});

// Пустые значения из .env (например «IG_USER_ID=») считаются незаданными
const rawEnv = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined && v.trim() !== ""));
const parsed = schema.safeParse(rawEnv);
if (!parsed.success) {
  console.error("❌ Неверная конфигурация окружения:");
  for (const issue of parsed.error.issues) console.error(`  ${issue.path.join(".")}: ${issue.message}`);
  process.exit(1);
}

export const env = parsed.data;

export const features = {
  instagram: Boolean(env.IG_USER_ID && env.IG_ACCESS_TOKEN),
  instagramMessaging: Boolean(env.IG_PAGE_ID && env.IG_ACCESS_TOKEN),
  instagramWebhooks: Boolean(env.IG_WEBHOOK_VERIFY_TOKEN && env.IG_APP_SECRET),
  telegram: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_ADMIN_CHAT_ID),
};
