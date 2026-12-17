import { getSettings, getSystemStatus } from "@/lib/queries";
import { dateTime } from "@/lib/format";
import { ActionForm, Switch } from "@/components/client";
import { PageHead } from "@/components/ui";
import { saveSettings, setAiLabel } from "../../actions";

const INTEGRATIONS = [
  {
    key: "claude",
    title: "Claude API",
    need: "ANTHROPIC_API_KEY на воркере",
  },
  {
    key: "instagram",
    title: "Instagram Graph API",
    need: "Meta App, Instagram Business аккаунт, привязанный к Facebook Page. Разрешения: instagram_basic, instagram_content_publish, instagram_manage_insights, instagram_manage_comments, pages_show_list, pages_read_engagement. Direct: instagram_manage_messages + pages_messaging (Advanced Access через App Review).",
  },
  {
    key: "telegram",
    title: "Telegram Bot API",
    need: "TELEGRAM_BOT_TOKEN от @BotFather и TELEGRAM_ADMIN_CHAT_ID",
  },
];

export default async function SettingsPage() {
  const [s, status] = await Promise.all([getSettings(), getSystemStatus()]);
  return (
    <>
      <PageHead title="Настройки" sub="Профиль бренда используется всеми агентами" />
      <div className="grid g3">
        <ActionForm action={saveSettings} className="card span2 stack" style={{ gap: 14 }}>
          <h2>Бренд и стратегия</h2>
          <div className="grid g2">
            <div className="field"><label>Название</label><input name="brand_name" className="input" defaultValue={s.brand.name} /></div>
            <div className="field"><label>Instagram</label><input name="brand_handle" className="input" defaultValue={s.brand.handle} /></div>
          </div>
          <div className="field"><label>Ниша</label><input name="niche" className="input" defaultValue={s.niche} /></div>
          <div className="field"><label>Тон коммуникации</label><textarea name="brand_tone" className="input" style={{ minHeight: 80 }} defaultValue={s.brand.tone} /></div>
          <div className="field"><label>Целевая аудитория</label><textarea name="brand_audience" className="input" style={{ minHeight: 80 }} defaultValue={s.brand.audience} /></div>
          <div className="field"><label>Предложение и цены</label><textarea name="brand_offer" className="input" style={{ minHeight: 80 }} defaultValue={s.brand.offer} /></div>
          <div className="field"><label>Призыв к действию</label><input name="brand_cta" className="input" defaultValue={s.brand.cta} /></div>
          <div className="grid g2">
            <div className="field"><label>Публикаций в неделю</label><input name="posts_per_week" type="number" min={1} max={14} className="input" defaultValue={s.posts_per_week} /></div>
            <div className="field"><label>Горизонт производства, дней</label><input name="production_horizon_days" type="number" min={1} max={14} className="input" defaultValue={s.production_horizon_days} /></div>
            <div className="field"><label>Конкуренты (Instagram, через запятую)</label><input name="competitors" className="input" defaultValue={s.competitors.join(", ")} placeholder="competitor1, competitor2" /></div>
          </div>
          <div><button className="btn">Сохранить</button></div>
          <hr />
          <div className="toggle">
            <div>
              <b>Метка «AI info» в Instagram</b>
              <span>Передавать is_ai_generated=true при создании публикации (Content Publishing API, 2026)</span>
            </div>
            <Switch on={s.ig_ai_label} action={setAiLabel.bind(null, !s.ig_ai_label)} label="Метка AI" />
          </div>
        </ActionForm>

        <div className="card" style={{ alignSelf: "start" }}>
          <h2>Интеграции</h2>
          {INTEGRATIONS.map((i) => {
            const st = status[i.key];
            return (
              <div key={i.key} style={{ padding: "14px 0", borderTop: "1px solid var(--line)" }}>
                <div className="row between">
                  <b>{i.title}</b>
                  <span className={`badge ${st?.ok ? "solid" : "outline"}`}>{st?.ok ? "Подключено" : "Требуется подключение"}</span>
                </div>
                <div className="small" style={{ marginTop: 6 }}>{st?.detail ?? "Воркер ещё не сообщал статус"}</div>
                {st?.data &&
                  Object.entries(st.data as Record<string, string>).map(([k, v]) => (
                    <div key={k} className="small muted">{k}: {String(v)}</div>
                  ))}
                {!st?.ok && <div className="small muted" style={{ marginTop: 6 }}>{i.need}</div>}
              </div>
            );
          })}
          <div className="small muted" style={{ paddingTop: 14, borderTop: "1px solid var(--line)" }}>
            Воркер: {status.worker?.detail ?? "нет данных"} · {dateTime(status.worker?.updated_at)}
          </div>
        </div>
      </div>
    </>
  );
}
