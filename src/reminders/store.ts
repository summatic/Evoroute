import { holdsDaemonLease } from "../daemon/queue.js";
import { appendEvent, type Db, type EventInput, tx } from "../db/db.js";
import { closeOpenInteractionsForTargetIn, createInteractionIn } from "../interactions/store.js";
import { type InteractionOption, TARGET_REMINDER } from "../interactions/types.js";
import { redactIngress } from "../security/redact-ingress.js";
import { isValidTs, SLACK_CHANNEL_ID } from "../slack/policy.js";

/**
 * 동적 리마인더 저장소·1분 틱 발송·스누즈 엔진 (DB v9, mission-10 Stage 3-A).
 *
 * 핵심 보안 불변식:
 *  - src/ops/scheduler.ts의 config.json 신뢰 경계와 물리적으로 분리된 알림 전용 테이블(reminders)만 다룬다.
 *  - 명령 실행(spawn)·워크플로우 접수(submitMission) 경로를 전혀 갖지 않으며 순수 알림 텍스트만 저장·전달한다.
 *  - message는 저장 시점과 발송 시점 양쪽에서 redactIngress를 적용해 OTP·토큰·비밀·URL을 선마스킹한다.
 */

export type ReminderStatus = "scheduled" | "notified" | "done" | "canceled";
export const REMINDER_STATUSES: readonly ReminderStatus[] = ["scheduled", "notified", "done", "canceled"];

export const REMINDER_MESSAGE_MAX = 500;
export const MAX_SNOOZE_COUNT = 10;
export const SNOOZE_15M_MS = 15 * 60_000;
export const SNOOZE_60M_MS = 60 * 60_000;
export const REMINDER_INTERACTION_TTL_MS = 7 * 24 * 60 * 60_000;
export const MAX_OPEN_REMINDERS = 200;
export const REMINDER_LIST_LIMIT = 50;
export const REMINDER_LIST_MAX = 200;

export interface ReminderRow {
  id: string;
  channel: string;
  thread_ts: string | null;
  requested_by: string;
  message: string;
  fire_at: number;
  status: ReminderStatus;
  snooze_count: number;
  interaction_id: string | null;
  created_at: number;
  updated_at: number;
}

export class ReminderInputError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function nextReminderId(db: Db): string {
  const row = db
    .prepare("SELECT id FROM reminders WHERE id GLOB 'rem_[0-9][0-9][0-9][0-9][0-9][0-9]*' ORDER BY length(id) DESC, id DESC LIMIT 1")
    .get() as { id: string } | undefined;
  const n = row ? Number(row.id.slice(4)) + 1 : 1;
  return `rem_${String(n).padStart(6, "0")}`;
}

/** 저장·발송 양쪽에서 공통 적용하는 마스킹 경계 */
export function redactReminderMessage(raw: string): string {
  return redactIngress(raw, { max: REMINDER_MESSAGE_MAX }).text.trim();
}

export interface CreateReminderInput {
  channel: string;
  threadTs?: string | null;
  requestedBy: string;
  message: string;
  fireAt: number;
  source?: EventInput["source"];
}

/** 활성 쓰기 트랜잭션 안에서 리마인더를 등록한다. */
export function createReminderIn(db: Db, input: CreateReminderInput, now = Date.now()): ReminderRow {
  const channel = input.channel.trim();
  if (!channel || channel.length > 80 || (channel !== "local" && !SLACK_CHANNEL_ID.test(channel))) {
    throw new ReminderInputError("bad_channel", "유효한 알림 채널이 필요합니다");
  }
  const requestedBy = input.requestedBy.trim();
  if (!requestedBy || requestedBy.length > 80) {
    throw new ReminderInputError("bad_user", "요청자 정보가 필요합니다");
  }
  const threadTs = input.threadTs ? input.threadTs.trim() : null;
  if (threadTs !== null && !isValidTs(threadTs)) {
    throw new ReminderInputError("bad_thread_ts", "thread_ts 형식이 올바르지 않습니다");
  }
  if (!Number.isFinite(input.fireAt) || !Number.isInteger(input.fireAt) || input.fireAt <= 0) {
    throw new ReminderInputError("bad_fire_at", "유효한 발송 시각(fire_at)이 필요합니다");
  }
  const safeMessage = redactReminderMessage(input.message);
  if (!safeMessage) {
    throw new ReminderInputError("bad_message", "리마인더 내용을 입력하세요");
  }
  const openCount = (
    db.prepare("SELECT count(*) AS n FROM reminders WHERE status IN ('scheduled','notified')").get() as { n: number }
  ).n;
  if (openCount >= MAX_OPEN_REMINDERS) {
    throw new ReminderInputError("limit_exceeded", `활성 리마인더 상한(${MAX_OPEN_REMINDERS}건)에 도달했습니다`);
  }

  const id = nextReminderId(db);
  db.prepare(`
    INSERT INTO reminders (id, channel, thread_ts, requested_by, message, fire_at, status, snooze_count, interaction_id, created_at, updated_at)
    VALUES (?,?,?,?,?,?,'scheduled',0,NULL,?,?)
  `).run(id, channel, threadTs, requestedBy, safeMessage, input.fireAt, now, now);

  appendEvent(db, {
    type: "reminder.created",
    source: input.source ?? "daemon",
    data: {
      reminderId: id,
      channel,
      requestedBy,
      fireAt: input.fireAt,
    },
    at: now,
  });

  return db.prepare("SELECT * FROM reminders WHERE id=?").get(id) as unknown as ReminderRow;
}

export function createReminder(db: Db, input: CreateReminderInput, now = Date.now()): ReminderRow {
  return tx(db, () => createReminderIn(db, input, now));
}

export function getReminder(db: Db, id: string): ReminderRow | null {
  const row = db.prepare("SELECT * FROM reminders WHERE id=?").get(id) as unknown as ReminderRow | undefined;
  return row ?? null;
}

export interface ReminderFilter {
  status?: string[];
  channel?: string;
  requestedBy?: string;
  limit?: number;
}

export function listReminders(db: Db, filter: ReminderFilter = {}): { reminders: ReminderRow[] } {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (filter.status && filter.status.length > 0) {
    const statuses = filter.status.map((s) => s.trim()).filter(Boolean);
    for (const s of statuses) {
      if (!(REMINDER_STATUSES as readonly string[]).includes(s)) {
        throw new ReminderInputError("bad_status", `status는 ${REMINDER_STATUSES.join(", ")} 중 하나입니다`);
      }
    }
    if (statuses.length > 0) {
      where.push(`status IN (${statuses.map(() => "?").join(",")})`);
      args.push(...statuses);
    }
  }
  if (filter.channel) {
    where.push("channel = ?");
    args.push(filter.channel);
  }
  if (filter.requestedBy) {
    where.push("requested_by = ?");
    args.push(filter.requestedBy);
  }
  const limit = filter.limit ?? REMINDER_LIST_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > REMINDER_LIST_MAX) {
    throw new ReminderInputError("bad_limit", `limit은 1~${REMINDER_LIST_MAX} 정수입니다`);
  }
  const rows = db
    .prepare(`
      SELECT * FROM reminders
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY CASE status WHEN 'scheduled' THEN 0 WHEN 'notified' THEN 1 ELSE 2 END, fire_at ASC, id ASC
      LIMIT ?
    `)
    .all(...args, limit) as unknown as ReminderRow[];
  return { reminders: rows };
}

export type CancelReminderResult =
  | { ok: true; reminder: ReminderRow; changed: boolean }
  | { ok: false; code: "not_found"; message: string };

/** 활성 쓰기 트랜잭션 안에서 리마인더를 취소한다. done/canceled 상태는 멱등 처리한다. */
export function cancelReminderIn(
  db: Db,
  id: string,
  opts: { by: string; source?: EventInput["source"]; now?: number },
): CancelReminderResult {
  const now = opts.now ?? Date.now();
  const row = getReminder(db, id);
  if (!row) {
    return { ok: false, code: "not_found", message: `리마인더 없음: ${id}` };
  }
  if (row.status === "done" || row.status === "canceled") {
    return { ok: true, reminder: row, changed: false };
  }
  db.prepare("UPDATE reminders SET status='canceled', updated_at=? WHERE id=? AND status IN ('scheduled','notified')")
    .run(now, id);
  closeOpenInteractionsForTargetIn(db, TARGET_REMINDER, id, {
    status: "canceled",
    reason: "리마인더 취소됨",
    decidedBy: opts.by,
    source: opts.source ?? "daemon",
    now,
  });
  appendEvent(db, {
    type: "reminder.canceled",
    source: opts.source ?? "daemon",
    data: { reminderId: id, by: opts.by },
    at: now,
  });
  return { ok: true, reminder: getReminder(db, id)!, changed: true };
}

export function cancelReminder(
  db: Db,
  id: string,
  opts: { by: string; source?: EventInput["source"]; now?: number },
): CancelReminderResult {
  return tx(db, () => cancelReminderIn(db, id, opts));
}

export interface FiredReminder {
  reminderId: string;
  interactionId: string;
  channel: string;
  message: string;
  snoozeCount: number;
}

export interface FireDueRemindersOptions {
  now?: number;
  limit?: number;
  leaseToken?: string | null;
}

/**
 * fire_at <= now 인 scheduled 리마인더를 원자적으로 notified 전이하고
 * interactions(kind='choice', target_kind='reminder', target_id=reminderId) 카드를 생성한다.
 * 발송 시점에도 redactIngress를 재적용하며, 어떤 명령이나 워크플로우도 실행하지 않는다.
 */
export function fireDueReminders(db: Db, opts: FireDueRemindersOptions = {}): FiredReminder[] {
  const now = opts.now ?? Date.now();
  const limit = Math.max(1, Math.min(100, opts.limit ?? 50));

  // 도래한 항목이 없으면 쓰기 잠금(BEGIN IMMEDIATE)을 잡지 않는다.
  const hasDue = db
    .prepare("SELECT 1 FROM reminders WHERE status='scheduled' AND fire_at <= ? LIMIT 1")
    .get(now);
  if (!hasDue) return [];

  return tx(db, () => {
    if (opts.leaseToken && !holdsDaemonLease(db, opts.leaseToken)) return [];
    const due = db
      .prepare("SELECT * FROM reminders WHERE status='scheduled' AND fire_at <= ? ORDER BY fire_at ASC, id ASC LIMIT ?")
      .all(now, limit) as unknown as ReminderRow[];
    const fired: FiredReminder[] = [];

    for (const row of due) {
      const ch = db
        .prepare("UPDATE reminders SET status='notified', updated_at=? WHERE id=? AND status='scheduled' AND fire_at <= ?")
        .run(now, row.id, now);
      if (Number(ch.changes) !== 1) continue;

      const safeMessage = redactReminderMessage(row.message) || "(내용 없음)";
      const atSnoozeCap = row.snooze_count >= MAX_SNOOZE_COUNT;
      const snoozeNote = atSnoozeCap
        ? `\n_(스누즈 상한 ${MAX_SNOOZE_COUNT}/${MAX_SNOOZE_COUNT}회 도달 — 완료만 가능)_`
        : row.snooze_count > 0
          ? `\n_(스누즈 ${row.snooze_count}/${MAX_SNOOZE_COUNT}회)_`
          : "";
      const options: InteractionOption[] = atSnoozeCap
        ? [{ id: "done", label: "완료", style: "primary" }]
        : [
            { id: "done", label: "완료", style: "primary" },
            { id: "snooze_15m", label: "15분" },
            { id: "snooze_60m", label: "1시간" },
          ];
      const ix = createInteractionIn(
        db,
        {
          kind: "choice",
          targetKind: TARGET_REMINDER,
          targetId: row.id,
          payload: {
            title: "⏰ 리마인더",
            text: `${safeMessage}${snoozeNote}`,
            options,
            ...(row.thread_ts ? { threadTs: row.thread_ts } : {}),
            meta: {
              reminderId: row.id,
              snoozeCount: row.snooze_count,
              fireAt: row.fire_at,
            },
          },
          slackChannel: row.channel === "local" ? null : row.channel,
          expiresAt: now + REMINDER_INTERACTION_TTL_MS,
          source: "ops",
        },
        now,
      );

      db.prepare("UPDATE reminders SET interaction_id=?, updated_at=? WHERE id=?").run(ix.id, now, row.id);
      appendEvent(db, {
        type: "reminder.notified",
        source: "ops",
        data: {
          reminderId: row.id,
          interactionId: ix.id,
          channel: row.channel,
          snoozeCount: row.snooze_count,
        },
        at: now,
      });

      fired.push({
        reminderId: row.id,
        interactionId: ix.id,
        channel: row.channel,
        message: safeMessage,
        snoozeCount: row.snooze_count,
      });
    }
    return fired;
  });
}

export type ReminderDecisionOutcome =
  | { ok: true; note: string; data: Record<string, unknown> }
  | { ok: false; code: "not_found" | "invalid_action" | "conflict"; message: string };

/**
 * interactions 결정 트랜잭션(decideInteraction) 안에서 리마인더 상태를 원자적으로 갱신한다.
 *  - done: status='done' (이미 done/canceled면 멱등 처리)
 *  - snooze_15m / snooze_60m: fire_at=now+delta, status='scheduled', snooze_count+=1
 *    (스누즈 상한 도달 시 conflict 반환 → 트랜잭션 롤백해 카드를 open 유지; 이미 done/canceled면 재개 없이 멱등 처리)
 */
export function applyReminderDecisionIn(
  db: Db,
  args: {
    reminderId: string;
    interactionId: string;
    action: string;
    decidedBy: string;
    source: EventInput["source"];
    now: number;
  },
): ReminderDecisionOutcome {
  const row = getReminder(db, args.reminderId);
  if (!row) {
    return { ok: false, code: "not_found", message: `리마인더 없음: ${args.reminderId}` };
  }

  if (args.action === "done") {
    if (row.status === "done") {
      return {
        ok: true,
        note: "이미 완료된 리마인더입니다",
        data: { reminderId: row.id, status: "done", idempotent: true },
      };
    }
    if (row.status === "canceled") {
      return {
        ok: true,
        note: "이미 취소된 리마인더입니다",
        data: { reminderId: row.id, status: "canceled", idempotent: true },
      };
    }
    db.prepare("UPDATE reminders SET status='done', updated_at=? WHERE id=? AND status IN ('scheduled','notified')")
      .run(args.now, row.id);
    appendEvent(db, {
      type: "reminder.done",
      source: args.source,
      data: { reminderId: row.id, interactionId: args.interactionId, decidedBy: args.decidedBy },
      at: args.now,
    });
    return {
      ok: true,
      note: "리마인더를 완료 처리했습니다",
      data: { reminderId: row.id, status: "done" },
    };
  }

  if (args.action === "snooze_15m" || args.action === "snooze_60m") {
    if (row.status === "done" || row.status === "canceled") {
      return {
        ok: true,
        note: `이미 종료된 리마인더입니다 (${row.status})`,
        data: { reminderId: row.id, status: row.status, idempotent: true },
      };
    }
    if (row.snooze_count >= MAX_SNOOZE_COUNT) {
      return {
        ok: false,
        code: "conflict",
        message: `스누즈 최대 횟수(${MAX_SNOOZE_COUNT}회)에 도달했습니다. 완료를 선택해 주세요`,
      };
    }
    const deltaMs = args.action === "snooze_15m" ? SNOOZE_15M_MS : SNOOZE_60M_MS;
    const nextFireAt = args.now + deltaMs;
    const nextCount = row.snooze_count + 1;
    db.prepare(`
      UPDATE reminders
      SET fire_at=?, status='scheduled', snooze_count=snooze_count+1, interaction_id=NULL, updated_at=?
      WHERE id=? AND status IN ('scheduled','notified')
    `).run(nextFireAt, args.now, row.id);
    appendEvent(db, {
      type: "reminder.snoozed",
      source: args.source,
      data: {
        reminderId: row.id,
        interactionId: args.interactionId,
        action: args.action,
        deltaMs,
        fireAt: nextFireAt,
        snoozeCount: nextCount,
        decidedBy: args.decidedBy,
      },
      at: args.now,
    });
    const label = args.action === "snooze_15m" ? "15분" : "1시간";
    return {
      ok: true,
      note: `${label} 뒤로 미뤘습니다 (${nextCount}/${MAX_SNOOZE_COUNT}회)`,
      data: { reminderId: row.id, status: "scheduled", fireAt: nextFireAt, snoozeCount: nextCount },
    };
  }

  return { ok: false, code: "invalid_action", message: `지원하지 않는 리마인더 동작: ${args.action}` };
}
