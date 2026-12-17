import Link from "next/link";
import { db } from "@/lib/db";
import { localDay, timeOnly } from "@/lib/format";
import { PageHead } from "@/components/ui";

const DOW = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

export default async function CalendarPage({ searchParams }: { searchParams: Promise<{ m?: string }> }) {
  const { m } = await searchParams;
  const today = localDay(new Date());
  const [y, mo] = (m ?? today.slice(0, 7)).split("-").map(Number);
  const first = new Date(Date.UTC(y, mo - 1, 1));
  const startOffset = (first.getUTCDay() + 6) % 7;
  const gridStart = new Date(Date.UTC(y, mo - 1, 1 - startOffset));
  const days = Array.from({ length: 42 }, (_, i) => new Date(gridStart.getTime() + i * 86_400_000));
  const from = new Date(gridStart.getTime() - 86_400_000).toISOString();
  const to = new Date(gridStart.getTime() + 43 * 86_400_000).toISOString();

  const { data } = await db
    .from("content_items")
    .select("id,topic,format,status,scheduled_at,published_at")
    .not("status", "in", "(rejected,draft)")
    .or(`and(scheduled_at.gte.${from},scheduled_at.lt.${to}),and(published_at.gte.${from},published_at.lt.${to})`)
    .order("scheduled_at");

  const { data: planned } = await db
    .from("plan_items")
    .select("id,topic,format,status,planned_at,content_id")
    .in("status", ["planned", "producing"])
    .gte("planned_at", from)
    .lt("planned_at", to)
    .order("planned_at");

  const byDay = new Map<string, any[]>();
  for (const c of data ?? []) {
    const key = localDay(c.published_at ?? c.scheduled_at);
    byDay.set(key, [...(byDay.get(key) ?? []), c]);
  }
  for (const p of planned ?? []) {
    const key = localDay(p.planned_at);
    byDay.set(key, [...(byDay.get(key) ?? []), { ...p, scheduled_at: p.planned_at, status: "plan", plan: true }]);
  }
  const prev = new Date(Date.UTC(y, mo - 2, 1)).toISOString().slice(0, 7);
  const next = new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 7);
  const title = first.toLocaleDateString("ru-RU", { month: "long", year: "numeric", timeZone: "UTC" });

  return (
    <>
      <PageHead title="Календарь публикаций" sub={title[0].toUpperCase() + title.slice(1)}>
        <Link href={`/calendar?m=${prev}`} className="btn secondary">←</Link>
        <Link href="/calendar" className="btn secondary">Сегодня</Link>
        <Link href={`/calendar?m=${next}`} className="btn secondary">→</Link>
      </PageHead>
      <div className="row small muted" style={{ marginBottom: 14, gap: 18 }}>
        <span className="row" style={{ gap: 6 }}><i className="swatch" style={{ background: "#000" }} />Опубликовано</span>
        <span className="row" style={{ gap: 6 }}><i className="swatch" style={{ background: "rgba(0,0,0,.08)" }} />Одобрено</span>
        <span className="row" style={{ gap: 6 }}><i className="swatch" style={{ border: "1px dashed #000" }} />Ждёт согласования</span>
        <span className="row" style={{ gap: 6 }}><i className="swatch" style={{ border: "1px solid rgba(0,0,0,.2)" }} />В плане (ещё не создано)</span>
      </div>
      <div className="cal">
        {DOW.map((d) => <div key={d} className="dow">{d}</div>)}
        {days.map((d) => {
          const key = d.toISOString().slice(0, 10);
          const items = byDay.get(key) ?? [];
          return (
            <div key={key} className={`day${d.getUTCMonth() !== mo - 1 ? " other" : ""}${key === today ? " today" : ""}`}>
              <span className="n">{d.getUTCDate()}</span>
              {items.map((c) => (
                <Link key={c.id} href={c.plan ? "/plan" : `/content/${c.id}`} className={`ev ${c.status}`}>
                  {timeOnly(c.published_at ?? c.scheduled_at)} · {c.format}
                  <br />
                  {c.topic.slice(0, 48)}
                </Link>
              ))}
            </div>
          );
        })}
      </div>
    </>
  );
}
