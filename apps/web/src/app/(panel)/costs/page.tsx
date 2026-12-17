import { ActionForm } from "@/components/client";
import { AGENT_IDS, MODEL_PRICING } from "@bayrk/shared";
import { db } from "@/lib/db";
import { getSettings, getSpend } from "@/lib/queries";
import { localDay, num, usd } from "@/lib/format";
import { Meter, PageHead } from "@/components/ui";
import { saveLimits } from "../../actions";

export default async function CostsPage() {
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const [settings, spend, { data: usage }] = await Promise.all([
    getSettings(),
    getSpend(),
    db.from("api_usage").select("*").gte("created_at", since).order("created_at", { ascending: false }).limit(5000),
  ]);
  const rows = usage ?? [];
  const byDay = new Map<string, number>();
  const byAgent = new Map<string, { cost: number; calls: number; inTok: number; outTok: number; searches: number }>();
  const byModel = new Map<string, number>();
  for (const u of rows) {
    const c = Number(u.cost_usd);
    const d = localDay(u.created_at);
    byDay.set(d, (byDay.get(d) ?? 0) + c);
    const a = byAgent.get(u.agent_id) ?? { cost: 0, calls: 0, inTok: 0, outTok: 0, searches: 0 };
    a.cost += c; a.calls += 1; a.inTok += u.input_tokens + u.cache_read_tokens + u.cache_write_tokens; a.outTok += u.output_tokens; a.searches += u.web_searches;
    byAgent.set(u.agent_id, a);
    byModel.set(u.model, (byModel.get(u.model) ?? 0) + c);
  }
  const days = Array.from({ length: 30 }, (_, i) => localDay(new Date(Date.now() - (29 - i) * 86_400_000)));
  const max = Math.max(0.0001, settings.daily_limit_usd, ...days.map((d) => byDay.get(d) ?? 0));
  const total30 = rows.reduce((s, u) => s + Number(u.cost_usd), 0);
  const estimatedCount = rows.filter((u) => u.estimated).length;

  return (
    <>
      <PageHead title="Расходы на AI API" sub="Перед каждым запросом к Claude атомарно резервируется его максимальная стоимость — параллельные запросы не превышают лимит" />
      <div className="grid g3">
        <div className="card"><Meter label="Сегодня" value={spend.today} reserved={spend.reserved} limit={settings.daily_limit_usd} /></div>
        <div className="card"><Meter label="Этот месяц" value={spend.month} reserved={spend.reserved} limit={settings.monthly_limit_usd} /></div>
        <div className="card">
          <h2>Лимиты</h2>
          <ActionForm action={saveLimits} className="row" style={{ alignItems: "flex-end" }}>
            <div className="field" style={{ flex: 1 }}>
              <label>В день, $</label>
              <input name="daily_limit_usd" type="number" step="0.5" min="0" className="input" defaultValue={settings.daily_limit_usd} />
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label>В месяц, $</label>
              <input name="monthly_limit_usd" type="number" step="1" min="0" className="input" defaultValue={settings.monthly_limit_usd} />
            </div>
            <button className="btn">OK</button>
          </ActionForm>
        </div>
      </div>

      <div className="card" style={{ marginTop: 20 }}>
        <h2>30 дней · {usd(total30)} <span className="small muted">пунктир — дневной лимит</span></h2>
        <div className="chart-area">
          <div className="limit-line" style={{ bottom: `${(settings.daily_limit_usd / max) * 100}%` }} />
          {days.map((d) => (
            <i key={d} title={`${d}: ${usd(byDay.get(d) ?? 0, 3)}`} style={{ height: `${((byDay.get(d) ?? 0) / max) * 100}%` }} />
          ))}
        </div>
        <div className="chart-labels">
          {days.map((d) => <span key={d}>{d.slice(8)}</span>)}
        </div>
      </div>

      <div className="grid g3" style={{ marginTop: 20 }}>
        <div className="card span2">
          <h2>По агентам (30 дней)</h2>
          <table className="table">
            <thead><tr><th>Агент</th><th>Запросов</th><th>Токены вход / выход</th><th>Веб-поиск</th><th>Стоимость</th></tr></thead>
            <tbody>
              {AGENT_IDS.map((id) => {
                const a = byAgent.get(id);
                return (
                  <tr key={id}>
                    <td style={{ textTransform: "capitalize" }}><b>{id}</b></td>
                    <td className="mono">{num(a?.calls ?? 0)}</td>
                    <td className="mono">{num(a?.inTok ?? 0)} / {num(a?.outTok ?? 0)}</td>
                    <td className="mono">{num(a?.searches ?? 0)}</td>
                    <td className="mono"><b>{usd(a?.cost ?? 0, 3)}</b></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="card">
          <h2>По моделям</h2>
          {[...byModel.entries()].map(([m, c]) => (
            <div key={m} className="row between" style={{ padding: "8px 0" }}><span className="mono">{m}</span><b>{usd(c, 3)}</b></div>
          ))}
          <hr />
          <div className="small muted">
            Тарифы, $ за 1M токенов (вход / выход):
            {Object.entries(MODEL_PRICING).map(([m, p]) => (
              <div key={m} className="mono">{m}: {p.input} / {p.output}</div>
            ))}
            Haiku 5.5 при промпте &gt; 100 000 токенов: 0.5 / 2.5.
            <br />
            Веб-поиск: $10 за 1000 запросов.
            {estimatedCount > 0 && (
              <>
                <br />
                Записей-оценок (запрос прерван без ответа): {estimatedCount}
              </>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
