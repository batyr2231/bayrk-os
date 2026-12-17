import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/lib/db";
import { getSettings } from "@/lib/queries";
import { dateTime, toLocalInput } from "@/lib/format";
import { ContentStatusBadge, PageHead } from "@/components/ui";
import { ActionButton, ActionForm } from "@/components/client";
import { approveContent, deleteContent, publishNow, rejectContent, updateContent } from "../../../actions";

export default async function ContentDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const [{ data: c }, settings] = await Promise.all([db.from("content_items").select("*").eq("id", id).single(), getSettings()]);
  if (!c) notFound();
  const images: string[] = (c.media_urls ?? []).filter((u: string) => !/\.(mp4|mov)(\?|$)/i.test(u));
  const video: string | undefined = (c.media_urls ?? []).find((u: string) => /\.(mp4|mov)(\?|$)/i.test(u));
  const tags = (c.hashtags ?? []).map((h: string) => (h.startsWith("#") ? h : `#${h}`)).join(" ");
  const editable = !["published", "publishing"].includes(c.status);
  const needsVideo = c.format === "reel" && !video;

  return (
    <>
      <PageHead title={c.topic} sub={`${c.format} · ${c.pillar ?? "без рубрики"} · создано ${dateTime(c.created_at)}`}>
        <Link href="/content" className="btn secondary">← Назад</Link>
      </PageHead>

      <div className="grid g3">
        <div>
          <div className="ig">
            <div className="ig-head">
              <div className="ig-avatar">B&amp;C</div>
              {settings.brand.handle.replace(/^@/, "")}
            </div>
            <div className={`ig-media${c.format === "story" ? " story" : ""}`}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {images.map((u) => <img key={u} src={u} alt="" />)}
              {!images.length && <div className="empty" style={{ color: "#fff", width: "100%" }}>Нет изображений</div>}
            </div>
            <div className="ig-caption">
              <b>{settings.brand.handle.replace(/^@/, "")}</b> {c.caption}
              {tags && <div className="tags">{"\n"}{tags}</div>}
            </div>
          </div>
          {images.length > 1 && <p className="small muted mt">Листайте изображения горизонтально · {images.length} слайдов</p>}
        </div>

        <div className="stack span2">
          <div className="card">
            <div className="row between">
              <div className="row">
                <ContentStatusBadge status={c.status} />
                <span className="small muted">QA {c.qa_score ?? "—"}/100 · публикация {dateTime(c.scheduled_at)}</span>
              </div>
              <div className="row">
                {(c.status === "pending_approval" || c.status === "rejected") &&
                  (needsVideo ? (
                    <span className="small muted">Для Reels добавьте URL видео ниже, затем одобрите</span>
                  ) : (
                    <ActionButton action={approveContent.bind(null, c.id)}>Одобрить</ActionButton>
                  ))}
                {(c.status === "approved" || c.status === "failed") && (
                  <ActionButton action={publishNow.bind(null, c.id)} confirm="Опубликовать в Instagram сейчас?">
                    Опубликовать сейчас
                  </ActionButton>
                )}
                {c.ig_permalink && <a className="btn secondary" href={c.ig_permalink} target="_blank">Открыть в Instagram</a>}
              </div>
            </div>
            {c.error && <div className="mt small" style={{ color: "var(--danger)" }}>{c.error}</div>}
            {c.fact_check && (
              <div className="mt small">
                Проверка фактов:{" "}
                {c.fact_check.ok ? (
                  <b>пройдена — клиенты, кейсы и цифры подтверждены</b>
                ) : (
                  <>
                    <b style={{ color: "var(--danger)" }}>нарушения</b>
                    <ul className="violations">{c.fact_check.violations.map((v: string, i: number) => <li key={i}>{v}</li>)}</ul>
                  </>
                )}
              </div>
            )}
            {Array.isArray(c.publish_units) && c.publish_units.length > 0 && (
              <details className="mt">
                <summary>Ход публикации в Instagram</summary>
                <table className="table small">
                  <tbody>
                    {c.publish_units.map((u: any, i: number) => (
                      <tr key={i}>
                        <td>{u.kind}</td>
                        <td className="mono">{u.container_id ?? "—"}</td>
                        <td>{u.published_at ? (u.verified ? "опубликовано" : "опубликовано (ID не найден)") : u.publish_requested_at ? "отправлено, ждём подтверждения" : u.container_id ? "контейнер готовится" : "ожидает"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            )}
            {c.qa_notes && (
              <details className="mt">
                <summary>Замечания Manager Agent</summary>
                <div className="small pre">{c.qa_notes}</div>
              </details>
            )}
            {c.status === "pending_approval" && (
              <ActionForm action={rejectContent.bind(null, c.id)} className="row mt">
                <input name="reason" className="input" style={{ flex: 1 }} placeholder="Причина отклонения — агенты учтут её в следующих публикациях" />
                <button className="btn secondary">Отклонить</button>
              </ActionForm>
            )}
          </div>

          {editable && (
            <div className="card">
              <h2>Редактирование</h2>
              <ActionForm action={updateContent.bind(null, c.id)} className="stack" style={{ gap: 14 }}>
                <div className="field">
                  <label>Подпись</label>
                  <textarea name="caption" className="input" defaultValue={c.caption ?? ""} style={{ minHeight: 220 }} />
                </div>
                <div className="field">
                  <label>Хэштеги</label>
                  <input name="hashtags" className="input" defaultValue={tags} />
                </div>
                <div className="grid g2">
                  <div className="field">
                    <label>Дата и время публикации (Алматы)</label>
                    <input type="datetime-local" name="scheduled_at" className="input" defaultValue={toLocalInput(c.scheduled_at)} />
                  </div>
                  {c.format === "reel" && (
                    <div className="field">
                      <label>URL видео для Reels (MP4, публичный)</label>
                      <input name="video_url" className="input" defaultValue={video ?? ""} placeholder="https://…/reel.mp4" />
                    </div>
                  )}
                </div>
                <div className="row between">
                  <button className="btn">Сохранить</button>
                  <ActionButton action={deleteContent.bind(null, c.id)} className="btn ghost" confirm="Удалить публикацию?">
                    Удалить
                  </ActionButton>
                </div>
              </ActionForm>
            </div>
          )}

          {c.reel_script && (
            <div className="card">
              <h2>Сценарий Reels · {c.reel_script.duration_sec} с</h2>
              <p className="small muted" style={{ marginBottom: 12 }}>
                Звук: {c.reel_script.audio}. Публикация Reels требует снятого видео — добавьте URL выше.
              </p>
              <table className="table">
                <thead><tr><th>Время</th><th>Кадр</th><th>Озвучка</th><th>Текст на экране</th></tr></thead>
                <tbody>
                  {c.reel_script.scenes.map((s: any, i: number) => (
                    <tr key={i}><td className="mono">{s.seconds}</td><td>{s.visual}</td><td>{s.voiceover}</td><td>{s.on_screen_text}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {c.story_frames && (
            <div className="card">
              <h2>Кадры Stories</h2>
              <ol style={{ paddingLeft: 18 }}>
                {c.story_frames.map((f: any, i: number) => (
                  <li key={i} style={{ marginBottom: 8 }}>{f.text}{f.interactive && <span className="muted"> · {f.interactive}</span>}</li>
                ))}
              </ol>
            </div>
          )}

          {c.design?.rationale && (
            <div className="card">
              <h2>Решение Design Agent</h2>
              <p className="small">{c.design.rationale}</p>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
