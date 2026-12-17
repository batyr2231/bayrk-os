/**
 * Детерминированная проверка фактов: запрет вымышленных клиентских кейсов и неподтверждённых цифр.
 * Работает в коде, а не в промпте, поэтому её нельзя «уговорить».
 *
 * Правила:
 * 1. Упоминание клиентов/кейсов/результатов внедрений допускается только со ссылкой (case_refs)
 *    на кейс, подтверждённый администратором (knowledge.kind = 'case', verified = true).
 * 2. Каждая цифра результата (проценты, «в N раз», «xN») должна быть объявлена в numeric_claims
 *    с источником: подтверждённый кейс, URL исследования или запись базы знаний.
 *    Оценка (source = "estimate") допустима только с явной оговоркой «примерно/около/до/в среднем/по оценке»
 *    и не может относиться к клиентам.
 * 3. Цифра на слайде-«статистике» должна быть среди numeric_claims.
 */
import { CASE_MARKERS } from "@bayrk/shared";
import type { VerifiedCase } from "./memory.js";

export interface NumericClaim {
  text: string;
  source: string; // "case:<id>" | "url:<https://...>" | "knowledge:<id>" | "estimate"
}

export interface CheckableContent {
  texts: string[];
  case_refs?: string[];
  numeric_claims?: NumericClaim[];
  stats?: string[];
}

export interface FactCheckResult {
  ok: boolean;
  violations: string[];
}

// \b в JS не работает с кириллицей, поэтому границы слов — через lookbehind по \p{L}
const RESULT_NUMBER = /(?:[+−\-–]?\s?\d+(?:[.,]\d+)?\s?%)|(?:(?<![\p{L}\d])в\s?\d+(?:[.,]\d+)?\s?раз)|(?:(?<![\p{L}\d])[x×]\s?\d+(?:[.,]\d+)?(?![\p{L}\d]))/giu;
const HEDGE = /(примерно|около|до\s|в среднем|по оценке|ориентировочно|≈|~)/iu;

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").replace(/[−–]/g, "-");

export function factCheck(c: CheckableContent, cases: VerifiedCase[]): FactCheckResult {
  const violations: string[] = [];
  const caseIds = new Set(cases.map((x) => x.id));
  const refs = c.case_refs ?? [];
  const claims = c.numeric_claims ?? [];
  const all = c.texts.filter(Boolean).join("\n");
  const low = norm(all);

  for (const r of refs) if (!caseIds.has(r)) violations.push(`case_refs содержит неподтверждённый кейс «${r}».`);

  const markers = CASE_MARKERS.filter((m) => low.includes(m));
  if (markers.length && refs.filter((r) => caseIds.has(r)).length === 0) {
    violations.push(
      `Текст упоминает клиентов/кейсы (${markers.map((m) => `«${m}»`).join(", ")}), но подтверждённых кейсов ${
        cases.length ? "в case_refs нет" : "в базе нет вообще"
      }. Уберите упоминания клиентов и результатов либо оформите как «Пример:» без компаний и цифр.`,
    );
  }

  const claimTexts = claims.map((x) => norm(x.text));
  for (const cl of claims) {
    const src = cl.source.trim();
    if (src.startsWith("case:")) {
      if (!caseIds.has(src.slice(5))) violations.push(`Цифра «${cl.text}» ссылается на неподтверждённый кейс.`);
    } else if (src === "estimate") {
      if (!HEDGE.test(cl.text)) violations.push(`Оценка «${cl.text}» подана как факт: добавьте «примерно/около/до/в среднем».`);
      if (CASE_MARKERS.some((m) => norm(cl.text).includes(m))) violations.push(`Оценка «${cl.text}» приписана клиенту.`);
    } else if (!/^url:https?:\/\/\S+$/.test(src) && !/^knowledge:[0-9a-f-]{36}$/.test(src)) {
      violations.push(`У цифры «${cl.text}» нет допустимого источника (case:, url:, knowledge:, estimate).`);
    }
  }

  const found = new Set<string>();
  for (const m of all.matchAll(RESULT_NUMBER)) found.add(norm(m[0]).replace(/\s/g, ""));
  for (const num of found) {
    const declared = claimTexts.some((t) => t.replace(/\s/g, "").includes(num));
    if (!declared) violations.push(`Цифра «${num}» не объявлена в numeric_claims с источником.`);
  }

  for (const st of c.stats ?? []) {
    const v = norm(st).replace(/\s/g, "");
    if (v && !claimTexts.some((t) => t.replace(/\s/g, "").includes(v))) {
      violations.push(`Цифра «${st}» на слайде-статистике не подтверждена в numeric_claims.`);
    }
  }

  return { ok: violations.length === 0, violations };
}
