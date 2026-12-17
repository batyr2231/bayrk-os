import Link from "next/link";
import { db } from "@/lib/db";
import { getAgents, getEvents, getSettings, getSpend, getSystemStatus } from "@/lib/queries";
import { dateTime } from "@/lib/format";
import { AgentGrid, ContentStatusBadge, EventList, Meter, PageHead, Thumb } from "@/components/ui";
import { Switch, ActionForm } from "@/components/client";
import { createTask, setAutoMode, setAutomation } from "../actions";

export default async function Overview() {
  const [settings, spend, agents, events, status, upcoming, pending, tasks, plan] = await Promise.all([
    getSettings(),
    getSpend(),
    getAgents(),
    getEvents(14),
    getSystemStatus(),
    db.from("content_items").select("id,topic,format,status,scheduled_at,media_urls").in("status", ["approved", "pending_approval"]).order("scheduled_at").limit(5),
    db.from("content_items").select("id", { count: "exact", head: true }).eq("status", "pending_approval"),
    db.from("tasks").select("id,title,status").in("status", ["queued", "running"]).order("created_at").limit(5),
    db.from("content_plans").select("id,period_start,period_end,revision,last_review_at").eq("status", "active").maybeSingle(),
  ]);
  const activePlan = plan.data;
  const integrations = ["claude", "instagram", "telegram"] as const;

  return (
    <>
      <PageHead title="Обзор" sub={`${settings.brand.name} · ${settings.brand.handle}`}>
        {activePlan ? (
          <>
            <Link href="/plan" className="btn secondary lg">
              План до {activePlan.period_end.slice(8, 10)}.{activePlan.period_end.slice(5, 7)}
            </Link>
            <ActionForm action={createTask}>
              <input type="hidden" name="type" value="content_pipeline" />
              <button className="btn lg">Произвести контент на неделю</button>
            </ActionForm>
          </>
        ) : (
          <ActionForm action={createTask}>
            <input type="hidden" name="type" value="monthly_plan" />
            <button className="btn lg">Создать план на 30 дней</button>
          </ActionForm>
        )}
      </PageHead>

      <div className="grid g4">
        <div className="card dark">
          <div className="metric">
            <div className="label">На согласовании</div>
            <div className="value">{pending.count ?? 0}</div>
            <div className="sub">
              <Link href="/content?status=pending_approval" style={{ textDecoration: "underline" }}>
                Открыть очередь
              </Link>
            </div>
          </div>
        </div>
        <div className="card">
          <Meter label="Расходы AI сегодня" value={spend.today} reserved={spend.reserved} limit={settings.daily_limit_usd} />
        </div>
        <div className="card">
          <Meter label="Расходы AI за месяц" value={spend.month} limit={settings.monthly_limit_usd} />
        </div>
        <div className="card">
          <div className="metric">
            <div className="label">Задачи в работе</div>
            <div className="value">{tasks.data?.length ?? 0}</div>
            <div className="sub">{tasks.data?.[0]?.title ?? "Очередь пуста"}</div>
          </div>
        </div>
      </div>

      <div className="grid g3 mt" style={{ marginTop: 20 }}>
        <div className="card span2">
          <h2>
            Агенты <Link href="/agents">Подробнее</Link>
          </h2>
          <AgentGrid agents={agents} />
        </div>
        <div className="card">
          <h2>Режим работы</h2>
          <div className="toggle">
            <div>
              <b>Авто-публикация</b>
              <span>{settings.auto_mode ? "Прошедшее QA публикуется без согласования" : "Ручное согласование каждой публикации"}</span>
            </div>
            <Switch on={settings.auto_mode} action={setAutoMode.bind(null, !settings.auto_mode)} label="Авто-публикация" />
          </div>
          <div className="toggle">
            <div>
              <b>Автозапуск по расписанию</b>
              <span>Понедельник: отчёт аналитики и недельный план</span>
            </div>
            <Switch on={settings.automation_enabled} action={setAutomation.bind(null, !settings.automation_enabled)} label="Автозапуск" />
          </div>
          <hr />
          <div className="stack" style={{ gap: 10 }}>
            {integrations.map((k) => (
              <div key={k} className="row between small">
                <span className="row" style={{ gap: 8 }}>
                  <span className={`dot ${status[k]?.ok ? "working" : "error"}`} style={{ animation: "none" }} />
                  <b style={{ textTransform: "capitalize" }}>{k}</b>
                </span>
                <span className="muted" style={{ textAlign: "right", maxWidth: 200 }}>
                  {status[k]?.detail ?? "нет данных от воркера"}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="grid g2" style={{ marginTop: 20 }}>
        <div className="card">
          <h2>
            Ближайшие публикации <Link href="/calendar">Календарь</Link>
          </h2>
          {upcoming.data?.length ? (
            <table className="table">
              <tbody>
                {upcoming.data.map((c) => (
                  <tr key={c.id}>
                    <td style={{ width: 70 }}>
                      <Thumb url={c.media_urls?.[0]} />
                    </td>
                    <td>
                      <Link href={`/content/${c.id}`}>
                        <b>{c.topic}</b>
                      </Link>
                      <div className="small muted">
                        {c.format} · {dateTime(c.scheduled_at)}
                      </div>
                    </td>
                    <td style={{ textAlign: "right" }}>
                      <ContentStatusBadge status={c.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="empty">{activePlan ? "Запустите производство — агенты подготовят публикации из плана" : "Создайте план на 30 дней — с него начинается работа агентов"}</div>
          )}
        </div>
        <div className="card">
          <h2>
            Активность агентов <Link href="/activity">Вся история</Link>
          </h2>
          <EventList events={events} compact />
        </div>
      </div>
    </>
  );
}
