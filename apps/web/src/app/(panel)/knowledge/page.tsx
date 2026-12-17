import { db } from "@/lib/db";
import { dateTime } from "@/lib/format";
import { PageHead } from "@/components/ui";
import { ActionButton, ActionForm } from "@/components/client";
import { addKnowledge, deleteKnowledge } from "../../actions";

const KINDS: Record<string, string> = {
  brand: "Бренд",
  audience: "Аудитория",
  trend: "Тренды",
  competitor: "Конкуренты",
  strategy: "Стратегия",
  learning: "Выводы аналитики",
  feedback: "Отзывы администратора",
  faq: "FAQ для продаж",
  case: "Подтверждённые кейсы",
};

export default async function KnowledgePage({ searchParams }: { searchParams: Promise<{ kind?: string }> }) {
  const { kind } = await searchParams;
  let q = db.from("knowledge").select("*").order("pinned", { ascending: false }).order("created_at", { ascending: false }).limit(150);
  if (kind) q = q.eq("kind", kind);
  const { data } = await q;

  return (
    <>
      <PageHead title="База знаний" sub="Общая память: агенты сохраняют сюда выводы и читают выводы друг друга" />
      <div className="grid g3">
        <div className="card span2">
          <div className="row" style={{ marginBottom: 16 }}>
            <a href="/knowledge" className={`btn sm ${!kind ? "" : "secondary"}`}>Все</a>
            {Object.entries(KINDS).map(([k, v]) => (
              <a key={k} href={`/knowledge?kind=${k}`} className={`btn sm ${kind === k ? "" : "secondary"}`}>{v}</a>
            ))}
          </div>
          {data?.length ? (
            data.map((k) => (
              <div key={k.id} style={{ padding: "16px 0", borderTop: "1px solid var(--line)" }}>
                <div className="row between">
                  <div className="row">
                    <span className="badge">{KINDS[k.kind] ?? k.kind}</span>
                    {k.pinned && <span className="badge solid">закреплено</span>}
                    {k.kind === "case" && k.verified && <span className="badge solid">подтверждён</span>}
                    <b>{k.title}</b>
                  </div>
                  <ActionButton action={deleteKnowledge.bind(null, k.id)} className="btn ghost sm" confirm="Удалить запись?">Удалить</ActionButton>
                </div>
                <div className="pre small" style={{ marginTop: 8 }}>{k.content}</div>
                <div className="small muted" style={{ marginTop: 6 }}>
                  {k.source_agent} · {dateTime(k.created_at)}{k.expires_at ? ` · актуально до ${dateTime(k.expires_at)}` : ""}
                </div>
              </div>
            ))
          ) : (
            <div className="empty">Пусто</div>
          )}
        </div>
        <div className="card" style={{ alignSelf: "start" }}>
          <h2>Добавить знание</h2>
          <ActionForm action={addKnowledge} className="stack" style={{ gap: 12 }}>
            <div className="field">
              <label>Раздел</label>
              <select name="kind" className="input" defaultValue="faq">
                {Object.entries(KINDS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </div>
            <div className="field"><label>Заголовок</label><input name="title" className="input" required /></div>
            <div className="field"><label>Содержание</label><textarea name="content" className="input" required /></div>
            <label className="row small"><input type="checkbox" name="pinned" /> Закрепить (всегда в контексте агентов)</label>
            <label className="row small" style={{ alignItems: "flex-start" }}>
              <input type="checkbox" name="confirm_real" style={{ marginTop: 3 }} />
              <span>Для раздела «Подтверждённые кейсы»: кейс реальный, цифры проверены, клиент согласен на упоминание</span>
            </label>
            <button className="btn">Сохранить</button>
          </ActionForm>
          <p className="small muted mt">
            Агенты не могут упоминать клиентов, кейсы и результаты внедрений, кроме подтверждённых здесь. Это проверяется автоматически
            перед согласованием. Добавьте FAQ с ценами и сроками — Sales Agent будет точнее отвечать клиентам.
          </p>
        </div>
      </div>
    </>
  );
}
