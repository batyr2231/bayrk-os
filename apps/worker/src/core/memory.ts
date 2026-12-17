import type { AgentId } from "@bayrk/shared";
import { db, q } from "../db.js";
import { getSettings } from "./control.js";

export type KnowledgeKind = "brand" | "audience" | "trend" | "competitor" | "strategy" | "learning" | "faq" | "feedback" | "case";

/** Общая база знаний: агенты пишут сюда выводы, остальные читают их в своих промптах. */
export async function remember(entry: {
  kind: Exclude<KnowledgeKind, "case">; // кейсы добавляет только администратор
  title: string;
  content: string;
  agent: AgentId | "admin";
  taskId?: string | null;
  data?: unknown;
  ttlDays?: number;
}) {
  const expires_at = entry.ttlDays ? new Date(Date.now() + entry.ttlDays * 86_400_000).toISOString() : null;
  await q("knowledge insert", () =>
    db.from("knowledge").insert({
      kind: entry.kind,
      title: entry.title,
      content: entry.content,
      data: entry.data ?? null,
      source_agent: entry.agent,
      task_id: entry.taskId ?? null,
      expires_at,
    }),
  );
}

export async function recall(kinds: KnowledgeKind[], limitPerKind = 6) {
  const now = new Date().toISOString();
  const out: { id: string; kind: string; title: string; content: string; created_at: string }[] = [];
  for (const kind of kinds) {
    const rows = (await q(`knowledge ${kind}`, () =>
      db
        .from("knowledge")
        .select("id,kind,title,content,created_at,pinned")
        .eq("kind", kind)
        .or(`expires_at.is.null,expires_at.gt.${now}`)
        .order("pinned", { ascending: false })
        .order("created_at", { ascending: false })
        .limit(limitPerKind),
    )) as typeof out;
    out.push(...(rows ?? []));
  }
  return out;
}

export interface VerifiedCase {
  id: string;
  title: string;
  content: string;
}

/** Только подтверждённые администратором кейсы. Других кейсов в контенте быть не может. */
export async function verifiedCases(): Promise<VerifiedCase[]> {
  return ((await q("verified cases", () =>
    db.from("knowledge").select("id,title,content").eq("kind", "case").eq("verified", true).eq("source_agent", "admin").limit(50),
  )) ?? []) as VerifiedCase[];
}

export function casesBlock(cases: VerifiedCase[]) {
  if (!cases.length) {
    return `## Подтверждённые кейсы\nНЕТ. Запрещено упоминать клиентов, проекты для клиентов, отзывы и результаты внедрений.
Можно: объяснять, как работает решение; разбирать типовую ситуацию, явно помеченную «Пример:» или «Представим:», без названий компаний и без цифр результата.`;
  }
  return `## Подтверждённые кейсы (единственные, которые можно упоминать; ссылайся на id в case_refs)\n${cases
    .map((c) => `• id=${c.id} — ${c.title}\n${c.content}`)
    .join("\n\n")}`;
}

/** Текстовый блок контекста для системного промпта агента. */
export async function contextBlock(kinds: KnowledgeKind[], limitPerKind = 6): Promise<string> {
  const s = await getSettings();
  const items = await recall(kinds.filter((k) => k !== "case"), limitPerKind);
  const b = s.brand;
  const brand = [
    `Бренд: ${b.name} (${b.handle})`,
    `Ниша: ${s.niche}`,
    `Тон: ${b.tone}`,
    `Аудитория: ${b.audience}`,
    `Предложение: ${b.offer}`,
    `Призыв к действию: ${b.cta}`,
  ].join("\n");
  const kb = items.map((k) => `• [${k.kind}] ${k.title} (${k.created_at.slice(0, 10)}):\n${k.content}`).join("\n\n");
  return `## Профиль бренда\n${brand}\n\n## Общая база знаний агентов\n${kb || "(пока пусто)"}`;
}
