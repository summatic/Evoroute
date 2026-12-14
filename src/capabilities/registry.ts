import { createHash, randomUUID } from "node:crypto";
import { redactIngress } from "../security/redact-ingress.js";
import { appendEvent, tx } from "../db/db.js";
import { listMissions, getMission, listWorkflowDefs } from "../daemon/service.js";
import { requestCancel, submitMission } from "../daemon/queue.js";
import { listSms, approveSmsReply } from "../imsg/store.js";
import { buildBriefing } from "../ops/briefing.js";
import { createInteraction, getInteraction, listInteractions } from "../interactions/store.js";
import { cancelReminderIn, createReminderIn, listReminders, redactReminderMessage, REMINDER_STATUSES } from "../reminders/store.js";
import type { Runner } from "../runner/runner.js";
import { targetAllowed } from "../slack/policy.js";
import { proposeMemoryWrite, validMemoryFile } from "../memory/store.js";
import { beginMemoryApplyIn, finishMemoryApproval, isMemoryApplyTicket } from "../memory/apply.js";
import type { JsonSchema } from "../workflow/types.js";

export const TARGET_CAPABILITY = "capability";
export type CapabilityName = "missions.list" | "missions.status" | "missions.run" | "missions.cancel" |
  "workflows.list" | "sms.list" | "sms.reply" | "briefing.get" | "interactions.list" |
  "reminders.add" | "reminders.list" | "reminders.cancel" | "calendar.create" | "gmail.send" | "memory.propose";
export interface CapabilityDefinition { name: CapabilityName; permission: "read" | "write"; inputSchema: JsonSchema }
const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema =>
  ({ type: "object", properties, required, additionalProperties: false });
const str: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };
const limit: JsonSchema = { type: "integer", minimum: 1, maximum: 50 };

/** Stable catalogue; model output can select a name, never alter its permission. */
export const CAPABILITIES: readonly CapabilityDefinition[] = [
  { name: "missions.list", permission: "read", inputSchema: object({ limit }) },
  { name: "missions.status", permission: "read", inputSchema: object({ id: str }, ["id"]) },
  { name: "missions.run", permission: "write", inputSchema: object({ workflow: str, inputs: { type: "object" } }, ["workflow"]) },
  { name: "missions.cancel", permission: "write", inputSchema: object({ id: str }, ["id"]) },
  { name: "workflows.list", permission: "read", inputSchema: object({}) },
  { name: "sms.list", permission: "read", inputSchema: object({ limit }) },
  { name: "sms.reply", permission: "write", inputSchema: object({ id: str, body: { type: "string", minLength: 1, maxLength: 2000 } }, ["id", "body"]) },
  { name: "briefing.get", permission: "read", inputSchema: object({}) },
  { name: "interactions.list", permission: "read", inputSchema: object({ limit }) },
  { name: "reminders.list", permission: "read", inputSchema: object({ limit, status: { type: "string", minLength: 1, maxLength: 20 } }) },
  {
    name: "reminders.add",
    permission: "write",
    inputSchema: object(
      {
        message: { type: "string", minLength: 1, maxLength: 500 },
        fire_at: { type: "integer", minimum: 1, maximum: 9_999_999_999_999 },
        delay_minutes: { type: "integer", minimum: 1, maximum: 525_600 },
      },
      ["message"],
    ),
  },
  { name: "reminders.cancel", permission: "write", inputSchema: object({ id: str }, ["id"]) },
  { name: "calendar.create", permission: "write", inputSchema: object({ summary: str, description: { type: "string", maxLength: 500 }, start: str, end: str }, ["summary", "start", "end"]) },
  { name: "gmail.send", permission: "write", inputSchema: object({ to: str, subject: str, body: { type: "string", minLength: 1, maxLength: 1000 } }, ["to", "subject", "body"]) },
  { name: "memory.propose", permission: "write", inputSchema: object({ file: str, text: { type: "string", minLength: 1, maxLength: 2000 } }, ["file", "text"]) },
] as const;

export function capability(name: string): CapabilityDefinition | null {
  return CAPABILITIES.find((c) => c.name === name) ?? null;
}

export function validateCapabilityInput(def: CapabilityDefinition, raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${def.name}: 입력은 객체여야 합니다`);
  const input = raw as Record<string, unknown>;
  const schema = def.inputSchema;
  const props = schema.properties ?? {};
  for (const key of schema.required ?? []) if (!(key in input)) throw new Error(`${def.name}: ${key} 필수`);
  for (const [key, value] of Object.entries(input)) {
    const p = props[key];
    if (!p) throw new Error(`${def.name}: 알 수 없는 입력 ${key}`);
    if (p.type === "string" && (typeof value !== "string" || value.length < (p.minLength ?? 0) || value.length > (p.maxLength ?? Infinity)))
      throw new Error(`${def.name}: ${key} 문자열 범위 오류`);
    if (p.type === "integer" && (!Number.isInteger(value) || Number(value) < (p.minimum ?? -Infinity) || Number(value) > (p.maximum ?? Infinity)))
      throw new Error(`${def.name}: ${key} 정수 범위 오류`);
    if (p.type === "object" && (!value || typeof value !== "object" || Array.isArray(value))) throw new Error(`${def.name}: ${key} 객체 필요`);
  }
  if (def.name === "missions.run" && input.inputs !== undefined &&
      !Object.values(input.inputs as Record<string, unknown>).every((v) => typeof v === "string")) throw new Error("missions.run: inputs 값은 문자열이어야 합니다");
  if (def.name === "reminders.add") {
    if (!String(input.message).trim()) throw new Error("reminders.add: message가 비어 있습니다");
    if (input.fire_at === undefined && input.delay_minutes === undefined) {
      throw new Error("reminders.add: fire_at 또는 delay_minutes가 필요합니다");
    }
  }
  if (def.name === "reminders.list" && input.status !== undefined && !(REMINDER_STATUSES as readonly string[]).includes(String(input.status))) {
    throw new Error(`reminders.list: status는 ${REMINDER_STATUSES.join(", ")} 중 하나입니다`);
  }
  if (def.name === "calendar.create") {
    const start = Date.parse(String(input.start));
    const end = Date.parse(String(input.end));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !/([+-]\d\d:\d\d|Z)$/.test(String(input.start)) || !/([+-]\d\d:\d\d|Z)$/.test(String(input.end)))
      throw new Error("calendar.create: 유효한 시간대와 시작·종료 시간이 필요합니다");
  }
  if (def.name === "gmail.send" && (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(String(input.to)) || /[\r\n]/.test(String(input.subject))))
    throw new Error("gmail.send: 수신자 또는 제목 형식 오류");
  if (def.name === "memory.propose" && !validMemoryFile(String(input.file))) throw new Error("memory.propose: 파일 이름 오류");
  return input;
}

export interface CapabilityContext { runner: Runner; user: string; channel: string; threadTs?: string; localApproval?: boolean; wake?: () => void }
export type ReadResult = ReturnType<typeof executeRead>;
export type CapabilityResult = ReadResult | { kind: "approval_required"; interactionId: string };

function readResult<N extends CapabilityName, V>(name: N, value: V) {
  return { kind: "result", name, value } as const;
}

function executeRead(ctx: CapabilityContext, name: CapabilityName, input: Record<string, unknown>) {
  const db = ctx.runner.db;
  switch (name) {
    case "missions.list": return readResult(name, listMissions(db, { limit: input.limit as number | undefined }));
    case "missions.status": {
      const detail = getMission(db, input.id as string);
      if (!detail) return readResult(name, null);
      const m = detail.mission as Record<string, unknown>;
      return readResult(name, { mission: { id: m.id, workflow_id: m.workflow_id, title: m.title,
        status: m.status, end_reason: m.end_reason, created_at: m.created_at,
        started_at: m.started_at, finished_at: m.finished_at },
        steps: detail.steps.map((step) => {
          const s = step as Record<string, unknown>;
          return { step_id: s.step_id, status: s.status, attempts_used: s.attempts_used };
        }) });
    }
    case "workflows.list": return readResult(name, listWorkflowDefs(db).map((w) => ({ id: w.id, version: w.version, latest: w.latest,
      description: w.description, steps: w.steps.map((s) => s.id) })));
    case "sms.list": return readResult(name, listSms(db, { limit: input.limit as number | undefined }).map((s) => ({ id: s.id,
      sender_label: s.sender_label, received_at: s.received_at, urgency: s.urgency, has_draft: s.has_draft })));
    case "briefing.get": return readResult(name, buildBriefing(db));
    case "interactions.list": return readResult(name, listInteractions(db, { limit: input.limit as number | undefined }).interactions
      .map((i) => ({ id: i.id, kind: i.kind, status: i.status, target_kind: i.target_kind, target_id: i.target_id })));
    case "reminders.list": return readResult(name, listReminders(db, {
      ...(input.status ? { status: [input.status as string] } : {}),
      limit: input.limit as number | undefined,
    }).reminders.map((r) => ({
      id: r.id,
      message: redactReminderMessage(r.message),
      fire_at: r.fire_at,
      status: r.status,
      snooze_count: r.snooze_count,
    })));
    default: throw new Error(`읽기 도구가 아닙니다: ${name}`);
  }
}

/** Sole entry point for proposed calls. Every write becomes an approval card. */
export function invokeCapability(ctx: CapabilityContext, name: string, raw: unknown): CapabilityResult {
  const def = capability(name);
  if (!def) throw new Error(`알 수 없는 도구: ${name}`);
  const input = validateCapabilityInput(def, raw);
  if (def.permission === "read") return executeRead(ctx, def.name, input);
  if ((def.name === "calendar.create" || def.name === "gmail.send") && !ctx.runner.cfg.googleEnabled)
    throw new Error("Google 연동이 꺼져 있습니다");
  if (def.name === "memory.propose" && !ctx.runner.cfg.memory.enabled) throw new Error("메모리 기능이 꺼져 있습니다");
  if (ctx.channel !== "local" && !targetAllowed(ctx.runner.cfg.slack, { user: ctx.user, channel: ctx.channel }))
    throw new Error("쓰기 도구 요청 권한이 없습니다");
  const id = randomUUID();
  const safeInput = def.name === "reminders.add"
    ? { ...input, message: redactReminderMessage(String(input.message)) }
    : def.name === "calendar.create"
      ? { ...input, summary: redactIngress(String(input.summary), { max: 200 }).text,
          description: redactIngress(String(input.description ?? ""), { max: 500 }).text }
    : def.name === "gmail.send"
      ? { ...input, subject: redactIngress(String(input.subject), { max: 200 }).text,
          body: redactIngress(String(input.body), { max: 1000 }).text }
    : def.name === "memory.propose"
      ? { ...input, file: String(input.file).normalize("NFC"), text: redactIngress(String(input.text), { max: 2000 }).text }
    : input;
  const memoryHashes = def.name === "memory.propose"
    ? proposeMemoryWrite(ctx.runner.db, ctx.runner.cfg.memory, String(safeInput.file), String(safeInput.text)) : null;
  const preview = JSON.stringify(safeInput);
  if (preview.length > 1800) throw new Error("승인 요청 내용이 너무 깁니다 (최대 1800자)");
  const ix = createInteraction(ctx.runner.db, {
    kind: "approve", targetKind: TARGET_CAPABILITY, targetId: id,
    payload: { title: `${name} 실행 승인`, text: preview, threadTs: ctx.threadTs,
      options: [{ id: "approve", label: "승인", style: "primary" }, { id: "deny", label: "거절", style: "danger" }],
      meta: { name, input: safeInput, inputHash: createHash("sha256").update(preview).digest("hex"), requestedBy: ctx.user,
        ...(memoryHashes ? { memoryBaseHash: memoryHashes.baseHash, memoryFinalHash: memoryHashes.finalHash } : {}) } },
    slackChannel: ctx.channel === "local" ? null : ctx.channel,
    expiresAt: Date.now() + 60 * 60_000,
    source: "daemon",
  });
  return { kind: "approval_required", interactionId: ix.id };
}

/**
 * Called only after the approval interaction was durably answered.
 * memory.propose는 트랜잭션 안에서 적용 의도만 기록하고 티켓을 돌려준다. 바깥 트랜잭션(결정)이 있으면 호출자가 그 커밋 뒤에
 * finishMemoryApproval로 파일을 교체한다. 바깥 트랜잭션이 없으면 여기서 의도 커밋 직후 교체·영수증까지 마친다.
 */
export function executeApprovedCapability(ctx: CapabilityContext, interactionId: string): unknown {
  const db = ctx.runner.db;
  const nested = db.isTransaction;
  const out = tx(db, () => executeApprovedCapabilityIn(ctx, interactionId));
  if (!nested && isMemoryApplyTicket(out)) return finishMemoryApproval(db, ctx.runner.cfg.memory, out).result;
  return out;
}

function executeApprovedCapabilityIn(ctx: CapabilityContext, interactionId: string): unknown {
  const ix = getInteraction(ctx.runner.db, interactionId);
  if (!ix || ix.target_kind !== TARGET_CAPABILITY || ix.status !== "answered" || ix.answer?.action !== "approve")
    throw new Error("승인되지 않은 도구 호출입니다");
  const name = ix.payload.meta?.name;
  const def = capability(typeof name === "string" ? name : "");
  if (!def || def.permission !== "write") throw new Error("쓰기 도구 정보가 유효하지 않습니다");
  const input = validateCapabilityInput(def, ix.payload.meta?.input);
  if (def.name === "memory.propose") {
    const preview = JSON.stringify(input);
    if (ix.payload.text !== preview || ix.payload.meta?.inputHash !== createHash("sha256").update(preview).digest("hex") ||
      redactIngress(String(input.text), { max: 2000 }).text !== input.text)
      throw new Error("메모리 승인 입력 변조");
  }
  const db = ctx.runner.db;
  const requestedBy = typeof ix.payload.meta?.requestedBy === "string" ? ix.payload.meta.requestedBy : ctx.user;
  const approvedLocally = ctx.localApproval === true;
  const prior = db.prepare("SELECT data_json FROM events WHERE type='capability.executed' AND json_extract(data_json,'$.interactionId')=? ORDER BY seq DESC LIMIT 1")
    .get(interactionId) as { data_json: string } | undefined;
  if (prior) return (JSON.parse(prior.data_json) as { result: unknown }).result;
  const slackChannel = ix.slack_channel && ix.slack_channel !== "local" ? ix.slack_channel : null;
  let result: unknown;
  switch (def.name) {
    case "missions.run": result = submitMission(ctx.runner, { workflow: input.workflow as string, inputs: (input.inputs ?? {}) as Record<string, string>,
      source: slackChannel ? "slack" : "web",
      ...(slackChannel ? { slack: { user: requestedBy, channel: slackChannel } } : {}) }); break;
    case "missions.cancel": result = requestCancel(db, input.id as string, approvedLocally ? "web" : "slack",
      approvedLocally ? undefined : { user: ix.decided_by ?? ctx.user, channel: slackChannel ?? ctx.channel }); break;
    case "sms.reply": result = ctx.runner.cfg.sms.enabled
      ? approveSmsReply(db, ctx.runner.cfg.slack, { smsId: input.id as string, body: input.body as string, draft: false,
          user: ix.decided_by ?? ctx.user, channel: approvedLocally ? "local" : slackChannel ?? ctx.channel,
          ...(approvedLocally ? { trustedLocal: true } : {}) })
      : { ok: false, code: "sms_disabled", message: "문자 연동이 꺼져 있습니다" }; break;
    case "reminders.add": {
      const now = Date.now();
      const fireAt = typeof input.fire_at === "number" ? input.fire_at : now + Number(input.delay_minutes) * 60_000;
      const created = createReminderIn(db, {
        channel: approvedLocally ? "local" : (slackChannel ?? ctx.channel),
        threadTs: ix.payload.threadTs ?? null,
        requestedBy,
        message: String(input.message),
        fireAt,
        source: approvedLocally ? "web" : "slack",
      }, now);
      result = { id: created.id, message: created.message, fire_at: created.fire_at, status: created.status };
      break;
    }
    case "reminders.cancel": {
      const canceled = cancelReminderIn(db, input.id as string, {
        by: ix.decided_by ?? ctx.user,
        source: approvedLocally ? "web" : "slack",
      });
      result = canceled.ok
        ? { ok: true, id: canceled.reminder.id, status: canceled.reminder.status, changed: canceled.changed }
        : canceled;
      break;
    }
    case "calendar.create":
    case "gmail.send":
      if (!ctx.runner.cfg.googleEnabled) throw new Error("Google 연동이 꺼져 있습니다");
      result = { queued: true };
      break;
    case "memory.propose": {
      const base = ix.payload.meta?.memoryBaseHash;
      const final = ix.payload.meta?.memoryFinalHash;
      if (typeof base !== "string" || typeof final !== "string" || !/^[a-f0-9]{64}$/.test(base) || !/^[a-f0-9]{64}$/.test(final))
        throw new Error("메모리 승인 해시 오류");
      // 의도(file·기준·결과 해시)를 approved_effects에 남기고 실행권만 잡는다. 파일 교체와 영수증(capability.executed 포함)은
      // 이 트랜잭션이 커밋된 뒤 apply.ts가 쓰기 잠금 안에서 한다.
      return beginMemoryApplyIn(db, ctx.runner.cfg.memory, { interactionId, file: String(input.file), text: String(input.text),
        baseHash: base, finalHash: final });
    }
    default: throw new Error("쓰기 도구가 아닙니다");
  }
  const safeResult = def.name === "sms.reply" && result && typeof result === "object"
    ? { ok: (result as { ok: boolean }).ok, replyId: (result as { replyId?: string }).replyId ?? null }
    : result;
  appendEvent(db, { type: "capability.executed", source: "daemon", data: { interactionId, name: def.name, result: safeResult } });
  ctx.wake?.();
  return result;
}
