import { db } from "@/lib/db";
import { dateTime } from "@/lib/format";
import { PageHead } from "@/components/ui";
import { ActionButton } from "@/components/client";
import { setLeadStatus } from "../../actions";

const STATUS: Record<string, string> = {
  new: "Новый",
  sent_to_telegram: "В Telegram",
  contacted: "В работе",
  won: "Сделка",
  lost: "Отказ",
  spam: "Спам",
};

export default async function LeadsPage() {
  const [{ data: leads }, { count: inbound }] = await Promise.all([
    db.from("leads").select("*").order("created_at", { ascending: false }).limit(100),
    db.from("inbound_messages").select("id", { count: "exact", head: true }).eq("direction", "in"),
  ]);
  const active = (leads ?? []).filter((l) => !["won", "lost", "spam"].includes(l.status));
  const won = (leads ?? []).filter((l) => l.status === "won").length;

  return (
    <>
      <PageHead title="Потенциальные клиенты" sub="Sales Agent квалифицирует обращения из Direct и комментариев и передаёт лиды в Telegram" />
      <div className="grid g4" style={{ marginBottom: 20 }}>
        <div className="card dark"><div className="metric"><div className="label">Активные лиды</div><div className="value">{active.length}</div></div></div>
        <div className="card"><div className="metric"><div className="label">Всего обращений</div><div className="value">{inbound ?? 0}</div></div></div>
        <div className="card"><div className="metric"><div className="label">Лидов</div><div className="value">{leads?.length ?? 0}</div></div></div>
        <div className="card"><div className="metric"><div className="label">Сделок</div><div className="value">{won}</div></div></div>
      </div>
      <div className="card">
        {leads?.length ? (
          <table className="table">
            <thead><tr><th>Клиент</th><th>Запрос</th><th>Оценка</th><th>Статус</th><th /></tr></thead>
            <tbody>
              {leads.map((l) => (
                <tr key={l.id}>
                  <td style={{ width: 180 }}>
                    <b>{l.username ? `@${l.username}` : l.sender_id}</b>
                    <div className="small muted">{l.source === "instagram_dm" ? "Direct" : "Комментарий"} · {dateTime(l.created_at)}</div>
                  </td>
                  <td>
                    <div><b>{l.intent}</b>{l.service && <span className="muted"> · {l.service}</span>}{l.budget && <span className="muted"> · {l.budget}</span>}</div>
                    <div className="small muted" style={{ marginTop: 4 }}>«{l.message}»</div>
                    <details style={{ marginTop: 6 }}>
                      <summary>Сводка и предлагаемый ответ</summary>
                      <div className="small">{l.summary}</div>
                      <div className="small pre" style={{ marginTop: 8, padding: 10, background: "var(--bg)", borderRadius: 10 }}>{l.suggested_reply}</div>
                    </details>
                  </td>
                  <td className="mono">{l.score}/100</td>
                  <td><span className={`badge ${l.status === "won" ? "solid" : ""}`}>{STATUS[l.status] ?? l.status}</span></td>
                  <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                    {l.status !== "won" && <ActionButton action={setLeadStatus.bind(null, l.id, "won")} className="btn sm">Сделка</ActionButton>}{" "}
                    {!["lost", "won"].includes(l.status) && <ActionButton action={setLeadStatus.bind(null, l.id, "contacted")} className="btn secondary sm">В работе</ActionButton>}{" "}
                    {!["lost", "won", "spam"].includes(l.status) && <ActionButton action={setLeadStatus.bind(null, l.id, "lost")} className="btn ghost sm">Отказ</ActionButton>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="empty">
            Лидов пока нет. Для приёма обращений нужны вебхуки Instagram (messages, comments) — см. README, раздел «Sales Agent».
          </div>
        )}
      </div>
    </>
  );
}
