/**
 * Имитация внешних API для сквозных тестов: Claude Messages API, Instagram Graph API v27.0, Telegram Bot API.
 * Управление сценариями сбоев: POST /__control {...}, состояние: GET /__state, сброс: POST /__reset.
 */
import http from "node:http";

const PORT = Number(process.env.MOCK_APIS_PORT ?? 54322);
const IG_USER = process.env.IG_USER_ID ?? "17841400000000000";

let control, st;
function reset() {
  control = {
    anthropicDelayMs: 0,
    violateTopics: ["Разбор"], // первая версия текста с выдуманным кейсом → проверка фактов → исправление
    alwaysViolateTopics: [], // текст всегда с нарушением → публикация не должна дойти до согласования
    reviseTopics: [], // Manager возвращает на доработку один раз
    containerReadyPolls: 1, // сколько опросов контейнер в IN_PROGRESS
    publishMode: "ok", // ok | hang | error500AfterPublish | error400
    textFirstTools: ["submit_review", "submit_qualification"], // модель сначала отвечает текстом (проверка «auto»)
    rejectUserLocation: true, // проверка самонастройки: 400 на user_location
    fakeSourceFirst: true, // первый ответ Research со ссылкой, которой нет в результатах поиска
  };
  st = {
    anthropicCalls: 0,
    anthropicByTool: {},
    anthropicInFlight: 0,
    forcedRejected: 0,
    userLocationRejected: 0,
    textFirstServed: 0,
    thinkingBlocksReturned: 0,
    containers: {},
    media: [],
    createCalls: 0,
    publishCalls: [],
    tgSent: [],
    tgUpdates: [],
    tgUpdateId: 100,
    dms: [],
    replies: [],
    seq: 0,
  };
}
reset();

const id = (p) => `${p}${Date.now().toString().slice(-6)}${++st.seq}`;
const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const readBody = (req) =>
  new Promise((resolve) => {
    const c = [];
    req.on("data", (x) => c.push(x));
    req.on("end", () => resolve(Buffer.concat(c).toString("utf8")));
  });

// ─────────────────────────── Claude ───────────────────────────

function promptText(body) {
  const m = body.messages?.[0]?.content;
  return typeof m === "string" ? m : JSON.stringify(m);
}
function hadValidationError(body) {
  return body.messages.some((m) => Array.isArray(m.content) && m.content.some((c) => c.type === "tool_result" && c.is_error));
}
const topicOf = (p) => (p.match(/Тема: (.*)/) ?? [])[1] ?? "";

const FORMATS = ["carousel", "post", "carousel", "reel", "story"];
const GOALS = ["trust", "reach", "engagement", "leads"];

function fixture(tool, body) {
  const p = promptText(body);
  switch (tool) {
    case "submit_research": {
      const fake = control.fakeSourceFirst && !hadValidationError(body);
      const src = (i) => [fake && i === 1 ? "https://forbes.kz/vydumannaya-statya" : `https://www.kapital.kz/tech/ai-${i}.html?utm_source=x`];
      return {
        trends: [1, 2, 3].map((i) => ({ title: `Тренд ${i}`, insight: `Описание тренда ${i}`, content_idea: `Идея ${i}`, sources: src(i) })),
        audience_insights: ["Боятся сложного внедрения", "Хотят быстрые ответы клиентам", "Считают стоимость"].map((x, i) => ({ insight: x, sources: src(i + 2) })),
        competitor_takeaways: [{ takeaway: "Конкуренты публикуют мало экспертизы", sources: ["https://digital.kz/agencies/almaty"] }],
        content_angles: ["Как работает AI-агент", "Что автоматизировать первым", "Ошибки внедрения CRM"],
      };
    }
    case "submit_monthly_plan": {
      const n = Number((p.match(/ровно на (\d+) публикаций/) ?? [])[1] ?? 8);
      return {
        strategy_summary: "Месяц экспертизы: показываем, как AI-автоматизация снимает рутину, ведём к бесплатному разбору процесса.",
        pillars: [
          { name: "Экспертиза", share_percent: 50, description: "Как это работает" },
          { name: "Разборы", share_percent: 30, description: "Типовые ситуации" },
          { name: "Оффер", share_percent: 20, description: "Призыв к разбору" },
        ],
        plan: Array.from({ length: n }, (_, i) => ({
          day_offset: Math.floor((i * 30) / n),
          time: i % 2 ? "19:00" : "10:00",
          format: FORMATS[i % FORMATS.length],
          pillar: i % 3 === 1 ? "Разборы" : "Экспертиза",
          topic: i === 1 ? "Кейс: автоматизация записи в клинике" : `Тема ${i + 1}: что AI-агент делает в отделе продаж`,
          angle: `Угол подачи ${i + 1}`,
          goal: GOALS[i % GOALS.length],
        })),
      };
    }
    case "submit_plan_revision": {
      const ids = [...p.matchAll(/id=([0-9a-f-]{36})/g)].map((m) => m[1]);
      const add = Number((p.match(/Добавь (\d+) новых/) ?? [])[1] ?? 0);
      return {
        summary: "Карусели со списками сохраняют лучше — усиливаем их, один слабый пункт пропускаем.",
        updates: ids.map((x, i) => (i === 0 ? { id: x, action: "update", topic: "Обновлено: чек-лист автоматизации", format: "carousel", reason: "Карусели работают лучше" } : i === 1 ? { id: x, action: "skip", reason: "Тема слабая" } : { id: x, action: "keep", reason: "ок" })),
        additions: Array.from({ length: add }, (_, i) => ({ day_offset: 26 + (i % 4), time: "10:00", format: "carousel", pillar: "Экспертиза", topic: `Новая тема ${i + 1}`, angle: "Продление плана", goal: "trust" })),
      };
    }
    case "submit_content": {
      const topic = topicOf(p);
      const format = (p.match(/Формат: (\w+)/) ?? [])[1] ?? "post";
      const violate = control.alwaysViolateTopics.some((t) => topic.includes(t)) || (control.violateTopics.some((t) => topic.includes(t)) && !hadValidationError(body));
      const slides =
        format === "carousel"
          ? [
              { kicker: "AI", headline: topic.slice(0, 60) || "Заголовок" },
              { headline: "Что меняется", points: ["Ответы клиентам без задержек", "Заявки сразу в CRM", "Напоминания без ручной работы"] },
              { headline: "Пример: заявка ночью", body: "Пример: клиент пишет в 23:00, агент отвечает и записывает его." },
              { headline: "Разберём ваш процесс бесплатно" },
            ]
          : [{ headline: topic.slice(0, 60) || "Заголовок" }];
      return {
        hook: violate ? "Наш клиент увеличил продажи на 40% за месяц" : "Сколько заявок теряется, пока менеджер занят?",
        caption: violate
          ? "Кейс: мы внедрили AI-агента для клиники, и наш клиент получил +40% записей."
          : `Пример: заявка приходит ночью — AI-агент отвечает сразу и передаёт её менеджеру утром.\n\nНапишите в Direct — разберём ваш процесс бесплатно.`,
        hashtags: ["aiавтоматизация", "бизнесалматы"],
        slides,
        reel_script:
          format === "reel"
            ? { duration_sec: 30, audio: "спокойный бит", scenes: [1, 2, 3].map((i) => ({ seconds: `${(i - 1) * 10}-${i * 10}`, visual: `Кадр ${i}`, voiceover: `Текст ${i}`, on_screen_text: `Надпись ${i}` })) }
            : undefined,
        story_frames: format === "story" ? [{ text: "Кадр 1" }, { text: "Кадр 2", interactive: "Опрос" }] : undefined,
        case_refs: [],
        numeric_claims: [],
      };
    }
    case "submit_design": {
      const raw = (p.match(/Слайды от Content Agent:\n([\s\S]*?)\nПодтверждённые цифры/) ?? [])[1] ?? "[]";
      const slides = JSON.parse(raw);
      return {
        rationale: "Чёрный фон, крупные заголовки.",
        slides: slides.map((s, i) => ({
          template: i === 0 && slides.length > 1 ? "cover" : s.points ? "list" : i === slides.length - 1 && slides.length > 1 ? "cta" : "statement",
          theme: i === 2 ? "light" : "dark",
          kicker: s.kicker,
          headline: s.headline,
          body: s.body,
          points: s.points,
        })),
      };
    }
    case "submit_review": {
      const topic = (p.match(/"topic":"([^"]*)"/) ?? [])[1] ?? "";
      const revise = control.reviseTopics.some((t) => topic.includes(t)) && !st[`revised:${topic}`];
      if (revise) st[`revised:${topic}`] = true;
      const factFail = p.includes("НАРУШЕНИЯ:");
      return revise || factFail
        ? { score: 60, verdict: "revise", strengths: ["Тон"], issues: ["Слабый хук"], revision_instructions: "Усилить хук" }
        : { score: 86, verdict: "approve", strengths: ["Понятная польза"], issues: [], revision_instructions: "" };
    }
    case "submit_qualification":
      return { is_lead: true, is_spam: false, intent: "Хочет бота для записи", service: "AI-агенты", score: 80, summary: "Клиника, запись пациентов", reply: "Здравствуйте! Напишите нам в Telegram @bayrkcoo_bot — разберём задачу." };
    case "submit_report":
      return { summary: "Карусели набирают больше сохранений.", what_works: ["Карусели"], what_doesnt: ["Одиночные посты"], recommendations: ["Больше каруселей-чек-листов"], best_posting_times: ["19:00"], sample_note: "Выборка мала" };
    default:
      return {};
  }
}

async function anthropic(req, res, body) {
  st.anthropicCalls++;
  st.anthropicInFlight++;
  let aborted = false;
  res.on("close", () => {
    if (!res.writableEnded) aborted = true;
  });
  try {
    if (control.anthropicDelayMs) await new Promise((r) => setTimeout(r, control.anthropicDelayMs));
    if (aborted) return;
    const tool = (body.tools ?? []).find((t) => t.input_schema && t.name?.startsWith("submit_"))?.name ?? "none";
    // Как в реальном API (define-tools, 12.2026): Opus 5.5 и Sonnet 5.5 отклоняют принудительный tool_choice
    const noForce = ["claude-opus-5-5", "claude-sonnet-5-5"].includes(body.model);
    if (noForce && ["tool", "any"].includes(body.tool_choice?.type)) {
      st.forcedRejected++;
      return json(res, 400, { type: "error", error: { type: "invalid_request_error", message: "tool_choice: Forced tool use is not supported for this model. Use tool_choice auto." } });
    }
    const web = (body.tools ?? []).find((t) => String(t.type ?? "").startsWith("web_search"));
    if (web?.user_location && control.rejectUserLocation) {
      st.userLocationRejected++;
      return json(res, 400, { type: "error", error: { type: "invalid_request_error", message: "tools.0.user_location.country: unsupported country code" } });
    }
    const thinking = noForce ? [{ type: "thinking", thinking: "Рассуждаю о задаче…", signature: "sig" }] : [];
    if (thinking.length) st.thinkingBlocksReturned++;
    if (control.textFirstTools.includes(tool) && body.messages.length === 1 && body.tool_choice?.type !== "tool") {
      st.textFirstServed++;
      return json(res, 200, {
        id: id("msg_"), type: "message", role: "assistant", model: body.model,
        content: [...thinking, { type: "text", text: "Вот мой ответ обычным текстом." }],
        stop_reason: "end_turn", stop_sequence: null,
        usage: { input_tokens: Math.ceil(JSON.stringify(body).length / 4), output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      });
    }
    st.anthropicByTool[tool] = (st.anthropicByTool[tool] ?? 0) + 1;
    // Блоки веб-поиска, как в реальном ответе: запрос модели + результаты с URL
    const searchBlocks =
      web && tool === "submit_research" && !hadValidationError(body)
        ? [
            { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "AI автоматизация Алматы" } },
            {
              type: "web_search_tool_result",
              tool_use_id: "srvtoolu_1",
              content: [1, 2, 3, 4, 5].map((i) => ({ type: "web_search_result", url: `https://kapital.kz/tech/ai-${i}.html`, title: `Статья ${i}`, encrypted_content: "x" }))
                .concat([{ type: "web_search_result", url: "https://digital.kz/agencies/almaty", title: "Агентства", encrypted_content: "x" }]),
            },
          ]
        : [];
    json(res, 200, {
      id: id("msg_"),
      type: "message",
      role: "assistant",
      model: body.model,
      content: [...thinking, ...searchBlocks, { type: "tool_use", id: id("toolu_"), name: tool, input: fixture(tool, body) }],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: {
        input_tokens: Math.ceil(JSON.stringify(body).length / 4),
        output_tokens: 700,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        server_tool_use: searchBlocks.length ? { web_search_requests: 2 } : null,
      },
    });
  } finally {
    st.anthropicInFlight--;
  }
}

// ─────────────────────────── Instagram Graph ───────────────────────────

function insights(metric) {
  return { data: [{ name: metric, period: "day", total_value: { value: 100 + metric.length } }] };
}

async function graph(req, res, url, bodyText) {
  const parts = url.pathname.split("/").filter(Boolean); // [graph, v27.0, ...]
  const [, version, a, b] = parts;
  if (version !== "v27.0") return json(res, 400, { error: { message: `unexpected version ${version}`, code: 2635 } });
  const P = Object.fromEntries(url.searchParams);
  const fields = P.fields ?? "";

  if (req.method === "GET" && a === IG_USER && !b) {
    if (fields.startsWith("business_discovery")) {
      return json(res, 200, { business_discovery: { username: "competitor", followers_count: 5000, media_count: 10, biography: "bio", media: { data: [{ id: "x1", caption: "Пост конкурента", like_count: 50, comments_count: 3, media_type: "CAROUSEL_ALBUM", timestamp: new Date().toISOString(), permalink: "https://instagram.com/p/x1" }] } } });
    }
    return json(res, 200, { id: IG_USER, username: "bayrk.co", followers_count: 1000, media_count: st.media.length });
  }
  if (a === IG_USER && b === "content_publishing_limit") {
    const used = st.media.filter((m) => Date.now() - Date.parse(m.timestamp) < 86_400_000).length;
    return json(res, 200, { data: [{ quota_usage: used, config: { quota_total: 50, quota_duration: 86400 } }] });
  }
  if (req.method === "POST" && a === IG_USER && b === "media") {
    st.createCalls++;
    const cid = id("c");
    st.containers[cid] = { id: cid, status: "IN_PROGRESS", polls: 0, ready: control.containerReadyPolls, params: P };
    return json(res, 200, { id: cid });
  }
  if (req.method === "POST" && a === IG_USER && b === "media_publish") {
    const c = st.containers[P.creation_id];
    st.publishCalls.push({ container: P.creation_id, at: new Date().toISOString(), mode: control.publishMode });
    if (!c) return json(res, 400, { error: { message: "Invalid creation_id", code: 100 } });
    if (c.status === "PUBLISHED") return json(res, 400, { error: { message: "This media has already been published", code: 9007 } });
    if (c.status !== "FINISHED") return json(res, 400, { error: { message: "Media ID is not available", code: 9007, error_subcode: 2207027 } });
    if (control.publishMode === "error400") return json(res, 400, { error: { message: "Fatal publish error", code: 100 } });
    const kind = c.params.media_type === "STORIES" ? "story" : "feed";
    const mid = id("m");
    st.media.push({ id: mid, container: c.id, caption: c.params.caption ?? null, timestamp: new Date().toISOString(), permalink: `https://instagram.com/p/${mid}`, kind, media_type: c.params.media_type ?? "IMAGE" });
    c.status = "PUBLISHED";
    c.media_id = mid;
    if (control.publishMode === "hang") return; // опубликовано, но ответ не приходит (обрыв/сбой воркера)
    if (control.publishMode === "error500AfterPublish") return json(res, 500, { error: { message: "An unexpected error has occurred", code: 2, is_transient: true } });
    return json(res, 200, { id: mid });
  }
  if (req.method === "GET" && a === IG_USER && (b === "media" || b === "stories")) {
    const data = st.media.filter((m) => (b === "stories" ? m.kind === "story" : m.kind === "feed")).slice().reverse().map((m) => ({ id: m.id, caption: m.caption, timestamp: m.timestamp, permalink: m.permalink, media_type: "CAROUSEL_ALBUM", media_product_type: "FEED", like_count: 10, comments_count: 2 }));
    return json(res, 200, { data });
  }
  if (a === IG_USER && b === "insights") return json(res, 200, insights(P.metric));
  if (b === "insights") return json(res, 200, insights(P.metric));
  if (req.method === "POST" && b === "messages") {
    st.dms.push(JSON.parse(bodyText || "{}"));
    return json(res, 200, { recipient_id: "x", message_id: id("mid") });
  }
  if (req.method === "POST" && b === "replies") {
    st.replies.push({ comment: a, message: P.message });
    return json(res, 200, { id: id("r") });
  }
  if (req.method === "GET" && st.containers[a]) {
    const c = st.containers[a];
    if (c.status === "IN_PROGRESS" && ++c.polls >= c.ready) c.status = "FINISHED";
    return json(res, 200, { id: c.id, status_code: c.status, status: c.status });
  }
  const med = st.media.find((m) => m.id === a);
  if (req.method === "GET" && med) return json(res, 200, { id: med.id, permalink: med.permalink });
  return json(res, 404, { error: { message: `unknown path ${url.pathname}`, code: 803 } });
}

// ─────────────────────────── Telegram ───────────────────────────

async function telegram(req, res, method, body) {
  if (method === "getUpdates") {
    const offset = body.offset ?? 0;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const ups = st.tgUpdates.filter((u) => u.update_id >= offset);
      if (ups.length) return json(res, 200, { ok: true, result: ups });
      await new Promise((r) => setTimeout(r, 100));
    }
    return json(res, 200, { ok: true, result: [] });
  }
  st.tgSent.push({ method, body, at: Date.now() });
  return json(res, 200, { ok: true, result: { message_id: st.tgSent.length, chat: { id: body.chat_id } } });
}

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    const text = await readBody(req);
    const body = text && (req.headers["content-type"] ?? "").includes("json") ? JSON.parse(text) : {};
    try {
      if (url.pathname === "/__control") {
        Object.assign(control, body);
        return json(res, 200, control);
      }
      if (url.pathname === "/__state") return json(res, 200, { control, ...st });
      if (url.pathname === "/__reset") {
        reset();
        return json(res, 200, { ok: true });
      }
      if (url.pathname === "/__finishContainers") {
        for (const c of Object.values(st.containers)) if (c.status === "IN_PROGRESS") c.status = "FINISHED";
        return json(res, 200, { ok: true });
      }
      if (url.pathname === "/__tg/update") {
        st.tgUpdates.push({ update_id: ++st.tgUpdateId, ...body });
        return json(res, 200, { ok: true });
      }
      if (url.pathname === "/v1/messages" && req.method === "POST") return anthropic(req, res, body);
      if (url.pathname.startsWith("/v1/models/")) return json(res, 200, { id: url.pathname.split("/").pop(), type: "model", display_name: "mock" });
      if (url.pathname.startsWith("/graph/")) return graph(req, res, url, text);
      const tgm = url.pathname.match(/^\/tg\/bot[^/]+\/(\w+)$/);
      if (tgm) return telegram(req, res, tgm[1], body);
      json(res, 404, { error: "unknown" });
    } catch (e) {
      json(res, 500, { error: { message: String(e) } });
    }
  })
  .listen(PORT, () => console.log(`mock-apis on :${PORT}`));
