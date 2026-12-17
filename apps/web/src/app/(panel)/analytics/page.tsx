import { db } from "@/lib/db";
import { getSystemStatus } from "@/lib/queries";
import { dateTime, num } from "@/lib/format";
import { ActionForm } from "@/components/client";
import { PageHead } from "@/components/ui";
import { createTask } from "../../actions";

function Bars({ data, label }: { data: { x: string; y: number }[]; label: string }) {
  const max = Math.max(1, ...data.map((d) => d.y));
  if (!data.length) return <div className="empty">Нет данных</div>;
  return (
    <div className="chart" aria-label={label}>
      {data.map((d) => (
        <div key={d.x} className="col" title={`${d.x}: ${num(d.y)}`}>
          <i style={{ height: `${(d.y / max) * 100}%` }} />
          <span>{d.x.slice(8)}</span>
        </div>
      ))}
    </div>
  );
}

export default async function AnalyticsPage() {
  const [{ data: days }, { data: media }, { data: learnings }, status] = await Promise.all([
    db.from("ig_account_daily").select("*").order("day", { ascending: false }).limit(30),
    db.from("ig_media_stats").select("*").order("posted_at", { ascending: false }).limit(30),
    db.from("knowledge").select("*").eq("kind", "learning").order("created_at", { ascending: false }).limit(1),
    getSystemStatus(),
  ]);
  const series = [...(days ?? [])].reverse();
  const last = days?.[0];
  const first = days?.[days.length - 1];
  const growth = last && first ? (last.followers ?? 0) - (first.followers ?? 0) : 0;
  const er = (m: any) => (m.reach ? (((m.like_count ?? 0) + (m.comments_count ?? 0) + (m.saved ?? 0) + (m.shares ?? 0)) / m.reach) * 100 : null);

  return (
    <>
      <PageHead title="Статистика Instagram" sub={status.instagram?.detail ?? "Instagram не подключён"}>
        <ActionForm action={createTask}>
          <input type="hidden" name="type" value="analytics_sync" />
          <button className="btn secondary">Обновить данные</button>
        </ActionForm>
        <ActionForm action={createTask}>
          <input type="hidden" name="type" value="analytics_report" />
          <button className="btn">Анализ и корректировка</button>
        </ActionForm>
      </PageHead>

      {!status.instagram?.ok && (
        <div className="banner light">
          <span><b>Требуется подключение Instagram Graph API.</b> Задайте IG_USER_ID и IG_ACCESS_TOKEN с разрешением instagram_manage_insights — см. README.</span>
        </div>
      )}

      <div className="grid g4">
        <div className="card dark"><div className="metric"><div className="label">Подписчики</div><div className="value">{num(last?.followers)}</div><div className="sub">{growth >= 0 ? "+" : ""}{growth} за период</div></div></div>
        <div className="card"><div className="metric"><div className="label">Просмотры вчера</div><div className="value">{num(last?.views)}</div></div></div>
        <div className="card"><div className="metric"><div className="label">Охват вчера</div><div className="value">{num(last?.reach)}</div></div></div>
        <div className="card"><div className="metric"><div className="label">Взаимодействия вчера</div><div className="value">{num(last?.interactions)}</div></div></div>
      </div>

      <div className="grid g2" style={{ marginTop: 20 }}>
        <div className="card"><h2>Просмотры по дням</h2><Bars label="views" data={series.map((d) => ({ x: d.day, y: d.views ?? 0 }))} /></div>
        <div className="card"><h2>Подписчики</h2><Bars label="followers" data={series.map((d) => ({ x: d.day, y: d.followers ?? 0 }))} /></div>
      </div>

      {learnings?.[0] && (
        <div className="card" style={{ marginTop: 20 }}>
          <h2>Выводы Analytics Agent <span className="small muted">{dateTime(learnings[0].created_at)}</span></h2>
          <div className="pre">{learnings[0].content}</div>
        </div>
      )}

      <div className="card" style={{ marginTop: 20 }}>
        <h2>Публикации</h2>
        {media?.length ? (
          <table className="table">
            <thead><tr><th>Публикация</th><th>Тип</th><th>Просмотры</th><th>Охват</th><th>❤</th><th>💬</th><th>Сохр.</th><th>Репосты</th><th>ER</th></tr></thead>
            <tbody>
              {media.map((m) => (
                <tr key={m.ig_media_id}>
                  <td style={{ maxWidth: 360 }}>
                    <a href={m.permalink} target="_blank"><b>{(m.caption ?? "").slice(0, 70) || "Без подписи"}</b></a>
                    <div className="small muted">{dateTime(m.posted_at)}</div>
                  </td>
                  <td className="small">{m.media_type}</td>
                  <td className="mono">{num(m.views)}</td>
                  <td className="mono">{num(m.reach)}</td>
                  <td className="mono">{num(m.like_count)}</td>
                  <td className="mono">{num(m.comments_count)}</td>
                  <td className="mono">{num(m.saved)}</td>
                  <td className="mono">{num(m.shares)}</td>
                  <td className="mono">{er(m)?.toFixed(1) ?? "—"}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="empty">Статистика появится после подключения Instagram и первого сбора данных</div>
        )}
      </div>
    </>
  );
}
