import { appendEvent, type Db } from "../db/db.js";
import { createInteractionIn } from "../interactions/store.js";
import { TARGET_MISSION_INPUT, type InteractionPayload } from "../interactions/types.js";

/** Agent output protocol: a complete JSON object with request_input. Invalid shapes remain ordinary output. */
export function parseInputRequest(output: string): InteractionPayload | null {
  let value: unknown;
  try { value = JSON.parse(output.trim()); } catch { return null; }
  if (!value || typeof value !== "object") return null;
  const request = (value as { request_input?: unknown }).request_input;
  if (!request || typeof request !== "object") return null;
  const r = request as Record<string, unknown>;
  if (typeof r.title !== "string" || !r.title.trim() || r.title.length > 150 ||
      typeof r.text !== "string" || r.text.length > 2000 || !Array.isArray(r.options) ||
      r.options.length < 1 || r.options.length > 5) return null;
  const options = r.options as unknown[];
  if (!options.every((o) => !!o && typeof o === "object" &&
    typeof (o as Record<string, unknown>).id === "string" && /^[a-zA-Z0-9_-]{1,40}$/.test((o as { id: string }).id) &&
    typeof (o as Record<string, unknown>).label === "string" && (o as { label: string }).label.length <= 80 &&
    (!(o as Record<string, unknown>).modal || (typeof (o as { modal?: { title?: unknown } }).modal?.title === "string" &&
      typeof (o as { modal?: { inputLabel?: unknown } }).modal?.inputLabel === "string")))) return null;
  const ids = options.map((o) => (o as { id: string }).id);
  if (new Set(ids).size !== ids.length) return null;
  return { title: r.title, text: r.text, options: options.map((o) => {
    const x = o as { id: string; label: string; modal?: { title: string; inputLabel: string } };
    return { id: x.id, label: x.label, ...(x.modal ? { modal: { title: x.modal.title.slice(0, 100), inputLabel: x.modal.inputLabel.slice(0, 100) } } : {}) };
  }) };
}

/** Caller holds BEGIN IMMEDIATE. The active attempt must already be collected and verified. */
export function pauseMissionForInputIn(db: Db, missionId: string, stepId: string, payload: InteractionPayload, now = Date.now()): string {
  const mission = db.prepare("SELECT status, slack_channel, slack_thread_ts FROM missions WHERE id=?").get(missionId) as
    | { status: string; slack_channel: string | null; slack_thread_ts: string | null }
    | undefined;
  const step = db.prepare("SELECT status FROM step_runs WHERE mission_id=? AND step_id=?").get(missionId, stepId) as { status: string } | undefined;
  if (mission?.status !== "running" || step?.status !== "verifying") throw new Error("입력 대기 전이 시 상태가 변경되었습니다");
  const ix = createInteractionIn(db, {
    kind: payload.options.some((o) => o.modal) ? "form" : "choice",
    targetKind: TARGET_MISSION_INPUT,
    targetId: missionId,
    payload: { ...payload, threadTs: mission.slack_thread_ts, meta: { ...payload.meta, stepId } },
    slackChannel: mission.slack_channel,
    missionId,
    managedByNotice: mission.slack_channel !== null,
    source: "engine",
    dedupeOpen: true,
    expiresAt: now + 7 * 24 * 60 * 60_000,
  }, now);
  appendEvent(db, { missionId, stepId, type: "step.waiting_input", source: "engine", data: { interactionId: ix.id }, at: now });
  db.prepare("UPDATE step_runs SET status='waiting_input' WHERE mission_id=? AND step_id=?").run(missionId, stepId);
  appendEvent(db, { missionId, stepId, type: "mission.waiting_input", source: "engine", data: { interactionId: ix.id }, at: now });
  db.prepare(`UPDATE missions SET status='waiting_input', paused_at=?, runner_pid=NULL, runner_start=NULL,
    runner_token=NULL, runner_lease_at=NULL WHERE id=?`).run(now, missionId);
  return ix.id;
}
