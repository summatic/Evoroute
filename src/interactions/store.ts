import { appendEvent, type Db, type EventInput, tx } from "../db/db.js";
import { combineOpsRedactor } from "../ops/redact.js";
import {
  INTERACTION_CREATED,
  INTERACTION_EXPIRED,
  INTERACTION_KINDS,
  INTERACTION_STATUSES,
  INTERACTION_UPDATED,
  type InteractionAnswer,
  InteractionInputError,
  type InteractionKind,
  type InteractionPayload,
  type InteractionRow,
  type InteractionStatus,
  type InteractionView,
  TARGET_MISSION_INPUT,
  TARGET_MISSION_QUOTA,
  TARGET_REMINDER,
  TARGET_SMS,
} from "./types.js";

/**
 * 범용 interactions 저장소(DB v7).
 *
 * 불변식
 *  - 상태 전이(open → answered | expired | canceled)는 반드시 SQLite 쓰기 트랜잭션 안에서 조건부 UPDATE로 수행하고
 *    generation을 1 증가시킨다. changes === 1일 때만 호출부가 부수 효과를 실행한다.
 *  - 연타·재전달·만료 경합이 들어와도 정확히 1회만 결정된다.
 */

export const INTERACTION_LIST_LIMIT = 50;
export const INTERACTION_LIST_MAX = 200;

function nextInteractionId(db: Db): string {
  const row = db
    .prepare("SELECT id FROM interactions WHERE id GLOB 'ix_[0-9][0-9][0-9][0-9][0-9][0-9]*' ORDER BY length(id) DESC, id DESC LIMIT 1")
    .get() as { id: string } | undefined;
  const n = row ? Number(row.id.slice(3)) + 1 : 1;
  return `ix_${String(n).padStart(6, "0")}`;
}

function parseJson<T>(raw: string | null): T | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function toInteractionView(row: InteractionRow): InteractionView {
  const payload = parseJson<InteractionPayload>(row.payload_json) ?? { title: "", text: "", options: [] };
  const answer = parseJson<InteractionAnswer>(row.answer_json);
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    target_kind: row.target_kind,
    target_id: row.target_id,
    payload: {
      title: String(payload.title ?? ""),
      text: String(payload.text ?? ""),
      options: Array.isArray(payload.options) ? payload.options : [],
      ...(payload.threadTs !== undefined ? { threadTs: payload.threadTs } : {}),
      ...(payload.meta !== undefined ? { meta: payload.meta } : {}),
    },
    answer,
    slack_channel: row.slack_channel,
    slack_ts: row.slack_ts,
    generation: Number(row.generation),
    expires_at: row.expires_at,
    decided_by: row.decided_by,
    decided_at: row.decided_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export interface CreateInteractionInput {
  kind: InteractionKind;
  targetKind: string;
  targetId: string;
  payload: InteractionPayload;
  slackChannel?: string | null;
  expiresAt?: number | null;
  /** 같은 (targetKind, targetId)에 이미 open 행이 있으면 새로 만들지 않고 기존 행을 돌려준다. */
  dedupeOpen?: boolean;
  /** 이벤트 기록 시 연결할 missionId */
  missionId?: string | null;
  source?: EventInput["source"];
  /**
   * true이면 별도 알림 이벤트(예: sms.notify, mission.waiting_quota)가 이 카드 게시를 함께 담당하므로
   * SlackBridge가 interaction.created로 중복 게시하지 않도록 표식을 남긴다.
   */
  managedByNotice?: boolean;
}

export interface CreateInteractionResult {
  id: string;
  created: boolean;
  interaction: InteractionView;
}

/** 활성 쓰기 트랜잭션 안에서 호출한다. */
export function createInteractionIn(db: Db, input: CreateInteractionInput, now = Date.now()): CreateInteractionResult {
  if (!INTERACTION_KINDS.includes(input.kind)) {
    throw new InteractionInputError("bad_kind", `지원하지 않는 interaction kind: ${String(input.kind)}`);
  }
  if (!input.targetKind.trim() || !input.targetId.trim()) {
    throw new InteractionInputError("bad_target", "targetKind와 targetId가 필요합니다");
  }
  if (input.dedupeOpen) {
    const existing = db
      .prepare("SELECT * FROM interactions WHERE target_kind=? AND target_id=? AND status='open' ORDER BY created_at DESC, id DESC LIMIT 1")
      .get(input.targetKind, input.targetId) as unknown as InteractionRow | undefined;
    if (existing) {
      return { id: existing.id, created: false, interaction: toInteractionView(existing) };
    }
  }
  const id = nextInteractionId(db);
  const expiresAt = input.expiresAt ?? null;
  const slackChannel = input.slackChannel ?? null;
  const payloadJson = JSON.stringify(input.payload);
  db.prepare(`
    INSERT INTO interactions
      (id, kind, status, target_kind, target_id, payload_json, answer_json, slack_channel, slack_ts, generation, expires_at, decided_by, decided_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,NULL,?,?,0,?,NULL,NULL,?,?)
  `).run(id, input.kind, "open", input.targetKind, input.targetId, payloadJson, slackChannel, null, expiresAt, now, now);
  appendEvent(db, {
    missionId: input.missionId ?? (input.targetKind === TARGET_MISSION_QUOTA ? input.targetId : null),
    type: INTERACTION_CREATED,
    source: input.source ?? "daemon",
    data: {
      interactionId: id,
      kind: input.kind,
      targetKind: input.targetKind,
      targetId: input.targetId,
      channel: slackChannel,
      managedByNotice: input.managedByNotice === true,
    },
    at: now,
  });
  const row = db.prepare("SELECT * FROM interactions WHERE id=?").get(id) as unknown as InteractionRow;
  return { id, created: true, interaction: toInteractionView(row) };
}

export function createInteraction(db: Db, input: CreateInteractionInput, now = Date.now()): CreateInteractionResult {
  return tx(db, () => createInteractionIn(db, input, now));
}

export function getInteraction(db: Db, id: string): InteractionView | null {
  const row = db.prepare("SELECT * FROM interactions WHERE id=?").get(id) as unknown as InteractionRow | undefined;
  return row ? toInteractionView(row) : null;
}

export interface InteractionFilter {
  status?: string[];
  targetKind?: string;
  targetId?: string;
  limit?: number;
}

export function listInteractions(db: Db, filter: InteractionFilter = {}): { interactions: InteractionView[] } {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (filter.status && filter.status.length > 0) {
    const statuses = filter.status.map((s) => s.trim()).filter(Boolean);
    for (const s of statuses) {
      if (!(INTERACTION_STATUSES as readonly string[]).includes(s)) {
        throw new InteractionInputError("bad_status", `status는 ${INTERACTION_STATUSES.join(", ")} 중 하나입니다`);
      }
    }
    if (statuses.length > 0) {
      where.push(`status IN (${statuses.map(() => "?").join(",")})`);
      args.push(...statuses);
    }
  }
  if (filter.targetKind) {
    where.push("target_kind = ?");
    args.push(filter.targetKind);
  }
  if (filter.targetId) {
    where.push("target_id = ?");
    args.push(filter.targetId);
  }
  const limit = filter.limit ?? INTERACTION_LIST_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > INTERACTION_LIST_MAX) {
    throw new InteractionInputError("bad_limit", `limit은 1~${INTERACTION_LIST_MAX} 정수입니다`);
  }
  const rows = db
    .prepare(`SELECT * FROM interactions ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(...args, limit) as unknown as InteractionRow[];
  return { interactions: rows.map(toInteractionView) };
}

/**
 * Slack 카드 게시 성공 직후 (slack_channel, slack_ts)를 기록한다.
 * 활성 트랜잭션 안에서 호출한다.
 */
export function recordInteractionMessageIn(
  db: Db,
  interactionId: string,
  channel: string,
  ts: string,
  now: number,
): InteractionView | null {
  db.prepare("UPDATE interactions SET slack_channel=?, slack_ts=?, updated_at=? WHERE id=? AND slack_ts IS NULL")
    .run(channel, ts, now, interactionId);
  return getInteraction(db, interactionId);
}

export function recordInteractionMessage(
  db: Db,
  interactionId: string,
  channel: string,
  ts: string,
  now = Date.now(),
): InteractionView | null {
  return tx(db, () => recordInteractionMessageIn(db, interactionId, channel, ts, now));
}

export type AtomicDecideResult =
  | { won: true; interaction: InteractionView }
  | { won: false; reason: "not_found" | "already_closed" | "expired"; interaction: InteractionView | null };

function missionIdForTarget(targetKind: string, targetId: string): string | null {
  return targetKind === TARGET_MISSION_QUOTA || targetKind === TARGET_MISSION_INPUT ? targetId : null;
}

function expireReminderIn(db: Db, reminderId: string, now: number): void {
  const ch = db
    .prepare("UPDATE reminders SET status='canceled', updated_at=? WHERE id=? AND status='notified'")
    .run(now, reminderId);
  if (Number(ch.changes) === 1) {
    appendEvent(db, { type: "reminder.expired", source: "daemon", data: { reminderId }, at: now });
  }
}

function expireMissionInputIn(db: Db, missionId: string, now: number): void {
  const m = db.prepare("SELECT paused_at FROM missions WHERE id=? AND status='waiting_input'").get(missionId) as
    | { paused_at: number | null }
    | undefined;
  if (!m) return;
  const addedPause = m.paused_at !== null ? Math.max(0, now - m.paused_at) : 0;
  db.prepare("UPDATE missions SET status='failed', end_reason='input_expired', finished_at=?, paused_ms=paused_ms+?, paused_at=NULL WHERE id=? AND status='waiting_input'")
    .run(now, addedPause, missionId);
  db.prepare("UPDATE step_runs SET status='failed', finished_at=? WHERE mission_id=? AND status='waiting_input'").run(now, missionId);
  appendEvent(db, { missionId, type: "mission.failed", source: "daemon", data: { reason: "input_expired" }, at: now });
}

/**
 * 원자적 결정 전이. 반드시 BEGIN IMMEDIATE 트랜잭션 안에서 호출한다.
 * changes === 1일 때만 호출부가 부수 효과를 실행해야 한다.
 */
export function decideAtomicIn(
  db: Db,
  args: { id: string; answer: InteractionAnswer; decidedBy: string; now: number },
): AtomicDecideResult {
  const ch = db
    .prepare(`
      UPDATE interactions
      SET status='answered', answer_json=?, decided_by=?, decided_at=?, generation=generation+1, updated_at=?
      WHERE id=? AND status='open' AND (expires_at IS NULL OR expires_at > ?)
    `)
    .run(JSON.stringify(args.answer), args.decidedBy, args.now, args.now, args.id, args.now);
  if (Number(ch.changes) === 1) {
    return { won: true, interaction: getInteraction(db, args.id)! };
  }
  const cur = getInteraction(db, args.id);
  if (!cur) return { won: false, reason: "not_found", interaction: null };
  if (cur.status === "open" && cur.expires_at !== null && cur.expires_at <= args.now) {
    const exp = db
      .prepare(`
        UPDATE interactions
        SET status='expired', generation=generation+1, updated_at=?
        WHERE id=? AND status='open' AND expires_at IS NOT NULL AND expires_at <= ?
      `)
      .run(args.now, args.id, args.now);
    const after = getInteraction(db, args.id)!;
    if (Number(exp.changes) === 1) {
      appendEvent(db, {
        missionId: missionIdForTarget(after.target_kind, after.target_id),
        type: INTERACTION_EXPIRED,
        source: "daemon",
        data: {
          interactionId: after.id,
          targetKind: after.target_kind,
          targetId: after.target_id,
          generation: after.generation,
          status: "expired",
        },
        at: args.now,
      });
      if (after.target_kind === TARGET_MISSION_INPUT) {
        expireMissionInputIn(db, after.target_id, args.now);
      } else if (after.target_kind === TARGET_REMINDER) {
        expireReminderIn(db, after.target_id, args.now);
      }
    }
    return { won: false, reason: "expired", interaction: after };
  }
  return { won: false, reason: "already_closed", interaction: cur };
}

/**
 * 만료된 open interactions를 expired로 전이하고 Slack 카드 갱신 이벤트(interaction.expired)를 남긴다.
 */
export function expireInteractionsIn(db: Db, now = Date.now(), limit = 100): string[] {
  const rows = db
    .prepare("SELECT id, target_kind, target_id, generation FROM interactions WHERE status='open' AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at LIMIT ?")
    .all(now, limit) as { id: string; target_kind: string; target_id: string; generation: number }[];
  const expired: string[] = [];
  for (const r of rows) {
    const ch = db
      .prepare("UPDATE interactions SET status='expired', generation=generation+1, updated_at=? WHERE id=? AND status='open' AND expires_at IS NOT NULL AND expires_at <= ?")
      .run(now, r.id, now);
    if (Number(ch.changes) !== 1) continue;
    appendEvent(db, {
      missionId: missionIdForTarget(r.target_kind, r.target_id),
      type: INTERACTION_EXPIRED,
      source: "daemon",
      data: {
        interactionId: r.id,
        targetKind: r.target_kind,
        targetId: r.target_id,
        generation: r.generation + 1,
        status: "expired",
      },
      at: now,
    });
    if (r.target_kind === TARGET_MISSION_INPUT) {
      expireMissionInputIn(db, r.target_id, now);
    } else if (r.target_kind === TARGET_REMINDER) {
      expireReminderIn(db, r.target_id, now);
    }
    expired.push(r.id);
  }
  return expired;
}

/**
 * HTTP API 응답용 읽기 시점 재마스킹(/api/sms·/api/alerts와 일관된 정책).
 *  - payload.title/text·modal.initialValue·answer.note·answer.value의 비밀·토큰·URL을 다시 가린다.
 *  - target_kind='sms'인 경우 승인 답장 원문(answer.value)은 API 응답에 노출하지 않는다.
 */
export function sanitizeInteractionForApi(v: InteractionView): InteractionView {
  const mask = combineOpsRedactor();
  const options = v.payload.options.map((o) => ({
    ...o,
    ...(o.modal
      ? {
          modal: {
            ...o.modal,
            ...(o.modal.initialValue !== undefined ? { initialValue: mask(o.modal.initialValue) } : {}),
          },
        }
      : {}),
  }));
  const answer: InteractionAnswer | null = v.answer
    ? {
        action: v.answer.action,
        ...(v.target_kind !== TARGET_SMS && v.answer.value !== undefined ? { value: mask(v.answer.value) } : {}),
        ...(v.answer.note !== undefined ? { note: mask(v.answer.note) } : {}),
      }
    : null;
  return {
    ...v,
    payload: {
      ...v.payload,
      title: mask(v.payload.title),
      text: mask(v.payload.text),
      options,
    },
    answer,
  };
}

export function expireInteractions(db: Db, now = Date.now(), limit = 100): string[] {
  // 만료 대상이 없으면 쓰기 잠금(BEGIN IMMEDIATE)을 잡지 않는다(읽기 사전 확인).
  const due = db
    .prepare("SELECT 1 FROM interactions WHERE status='open' AND expires_at IS NOT NULL AND expires_at <= ? LIMIT 1")
    .get(now);
  if (!due) return [];
  return tx(db, () => expireInteractionsIn(db, now, limit));
}

export interface CloseTargetOptions {
  status: "answered" | "canceled";
  answer?: InteractionAnswer;
  reason?: string;
  decidedBy: string;
  source?: EventInput["source"];
  now: number;
}

/**
 * 특정 대상(target_kind, target_id)의 열린 interactions를 일괄 닫고 카드 갱신 이벤트(interaction.updated)를 남긴다.
 * 반드시 활성 쓰기 트랜잭션 안에서 호출한다.
 */
export function closeOpenInteractionsForTargetIn(
  db: Db,
  targetKind: string,
  targetId: string,
  opts: CloseTargetOptions,
): string[] {
  const rows = db
    .prepare("SELECT id, generation FROM interactions WHERE target_kind=? AND target_id=? AND status='open' ORDER BY created_at, id")
    .all(targetKind, targetId) as { id: string; generation: number }[];
  const answer: InteractionAnswer = opts.answer ?? {
    action: opts.status === "canceled" ? "canceled" : "external",
    ...(opts.reason ? { note: opts.reason } : {}),
  };
  const answerJson = JSON.stringify(answer);
  const closed: string[] = [];
  for (const r of rows) {
    const ch = db
      .prepare(`
        UPDATE interactions
        SET status=?, answer_json=?, decided_by=?, decided_at=?, generation=generation+1, updated_at=?
        WHERE id=? AND status='open'
      `)
      .run(opts.status, answerJson, opts.decidedBy, opts.now, opts.now, r.id);
    if (Number(ch.changes) !== 1) continue;
    appendEvent(db, {
      missionId: missionIdForTarget(targetKind, targetId),
      type: INTERACTION_UPDATED,
      source: opts.source ?? "daemon",
      data: {
        interactionId: r.id,
        targetKind,
        targetId,
        status: opts.status,
        generation: r.generation + 1,
        decidedBy: opts.decidedBy,
        ...(opts.reason ? { reason: opts.reason } : {}),
      },
      at: opts.now,
    });
    closed.push(r.id);
  }
  return closed;
}
