const TZ = "Asia/Almaty";

export const usd = (n: number | string | null | undefined, digits = 2) => `$${Number(n ?? 0).toFixed(digits)}`;

export const num = (n: number | null | undefined) => (n == null ? "—" : new Intl.NumberFormat("ru-RU").format(n));

export function dateTime(v: string | null | undefined) {
  if (!v) return "—";
  return new Date(v).toLocaleString("ru-RU", { timeZone: TZ, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function timeOnly(v: string | null | undefined) {
  if (!v) return "";
  return new Date(v).toLocaleTimeString("ru-RU", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
}

export function ago(v: string | null | undefined) {
  if (!v) return "—";
  const s = Math.round((Date.now() - new Date(v).getTime()) / 1000);
  if (s < 60) return `${s} с назад`;
  if (s < 3600) return `${Math.round(s / 60)} мин назад`;
  if (s < 86400) return `${Math.round(s / 3600)} ч назад`;
  return dateTime(v);
}

/** Дата YYYY-MM-DD в часовом поясе Алматы. */
export const localDay = (v: string | Date) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date(v));

/** datetime-local значение (Алматы, UTC+5) для input. */
export function toLocalInput(v: string | null | undefined) {
  if (!v) return "";
  const d = new Date(new Date(v).getTime() + 5 * 3600_000);
  return d.toISOString().slice(0, 16);
}
export const fromLocalInput = (v: string) => new Date(`${v}:00+05:00`).toISOString();
