import Link from "next/link";
import { PLAN_STATUS_LABEL, type PlanItemStatus } from "@bayrk/shared";
import { db } from "@/lib/db";
import { getSettings } from "@/lib/queries";
import { dateTime, localDay, toLocalInput } from "@/lib/format";
import { PageHead } from "@/components/ui";
import { ActionButton, ActionForm } from "@/components/client";
import { createTask, setPlanItemStatus, updatePlanItem } from "../../actions";

const FORMAT: Record<string, string> = { post: "Пост", carousel: "Карусель", story: "Stories", reel: "Reels" };
const GOAL: Record<string, string> = { reach: "Охват", trust: "Доверие", engagement: "Вовлечение", leads: "Лиды" };

function weekKey(ymd: string) {
  const d = new Date(`${ymd}T00:00:00Z`);
  const monday = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000);
  return monday.toISOString().slice(0, 10);
}

export default async function PlanPage() {
  const settings = await getSettings();
  const { data: plan } = await db.from("content_plans").select("*").eq("status", "active").maybeSingle();
  const { data: items } = plan
    ? await db.from("plan_items").select("*").eq("plan_id", plan.id).order("planned_at")
    : { data: [] as any[] };
  const weeks = new Map<string, any[]>();
  for (const it of items ?? []) {
    const k = weekKey(localDay(it.planned_at));
    weeks.set(k, [...(weeks.get(k) ?? []), it]);
  }
  const count = (st: PlanItemStatus) => (items ?? []).filter((i) => i.status === st).length;

  return (
    <>
      <PageHead
        title="Контент-план на 30 дней"
        sub={
          plan
            ? `${plan.period_start} — ${plan.period_end} · ревизия ${plan.revision}${plan.last_review_at ? ` · скорректирован ${dateTime(plan.last_review_at)}` : ""}`
            : "Плана пока нет"
        }
      >
        <ActionForm action={createTask}>
          <input type="hidden" name="type" value="monthly_plan" />
          <button className={`btn ${plan ? "secondary" : ""}`}>{plan ? "Новый план" : "Создать план на 30 дней"}</button>
        </ActionForm>
        {plan && (
          <>
            <ActionForm action={createTask}>
              <input type="hidden" name="type" value="plan_review" />
              <button className="btn secondary">Скорректировать по статистике</button>
            </ActionForm>
            <ActionForm action={createTask}>
              <input type="hidden" name="type" value="content_pipeline" />
              <button className="btn">Произвести на {settings.production_horizon_days} дн.</button>
            </ActionForm>
          </>
        )}
      </PageHead>

      {!plan ? (
        <div className="card empty">
          Strategy Agent составит план на 30 дней (≈{Math.round((settings.posts_per_week * 30) / 7)} публикаций) с учётом трендов, аналитики и ваших отзывов.
          <br />
          Каждый понедельник Analytics и Strategy корректируют план и продлевают его, чтобы впереди всегда было 30 дней.
        </div>
      ) : (
        <>
          <div className="grid g4" style={{ marginBottom: 20 }}>
            <div className="card dark"><div className="metric"><div className="label">Запланировано</div><div className="value">{count("planned")}</div></div></div>
            <div className="card"><div className="metric"><div className="label">В производстве</div><div className="value">{count("producing")}</div></div></div>
            <div className="card"><div className="metric"><div className="label">Подготовлено</div><div className="value">{count("produced")}</div></div></div>
            <div className="card"><div className="metric"><div className="label">Пропущено / отменено</div><div className="value">{count("skipped") + count("cancelled")}</div></div></div>
          </div>
          <div className="grid g3">
            <div className="card span2">
              <h2>Стратегия</h2>
              <div className="pre small">{plan.strategy_summary}</div>
              {plan.last_review_summary && (
                <>
                  <hr />
                  <div className="small muted">Последняя корректировка</div>
                  <div className="pre small">{plan.last_review_summary}</div>
                </>
              )}
            </div>
            <div className="card">
              <h2>Рубрики</h2>
              {(plan.pillars as { name: string; share_percent: number; description: string }[]).map((p) => (
                <div key={p.name} style={{ padding: "8px 0", borderTop: "1px solid var(--line)" }}>
                  <div className="row between"><b>{p.name}</b><span className="mono">{p.share_percent}%</span></div>
                  <div className="small muted">{p.description}</div>
                </div>
              ))}
            </div>
          </div>

          {[...weeks.entries()].map(([wk, list]) => (
            <div className="card" key={wk} style={{ marginTop: 20 }}>
              <h2>Неделя с {wk.slice(8)}.{wk.slice(5, 7)}</h2>
              <table className="table">
                <tbody>
                  {list.map((it) => (
                    <tr key={it.id} style={["skipped", "cancelled"].includes(it.status) ? { opacity: 0.45 } : undefined}>
                      <td style={{ width: 120 }} className="small">
                        <b>{dateTime(it.planned_at)}</b>
                        <div className="muted">{FORMAT[it.format]} · {GOAL[it.goal]}</div>
                      </td>
                      <td>
                        <b>{it.topic}</b>
                        <div className="small muted">{it.pillar} — {it.angle}</div>
                        {it.notes && <div className="small" style={{ marginTop: 4 }}>↻ {it.notes}</div>}
                        {it.status === "planned" && (
                          <details style={{ marginTop: 6 }}>
                            <summary>Изменить</summary>
                            <ActionForm action={updatePlanItem.bind(null, it.id)} className="stack" style={{ gap: 8 }}>
                              <input name="topic" className="input" defaultValue={it.topic} />
                              <input name="angle" className="input" defaultValue={it.angle} />
                              <div className="row">
                                <input type="datetime-local" name="planned_at" className="input" style={{ width: 230 }} defaultValue={toLocalInput(it.planned_at)} />
                                <select name="format" className="input" style={{ width: 140 }} defaultValue={it.format}>
                                  {Object.entries(FORMAT).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                                </select>
                                <button className="btn sm">Сохранить</button>
                              </div>
                            </ActionForm>
                          </details>
                        )}
                      </td>
                      <td style={{ width: 150 }}>
                        <span className={`badge ${it.status === "produced" ? "solid" : it.status === "producing" ? "outline" : ""}`}>
                          {PLAN_STATUS_LABEL[it.status as PlanItemStatus]}
                        </span>
                      </td>
                      <td style={{ width: 150, textAlign: "right" }}>
                        {it.content_id && <Link href={`/content/${it.content_id}`} className="btn secondary sm">Публикация</Link>}
                        {it.status === "planned" && (
                          <ActionButton action={setPlanItemStatus.bind(null, it.id, "skipped")} className="btn ghost sm">Пропустить</ActionButton>
                        )}
                        {it.status === "skipped" && (
                          <ActionButton action={setPlanItemStatus.bind(null, it.id, "planned")} className="btn ghost sm">Вернуть</ActionButton>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
        </>
      )}
    </>
  );
}
