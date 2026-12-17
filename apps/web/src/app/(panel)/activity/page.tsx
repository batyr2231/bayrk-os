import Link from "next/link";
import { AGENT_IDS } from "@bayrk/shared";
import { getEvents } from "@/lib/queries";
import { EventList, PageHead } from "@/components/ui";

export default async function ActivityPage({ searchParams }: { searchParams: Promise<{ agent?: string }> }) {
  const { agent } = await searchParams;
  const events = await getEvents(300, agent);
  return (
    <>
      <PageHead title="История действий" sub="Полный журнал работы агентов, системы и администратора" />
      <div className="row" style={{ marginBottom: 20 }}>
        <Link href="/activity" className={`btn sm ${!agent ? "" : "secondary"}`}>Все</Link>
        {[...AGENT_IDS, "system"].map((a) => (
          <Link key={a} href={`/activity?agent=${a}`} className={`btn sm ${agent === a ? "" : "secondary"}`} style={{ textTransform: "capitalize" }}>
            {a}
          </Link>
        ))}
      </div>
      <div className="card">
        <EventList events={events} />
      </div>
    </>
  );
}
