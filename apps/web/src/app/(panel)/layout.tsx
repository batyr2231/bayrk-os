import { requireAdmin } from "@/lib/auth";
import { dbConfigured } from "@/lib/db";
import { countBy, getSettings, getSystemStatus } from "@/lib/queries";
import { ago } from "@/lib/format";
import { AutoRefresh, NavLink } from "@/components/client";
import { logout, setHalted } from "../actions";
import { ActionButton } from "@/components/client";

export const dynamic = "force-dynamic";

export default async function PanelLayout({ children }: { children: React.ReactNode }) {
  await requireAdmin();
  if (!dbConfigured) {
    return (
      <main className="main">
        <div className="card">Задайте SUPABASE_URL и SUPABASE_SERVICE_ROLE_KEY в окружении панели.</div>
      </main>
    );
  }
  const [settings, pending, newLeads, status] = await Promise.all([
    getSettings(),
    countBy("content_items", "status", "pending_approval"),
    countBy("leads", "status", "new"),
    getSystemStatus(),
  ]);
  const worker = status.worker;
  const workerAlive = worker?.ok && Date.now() - new Date(worker.updated_at).getTime() < 120_000;

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="logo">
          BAYRK OS
          <small>AI Social Media Manager</small>
        </div>
        <nav className="nav">
          <NavLink href="/">Обзор</NavLink>
          <NavLink href="/agents">Агенты</NavLink>
          <NavLink href="/plan">План</NavLink>
          <NavLink href="/tasks">Задачи</NavLink>
          <NavLink href="/content" count={pending}>Контент</NavLink>
          <NavLink href="/calendar">Календарь</NavLink>
          <NavLink href="/analytics">Статистика</NavLink>
          <NavLink href="/leads" count={newLeads}>Лиды</NavLink>
          <NavLink href="/costs">Расходы</NavLink>
          <NavLink href="/knowledge">База знаний</NavLink>
          <NavLink href="/activity">История</NavLink>
          <NavLink href="/settings">Настройки</NavLink>
        </nav>
        <div className="sidebar-foot">
          <div className="row" style={{ gap: 8 }}>
            <span className={`dot ${workerAlive ? (settings.halted ? "blocked" : "working") : "error"}`} />
            {workerAlive ? (settings.halted ? "Остановлен" : "Воркер онлайн") : `Воркер офлайн · ${ago(worker?.updated_at)}`}
          </div>
          {!settings.halted ? (
            <ActionButton
              action={setHalted.bind(null, true)}
              className="btn danger sm"
              confirm="Остановить всех агентов? Текущие задачи будут прерваны, очередь очищена."
            >
              Остановить всё
            </ActionButton>
          ) : (
            <ActionButton action={setHalted.bind(null, false)} className="btn sm">
              Возобновить
            </ActionButton>
          )}
          <form action={logout}>
            <button className="btn ghost sm" style={{ padding: 0 }}>Выйти</button>
          </form>
        </div>
      </aside>
      <main className="main">
        {settings.halted && (
          <div className="banner">
            <span>
              <b>Все агенты остановлены.</b> Новые задачи не выполняются, публикации на паузе.
            </span>
            <ActionButton action={setHalted.bind(null, false)} className="btn white sm">
              Возобновить работу
            </ActionButton>
          </div>
        )}
        {children}
      </main>
      <AutoRefresh />
    </div>
  );
}
