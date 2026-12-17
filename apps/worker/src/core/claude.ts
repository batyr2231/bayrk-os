import Anthropic from "@anthropic-ai/sdk";
import { DEFAULT_MODEL, MODEL_PRICING, type AgentId } from "@bayrk/shared";
import { z } from "zod";
import { env } from "../config.js";
import { db, q } from "../db.js";
import { estimateCost, release, reserve, settle } from "./budget.js";
import { normalizeUrl, type CallContext } from "./sources.js";
export type { CallContext } from "./sources.js";
import { HaltedError, assertCanRun, isAbortLike, opSignal } from "./control.js";

// baseURL берётся из ANTHROPIC_BASE_URL (если задан), иначе api.anthropic.com
export const anthropic = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 2 });

const modelCache = new Map<AgentId, { at: number; model: string }>();
async function modelFor(agent: AgentId): Promise<string> {
  const hit = modelCache.get(agent);
  if (hit && Date.now() - hit.at < 60_000) return hit.model;
  const row = (await q("agent model", () => db.from("agents").select("model").eq("id", agent).single())) as { model: string };
  const model = MODEL_PRICING[row?.model] ? row.model : DEFAULT_MODEL;
  modelCache.set(agent, { at: Date.now(), model });
  return model;
}

/**
 * Собирает ссылки, которые вернул САМ веб-поиск (блоки результатов поиска, результаты code execution
 * при динамической фильтрации, цитаты в текстовых блоках). Текст ответа модели и вызов итогового
 * инструмента не учитываются — ссылку нельзя «придумать».
 */
function collectSearchUrls(content: Anthropic.ContentBlock[], submitTool: string, into: Set<string>) {
  for (const b of content as any[]) {
    if (b.type === "tool_use" && b.name === submitTool) continue;
    if (b.type === "text") {
      for (const c of b.citations ?? []) if (typeof c.url === "string") into.add(normalizeUrl(c.url));
      continue;
    }
    if (b.type === "thinking" || b.type === "redacted_thinking") continue;
    if (b.type === "server_tool_use") continue; // это запрос модели, а не результат
    const raw = JSON.stringify(b);
    for (const m of raw.matchAll(/https?:\/\/[^\s"'<>\\)]+/g)) into.add(normalizeUrl(m[0]));
  }
}

/** Ответ модели не прошёл проверку (схема или проверка фактов) после всех попыток исправления. */
export class StructuredValidationError extends Error {
  constructor(public problem: string) {
    super(`Ответ не прошёл проверку: ${problem}`);
    this.name = "StructuredValidationError";
  }
}

export interface StructuredCall<S extends z.ZodType> {
  agent: AgentId;
  taskId: string | null;
  system: string;
  prompt: string;
  schema: S;
  toolName: string;
  toolDescription: string;
  maxTokens?: number;
  /** Разрешить серверный веб-поиск Claude (реальные данные из интернета). */
  webSearch?: boolean;
  /** Дополнительная проверка результата (например, проверка фактов). Вернуть текст ошибки — Claude исправит. */
  validate?: (value: z.infer<S>, ctx: CallContext) => string | null;
}

/** Один запрос к Claude с резервированием бюджета и прерыванием по остановке. */
async function createMessage(
  agent: AgentId,
  taskId: string | null,
  model: string,
  body: Anthropic.MessageCreateParamsNonStreaming,
  webSearches: number,
): Promise<Anthropic.Message> {
  await assertCanRun(agent);
  const promptChars = JSON.stringify(body.system ?? "").length + JSON.stringify(body.messages).length + JSON.stringify(body.tools ?? []).length;
  const estimate = estimateCost(model, promptChars, body.max_tokens, webSearches);
  const reservationId = await reserve(agent, taskId, model, estimate);

  let res: Anthropic.Message;
  try {
    res = await anthropic.messages.create(body, { signal: opSignal(env.CLAUDE_REQUEST_TIMEOUT_MS), timeout: env.CLAUDE_REQUEST_TIMEOUT_MS });
  } catch (e) {
    if (e instanceof Anthropic.APIError && e.status !== undefined) {
      // API ответил ошибкой — запрос не тарифицирован, снимаем резерв.
      await release(reservationId);
    } else {
      // Ответа нет (остановка, таймаут, обрыв): запрос мог быть оплачен — записываем оценку.
      await settle(reservationId, agent, taskId, model, { input_tokens: 0, output_tokens: 0 }, true, estimate).catch(() => release(reservationId));
    }
    if (isAbortLike(e)) throw new HaltedError();
    throw e;
  }
  await settle(reservationId, agent, taskId, model, res.usage);
  return res;
}

/**
 * Модели, которые отклоняют принудительный выбор инструмента (tool_choice "any"/"tool") ошибкой 400.
 * Источник: platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools (проверено 14.12.2026):
 * Fable 5.2, Mythos 5.2, Opus 5.5, Sonnet 5.5, Fable 5.1, Mythos 5.1. Для них используется "auto" + инструкция.
 * Если API отклонит forced tool у другой модели, она добавляется в список автоматически.
 */
const NO_FORCED_TOOL = new Set(["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-fable-5-1", "claude-mythos-5-2", "claude-mythos-5-1"]);

/** У моделей, где мышление нельзя отключить, часть max_tokens уходит на рассуждения — добавляем запас. */
const THINKING_HEADROOM = 4000;

const isBadRequest = (e: unknown, re: RegExp) => e instanceof Anthropic.APIError && e.status === 400 && re.test(String(e.message));

/**
 * Вызов Claude со структурированным ответом через инструмент с JSON-схемой (валидация Zod).
 */
export async function callStructured<S extends z.ZodType>(opts: StructuredCall<S>): Promise<z.infer<S>> {
  const model = await modelFor(opts.agent);
  let maxTokens = (opts.maxTokens ?? 4096) + (NO_FORCED_TOOL.has(model) ? THINKING_HEADROOM : 0);
  const { $schema: _ignored, ...inputSchema } = z.toJSONSchema(opts.schema, { target: "draft-7" }) as Record<string, unknown>;
  const submitTool: Anthropic.Tool = {
    name: opts.toolName,
    description: opts.toolDescription,
    input_schema: inputSchema as Anthropic.Tool.InputSchema,
  };

  const webTool: Record<string, unknown> | null = opts.webSearch
    ? {
        type: env.CLAUDE_WEB_SEARCH_TOOL,
        name: "web_search",
        max_uses: env.CLAUDE_MAX_WEB_SEARCHES,
        user_location: { type: "approximate", country: "KZ", city: "Almaty", timezone: "Asia/Almaty" },
      }
    : null;
  const toolsList = (): Anthropic.Messages.ToolUnion[] =>
    webTool ? [webTool as unknown as Anthropic.Messages.ToolUnion, submitTool] : [submitTool];

  const instruction = `Ответ дай ТОЛЬКО вызовом инструмента \`${opts.toolName}\` — без обычного текста.`;
  const messages: Anthropic.MessageParam[] = [
    {
      role: "user",
      content: opts.webSearch
        ? `${opts.prompt}\n\nКогда соберёшь данные, обязательно вызови инструмент \`${opts.toolName}\` с итоговым результатом.`
        : `${opts.prompt}\n\n${instruction}`,
    },
  ];

  const ctx: CallContext = { searchUrls: new Set(), webSearches: 0 };
  let wantSubmit = !opts.webSearch; // нужно ли сейчас получить именно вызов инструмента
  let retries = 2;
  let adaptations = 0;
  for (let turn = 0; turn < 10; turn++) {
    const force = wantSubmit && !NO_FORCED_TOOL.has(model);
    let res: Anthropic.Message;
    try {
      res = await createMessage(
        opts.agent,
        opts.taskId,
        model,
        {
          model,
          max_tokens: maxTokens,
          system: [{ type: "text", text: opts.system, cache_control: { type: "ephemeral" } }],
          messages,
          tools: toolsList(),
          tool_choice: force ? { type: "tool", name: opts.toolName } : { type: "auto" },
        },
        webTool ? env.CLAUDE_MAX_WEB_SEARCHES : 0, // резерв всегда с учётом возможных поисков
      );
    } catch (e) {
      // Самонастройка по ответам 400 (такие запросы не тарифицируются)
      if (adaptations < 3 && force && isBadRequest(e, /tool_choice|forced tool/i)) {
        NO_FORCED_TOOL.add(model);
        adaptations++;
        continue;
      }
      if (adaptations < 3 && webTool && webTool.user_location && isBadRequest(e, /user_location|country/i)) {
        delete webTool.user_location; // страна не поддерживается для локализации поиска — ищем без неё
        adaptations++;
        continue;
      }
      if (adaptations < 3 && webTool && !webTool.allowed_callers && isBadRequest(e, /allowed_callers/i)) {
        webTool.allowed_callers = ["direct"]; // модель без programmatic tool calling — поиск без динамической фильтрации
        adaptations++;
        continue;
      }
      throw e;
    }

    if (res.stop_reason === "refusal") throw new Error("Claude отказался выполнять запрос.");
    ctx.webSearches += res.usage.server_tool_use?.web_search_requests ?? 0;
    collectSearchUrls(res.content, opts.toolName, ctx.searchUrls);

    const call = res.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use" && b.name === opts.toolName);
    if (res.stop_reason === "max_tokens" && (!call || !opts.schema.safeParse(call.input).success)) {
      // Ответ обрезан лимитом токенов — повторяем тот же шаг с большим лимитом, обрезанный ответ не сохраняем
      if (maxTokens >= 32_000) throw new Error("Ответ модели не помещается в лимит токенов");
      maxTokens = Math.min(32_000, Math.round(maxTokens * 1.5));
      continue;
    }
    if (call) {
      const parsed = opts.schema.safeParse(call.input);
      const problem = parsed.success ? (opts.validate?.(parsed.data, ctx) ?? null) : parsed.error.message;
      if (!problem && parsed.success) return parsed.data as z.infer<S>;
      if (retries-- <= 0) throw new StructuredValidationError(problem ?? "неизвестная ошибка");
      messages.push({ role: "assistant", content: res.content });
      messages.push({
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: call.id, is_error: true, content: `Исправь и вызови инструмент снова:\n${problem}` },
        ],
      });
      wantSubmit = true;
      continue;
    }

    messages.push({ role: "assistant", content: res.content });
    if (res.stop_reason !== "pause_turn") {
      messages.push({ role: "user", content: `Теперь вызови инструмент \`${opts.toolName}\` с итоговым результатом. ${instruction}` });
      wantSubmit = true;
    }
  }
  throw new Error("Claude не вернул структурированный результат за отведённое число шагов.");
}
