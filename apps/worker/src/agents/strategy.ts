/**
 * Strategy Agent: контент-план на 30 дней и еженедельная корректировка.
 *
 * - createMonthlyPlan: стратегия + пункты плана на 30 дней вперёд (≈ posts_per_week × 30/7).
 * - revisePlan: раз в неделю по выводам Analytics и отзывам администратора меняет/пропускает
 *   ещё не произведённые пункты и продлевает план так, чтобы впереди всегда было 30 дней.
 */
import { z } from "zod";
import { callStructured } from "../core/claude.js";
import { getSettings } from "../core/control.js";
import { logEvent } from "../core/events.js";
import { casesBlock, contextBlock, remember, verifiedCases } from "../core/memory.js";
import { runAgent } from "../core/runner.js";
import { db, q } from "../db.js";
import { addDays, localDate, zonedToUtc } from "./publishing.js";

export const PLAN_DAYS = 30;

const PlanItemSchema = z.object({
  day_offset: z.number().int().min(0).max(PLAN_DAYS - 1).describe("День от начала периода (0 = первый день)"),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).describe("Время публикации HH:MM по Алматы"),
  format: z.enum(["post", "carousel", "story", "reel"]),
  pillar: z.string().min(2),
  topic: z.string().min(5),
  angle: z.string().min(5).describe("Угол подачи и ключевая мысль"),
  goal: z.enum(["reach", "trust", "engagement", "leads"]),
  case_ref: z.string().optional().describe("id подтверждённого кейса, если пункт — кейс"),
});
export type PlanItemDraft = z.infer<typeof PlanItemSchema>;

export interface PlanItemRow {
  id: string;
  plan_id: string;
  planned_at: string;
  format: "post" | "carousel" | "story" | "reel";
  pillar: string;
  topic: string;
  angle: string;
  goal: "reach" | "trust" | "engagement" | "leads";
  status: string;
}

const MonthlySchema = z.object({
  strategy_summary: z.string().describe("Цели на месяц, позиционирование, акценты, KPI"),
  pillars: z.array(z.object({ name: z.string(), share_percent: z.number(), description: z.string() })).min(3).max(6),
  plan: z.array(PlanItemSchema).min(4).max(64),
});

const ReviseSchema = z.object({
  summary: z.string().describe("Что меняем в плане и почему (на основе данных)"),
  updates: z
    .array(
      z.object({
        id: z.string().describe("id существующего пункта"),
        action: z.enum(["keep", "update", "skip"]),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
        format: z.enum(["post", "carousel", "story", "reel"]).optional(),
        pillar: z.string().optional(),
        topic: z.string().optional(),
        angle: z.string().optional(),
        goal: z.enum(["reach", "trust", "engagement", "leads"]).optional(),
        reason: z.string(),
      }),
    )
    .max(80),
  additions: z.array(PlanItemSchema).max(40).describe("Новые пункты; day_offset считается от СЕГОДНЯ"),
});

function targetCount(postsPerWeek: number, days: number) {
  return Math.max(1, Math.round((postsPerWeek * days) / 7));
}

/** Пункты-«кейсы» без подтверждённого кейса переводятся в разбор типовой ситуации. */
function sanitizeCaseItems<T extends { topic: string; angle: string; case_ref?: string }>(items: T[], caseIds: Set<string>): T[] {
  return items.map((it) => {
    const mentionsCase = /кейс|клиент|отзыв|результат внедрения/i.test(`${it.topic} ${it.angle}`);
    if (mentionsCase && !(it.case_ref && caseIds.has(it.case_ref))) {
      return {
        ...it,
        case_ref: undefined,
        topic: it.topic.replace(/кейс:?/gi, "Разбор:").trim(),
        angle: `Типовая ситуация без упоминания клиентов и результатов (подтверждённого кейса нет). ${it.angle}`,
      };
    }
    return it;
  });
}

async function strategyContext() {
  const ctx = await contextBlock(["brand", "strategy", "trend", "audience", "competitor", "learning", "feedback"], 6);
  const cases = await verifiedCases();
  return { ctx: `${ctx}\n\n${casesBlock(cases)}`, caseIds: new Set(cases.map((c) => c.id)) };
}

export async function createMonthlyPlan(taskId: string | null, opts: { focus?: string } = {}) {
  return runAgent("strategy", taskId, "Контент-план на 30 дней", async () => {
    const s = await getSettings();
    const { ctx, caseIds } = await strategyContext();
    const count = targetCount(s.posts_per_week, PLAN_DAYS);
    const start = addDays(localDate(new Date(), s.timezone), 1); // план начинается с завтрашнего дня
    const end = addDays(start, PLAN_DAYS - 1);
    const recent = (await q("recent content", () =>
      db.from("content_items").select("topic,format,status,created_at").order("created_at", { ascending: false }).limit(30),
    )) as { topic: string; format: string; status: string; created_at: string }[];

    const result = await callStructured({
      agent: "strategy",
      taskId,
      system: `Ты Strategy Agent ${s.brand.name}. Строишь маркетинговую стратегию и контент-план Instagram на 30 дней.
Цель бизнеса — заявки на AI-автоматизацию и разработку. Баланс целей: охват, доверие, вовлечение, лиды.
Выводы Analytics (learning) и отзывы администратора (feedback) важнее общих трендов.
Кейсы и истории клиентов планируй ТОЛЬКО на основе подтверждённых кейсов (с case_ref). Иначе — «разбор типовой ситуации».
Часовой пояс: ${s.timezone}. Период: ${start} … ${end} (day_offset 0 = ${start}).

${ctx}`,
      prompt: `Составь план ровно на ${count} публикаций (≈${s.posts_per_week} в неделю), равномерно по 30 дням.
Форматы: carousel — основной для экспертизы, post, reel (сценарий для съёмки), story.
${opts.focus ? `Фокус: ${opts.focus}\n` : ""}Последние темы (не повторять):
${recent.map((r) => `- ${r.created_at.slice(0, 10)} [${r.format}/${r.status}] ${r.topic}`).join("\n") || "(публикаций ещё не было)"}`,
      schema: MonthlySchema,
      toolName: "submit_monthly_plan",
      toolDescription: "Сохранить стратегию и план на 30 дней",
      maxTokens: 12_000,
      validate: (v) =>
        v.plan.length < Math.max(4, count - 2) || v.plan.length > count + 2
          ? `Нужно ${count} пунктов (±2), получено ${v.plan.length}.`
          : null,
    });

    const items = sanitizeCaseItems(result.plan, caseIds);
    // Архивируем прежний активный план (в нём могут остаться непроизведённые пункты — отменяем их)
    const prev = (await q("active plan", () => db.from("content_plans").select("id").eq("status", "active"))) as { id: string }[];
    for (const p of prev) {
      await q("cancel old items", () =>
        db.from("plan_items").update({ status: "cancelled", notes: "Заменено новым планом", updated_at: new Date().toISOString() }).eq("plan_id", p.id).eq("status", "planned"),
      );
      await q("archive plan", () => db.from("content_plans").update({ status: "archived" }).eq("id", p.id));
    }
    const plan = (await q("plan insert", () =>
      db
        .from("content_plans")
        .insert({ period_start: start, period_end: end, strategy_summary: result.strategy_summary, pillars: result.pillars, task_id: taskId })
        .select("id")
        .single(),
    )) as { id: string };
    await q("plan items insert", () =>
      db.from("plan_items").insert(
        items.map((it) => ({
          plan_id: plan.id,
          planned_at: zonedToUtc(addDays(start, it.day_offset), it.time, s.timezone).toISOString(),
          format: it.format,
          pillar: it.pillar,
          topic: it.topic,
          angle: it.angle,
          goal: it.goal,
        })),
      ),
    );
    await remember({
      kind: "strategy",
      title: `Стратегия на ${start} — ${end}`,
      content: `${result.strategy_summary}\n\nРубрики:\n${result.pillars.map((p) => `- ${p.name} (${p.share_percent}%): ${p.description}`).join("\n")}`,
      agent: "strategy",
      taskId,
      ttlDays: 35,
    });
    await logEvent("strategy", `План на 30 дней: ${items.length} публикаций (${start} — ${end})`, { taskId, level: "success" });
    return { planId: plan.id, items: items.length, start, end };
  });
}

export async function getActivePlan() {
  const rows = (await q("active plan", () => db.from("content_plans").select("*").eq("status", "active").limit(1))) as any[];
  return rows?.[0] ?? null;
}

/** Еженедельная корректировка плана и продление горизонта до 30 дней. */
export async function revisePlan(taskId: string | null) {
  return runAgent("strategy", taskId, "Корректировка плана по данным недели", async () => {
    const s = await getSettings();
    const plan = await getActivePlan();
    if (!plan) throw new Error("Нет активного плана — сначала нужен план на 30 дней");
    const { ctx, caseIds } = await strategyContext();
    const today = localDate(new Date(), s.timezone);
    const horizonEnd = addDays(today, PLAN_DAYS);
    const extendDays = Math.max(0, Math.round((Date.parse(horizonEnd) - Date.parse(plan.period_end)) / 86_400_000));
    const extendCount = extendDays > 0 ? targetCount(s.posts_per_week, extendDays) : 0;

    const items = (await q("plan items", () =>
      db.from("plan_items").select("*").eq("plan_id", plan.id).order("planned_at"),
    )) as PlanItemRow[];
    const future = items.filter((i) => i.status === "planned" && new Date(i.planned_at) > new Date(Date.now() + 3600_000));
    const done = items.filter((i) => ["produced", "producing"].includes(i.status) || new Date(i.planned_at) <= new Date());

    const result = await callStructured({
      agent: "strategy",
      taskId,
      system: `Ты Strategy Agent ${s.brand.name}. Раз в неделю корректируешь действующий контент-план по фактическим данным.
Меняй только то, что обосновано выводами Analytics (learning), отзывами администратора (feedback) или новыми трендами.
Не выдумывай кейсы клиентов: только подтверждённые (case_ref). Часовой пояс ${s.timezone}. Сегодня ${today}.

${ctx}`,
      prompt: `Стратегия плана: ${plan.strategy_summary}

Уже выполнено/в работе (${done.length}):
${done.slice(-15).map((i) => `- ${i.planned_at.slice(0, 10)} [${i.format}] ${i.topic} — ${i.status}`).join("\n") || "—"}

Запланировано вперёд (можно менять, id обязателен):
${future.map((i) => `- id=${i.id} · ${localDate(new Date(i.planned_at), s.timezone)} · [${i.format}/${i.goal}] ${i.topic} — ${i.angle}`).join("\n") || "—"}

${extendCount > 0 ? `План заканчивается ${plan.period_end}. Добавь ${extendCount} новых пунктов на даты после ${plan.period_end} (day_offset от сегодня, ${today} = 0, не больше ${PLAN_DAYS - 1}).` : "Продлевать план не нужно; additions — только если нужно заменить пропущенные пункты."}
Для каждого существующего пункта верни keep/update/skip с причиной.`,
      schema: ReviseSchema,
      toolName: "submit_plan_revision",
      toolDescription: "Сохранить корректировку плана",
      maxTokens: 10_000,
    });

    const futureIds = new Set(future.map((i) => i.id));
    let updated = 0;
    let skipped = 0;
    for (const u of result.updates) {
      if (!futureIds.has(u.id) || u.action === "keep") continue;
      const patch: Record<string, unknown> = { notes: u.reason, revised_at: new Date().toISOString(), updated_at: new Date().toISOString() };
      if (u.action === "skip") {
        patch.status = "skipped";
        skipped++;
      } else {
        const cur = future.find((i) => i.id === u.id)!;
        const curDate = localDate(new Date(cur.planned_at), s.timezone);
        const curTime = new Intl.DateTimeFormat("en-GB", { timeZone: s.timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(cur.planned_at));
        if (u.date || u.time) patch.planned_at = zonedToUtc(u.date ?? curDate, u.time ?? curTime, s.timezone).toISOString();
        const [san] = sanitizeCaseItems([{ topic: u.topic ?? cur.topic, angle: u.angle ?? cur.angle }], caseIds);
        Object.assign(patch, {
          format: u.format ?? cur.format,
          pillar: u.pillar ?? cur.pillar,
          goal: u.goal ?? cur.goal,
          topic: san.topic,
          angle: san.angle,
        });
        updated++;
      }
      // Меняем только если пункт всё ещё не взят в производство
      await q("plan item revise", () => db.from("plan_items").update(patch).eq("id", u.id).eq("status", "planned"));
    }

    const additions = sanitizeCaseItems(result.additions, caseIds);
    if (additions.length) {
      await q("plan items add", () =>
        db.from("plan_items").insert(
          additions.map((it) => ({
            plan_id: plan.id,
            planned_at: zonedToUtc(addDays(today, it.day_offset), it.time, s.timezone).toISOString(),
            format: it.format,
            pillar: it.pillar,
            topic: it.topic,
            angle: it.angle,
            goal: it.goal,
            notes: "Добавлено при еженедельной корректировке",
          })),
        ),
      );
    }
    const newEnd = additions.length ? (horizonEnd > plan.period_end ? horizonEnd : plan.period_end) : plan.period_end;
    await q("plan revision", () =>
      db
        .from("content_plans")
        .update({ revision: plan.revision + 1, last_review_at: new Date().toISOString(), last_review_summary: result.summary, period_end: newEnd })
        .eq("id", plan.id),
    );
    await remember({ kind: "strategy", title: `Корректировка плана ${today}`, content: result.summary, agent: "strategy", taskId, ttlDays: 21 });
    await logEvent("strategy", `План скорректирован: изменено ${updated}, пропущено ${skipped}, добавлено ${additions.length}`, { taskId, level: "success" });
    return { updated, skipped, added: additions.length, summary: result.summary };
  });
}
