/**
 * Сквозные тесты BAYRK OS: настоящий Postgres + та же схема и функции, воркер как отдельный процесс,
 * имитация Claude / Instagram Graph API / Telegram с внедрением сбоев.
 *
 * Требуется локальный PostgreSQL 15+ (DATABASE_ADMIN_URL, по умолчанию postgres://postgres@127.0.0.1:5433/postgres).
 * Запуск: npm run test:e2e
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ADMIN_URL = process.env.DATABASE_ADMIN_URL ?? "postgres://postgres@127.0.0.1:5433/postgres";
const DB_NAME = "bayrk_e2e";
const DB_URL = ADMIN_URL.replace(/\/[^/]*$/, `/${DB_NAME}`);
const STORAGE_DIR = "/tmp/bayrk-e2e-storage";
const LOG_DIR = "/tmp/bayrk-e2e-logs";
const APIS = "http://127.0.0.1:54322";
const SB = "http://127.0.0.1:54321";
const WORKER_PORT = 8099;
const IG_APP_SECRET = "e2e-app-secret";

fs.rmSync(STORAGE_DIR, { recursive: true, force: true });
fs.rmSync(LOG_DIR, { recursive: true, force: true });
fs.mkdirSync(LOG_DIR, { recursive: true });
for (const port of [54321, 54322, 8099]) {
  const busy = await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false);
  if (busy) {
    console.error(`Порт ${port} занят — остановите прежние процессы теста`);
    process.exit(2);
  }
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "  ✓" : "  ✗"} ${name}${detail ? ` — ${detail}` : ""}`);
}
const section = (t) => console.log(`\n▶ ${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─────────────────────────── База ───────────────────────────
function psql(url, file) {
  const r = spawnSync("psql", [url, "-v", "ON_ERROR_STOP=1", "-q", "-f", file], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`psql ${file}: ${r.stderr}`);
}
function psqlCmd(url, cmd) {
  const r = spawnSync("psql", [url, "-v", "ON_ERROR_STOP=1", "-q", "-c", cmd], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`psql: ${r.stderr}`);
}
psqlCmd(ADMIN_URL, `drop database if exists ${DB_NAME} with (force)`);
psqlCmd(ADMIN_URL, `create database ${DB_NAME}`);
psql(DB_URL, path.join(ROOT, "tests/e2e/supabase-stub.sql"));
psql(DB_URL, path.join(ROOT, "supabase/migrations/0001_init.sql"));
psql(DB_URL, path.join(ROOT, "supabase/seed.sql"));
// повторное применение — схема и seed идемпотентны
psql(DB_URL, path.join(ROOT, "supabase/migrations/0001_init.sql"));
psql(DB_URL, path.join(ROOT, "supabase/seed.sql"));

const pool = new pg.Pool({ connectionString: DB_URL, options: "-c TimeZone=UTC" });
const sql = async (q, p = []) => (await pool.query(q, p)).rows;
const one = async (q, p = []) => (await sql(q, p))[0];

// ─────────────────────────── Процессы ───────────────────────────
const procs = new Set();
function startProc(name, cmd, args, env, cwd = ROOT) {
  const out = fs.openSync(path.join(LOG_DIR, `${name}.log`), "a");
  // detached: отдельная группа процессов, чтобы SIGKILL гарантированно убивал и дочерние процессы
  const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", out, out], detached: true });
  procs.add(p);
  p.on("exit", () => procs.delete(p));
  return p;
}
const killTree = (p) => {
  try {
    process.kill(-p.pid, "SIGKILL");
  } catch {}
};
function killAll() {
  for (const p of procs) killTree(p);
}
process.on("exit", killAll);

async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(200);
  }
  throw new Error(`Не дождались: ${label} (последнее значение: ${JSON.stringify(last)?.slice(0, 200)})`);
}

const api = async (p, body, method = body ? "POST" : "GET") =>
  (await fetch(`${APIS}${p}`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined })).json();
const control = (o) => api("/__control", o);
const state = () => api("/__state");
const sbFault = (f) => fetch(`${SB}/__faults`, { method: "POST", body: JSON.stringify(f) });

startProc("mock-supabase", "node", ["tests/e2e/mock-supabase.mjs"], { DATABASE_URL: DB_URL, MOCK_STORAGE_DIR: STORAGE_DIR });
startProc("mock-apis", "node", ["tests/e2e/mock-apis.mjs"], { IG_USER_ID: "17841400000000000" });
await waitFor(async () => (await fetch(`${SB}/__stats`)).ok && (await fetch(`${APIS}/__state`)).ok, 10_000, "моки");

const WORKER_ENV = {
  SUPABASE_URL: SB,
  SUPABASE_SERVICE_ROLE_KEY: "e2e-service-role-key-0123456789",
  ANTHROPIC_API_KEY: "sk-ant-e2e-test",
  ANTHROPIC_BASE_URL: APIS,
  IG_GRAPH_HOST: `${APIS}/graph`,
  IG_API_VERSION: "v27.0",
  IG_USER_ID: "17841400000000000",
  IG_ACCESS_TOKEN: "e2e-token",
  IG_PAGE_ID: "100000000000001",
  IG_APP_SECRET,
  IG_WEBHOOK_VERIFY_TOKEN: "e2e-verify",
  TELEGRAM_API_BASE: `${APIS}/tg`,
  TELEGRAM_BOT_TOKEN: "123456:e2e",
  TELEGRAM_ADMIN_CHAT_ID: "42",
  LOOP_INTERVAL_MS: "400",
  PUBLISH_LEASE_SECONDS: "6",
  PORT: String(WORKER_PORT),
};
let worker = null;
async function startWorker(tag) {
  worker = startProc(`worker-${tag}`, process.execPath, ["--import", "tsx", "src/index.ts"], WORKER_ENV, path.join(ROOT, "apps/worker"));
  await waitFor(async () => (await fetch(`http://127.0.0.1:${WORKER_PORT}/health`)).ok, 30_000, "воркер");
}
async function killWorker() {
  const p = worker;
  killTree(p);
  await waitFor(() => p.exitCode !== null || p.signalCode !== null, 5000, "остановка воркера");
  await sleep(300);
}
const task = async (type, input = {}, title = type) =>
  (await one(`insert into tasks (type, title, input, requested_by) values ($1,$2,$3,'e2e') returning id`, [type, title, input])).id;
const taskDone = (id, ms = 60_000) =>
  waitFor(async () => {
    const t = await one(`select status, error from tasks where id=$1`, [id]);
    return ["done", "failed", "cancelled"].includes(t.status) ? t : null;
  }, ms, `задача ${id}`);
const sumUsage = async () => Number((await one(`select coalesce(sum(cost_usd),0) s from api_usage`)).s);

// Конфигурация моделей как в рабочей установке (шаг 4): Manager — Sonnet, Design — Haiku
await sql(`update agents set model='claude-sonnet-5-5' where id='manager'`);
await sql(`update agents set model='claude-haiku-5-5' where id='design'`);

try {
  await startWorker("1");

  // ═══════════════ 1. План на 30 дней ═══════════════
  section("1. Research → Strategy: план на 30 дней (LangGraph)");
  const t1 = await task("monthly_plan");
  const r1 = await taskDone(t1);
  check("задача monthly_plan выполнена", r1.status === "done", r1.error ?? "");
  const plan = await one(`select * from content_plans where status='active'`);
  const items = await sql(`select * from plan_items where plan_id=$1 order by planned_at`, [plan?.id]);
  check("создан активный план на 30 дней", plan && (Date.parse(plan.period_end) - Date.parse(plan.period_start)) / 86400000 === 29, `${plan?.period_start} — ${plan?.period_end}`);
  check("количество пунктов = 4/нед × 30/7 = 17", items.length === 17, `${items.length}`);
  check("Research записал тренды в общую память", Number((await one(`select count(*) c from knowledge where kind='trend' and source_agent='research'`)).c) >= 3);
  check("у каждого тренда есть источник-ссылка", Number((await one(`select count(*) c from knowledge where kind='trend' and content !~ 'Источник: https?://'`)).c) === 0);
  check("инсайты аудитории и выводы о конкурентах с источниками", Number((await one(`select count(*) c from knowledge where kind in ('audience','competitor') and content ~ 'Источник: https?://'`)).c) === 2);
  check("выдуманная ссылка (нет в результатах поиска) отклонена и исправлена", !(await one(`select string_agg(content, ' ') t from knowledge where source_agent='research'`)).t.includes("forbes.kz"));
  const caseItem = items.find((i) => /автоматизация записи/.test(i.topic));
  check("пункт «Кейс» без подтверждённого кейса переписан в разбор", caseItem && !/кейс/i.test(caseItem.topic) && /Типовая ситуация/.test(caseItem.angle), caseItem?.topic);
  const s1 = await state();
  check("Research: 1 ответ с выдуманной ссылкой отклонён + 1 исправленный; Strategy — план", s1.anthropicByTool.submit_research === 2 && s1.anthropicByTool.submit_monthly_plan === 1, `research: ${s1.anthropicByTool.submit_research}`);
  check("Sonnet 5.5: принудительный tool_choice не отправляется (API отклоняет его 400)", s1.forcedRejected === 0, `отклонено: ${s1.forcedRejected}`);
  check("неподдерживаемый user_location → автоматический повтор без него", s1.userLocationRejected === 1);
  check("ответы с блоками рассуждений (thinking) обрабатываются", s1.thinkingBlocksReturned >= 2);
  check("расходы на веб-поиск учтены ($0.01 за поиск)", Number((await one(`select coalesce(sum(web_searches),0) n from api_usage where agent_id='research'`)).n) === 2);
  const u1 = await sql(`select agent_id, count(*) n, sum(cost_usd) c from api_usage group by agent_id`);
  check("расходы учтены по агентам", u1.length >= 2 && u1.every((r) => Number(r.c) > 0), u1.map((r) => `${r.agent_id}:$${Number(r.c).toFixed(4)}`).join(" "));
  check("незакрытых резервов бюджета нет", Number((await one(`select count(*) c from budget_reservations`)).c) === 0);

  // ═══════════════ 2. Производство ═══════════════
  section("2. Content → Design → QA (Manager) → согласование; проверка фактов");
  await control({ violateTopics: ["Разбор"], alwaysViolateTopics: ["Тема 3"], reviseTopics: ["Тема 1"] });
  const horizonItems = items.filter((i) => Date.parse(i.planned_at) <= Date.now() + 7 * 86400000 && Date.parse(i.planned_at) > Date.now() + 3600000);
  const t2 = await task("content_pipeline", { days: 7 });
  const r2 = await taskDone(t2, 120_000);
  check("задача content_pipeline выполнена", r2.status === "done", r2.error ?? "");
  const contents = await sql(`select c.*, p.topic as plan_topic from content_items c join plan_items p on p.id=c.plan_item_id`);
  const cancelledNoContent = await sql(`select * from plan_items where id = any($1) and status='cancelled'`, [horizonItems.map((i) => i.id)]);
  check("каждый пункт горизонта обработан ровно один раз", contents.length + cancelledNoContent.length === horizonItems.length && new Set(contents.map((c) => c.plan_item_id)).size === contents.length, `${contents.length} + ${cancelledNoContent.length} отклонено / ${horizonItems.length}`);
  const pending = contents.filter((c) => c.status === "pending_approval");
  const rejected = contents.filter((c) => c.status === "rejected");
  check("ручное согласование по умолчанию: статус pending_approval", pending.length === horizonItems.length - 1, `${pending.length}`);
  check("все отправленные на согласование прошли проверку фактов", pending.every((c) => c.fact_check?.ok === true));
  const razbor = contents.find((c) => /Разбор/.test(c.topic));
  check("выдуманный кейс в черновике исправлен до согласования", razbor && razbor.status === "pending_approval" && !/наш клиент|40%/i.test(`${razbor.caption} ${razbor.hook}`), razbor?.hook);
  const t3p = await one(`select status, notes from plan_items where topic like 'Тема 3%'`);
  const t3c = contents.find((c) => c.topic.startsWith("Тема 3"));
  check("текст с неустранимыми выдуманными фактами НЕ ушёл на согласование", (!t3c || t3c.status === "rejected") && t3p?.status === "cancelled" && /проверка фактов/i.test(t3p.notes ?? ""), t3p?.notes?.slice(0, 90));
  const s2 = await state();
  check("Manager вернул «Тема 1» на доработку (цикл QA)", s2.anthropicByTool.submit_review >= pending.length + 1, `review calls: ${s2.anthropicByTool.submit_review}`);
  const files = fs.existsSync(path.join(STORAGE_DIR, "content")) ? fs.readdirSync(path.join(STORAGE_DIR, "content")) : [];
  check("Design загрузил JPEG в Storage", pending.every((c) => c.media_urls.length > 0) && files.length >= pending.length);
  const jpg = fs.readFileSync(path.join(STORAGE_DIR, "content", files[0], fs.readdirSync(path.join(STORAGE_DIR, "content", files[0]))[0]));
  check("файл — валидный JPEG", jpg[0] === 0xff && jpg[1] === 0xd8, `${jpg.length} байт`);
  check("пункты плана: produced/cancelled, ничего не «зависло» в producing", Number((await one(`select count(*) c from plan_items where status='producing'`)).c) === 0);
  check("в Telegram отправлены карточки на согласование", s2.tgSent.filter((m) => m.method === "sendPhoto").length === pending.length);
  check("ответ текстом вместо инструмента → повторный запрос с инструкцией", s2.textFirstServed >= 1 && s2.forcedRejected === 0, `текстовых ответов: ${s2.textFirstServed}`);

  // ═══════════════ 3. Публикация ═══════════════
  section("3. Publishing: одобрение в панели и в Telegram, публикация через Graph API v27.0");
  await control({ alwaysViolateTopics: [], reviseTopics: [] });
  const t1c = contents.find((c) => c.topic.startsWith("Тема 1"));
  await sql(`update content_items set status='approved', approved_by='e2e', scheduled_at=now() where id=$1`, [t1c.id]);
  const pub1 = await waitFor(async () => {
    const c = await one(`select status, ig_media_id, publish_units, error from content_items where id=$1`, [t1c.id]);
    return ["published", "failed"].includes(c.status) ? c : null;
  }, 30_000, "публикация 1");
  let s3 = await state();
  check("карусель опубликована", pub1.status === "published" && pub1.ig_media_id, pub1.error ?? pub1.ig_media_id);
  check("ровно один пост в Instagram, один вызов media_publish", s3.media.length === 1 && s3.publishCalls.length === 1);
  check("карусель: 4 дочерних контейнера + 1 родительский", s3.createCalls === 5, `${s3.createCalls}`);

  await api("/__tg/update", { callback_query: { id: "cb1", data: `approve:${razbor.id}`, from: { id: 42, username: "admin" }, message: { message_id: 1, chat: { id: 42 } } } });
  const ap2 = await waitFor(async () => {
    const c = await one(`select status, scheduled_at from content_items where id=$1`, [razbor.id]);
    return c.status === "approved" ? c : null;
  }, 15_000, "одобрение через Telegram");
  check("одобрение кнопкой в Telegram ставит публикацию на время из плана", Date.parse(ap2.scheduled_at) > Date.now() + 3600_000, new Date(ap2.scheduled_at).toISOString());
  await sleep(1500);
  check("до запланированного времени не публикуется", (await one(`select status from content_items where id=$1`, [razbor.id])).status === "approved");
  await sql(`update content_items set scheduled_at=now() where id=$1`, [razbor.id]); // «Опубликовать сейчас»
  const pub2 = await waitFor(async () => {
    const c = await one(`select status from content_items where id=$1`, [razbor.id]);
    return c.status === "published" ? c : null;
  }, 30_000, "публикация через Telegram");
  check("«Опубликовать сейчас» → публикация", pub2.status === "published");
  await api("/__tg/update", { callback_query: { id: "cb2", data: `approve:${razbor.id}`, from: { id: 42 }, message: { message_id: 2, chat: { id: 42 } } } });
  await sleep(2500);
  s3 = await state();
  check("повторное нажатие «Одобрить» не создаёт второй пост", s3.media.length === 2 && s3.publishCalls.length === 2);

  const img = pending[0].media_urls[0];
  const mkItem = async (caption, extra = {}) =>
    (await one(
      `insert into content_items (topic, format, status, caption, media_urls, scheduled_at, approved_by) values ($1,'post','approved',$2,$3,now(),'e2e') returning id`,
      [caption, caption, [img]],
    )).id;

  // ═══════════════ 4. Сбой воркера во время media_publish ═══════════════
  section("4. Сбой воркера после отправки media_publish → сверка без повторной публикации");
  await control({ publishMode: "hang" });
  const before4 = await state();
  const crashId = await mkItem("Crash test");
  await waitFor(async () => (await state()).publishCalls.length > before4.publishCalls.length, 20_000, "media_publish отправлен");
  const mid4 = await one(`select publish_units from content_items where id=$1`, [crashId]);
  check("перед публикацией в базу записан publish_requested_at", mid4.publish_units?.[0]?.publish_requested_at);
  await killWorker();
  await control({ publishMode: "ok" });
  await startWorker("2");
  const after4 = await waitFor(async () => {
    const c = await one(`select status, ig_media_id, error from content_items where id=$1`, [crashId]);
    return c.status === "published" ? c : null;
  }, 40_000, "сверка после перезапуска");
  const s4 = await state();
  const crashMedia = s4.media.filter((m) => m.caption?.startsWith("Crash test"));
  check("после перезапуска публикация засчитана", after4.status === "published");
  check("в Instagram ровно ОДИН пост (дубля нет)", crashMedia.length === 1, `${crashMedia.length}`);
  check("media_publish не вызывался повторно", s4.publishCalls.length === before4.publishCalls.length + 1);
  check("ID медиа найден и сохранён", after4.ig_media_id === crashMedia[0]?.id, `${after4.ig_media_id}`);

  // ═══════════════ 5. 500 от Instagram после фактической публикации ═══════════════
  section("5. Instagram вернул 500, но пост опубликован → без повтора");
  await control({ publishMode: "error500AfterPublish" });
  const b5 = await state();
  const e5 = await mkItem("Error500 test");
  const r5 = await waitFor(async () => {
    const c = await one(`select status, error from content_items where id=$1`, [e5]);
    return ["published", "failed", "pending_approval"].includes(c.status) || (c.status === "approved" && c.error) ? c : null;
  }, 30_000, "error500");
  const s5 = await state();
  check("статус published (сверка по статусу контейнера)", r5.status === "published", r5.error ?? "");
  check("один пост, один вызов публикации", s5.media.length === b5.media.length + 1 && s5.publishCalls.length === b5.publishCalls.length + 1);
  await control({ publishMode: "ok" });

  // ═══════════════ 6. Сбой во время подготовки контейнера ═══════════════
  section("6. Сбой воркера до media_publish → тот же контейнер, одна публикация");
  await control({ containerReadyPolls: 100000 });
  const b6 = await state();
  const slowId = await mkItem("Slow container");
  await waitFor(async () => (await one(`select publish_units from content_items where id=$1`, [slowId])).publish_units?.[0]?.container_id, 20_000, "контейнер создан");
  await killWorker();
  await api("/__finishContainers", {});
  await control({ containerReadyPolls: 1 });
  await startWorker("3");
  await waitFor(async () => (await one(`select status from content_items where id=$1`, [slowId])).status === "published", 40_000, "публикация после перезапуска");
  const s6 = await state();
  check("новый контейнер не создавался (переиспользован)", s6.createCalls === b6.createCalls + 1, `${s6.createCalls - b6.createCalls}`);
  check("ровно одна публикация", s6.publishCalls.length === b6.publishCalls.length + 1 && s6.media.filter((m) => m.caption === "Slow container").length === 1);

  // ═══════════════ 7. Аварийная остановка во время публикации ═══════════════
  section("7. Аварийная остановка во время публикации");
  await control({ containerReadyPolls: 100000 });
  const b7 = await state();
  const haltPub = await mkItem("Halt publish");
  await waitFor(async () => (await one(`select publish_units from content_items where id=$1`, [haltPub])).publish_units?.[0]?.container_id, 20_000, "контейнер создан");
  const tHalt = Date.now();
  await sql(`update settings set halted=true where id=1`);
  const h7 = await waitFor(async () => {
    const c = await one(`select status, error from content_items where id=$1`, [haltPub]);
    return c.status === "pending_approval" ? c : null;
  }, 10_000, "возврат на согласование");
  check("публикация прервана и возвращена на повторное согласование", /остановк/i.test(h7.error ?? ""), `${Date.now() - tHalt} мс`);
  await api("/__finishContainers", {});
  await control({ containerReadyPolls: 1 });
  await sql(`update settings set halted=false where id=1`);
  await sleep(4000);
  const s7 = await state();
  check("после возобновления НЕ опубликовано автоматически", (await one(`select status from content_items where id=$1`, [haltPub])).status === "pending_approval" && s7.publishCalls.length === b7.publishCalls.length);

  // ═══════════════ 8. Аварийная остановка во время запроса к Claude + входящие ═══════════════
  section("8. Аварийная остановка: прерывание Claude, очистка очереди, входящие сохраняются");
  await control({ anthropicDelayMs: 6000 });
  const tR = await task("research", {}, "Исследование для остановки");
  await waitFor(async () => (await state()).anthropicInFlight >= 1, 15_000, "запрос к Claude начат");
  const queuedPlan = await task("monthly_plan", {}, "Должна быть отменена");
  const callsAtHalt = (await state()).anthropicCalls;
  const t8 = Date.now();
  await sql(`update settings set halted=true where id=1`);
  const r8 = await taskDone(tR, 8000);
  const haltMs = Date.now() - t8;
  check("текущая задача прервана ≤ 3 с", r8.status === "cancelled" && haltMs <= 3000, `${r8.status}, ${haltMs} мс`);
  check("задача в очереди отменена", (await one(`select status from tasks where id=$1`, [queuedPlan])).status === "cancelled");
  check("прерванный запрос учтён оценкой (estimated)", Number((await one(`select count(*) c from api_usage where estimated`)).c) >= 1);
  check("агент Research заблокирован", (await one(`select status from agents where id='research'`)).status === "blocked");
  // входящее сообщение во время остановки
  const payload = JSON.stringify({ object: "instagram", entry: [{ id: "1", time: Date.now(), messaging: [{ sender: { id: "5551" }, recipient: { id: "17841400000000000" }, timestamp: Date.now(), message: { mid: "mid.e2e.1", text: "Здравствуйте, сколько стоит бот для записи в клинику?" } }] }] });
  const sig = "sha256=" + crypto.createHmac("sha256", IG_APP_SECRET).update(payload).digest("hex");
  const wh = await fetch(`http://127.0.0.1:${WORKER_PORT}/webhooks/instagram`, { method: "POST", headers: { "x-hub-signature-256": sig, "content-type": "application/json" }, body: payload });
  check("вебхук принят во время остановки", wh.status === 200);
  const badSig = await fetch(`http://127.0.0.1:${WORKER_PORT}/webhooks/instagram`, { method: "POST", headers: { "x-hub-signature-256": "sha256=00", "content-type": "application/json" }, body: payload });
  check("вебхук с неверной подписью отклонён", badSig.status === 401);
  await sleep(2500);
  const s8 = await state();
  check("во время остановки нет новых запросов к Claude", s8.anthropicCalls === callsAtHalt, `${s8.anthropicCalls - callsAtHalt}`);
  check("обращение ждёт в очереди", (await one(`select status from tasks where type='sales_inbound' order by created_at desc limit 1`)).status === "queued");
  await control({ anthropicDelayMs: 0 });
  await sql(`update settings set halted=false where id=1`);
  const lead = await waitFor(() => one(`select * from leads where sender_id='5551'`), 20_000, "лид после возобновления");
  check("после возобновления создан лид и отправлен в Telegram", lead && lead.status === "sent_to_telegram", lead?.status);
  await fetch(`http://127.0.0.1:${WORKER_PORT}/webhooks/instagram`, { method: "POST", headers: { "x-hub-signature-256": sig, "content-type": "application/json" }, body: payload });
  await sleep(2000);
  check("повтор вебхука не создаёт дубль лида", Number((await one(`select count(*) c from leads where sender_id='5551'`)).c) === 1);

  // ═══════════════ 9. Бюджет при параллельных запросах ═══════════════
  section("9. Лимит бюджета при параллельных запросах (атомарное резервирование)");
  const spentBefore = await sumUsage();
  const limit = Number((spentBefore + 0.4).toFixed(2));
  await sql(`update settings set daily_limit_usd=$1, monthly_limit_usd=100, automation_enabled=true where id=1`, [limit]);
  await control({ anthropicDelayMs: 1500 });
  const bt = [await task("research", {}, "budget 1"), await task("research", {}, "budget 2"), await task("research", {}, "budget 3")];
  let maxSeen = 0;
  const watcher = (async () => {
    for (let i = 0; i < 60; i++) {
      const r = await one(`select * from spend_summary('Asia/Almaty')`);
      maxSeen = Math.max(maxSeen, Number(r.today_usd) + Number(r.reserved_usd));
      await sleep(100);
    }
  })();
  const br = await Promise.all(bt.map((id) => taskDone(id, 30_000)));
  await watcher;
  const budgetFails = br.filter((r) => /лимит/i.test(r.error ?? ""));
  check("инвариант: расход + резервы ни разу не превысили лимит", maxSeen <= limit + 1e-9, `max ${maxSeen.toFixed(4)} ≤ ${limit}`);
  check("параллельный запрос сверх лимита отклонён", budgetFails.length >= 1, br.map((r) => r.status).join(","));
  check("итоговый расход за день ≤ лимита", (await sumUsage()) <= limit + 1e-9, `$${(await sumUsage()).toFixed(4)}`);
  check("при превышении автозапуск выключен", (await one(`select automation_enabled from settings`)).automation_enabled === false);
  check("уведомление о лимите отправлено в Telegram", (await state()).tgSent.some((m) => /лимит/i.test(m.body.text ?? "")));
  await control({ anthropicDelayMs: 0 });
  await sql(`update settings set daily_limit_usd=50, monthly_limit_usd=100 where id=1`);
  await sql(`update agents set status='idle' where status in ('blocked','error')`);

  // ═══════════════ 10. Ошибки записи в Supabase ═══════════════
  section("10. Ошибки записи в Supabase");
  const statsBefore = await (await fetch(`${SB}/__stats`)).json();
  await sbFault({ table: "tasks", method: "PATCH", count: 2, status: 503 });
  const t10 = await task("research", {}, "write retry");
  const r10 = await taskDone(t10, 30_000);
  const statsAfter = await (await fetch(`${SB}/__stats`)).json();
  check("временные сбои (503) повторены, задача завершена", r10.status === "done" && statsAfter.faultsServed - statsBefore.faultsServed === 2, `${r10.status}`);
  await sbFault({ table: "knowledge", method: "POST", count: 20, status: 503 });
  const t11 = await task("research", {}, "persistent failure");
  const r11 = await taskDone(t11, 40_000);
  check("постоянная ошибка записи → задача failed с понятной причиной", r11.status === "failed" && /Supabase: knowledge insert/.test(r11.error ?? ""), r11.error);
  await fetch(`${SB}/__faults`, { method: "DELETE" });
  check("воркер продолжает работать после ошибок записи", (await fetch(`http://127.0.0.1:${WORKER_PORT}/health`)).ok);
  await sbFault({ table: "storage", count: 2, status: 503 });
  await sql(`update plan_items set status='planned', planned_at=now()+interval '2 days' where id=(select id from plan_items where status='planned' order by planned_at limit 1)`);
  const t12 = await task("content_pipeline", { days: 3, limit: 1 }, "storage retry");
  const r12 = await taskDone(t12, 60_000);
  check("сбой загрузки в Storage повторён, контент создан", r12.status === "done", r12.error ?? "");
  await sql(`update agents set status='idle' where status in ('blocked','error')`);

  // ═══════════════ 11. Еженедельная корректировка ═══════════════
  section("11. Analytics → Strategy: еженедельная корректировка плана");
  const tRev = await task("plan_review");
  const rRev = await taskDone(tRev, 60_000);
  check("plan_review выполнена", rRev.status === "done", rRev.error ?? "");
  const planAfter = await one(`select * from content_plans where status='active'`);
  check("ревизия плана увеличена, есть итог", planAfter.revision === 1 && planAfter.last_review_summary);
  check("один пункт изменён, один пропущен", Number((await one(`select count(*) c from plan_items where topic like 'Обновлено:%'`)).c) === 1 && Number((await one(`select count(*) c from plan_items where status='skipped'`)).c) === 1);
  check("выводы аналитики сохранены в общую память (learning)", Number((await one(`select count(*) c from knowledge where kind='learning'`)).c) >= 1);
  check("статистика Instagram собрана (метрики v27.0)", Number((await one(`select count(*) c from ig_media_stats`)).c) >= 1);
  const revCall = await state();
  check("Strategy получил в промпте id пунктов и выводы", revCall.anthropicByTool.submit_plan_revision === 1);
  // сдвиг горизонта: план заканчивается раньше, чем через 30 дней → добавление пунктов
  await sql(`update content_plans set period_end = period_end - 10 where status='active'`);
  const cntBefore = Number((await one(`select count(*) c from plan_items`)).c);
  const tRev2 = await task("plan_review");
  await taskDone(tRev2, 60_000);
  const planEnd2 = await one(`select period_end, revision from content_plans where status='active'`);
  check("план продлён: впереди снова 30 дней", Number((await one(`select count(*) c from plan_items`)).c) > cntBefore && planEnd2.revision === 2, `+${Number((await one(`select count(*) c from plan_items`)).c) - cntBefore} пунктов`);

  // ═══════════════ 12. Telegram: команды управления ═══════════════
  section("12. Telegram: /stop и /resume");
  await api("/__tg/update", { message: { message_id: 10, chat: { id: 42 }, from: { id: 42 }, text: "/stop" } });
  await waitFor(async () => (await one(`select halted from settings`)).halted === true, 8000, "/stop");
  check("/stop включил аварийную остановку", true);
  await api("/__tg/update", { message: { message_id: 11, chat: { id: 999 }, from: { id: 999 }, text: "/resume" } });
  await sleep(2500);
  check("команда из чужого чата проигнорирована", (await one(`select halted from settings`)).halted === true);
  await api("/__tg/update", { message: { message_id: 12, chat: { id: 42 }, from: { id: 42 }, text: "/resume" } });
  await waitFor(async () => (await one(`select halted from settings`)).halted === false, 8000, "/resume");
  check("/resume возобновил работу", true);

  // ═══════════════ 13. Перезапуск: плановые задачи без дублей ═══════════════
  section("13. Планировщик: перезапуск не создаёт дублей плановых задач");
  await sql(`update settings set automation_enabled=true where id=1`);
  await sleep(2500);
  await killWorker();
  await startWorker("4");
  await sleep(3000);
  const dups = await sql(`select dedupe_key, count(*) c from tasks where dedupe_key is not null group by dedupe_key having count(*) > 1`);
  check("дублей плановых задач нет", dups.length === 0, (await sql(`select dedupe_key from tasks where dedupe_key is not null`)).map((r) => r.dedupe_key).join(", "));
  await sql(`update settings set automation_enabled=false where id=1`);

  // ═══════════════ 14. Панель: перебор паролей и ошибки записи ═══════════════
  if (process.env.SKIP_PANEL !== "1" && fs.existsSync(path.join(ROOT, "apps/web/.next/BUILD_ID"))) {
    section("14. Панель: защита входа от перебора, показ ошибок записи (Playwright)");
    const PANEL_PW = "e2e-correct-horse-battery";
    startProc("panel", process.execPath, [path.join(ROOT, "node_modules/next/dist/bin/next"), "start", "-p", "3099"], {
      SUPABASE_URL: SB,
      SUPABASE_SERVICE_ROLE_KEY: "e2e-service-role-key-0123456789",
      ADMIN_PASSWORD: PANEL_PW,
      SESSION_SECRET: "e2e-session-secret-0123456789abcdef0123",
      TRUSTED_PROXY_HOPS: "1",
    }, path.join(ROOT, "apps/web"));
    await waitFor(async () => (await fetch("http://127.0.0.1:3099/login")).ok, 30_000, "панель");
    await sbFault({ table: "settings", method: "PATCH", count: 6, status: 503 });
    const shots = path.join(LOG_DIR, "screens");
    fs.mkdirSync(shots, { recursive: true });
    const py = spawnSync("python3", [path.join(ROOT, "tests/e2e/panel_check.py"), "http://127.0.0.1:3099", PANEL_PW, shots, process.env.CHROME_PATH ?? ""], { encoding: "utf8", timeout: 180_000 });
    try {
      for (const c of JSON.parse(py.stdout.trim().split("\n").pop())) check(c.name, c.ok, c.detail);
    } catch {
      check("проверка панели выполнена", false, (py.stderr || py.stdout).slice(-400));
    }
    await fetch(`${SB}/__faults`, { method: "DELETE" });
    const locked = await one(`select locked_until > now() as l from auth_attempts where key='ip:203.0.113.10'`);
    check("блокировка IP записана в базе", locked?.l === true);
  }

  section("Итог по расходам");
  const fin = await sql(`select agent_id, count(*) n, round(sum(cost_usd)::numeric, 4) c, bool_or(estimated) est from api_usage group by agent_id order by agent_id`);
  console.log(fin.map((r) => `   ${r.agent_id}: ${r.n} запросов, $${r.c}${r.est ? " (есть оценки)" : ""}`).join("\n"));
} catch (e) {
  check("сценарий выполнен без исключений", false, e.message);
} finally {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n═══ ${results.length - failed.length}/${results.length} проверок пройдено ═══`);
  if (failed.length) console.log(failed.map((f) => ` ✗ ${f.name}: ${f.detail}`).join("\n"));
  fs.writeFileSync(path.join(LOG_DIR, "results.json"), JSON.stringify(results, null, 2));
  await pool.end().catch(() => {});
  killAll();
  process.exit(failed.length ? 1 : 0);
}
