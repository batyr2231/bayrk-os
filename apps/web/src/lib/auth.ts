import "server-only";
import crypto from "node:crypto";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";

const COOKIE = "bayrk_session";
const TTL_MS = 14 * 86_400_000;

function secret() {
  const s = process.env.SESSION_SECRET;
  if (!s || s.length < 32) throw new Error("SESSION_SECRET должен быть задан (минимум 32 символа)");
  return s;
}

// Подпись включает хеш пароля: смена ADMIN_PASSWORD сразу завершает все старые сессии
const pwTag = () => crypto.createHash("sha256").update(process.env.ADMIN_PASSWORD ?? "").digest("hex").slice(0, 16);
const sign = (payload: string) => crypto.createHmac("sha256", secret()).update(`${payload}.${pwTag()}`).digest("base64url");

export function checkPassword(input: string) {
  const expected = process.env.ADMIN_PASSWORD ?? "";
  if (expected.length < 12) {
    console.error("ADMIN_PASSWORD не задан или короче 12 символов — вход запрещён");
    return false;
  }
  const a = crypto.createHash("sha256").update(input).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export async function createSession() {
  const exp = String(Date.now() + TTL_MS);
  (await cookies()).set(COOKIE, `${exp}.${sign(exp)}`, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: TTL_MS / 1000,
  });
}

export async function destroySession() {
  (await cookies()).delete(COOKIE);
}

export async function isAuthed() {
  const v = (await cookies()).get(COOKIE)?.value;
  if (!v) return false;
  const [exp, sig] = v.split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const expected = sign(exp);
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

/** Для страниц и server actions. */
export async function requireAdmin() {
  if (!(await isAuthed())) redirect("/login");
}
