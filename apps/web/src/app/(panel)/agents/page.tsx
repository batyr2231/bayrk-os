import { AGENT_IDS, AGENT_META, MODEL_PRICING, type AgentId } from "@bayrk/shared";
import { db } from "@/lib/db";
import { getAgents } from "@/lib/queries";
import { ago, usd } from "@/lib/format";
import { AgentStatusBadge, EventList, PageHead } from "@/components/ui";
import { Switch, ActionForm } from "@/components/client";
import { setAgentModel, toggleAgent } from "../../actions";

const NEEDS: Record<AgentId, string> = {
  manager: "Claude API",
  research: "Claude API + веб-поиск · Instagram Business Discovery для конкурентов",
  strategy: "Claude API",
  content: "Claude API",
  design: "Claude API · рендер JPEG на сервере · Supabase Storage",
  publishing: "Instagram Graph API: instagram_content_publish",
  analytics: "Instagram Graph API: instagram_manage_insights",
  sales: "Вебхуки Instagram: instagram_manage_messages, instagram_manage_comments · Telegram",
};

export default async function AgentsPage() {
  const agents = await getAgents();
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const [{ data: usage }, { data: events }] = await Promise.all([
    db.from("api_usage").select("agent_id,cost_usd").gte("created_at", since),
    db.from("agent_events").select("*").order("created_at", { ascending: false }).limit(200),
  ]);
  const cost = new Map<string, number>();
  for (const u of usage ?? []) cost.set(u.agent_id, (cost.get(u.agent_id) ?? 0) + Number(u.cost_usd));

  return (
    <>
      <PageHead title="Агенты" sub="Восемь ролей с общим механизмом управления и общей базой знаний" />
      <div className="stack">
        {AGENT_IDS.map((id) => {
          const a = agents.find((x) => x.id === id);
          if (!a) return null;
          const status = a.enabled ? a.status : "disabled";
          return (
            <div className="card" id={id} key={id}>
              <div className="row between">
                <div>
                  <div className="row" style={{ gap: 10 }}>
                    <h2 style={{ margin: 0 }}>{a.name}</h2>
                    <AgentStatusBadge status={status} />
                  </div>
                  <div className="muted" style={{ marginTop: 4 }}>{AGENT_META[id].role}</div>
                </div>
                <div className="row">
                  <ActionForm action={setAgentModel.bind(null, id)} className="row" style={{ gap: 8 }}>
                    <select name="model" className="input" defaultValue={a.model} style={{ width: 190 }}>
                      {Object.keys(MODEL_PRICING).map((m) => (
                        <option key={m}>{m}</option>
                      ))}
                    </select>
                    <button className="btn secondary sm">Сохранить</button>
                  </ActionForm>
                  <Switch on={a.enabled} action={toggleAgent.bind(null, id, !a.enabled)} label={`Агент ${id}`} />
                </div>
              </div>
              <div className="grid g4 mt small">
                <div><div className="muted">Последний запуск</div>{ago(a.last_run_at)}</div>
                <div><div className="muted">Расходы за 30 дней</div>{usd(cost.get(id) ?? 0, 3)}</div>
                <div className="span2"><div className="muted">Требуется</div>{NEEDS[id]}</div>
              </div>
              {(a.status_detail || a.last_error) && (
                <div className="mt small">
                  <span className="muted">Сейчас: </span>
                  {a.status_detail ?? a.last_error}
                </div>
              )}
              <details className="mt">
                <summary>Последние действия</summary>
                <EventList events={(events ?? []).filter((e) => e.agent_id === id).slice(0, 10)} />
              </details>
            </div>
          );
        })}
      </div>
    </>
  );
}
