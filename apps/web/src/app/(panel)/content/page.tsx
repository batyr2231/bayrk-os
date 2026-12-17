import Link from "next/link";
import { CONTENT_STATUS_LABEL, type ContentStatus } from "@bayrk/shared";
import { db } from "@/lib/db";
import { dateTime } from "@/lib/format";
import { ContentStatusBadge, PageHead, Thumb } from "@/components/ui";
import { ActionButton } from "@/components/client";
import { approveContent } from "../../actions";

const FILTERS: (ContentStatus | "all")[] = ["pending_approval", "approved", "published", "rejected", "failed", "all"];

export default async function ContentPage({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const { status = "pending_approval" } = await searchParams;
  let q = db.from("content_items").select("*").order("scheduled_at", { ascending: status !== "published" }).limit(100);
  if (status !== "all") q = q.eq("status", status);
  const { data } = await q;

  return (
    <>
      <PageHead title="Контент" sub="Предпросмотр и согласование публикаций" />
      <div className="row" style={{ marginBottom: 20 }}>
        {FILTERS.map((f) => (
          <Link key={f} href={`/content?status=${f}`} className={`btn sm ${status === f ? "" : "secondary"}`}>
            {f === "all" ? "Все" : CONTENT_STATUS_LABEL[f]}
          </Link>
        ))}
      </div>
      <div className="card">
        {data?.length ? (
          <table className="table">
            <thead>
              <tr><th /><th>Публикация</th><th>Формат</th><th>QA</th><th>Дата</th><th>Статус</th><th /></tr>
            </thead>
            <tbody>
              {data.map((c) => (
                <tr key={c.id} className="clickable">
                  <td style={{ width: 70 }}><Thumb url={c.media_urls?.[0]} /></td>
                  <td>
                    <Link href={`/content/${c.id}`}><b>{c.topic}</b></Link>
                    <div className="small muted" style={{ maxWidth: 460 }}>{c.hook}</div>
                  </td>
                  <td className="small">{c.format}{c.slides?.length > 1 ? ` · ${c.slides.length}` : ""}</td>
                  <td className="small mono">{c.qa_score ?? "—"}</td>
                  <td className="small">{dateTime(c.published_at ?? c.scheduled_at)}</td>
                  <td><ContentStatusBadge status={c.status} /></td>
                  <td style={{ textAlign: "right" }}>
                    {c.status === "pending_approval" && (
                      <ActionButton action={approveContent.bind(null, c.id)} className="btn sm">Одобрить</ActionButton>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="empty">Здесь пока пусто</div>
        )}
      </div>
    </>
  );
}
