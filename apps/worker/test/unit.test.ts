// Модульные тесты без внешних сервисов: npm test -w @bayrk/worker
import assert from "node:assert/strict";
import { test } from "node:test";
import { costOfUsage } from "@bayrk/shared";
import { factCheck } from "../src/core/factcheck.ts";

const CASE = { id: "11111111-1111-1111-1111-111111111111", title: "Автосервис X", content: "Реальный кейс" };

test("выдуманный кейс без подтверждения отклоняется", () => {
  const r = factCheck({ texts: ["Наш клиент увеличил продажи на 40%"], case_refs: [], numeric_claims: [] }, []);
  assert.equal(r.ok, false);
  assert.ok(r.violations.some((v) => v.includes("клиент")));
  assert.ok(r.violations.some((v) => v.includes("40%")));
});

test("ссылка на неподтверждённый кейс отклоняется", () => {
  const r = factCheck({ texts: ["Кейс автосервиса"], case_refs: ["22222222-2222-2222-2222-222222222222"] }, [CASE]);
  assert.equal(r.ok, false);
});

test("подтверждённый кейс с источником цифры проходит", () => {
  const r = factCheck(
    { texts: ["Кейс: для клиента сократили время ответа на 35%"], case_refs: [CASE.id], numeric_claims: [{ text: "на 35%", source: `case:${CASE.id}` }] },
    [CASE],
  );
  assert.deepEqual(r.violations, []);
});

test("оценка без оговорки — нарушение; с «примерно» — допустимо", () => {
  assert.equal(factCheck({ texts: ["Экономия 30%"], numeric_claims: [{ text: "30%", source: "estimate" }] }, []).ok, false);
  assert.equal(factCheck({ texts: ["Экономия примерно 30%"], numeric_claims: [{ text: "примерно 30%", source: "estimate" }] }, []).ok, true);
});

test("«в 3 раза» и x2 требуют источник", () => {
  const r = factCheck({ texts: ["Быстрее в 3 раза", "рост x2"] }, []);
  assert.equal(r.violations.length, 2);
});

test("пример без цифр и клиентов проходит", () => {
  assert.equal(factCheck({ texts: ["Пример: клиент пишет ночью — агент отвечает сразу. Работает 24/7."] }, []).ok, true);
});

test("цифра на слайде-статистике должна быть подтверждена", () => {
  assert.equal(factCheck({ texts: ["24/7"], stats: ["-70%"], numeric_claims: [] }, []).ok, false);
});

test("тарифы: Haiku 5.5 дороже при промпте > 100k токенов", () => {
  const small = costOfUsage("claude-haiku-5-5", { input_tokens: 100_000, output_tokens: 1000 });
  const large = costOfUsage("claude-haiku-5-5", { input_tokens: 100_001, output_tokens: 1000 });
  assert.equal(small.toFixed(4), (100_000 * 0.1 / 1e6 + 1000 * 0.5 / 1e6).toFixed(4));
  assert.equal(large.toFixed(4), (100_001 * 0.5 / 1e6 + 1000 * 2.5 / 1e6).toFixed(4));
});

test("тарифы: Opus 5.5 / Sonnet 5.5 и веб-поиск", () => {
  assert.equal(costOfUsage("claude-opus-5-5", { input_tokens: 1e6, output_tokens: 1e6 }), 24);
  assert.equal(costOfUsage("claude-sonnet-5-5", { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 3 } }), 0.03);
  assert.throws(() => costOfUsage("claude-unknown", { input_tokens: 1, output_tokens: 1 }));
});

import { checkSources, normalizeUrl } from "../src/core/sources.ts";

const R = (src: string[]) => ({
  trends: [{ title: "T", sources: src }],
  audience_insights: [{ insight: "A", sources: src }],
  competitor_takeaways: [] as { takeaway: string; sources: string[] }[],
});

test("источники: без веб-поиска исследование не принимается", () => {
  assert.match(checkSources(R(["https://kapital.kz/a"]), { webSearches: 0, searchUrls: new Set() }) ?? "", /не выполнялся/);
});

test("источники: ссылка из результатов поиска принимается (utm, www, слэш не мешают)", () => {
  const ctx = { webSearches: 2, searchUrls: new Set([normalizeUrl("https://www.kapital.kz/tech/123/ai.html")]) };
  assert.equal(checkSources(R(["https://kapital.kz/tech/123/ai.html?utm_source=x"]), ctx), null);
});

test("источники: выдуманная ссылка отклоняется", () => {
  const ctx = { webSearches: 2, searchUrls: new Set([normalizeUrl("https://kapital.kz/tech/123/ai.html")]) };
  assert.match(checkSources(R(["https://forbes.kz/fake-article"]), ctx) ?? "", /forbes\.kz/);
});

test("источники: instagram:@ только для реально полученных аккаунтов", () => {
  const ctx = { webSearches: 1, searchUrls: new Set<string>() };
  assert.equal(checkSources({ ...R([]), trends: [], audience_insights: [], competitor_takeaways: [{ takeaway: "C", sources: ["instagram:@rival"] }] }, ctx, new Set(["rival"])), null);
  assert.notEqual(checkSources({ ...R([]), trends: [], audience_insights: [], competitor_takeaways: [{ takeaway: "C", sources: ["instagram:@other"] }] }, ctx, new Set(["rival"])), null);
});

import { sanitizeForFont, renderSlide } from "../src/design/render.ts";

test("шрифт: знак ₸ и казахские буквы сохраняются", () => {
  assert.equal(sanitizeForFont("AI-агенты — от 100 000 ₸."), "AI-агенты — от 100 000 ₸.");
  assert.equal(sanitizeForFont("Қазақстан, әріп ғ қ ң ө ұ ү һ і"), "Қазақстан, әріп ғ қ ң ө ұ ү һ і");
});

test("шрифт: стрелки заменяются, эмодзи удаляются", () => {
  assert.equal(sanitizeForFont("Листайте →"), "Листайте »");
  assert.equal(sanitizeForFont("Листайте 👉"), "Листайте");
  assert.equal(sanitizeForFont("Откуда → куда"), "Откуда — куда");
  assert.equal(sanitizeForFont("Разберём бесплатно 🖤"), "Разберём бесплатно");
  assert.equal(sanitizeForFont("✅ Готово"), "Готово");
});

test("шрифт: слайд с ₸ и стрелкой рендерится в JPEG 1080x1350", async () => {
  const jpg = await renderSlide(
    { template: "cta", headline: "Откуда → куда", body: "AI-агенты — от 100 000 ₸. Листайте 👉" },
    { size: "post", theme: "dark", colors: { bg: "#0A0A0A", fg: "#FFFFFF", accent: "#FFFFFF" }, brandName: "BAYRK & CO", handle: "@bayrk.co", index: 5, total: 5 },
  );
  assert.ok(jpg.length > 10_000);
  assert.equal(jpg[0], 0xff);
  assert.equal(jpg[1], 0xd8);
});
