import { AGENT_IDS, AGENT_META, CONTENT_STATUS_LABEL, type AgentId, type ContentStatus } from "@bayrk/shared";
import Link from "next/link";
import { ago, timeOnly, dateTime } from "@/lib/format";

const AGENT_STATUS_LABEL: Record<string, string> = {
  idle: "Ожидает",
  working: "Работает",
  error: "Ошибка",
  blocked: "Заблокирован",
  disabled: "Отключён",
};

export function PageHead({ title, sub, children }: { title: string; sub?: string; children?: React.ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {sub && <p>{sub}</p>}
      </div>
      {children && <div className="row">{children}</div>}
    </div>
  );
}

export function AgentGrid({ agents }: { agents: any[] }) {
  const byId = new Map(agents.map((a) => [a.id, a]));
  return (
    <div className="agents">
      {AGENT_IDS.map((id) => {
        const a = byId.get(id);
        const status = a ? (a.enabled ? a.status : "disabled") : "idle";
        return (
          <Link href={`/agents#${id}`} key={id} className={`agent ${status}`}>
            <div className="name">
              <span className={`dot ${status}`} />
              {AGENT_META[id as AgentId].name}
            </div>
            <div className="role">{AGENT_META[id as AgentId].role}</div>
            <div className="detail">
              {status === "working" || status === "error" || status === "blocked"
                ? a?.status_detail ?? AGENT_STATUS_LABEL[status]
                : `${AGENT_STATUS_LABEL[status]} · ${ago(a?.last_run_at)}`}
            </div>
          </Link>
        );
      })}
    </div>
  );
}

export function AgentStatusBadge({ status }: { status: string }) {
  return (
    <span className={`badge${status === "error" ? " error" : status === "working" ? " solid" : ""}`}>
      <span className={`dot ${status}`} style={status === "working" ? { borderColor: "#fff", background: "#fff" } : undefined} />
      {AGENT_STATUS_LABEL[status] ?? status}
    </span>
  );
}

export function EventList({ events, compact }: { events: any[]; compact?: boolean }) {
  if (!events.length) return <div className="empty">История пока пуста</div>;
  return (
    <div className="events">
      {events.map((e) => (
        <div key={e.id} className={`event ${e.level}`}>
          <span className="muted mono">{compact ? timeOnly(e.created_at) : dateTime(e.created_at)}</span>
          <span className="who">{e.agent_id}</span>
          <span className="msg">{e.message}</span>
        </div>
      ))}
    </div>
  );
}

export function ContentStatusBadge({ status }: { status: ContentStatus }) {
  const cls =
    status === "published" ? "solid" : status === "failed" ? "error" : status === "pending_approval" ? "outline" : "";
  return <span className={`badge ${cls}`}>{CONTENT_STATUS_LABEL[status] ?? status}</span>;
}

export function Meter({ label, value, limit, reserved = 0 }: { label: string; value: number; limit: number; reserved?: number }) {
  const pct = limit > 0 ? Math.min(100, (value / limit) * 100) : 0;
  const rpct = limit > 0 ? Math.min(100 - pct, (reserved / limit) * 100) : 0;
  return (
    <div className="metric">
      <div className="label">{label}</div>
      <div className="value">${value.toFixed(2)}</div>
      <div className="sub">
        из ${limit.toFixed(2)} · {pct.toFixed(0)}%{reserved > 0 ? ` · в резерве $${reserved.toFixed(2)}` : ""}
      </div>
      <div className={`bar${pct >= 100 ? " over" : ""}`}>
        <i style={{ width: `${pct}%` }} />
        {rpct > 0 && <i className="reserved" style={{ width: `${rpct}%` }} />}
      </div>
    </div>
  );
}

export function Thumb({ url }: { url?: string }) {
  // eslint-disable-next-line @next/next/no-img-element
  return url ? <img className="thumb" src={url} alt="" /> : <div className="thumb empty">нет</div>;
}
