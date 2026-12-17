/** Проверка источников исследования (без внешних зависимостей — покрыта модульными тестами). */

/** Что реально произошло во время вызова Claude: ссылки из результатов веб-поиска и число поисков. */
export interface CallContext {
  searchUrls: Set<string>;
  webSearches: number;
}

/** Нормализация URL для сравнения: без фрагмента, utm-меток, www и завершающего слэша. */
export function normalizeUrl(u: string): string {
  try {
    const x = new URL(u.trim());
    x.hash = "";
    for (const k of [...x.searchParams.keys()]) if (/^utm_|^fbclid$|^gclid$|^srsltid$/i.test(k)) x.searchParams.delete(k);
    x.hostname = x.hostname.replace(/^www\./, "").toLowerCase();
    return x.toString().replace(/\/$/, "");
  } catch {
    return u.trim();
  }
}

interface Sourced {
  sources: string[];
}
export interface ResearchLike {
  trends: (Sourced & { title: string })[];
  audience_insights: (Sourced & { insight: string })[];
  competitor_takeaways: (Sourced & { takeaway: string })[];
}

/**
 * Исследование без веб-поиска не принимается; каждая ссылка должна присутствовать в результатах
 * поиска этого запроса (или быть данными Instagram Business Discovery, полученными в этом же запуске).
 */
export function checkSources(r: ResearchLike, ctx: CallContext, igFetched: Set<string> = new Set()): string | null {
  if (ctx.webSearches === 0) {
    return "Веб-поиск не выполнялся. Сначала выполни веб-поиск по теме исследования, затем верни результат с источниками из найденного.";
  }
  const found = [...ctx.searchUrls];
  const ok = (u: string) => {
    if (u.startsWith("instagram:@")) return igFetched.has(u.slice(11).toLowerCase());
    const n = normalizeUrl(u);
    if (!/^https?:\/\/[^/]+\.[^/]+/.test(n)) return false;
    return found.some((f) => f === n || f.startsWith(n + "/") || f.startsWith(n + "?") || n.startsWith(f + "/") || n.startsWith(f + "?"));
  };
  const bad: string[] = [];
  const items = [
    ...r.trends.map((t) => ({ label: `тренд «${t.title}»`, sources: t.sources })),
    ...r.audience_insights.map((a) => ({ label: `инсайт «${a.insight.slice(0, 50)}»`, sources: a.sources })),
    ...r.competitor_takeaways.map((c) => ({ label: `вывод «${c.takeaway.slice(0, 50)}»`, sources: c.sources })),
  ];
  for (const it of items) {
    if (!it.sources.length) bad.push(`${it.label}: нет источника`);
    for (const u of it.sources) if (!ok(u)) bad.push(`${it.label}: ${u}`);
  }
  if (!bad.length) return null;
  return `Эти ссылки не встречаются в результатах твоего веб-поиска (нельзя указывать адреса по памяти):\n- ${bad
    .slice(0, 12)
    .join("\n- ")}\nЗамени их ссылками из найденных результатов или убери неподтверждённые выводы.`;
}
