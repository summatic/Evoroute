import { appendEvent, tx, type Db } from "../db/db.js";
import { APPROVED_EFFECTS_RECONCILE_V11 } from "../db/schema.js";
import { getInteraction } from "../interactions/store.js";
import type { InteractionView } from "../interactions/types.js";
import { enqueueIn } from "../slack/outbox.js";
import { isValidTs } from "../slack/policy.js";

/**
 * 승인된 Google 쓰기(calendar.create·gmail.send)의 approved_effects 행 전이와 결과 안내(mission-12 B08).
 * 행 계약은 src/db/schema.ts의 SCHEMA_V11 주석이 기준이다. 여기서 지키는 것:
 *  - 실행권: 토큰을 확보한 뒤 claimGoogleWrite가 옛 기록 정산과 queued → started 조건부 UPDATE를 한 쓰기 트랜잭션에서 한다.
 *    바뀐 행이 1일 때만 Google을 부른다. 같은 DB를 보는 실행자가 둘이어도 한 건은 한 실행자만 보낸다.
 *  - 종결·반납: WHERE status='started' AND attempt=? AND owner=?로 조건부로 쓴다. 바뀐 행이 0이면 실행권을 잃은 것이라
 *    이벤트도 안내도 남기지 않는다(다른 실행자나 사람이 이미 그 건을 정리했다).
 *  - 불명(unknown)은 queued·started로 돌아가지 않으므로 자동으로 다시 보내지 않는다.
 *  - 행 상태를 같은 트랜잭션에서 먼저 바꾼 뒤에만 google.write.* 이벤트를 남긴다(옛 코드는 그 이벤트를 보고 건너뛴다).
 *  - 안내는 건당 한 번: notified_at을 WHERE notified_at IS NULL로 조건부 갱신해 바뀐 행이 1일 때만 Slack에 넣는다.
 */

export type GoogleEffectName = "calendar.create" | "gmail.send";
const GOOGLE_NAMES = "('calendar.create','gmail.send')";

export interface GoogleClaim {
  interactionId: string;
  name: GoogleEffectName;
  attempt: number;
  owner: string;
}

/**
 * 실행권을 쥔 건을 끝내는 방법. succeeded·failed·unknown은 종결이고, queued는 Google이 요청을 처리하지 않았음이
 * 확실할 때(보내기 전이거나 모든 요청이 401로 거절됨)만 쓰는 반납이다.
 */
export type GoogleSettlement =
  | { status: "succeeded"; receiptId: string | null }
  | { status: "failed" | "unknown"; code: string }
  | { status: "queued"; code: string };

/** 실행자가 결과 없이 멈춘 started 행을 불명으로 보는 최소 시간(요청 시간 제한보다 넉넉히 길다). */
export const STALE_STARTED_MIN_MS = 10 * 60_000;
/** owner가 없는(옛 기록에서 옮긴) 불명 행은 옛 실행자가 아직 결과를 남길 수 있어 이만큼 지난 뒤 안내한다. */
export const LEGACY_SETTLE_MS = 2 * 60_000;
/** 이 시간 안에 시작(또는 승인)된 불명 건만 건마다 안내한다. 더 오래된 건은 승인자별 한 통으로 묶는다. */
export const RECENT_NOTICE_MS = 24 * 60 * 60_000;
/** 한 번의 안내에서 승인자별로 건마다 보내는 최대 수. 넘으면 그 승인자의 건을 한 통으로 묶는다. */
export const MAX_SINGLE_NOTICES = 3;
const SWEEP_LIMIT = 200;
const BUNDLE_LIST = 10;

function maxSeq(db: Db): number {
  return (db.prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM events").get() as { s: number }).s;
}

/** 정산 결과를 바꿀 수 있는 이벤트: 실행 큐 진입, (옛) Google 쓰기 진행, 승인 결정·갱신. */
const RECONCILE_INPUTS = "('capability.executed','google.write.started','google.write.finished','interaction.decided','interaction.updated')";

/**
 * 옛 코드가 events에만 남긴 진행을 approved_effects로 따라잡는다(APPROVED_EFFECTS_RECONCILE_V11, 멱등). 새 승인도 이 정산이
 * 행(queued)을 만든다. 정산은 승인 건수에 비례해 비싸므로, 마지막 정산(seen) 뒤 새로 쌓인 이벤트 가운데 RECONCILE_INPUTS가
 * 있을 때만 다시 한다(새 구간만 rowid 범위로 훑는다). seen이 null이면(기동 직후) 항상 한다. 돌려준 값을 다음 호출의 seen으로
 * 넘긴다. claim·보내기 전 실패는 이와 별개로 자기 트랜잭션 안에서 항상 정산한다.
 */
export function catchUpGoogleWrites(db: Db, seen: number | null): number {
  if (seen !== null) {
    const top = maxSeq(db);
    if (top === seen) return seen;
    // +type: type 인덱스 대신 rowid 범위(seq > seen)로 새 이벤트만 훑게 한다.
    const changed = db.prepare(`SELECT 1 FROM events WHERE seq > ? AND seq <= ? AND +type IN ${RECONCILE_INPUTS} LIMIT 1`).get(seen, top);
    if (!changed) return top;
  }
  return tx(db, () => {
    const top = maxSeq(db);
    db.exec(APPROVED_EFFECTS_RECONCILE_V11);
    return top;
  });
}

export function listQueuedGoogleWrites(db: Db, limit: number): { interactionId: string; name: GoogleEffectName }[] {
  const rows = db.prepare(`SELECT interaction_id, name FROM approved_effects WHERE status='queued' AND name IN ${GOOGLE_NAMES}
    ORDER BY created_at, interaction_id LIMIT ?`).all(limit) as { interaction_id: string; name: GoogleEffectName }[];
  return rows.map((r) => ({ interactionId: r.interaction_id, name: r.name }));
}

/** 보내기 전 확정 실패(승인 입력 불일치 등): queued → failed와 안내 한 번. 다른 실행자가 먼저 잡았으면 false. */
export function failQueuedGoogleWrite(db: Db, interactionId: string, code: string, now: number): boolean {
  return tx(db, () => {
    db.exec(APPROVED_EFFECTS_RECONCILE_V11);
    const row = db.prepare(`UPDATE approved_effects SET status='failed', code=?, finished_at=?, updated_at=?
      WHERE interaction_id=? AND status='queued' AND name IN ${GOOGLE_NAMES} RETURNING name`)
      .get(code, now, now, interactionId) as { name: GoogleEffectName } | undefined;
    if (!row) return false;
    appendEvent(db, { type: "google.write.finished", source: "daemon", data: { interactionId, status: "failed", code } });
    noticeOnce(db, interactionId, row.name, { status: "failed", code }, now);
    return true;
  });
}

/**
 * 실행권을 잡는다. 같은 쓰기 트랜잭션에서 옛 기록을 먼저 정산하므로, 그사이 옛 실행자가 시작한 건은 불명으로 옮겨져 잡히지 않는다.
 * 잡았으면(바뀐 행 1) started 이벤트를 남기고 실행권을, 아니면 null을 돌려준다.
 */
export function claimGoogleWrite(db: Db, interactionId: string, owner: string, now: number): GoogleClaim | null {
  return tx(db, () => {
    db.exec(APPROVED_EFFECTS_RECONCILE_V11);
    const row = db.prepare(`UPDATE approved_effects SET status='started', attempt=attempt+1, owner=?, code=NULL, started_at=?, updated_at=?
      WHERE interaction_id=? AND status='queued' AND name IN ${GOOGLE_NAMES} RETURNING name, attempt`)
      .get(owner, now, now, interactionId) as { name: GoogleEffectName; attempt: number } | undefined;
    if (!row) return null;
    appendEvent(db, { type: "google.write.started", source: "daemon", data: { interactionId, name: row.name } });
    return { interactionId, name: row.name, attempt: row.attempt, owner };
  });
}

/**
 * 실행권을 쥔 건을 종결하거나 반납한다. 실행권(status='started'·attempt·owner)이 그대로일 때만 쓰고 이벤트·안내를 남긴다.
 * 'lost'면 실행권을 잃은 것이라 아무것도 남기지 않았다. DB 오류는 그대로 던진다(아무것도 커밋되지 않는다).
 */
export function settleGoogleWrite(db: Db, claim: GoogleClaim, result: GoogleSettlement, now: number): "settled" | "lost" {
  return tx(db, () => {
    const owned = "WHERE interaction_id=? AND status='started' AND attempt=? AND owner=?";
    const key = [claim.interactionId, claim.attempt, claim.owner] as const;
    if (result.status === "queued") {
      const changed = db.prepare(`UPDATE approved_effects SET status='queued', code=?, updated_at=? ${owned}`)
        .run(result.code, now, ...key).changes;
      if (changed !== 1) return "lost";
      appendEvent(db, { type: "google.write.released", source: "daemon", data: { interactionId: claim.interactionId, code: result.code } });
      return "settled";
    }
    const code = result.status === "succeeded" ? null : result.code;
    const receipt = result.status === "succeeded" ? result.receiptId : null;
    const changed = db.prepare(`UPDATE approved_effects SET status=?, code=?, receipt_id=?, finished_at=?, updated_at=? ${owned}`)
      .run(result.status, code, receipt, now, now, ...key).changes;
    if (changed !== 1) return "lost";
    appendEvent(db, { type: "google.write.finished", source: "daemon", data: {
      interactionId: claim.interactionId, status: result.status === "succeeded" ? "sent" : result.status, ...(code ? { code } : {}) } });
    noticeOnce(db, claim.interactionId, claim.name, result, now);
    return "settled";
  });
}

/**
 * 결과 없이 멈춘 started 행(실행자가 죽었거나 결과를 기록하지 못함)을 불명으로 옮긴다. 다시 보내지 않으며, 안내는
 * sweepGoogleUnknownNotices가 한다. 그 뒤 늦게 끝난 실행자는 종결 UPDATE에서 실행권을 잃는다. 옮긴 건의 id를 돌려준다.
 */
export function recoverStaleGoogleWrites(db: Db, startedBefore: number, now: number): string[] {
  const candidates = db.prepare(`SELECT interaction_id FROM approved_effects WHERE status='started' AND name IN ${GOOGLE_NAMES}
    AND COALESCE(started_at, updated_at) < ? ORDER BY started_at LIMIT 50`).all(startedBefore) as { interaction_id: string }[];
  if (!candidates.length) return [];
  return tx(db, () => {
    const moved: string[] = [];
    const update = db.prepare(`UPDATE approved_effects SET status='unknown', code='started_without_result', finished_at=?, updated_at=?
      WHERE interaction_id=? AND status='started' AND COALESCE(started_at, updated_at) < ?`);
    for (const { interaction_id: id } of candidates) {
      if (update.run(now, now, id, startedBefore).changes !== 1) continue;
      appendEvent(db, { type: "google.write.finished", source: "daemon", data: { interactionId: id, status: "unknown", code: "started_without_result" } });
      moved.push(id);
    }
    return moved;
  });
}

interface NoticeTarget { channel: string; user: string; threadTs: string }

function noticeTarget(ix: InteractionView | null): NoticeTarget | null {
  if (!ix?.slack_channel || !ix.decided_by) return null;
  const threadTs = isValidTs(ix.payload.threadTs) ? ix.payload.threadTs : ix.slack_ts;
  return isValidTs(threadTs) ? { channel: ix.slack_channel, user: ix.decided_by, threadTs } : null;
}

/** 안내 처리 표시. 아직 안내 전이고(그리고 status가 주어지면 그 상태일 때)만 바꾸며, 바꿨으면 true. */
function markNotified(db: Db, interactionId: string, now: number, status?: string): boolean {
  return db.prepare(`UPDATE approved_effects SET notified_at=?, updated_at=? WHERE interaction_id=? AND notified_at IS NULL
    ${status ? "AND status=?" : ""}`).run(now, now, interactionId, ...(status ? [status] : [])).changes === 1;
}

const label = (name: GoogleEffectName) => (name === "gmail.send" ? "메일" : "일정");

/** 성공·실패·불명의 문구는 서로 다르다. 실패는 보내지 못했음이 확실한 건, 불명은 보냈는지 알 수 없는 건이다. */
export function googleWriteNoticeText(user: string, name: GoogleEffectName, interactionId: string,
  result: Exclude<GoogleSettlement, { status: "queued" }>): string {
  const mail = name === "gmail.send";
  if (result.status === "succeeded") return `<@${user}> Google 쓰기 전송 완료 (${label(name)}, ${interactionId})`;
  if (result.status === "failed") {
    return `<@${user}> Google 쓰기 실패: ${mail ? "메일을 보내지" : "일정을 만들지"} 못했습니다 (${label(name)}, ${interactionId}, ${result.code})`;
  }
  return `<@${user}> Google 쓰기 결과 불명: ${mail ? "메일을 보냈는지" : "일정을 만들었는지"} 알 수 없습니다. 자동으로 다시 보내지 않으니 `
    + `${mail ? "Gmail 보낸편지함" : "Google 캘린더"}에서 직접 확인해 주세요 (${label(name)}, ${interactionId})`;
}

function noticeOnce(db: Db, interactionId: string, name: GoogleEffectName, result: Exclude<GoogleSettlement, { status: "queued" }>, now: number): void {
  if (!markNotified(db, interactionId, now)) return;
  const target = noticeTarget(getInteraction(db, interactionId));
  if (!target) return;
  const status = result.status === "succeeded" ? "sent" : result.status;
  const src = appendEvent(db, { type: "google.write.notice", source: "daemon", data: { interactionId, status } });
  enqueueIn(db, null, { kind: "mention", channel: target.channel, user: target.user, threadTs: target.threadTs,
    text: googleWriteNoticeText(target.user, name, interactionId, result), src }, now);
}

export interface GoogleNoticeSweep {
  /** 건마다 보낸 불명 안내 수 */
  single: number;
  /** 묶음 안내에 넣은 건 수 */
  bundled: number;
  /** Slack 승인자·스레드를 알 수 없어 안내 없이 처리 표시만 한 건 수 */
  untargeted: number;
}

/**
 * 아직 안내하지 않은 불명 행(옛 기록에서 옮긴 건, 멈춘 started를 회수한 건)을 안내한다. 정책:
 *  - owner가 없는 행은 불명으로 옮겨진 뒤 LEGACY_SETTLE_MS가 지나야 대상이다(옛 실행자가 그사이 결과를 남기면 정산이 그 결과로 바꾼다).
 *  - 한 번에 최대 SWEEP_LIMIT건을 승인자(채널·사용자)별로 모은다. RECENT_NOTICE_MS 안에 시작(없으면 승인)된 건이
 *    MAX_SINGLE_NOTICES 이하이면 건마다 그 승인 스레드에 안내하고, 나머지(오래된 건, 많은 건)는 승인자별 한 통으로 묶어
 *    가장 최근 건의 스레드에 id 목록과 함께 안내한다. 첫 기동에 쌓인 오래된 건이 한꺼번에 여러 통으로 나가지 않는다.
 *  - 건마다 notified_at을 조건부로 한 번만 표시하므로 실행자가 여럿이어도 한 건은 한 번만 안내된다.
 *  - Slack 대상이 없는 건(로컬 승인 등)은 처리 표시만 하고 건수를 돌려준다(호출자가 로그로 남긴다).
 */
export function sweepGoogleUnknownNotices(db: Db, now: number): GoogleNoticeSweep {
  const rows = db.prepare(`SELECT interaction_id, name, created_at, started_at FROM approved_effects
    WHERE status='unknown' AND notified_at IS NULL AND name IN ${GOOGLE_NAMES} AND (owner IS NOT NULL OR finished_at <= ?)
    ORDER BY created_at, interaction_id LIMIT ${SWEEP_LIMIT}`).all(now - LEGACY_SETTLE_MS) as
    { interaction_id: string; name: GoogleEffectName; created_at: number; started_at: number | null }[];
  const out: GoogleNoticeSweep = { single: 0, bundled: 0, untargeted: 0 };
  if (!rows.length) return out;
  return tx(db, () => {
    type Item = { id: string; name: GoogleEffectName; threadTs: string };
    const groups = new Map<string, { channel: string; user: string; recent: Item[]; old: Item[] }>();
    for (const row of rows) {
      if (!markNotified(db, row.interaction_id, now, "unknown")) continue;
      const target = noticeTarget(getInteraction(db, row.interaction_id));
      if (!target) { out.untargeted++; continue; }
      const key = JSON.stringify([target.channel, target.user]);
      const group = groups.get(key) ?? { channel: target.channel, user: target.user, recent: [], old: [] };
      groups.set(key, group);
      const item = { id: row.interaction_id, name: row.name, threadTs: target.threadTs };
      ((row.started_at ?? row.created_at) >= now - RECENT_NOTICE_MS ? group.recent : group.old).push(item);
    }
    for (const group of groups.values()) {
      const singles = group.recent.length <= MAX_SINGLE_NOTICES ? group.recent : [];
      const bundle = singles.length ? group.old : [...group.old, ...group.recent];
      for (const item of singles) {
        const src = appendEvent(db, { type: "google.write.notice", source: "daemon", data: { interactionId: item.id, status: "unknown" } });
        enqueueIn(db, null, { kind: "mention", channel: group.channel, user: group.user, threadTs: item.threadTs,
          text: googleWriteNoticeText(group.user, item.name, item.id, { status: "unknown", code: "" }), src }, now);
        out.single++;
      }
      if (!bundle.length) continue;
      const ids = bundle.map((i) => i.id);
      const mails = bundle.filter((i) => i.name === "gmail.send").length;
      const src = appendEvent(db, { type: "google.write.notice", source: "daemon", data: { interactionIds: ids, status: "unknown", bundled: true } });
      const listed = ids.slice(0, BUNDLE_LIST).join(", ") + (ids.length > BUNDLE_LIST ? ` 외 ${ids.length - BUNDLE_LIST}건` : "");
      enqueueIn(db, null, { kind: "mention", channel: group.channel, user: group.user, threadTs: bundle[bundle.length - 1]!.threadTs,
        text: `<@${group.user}> 결과를 알 수 없는 Google 쓰기 ${ids.length}건(메일 ${mails}건·일정 ${ids.length - mails}건)이 있습니다. `
          + `보냈는지 알 수 없어 자동으로 다시 보내지 않으니 메일함·캘린더에서 직접 확인해 주세요: ${listed}`, src }, now);
      out.bundled += ids.length;
    }
    return out;
  });
}
