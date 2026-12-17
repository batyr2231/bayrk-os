import { createClient } from "@supabase/supabase-js";
import { env } from "./config.js";

export const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

export class DbError extends Error {
  constructor(public what: string, message: string, public code?: string, public transient = false) {
    super(`Supabase: ${what}: ${message}`);
    this.name = "DbError";
  }
}

interface PgErr {
  message: string;
  code?: string;
  details?: string | null;
  hint?: string | null;
}
type Res<T> = { data: T; error: PgErr | null; status?: number };

function isTransient(err: PgErr | null, status?: number, thrown?: unknown) {
  if (thrown) return true; // сеть, DNS, таймаут
  if (!err) return false;
  if (status && (status >= 500 || status === 408 || status === 429)) return true;
  // PostgREST при недоступности сети отдаёт пустой code; 40001/40P01 — конфликт сериализации/дедлок
  if (!err.code || ["40001", "40P01", "57P01", "08006", "08001", "PGRST000", "PGRST001", "PGRST002"].includes(err.code)) {
    return /fetch failed|network|timeout|ECONN|ETIMEDOUT|socket|EAI_AGAIN|terminat|serializ|deadlock|connection/i.test(err.message) || !err.code;
  }
  return false;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Выполняет запрос к Supabase и бросает DbError при ошибке.
 * Временные сбои (сеть, 5xx, дедлок) повторяются с экспоненциальной паузой.
 * Важно: передавайте ФАБРИКУ запроса — каждый повтор создаёт новый запрос.
 * Вставки, которые нельзя дублировать, должны иметь уникальный ключ (идемпотентность).
 */
export async function q<T>(what: string, make: () => PromiseLike<Res<T>>, retries = 3): Promise<T> {
  let lastErr: DbError | null = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let res: Res<T> | null = null;
    let thrown: unknown = null;
    try {
      res = await make();
    } catch (e) {
      thrown = e;
    }
    const err = res?.error ?? null;
    if (!thrown && !err) return res!.data;
    const transient = isTransient(err, res?.status, thrown);
    lastErr = new DbError(what, thrown ? (thrown as Error).message : err!.message, err?.code, transient);
    if (!transient || attempt === retries) break;
    await sleep(300 * 2 ** attempt + Math.random() * 200);
  }
  throw lastErr!;
}

/** Некритичная запись (журнал, статусы): ошибки логируются в консоль и не прерывают работу. */
export async function qSoft<T>(what: string, make: () => PromiseLike<Res<T>>): Promise<T | null> {
  try {
    return await q(what, make, 2);
  } catch (e) {
    console.error(`[db:soft] ${(e as Error).message}`);
    return null;
  }
}
