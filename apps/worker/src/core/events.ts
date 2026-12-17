import type { AgentId, AgentStatus } from "@bayrk/shared";
import { db, qSoft } from "../db.js";

type Level = "info" | "success" | "warn" | "error";

/** Запись в историю действий агентов. Ошибка записи журнала не прерывает работу агента. */
export async function logEvent(
  agentId: AgentId | "system",
  message: string,
  opts: { taskId?: string | null; level?: Level; data?: unknown } = {},
) {
  const level = opts.level ?? "info";
  (level === "error" ? console.error : console.log)(`${`[${agentId}]`.padEnd(13)} ${message}`);
  await qSoft("agent_events insert", () =>
    db.from("agent_events").insert({ agent_id: agentId, task_id: opts.taskId ?? null, level, message, data: opts.data ?? null }),
  );
}

export async function setAgentStatus(
  agentId: AgentId,
  status: AgentStatus,
  patch: { detail?: string | null; taskId?: string | null; error?: string | null } = {},
) {
  const row: Record<string, unknown> = {
    status,
    status_detail: patch.detail ?? null,
    current_task_id: status === "working" ? (patch.taskId ?? null) : null,
    updated_at: new Date().toISOString(),
  };
  if (status === "working") row.last_run_at = new Date().toISOString();
  if (patch.error !== undefined) row.last_error = patch.error;
  // Отключённого в панели агента не «включаем» обратно статусом
  await qSoft("agents status", () => db.from("agents").update(row).eq("id", agentId).neq("status", "disabled"));
}

export async function setSystemStatus(key: string, ok: boolean, detail: string, data?: unknown) {
  await qSoft("system_status", () =>
    db.from("system_status").upsert({ key, ok, detail, data: data ?? null, updated_at: new Date().toISOString() }),
  );
}
