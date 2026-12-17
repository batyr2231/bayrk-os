import { TASK_TYPE_LABEL, type TaskType } from "@bayrk/shared";
import { db } from "@/lib/db";
import { dateTime } from "@/lib/format";
import { PageHead } from "@/components/ui";
import { ActionButton, ActionForm } from "@/components/client";
import { cancelTask, createTask } from "../../actions";

const STATUS: Record<string, string> = { queued: "В очереди", running: "Выполняется", done: "Готово", failed: "Ошибка", cancelled: "Отменено" };

function duration(a?: string | null, b?: string | null) {
  if (!a) return "—";
  const s = Math.round(((b ? new Date(b) : new Date()).getTime() - new Date(a).getTime()) / 1000);
  return s < 60 ? `${s} с` : `${Math.floor(s / 60)} мин ${s % 60} с`;
}

export default async function TasksPage() {
  const [{ data: active }, { data: done }, { data: usage }] = await Promise.all([
    db.from("tasks").select("*").in("status", ["queued", "running"]).order("created_at"),
    db.from("tasks").select("*").in("status", ["done", "failed", "cancelled"]).order("created_at", { ascending: false }).limit(50),
    db.from("api_usage").select("task_id,cost_usd").gte("created_at", new Date(Date.now() - 14 * 86_400_000).toISOString()),
  ]);
  const cost = new Map<string, number>();
  for (const u of usage ?? []) if (u.task_id) cost.set(u.task_id, (cost.get(u.task_id) ?? 0) + Number(u.cost_usd));

  const Row = ({ t }: { t: any }) => (
    <tr>
      <td>
        <b>{t.title}</b>
        <div className="small muted">
          {TASK_TYPE_LABEL[t.type as TaskType] ?? t.type} · {t.requested_by} · {dateTime(t.created_at)}
        </div>
        {t.error && <div className="small" style={{ color: "var(--danger)", marginTop: 4 }}>{t.error}</div>}
      </td>
      <td><span className={`badge ${t.status === "running" ? "solid" : t.status === "failed" ? "error" : ""}`}>{STATUS[t.status]}</span></td>
      <td className="small">{duration(t.started_at, t.finished_at)}</td>
      <td className="small mono">${(cost.get(t.id) ?? 0).toFixed(3)}</td>
      <td style={{ textAlign: "right" }}>
        {t.status === "queued" && (
          <ActionButton action={cancelTask.bind(null, t.id)} className="btn secondary sm">Отменить</ActionButton>
        )}
      </td>
    </tr>
  );

  return (
    <>
      <PageHead title="Задачи" sub="Manager распределяет работу между агентами через общую очередь" />
      <div className="grid g3">
        <div className="card span2">
          <h2>Текущие</h2>
          {active?.length ? (
            <table className="table"><tbody>{active.map((t) => <Row key={t.id} t={t} />)}</tbody></table>
          ) : (
            <div className="empty">Нет активных задач</div>
          )}
        </div>
        <div className="card">
          <h2>Новая задача</h2>
          <ActionForm action={createTask} className="stack" style={{ gap: 12 }}>
            <div className="field">
              <label>Тип</label>
              <select name="type" className="input">
                <option value="monthly_plan">План на 30 дней (Research → Strategy)</option>
                <option value="plan_review">Корректировка плана (Analytics → Strategy)</option>
                <option value="content_pipeline">Производство контента из плана (Content → Design → QA)</option>
                <option value="research">Исследование трендов и конкурентов</option>
                <option value="analytics_report">Аналитический отчёт</option>
                <option value="analytics_sync">Сбор статистики Instagram</option>
              </select>
            </div>
            <div className="field">
              <label>Горизонт производства, дней</label>
              <input name="days" type="number" min={1} max={30} placeholder="по настройкам (7)" className="input" />
            </div>
            <div className="field">
              <label>Фокус / бриф</label>
              <textarea name="focus" className="input" style={{ minHeight: 80 }} placeholder="Например: акцент на AI-агентах для клиник" />
            </div>
            <button className="btn">Поставить в очередь</button>
          </ActionForm>
        </div>
      </div>
      <div className="card" style={{ marginTop: 20 }}>
        <h2>Выполненные</h2>
        <table className="table">
          <thead><tr><th>Задача</th><th>Статус</th><th>Время</th><th>Стоимость</th><th /></tr></thead>
          <tbody>{(done ?? []).map((t) => <Row key={t.id} t={t} />)}</tbody>
        </table>
      </div>
    </>
  );
}
