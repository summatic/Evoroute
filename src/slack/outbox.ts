import { appendEvent, type Db, tx } from "../db/db.js";
import { recordInteractionMessageIn } from "../interactions/store.js";
import { isValidTs } from "./policy.js";

/**
 * Slack으로 보낼 메시지의 보관함(설계 9.4). 스키마를 바꾸지 않고 events 표에 남긴다.
 *
 *   slack.pending {kind, channel, src?}   보낼 일. 접수한 순서(seq)대로 보낸다.
 *   slack.sent    {pending, ts?}          보냈음(루트면 그 메시지의 ts)
 *   slack.failed  {pending, error}        영구 오류로 버림(채널 없음, 권한 없음 등). 다음 것으로 넘어간다.
 *   slack.update_attempt {ts}             루트 chat.update를 부르기 직전(응답을 잃어도 간격을 지키게 시도 시각으로 센다)
 *   slack.updated {ts, final}             루트 메시지를 chat.update로 고침
 *   slack.paused {until, code}            429·토큰 오류로 Web API를 멈춘 시각(재시작해도 지킨다)
 *   slack.connect_paused {until, code}    연결 API 429로 Socket Mode 재연결을 멈춘 시각(재시작해도 지킨다)
 *
 * 연결이 끊긴 동안에도 slack.pending은 쌓이고, 다시 연결되면 가장 오래된 것부터 하나씩 보낸다. 앞의 것이 일시적 오류(429·연결)로
 * 실패하면 뒤의 것도 보내지 않고 기다린다(순서 유지). 데몬이 재시작해도 events에 남아 있으므로 이어서 보낸다.
 * 보낸 직후 slack.sent를 쓰기 전에 프로세스가 죽으면 다음 기동 때 한 번 더 보낼 수 있다(최소 한 번 전달, 남은 과제).
 * 보관 메시지에는 만료가 없다: 미션 나이와 관계없이 연결되면 보낸다(리뷰 1라운드 막음 6).
 *
 * 본문은 보낼 때 DB에서 그린다(종료 보고는 그 시점의 미션·단계 상태, 첨부는 산출물 파일). pending에는 무엇을 보낼지만 적는다.
 */

export type PendingKind = "root" | "reply" | "final" | "file" | "ops" | "sms" | "interaction" | "update" | "mention";

export interface PendingData {
  kind: PendingKind;
  channel: string;
  /** reply·final·file·ops·sms·interaction·update: 이 메시지를 만든 이벤트의 seq(같은 이벤트로 두 번 넣지 않는다) */
  src?: number;
  /** interaction·update 대상 interaction ID */
  interactionId?: string;
  threadTs?: string;
  user?: string;
  text?: string;
}

export interface PendingRow {
  seq: number;
  at: number;
  missionId: string | null;
  data: PendingData;
}

/** 활성 트랜잭션 안에서 보관함에 넣는다. */
export function enqueueIn(db: Db, missionId: string | null, data: PendingData, at: number): number | null {
  const dup = data.kind === "root"
    ? db.prepare("SELECT 1 FROM events WHERE mission_id IS ? AND type='slack.pending' AND json_extract(data_json,'$.kind')='root'").get(missionId)
    : db.prepare("SELECT 1 FROM events WHERE mission_id IS ? AND type='slack.pending' AND json_extract(data_json,'$.kind')=? AND json_extract(data_json,'$.src')=?")
      .get(missionId, data.kind, data.src ?? -1);
  if (dup) return null;
  return appendEvent(db, { missionId, type: "slack.pending", source: "slack", data, at });
}

/** 넣었으면 seq, 같은 것이 이미 있으면 null. 루트는 미션마다 하나, 나머지는 (미션, 종류, src)마다 하나. */
export function enqueue(db: Db, missionId: string | null, data: PendingData, at: number): number | null {
  return tx(db, () => enqueueIn(db, missionId, data, at));
}

/** after보다 큰 seq 중 아직 보내지도 버리지도 않은 가장 오래된 것 */
export function nextPending(db: Db, after: number): PendingRow | null {
  const r = db.prepare(`
    SELECT p.seq, p.at, p.mission_id, p.data_json FROM events p
    WHERE p.type='slack.pending' AND p.seq > ?
      AND NOT EXISTS (SELECT 1 FROM events d WHERE d.mission_id IS p.mission_id AND d.type IN ('slack.sent','slack.failed')
                      AND json_extract(d.data_json,'$.pending')=p.seq)
    ORDER BY p.seq LIMIT 1
  `).get(after) as { seq: number; at: number; mission_id: string | null; data_json: string } | undefined;
  if (!r) return null;
  return { seq: r.seq, at: r.at, missionId: r.mission_id, data: JSON.parse(r.data_json) as PendingData };
}

export function pendingCount(db: Db, missionId?: string): number {
  const r = db.prepare(`
    SELECT count(*) AS n FROM events p WHERE p.type='slack.pending' ${missionId ? "AND p.mission_id=?" : ""}
      AND NOT EXISTS (SELECT 1 FROM events d WHERE d.mission_id IS p.mission_id AND d.type IN ('slack.sent','slack.failed')
                      AND json_extract(d.data_json,'$.pending')=p.seq)
  `).get(...(missionId ? [missionId] : [])) as { n: number };
  return r.n;
}

/**
 * 보냈음을 남긴다.
 *  - 루트면 유효한 ts일 때만 미션의 slack_thread_ts도 같은 트랜잭션에서 적는다(이미 있으면 그대로).
 *  - interaction 카드 게시(sms·reply·interaction)면 interactions에 (slack_channel, slack_ts)를 기록하고,
 *    게시 도중 이미 결정·만료·취소됐으면 즉시 버튼을 제거할 update outbox를 같은 트랜잭션에서 적재한다.
 */
export function markSent(db: Db, p: PendingRow, at: number, extra: { ts?: string; skipped?: string; interactionId?: string; postedStatus?: string } = {}): void {
  const safeExtra: { ts?: string; skipped?: string; interactionId?: string } = {
    ...(extra.ts !== undefined && isValidTs(extra.ts) ? { ts: extra.ts } : {}),
    ...(extra.skipped !== undefined ? { skipped: extra.skipped } : {}),
    ...(extra.interactionId !== undefined ? { interactionId: extra.interactionId } : {}),
  };
  tx(db, () => {
    appendEvent(db, { missionId: p.missionId, type: "slack.sent", source: "slack", data: { pending: p.seq, kind: p.data.kind, ...safeExtra }, at });
    if (p.data.kind === "root" && p.missionId && safeExtra.ts) {
      db.prepare("UPDATE missions SET slack_thread_ts=? WHERE id=? AND slack_thread_ts IS NULL").run(safeExtra.ts, p.missionId);
    }
    if (p.data.kind !== "update" && safeExtra.interactionId && safeExtra.ts) {
      const ix = recordInteractionMessageIn(db, safeExtra.interactionId, p.data.channel, safeExtra.ts, at);
      if (ix && ix.status !== "open" && extra.postedStatus === "open") {
        enqueueIn(db, p.missionId, { kind: "update", channel: p.data.channel, src: p.seq, interactionId: ix.id }, at);
      }
    }
  });
}

export function markFailed(db: Db, p: PendingRow, at: number, error: string): void {
  tx(db, () => {
    appendEvent(db, { missionId: p.missionId, type: "slack.failed", source: "slack", data: { pending: p.seq, kind: p.data.kind, error: error.slice(0, 300) }, at });
  });
}

/** unchanged: 내용이 같아 API를 부르지 않고 마감만 남김(간격 계산에서 뺀다). stopped: 루트를 고칠 수 없어 갱신을 멈춤(영구 오류). */
export function markUpdateAttempt(db: Db, missionId: string, at: number, ts: string): void {
  appendEvent(db, { missionId, type: "slack.update_attempt", source: "slack", data: { ts }, at });
}

export function markPaused(db: Db, at: number, until: number, code: string): void {
  appendEvent(db, { type: "slack.paused", source: "slack", data: { until, code }, at });
}

/** 마지막으로 남긴 멈춤 시각(없으면 0) */
export function loadPausedUntil(db: Db): number {
  const r = db.prepare("SELECT json_extract(data_json,'$.until') AS u FROM events WHERE type='slack.paused' ORDER BY seq DESC LIMIT 1").get() as { u: number | null } | undefined;
  return Number(r?.u ?? 0) || 0;
}

export function markConnectPaused(db: Db, at: number, until: number, code: string): void {
  appendEvent(db, { type: "slack.connect_paused", source: "slack", data: { until, code }, at });
}

/** 마지막으로 남긴 연결 API 429 멈춤 시각(없으면 0) */
export function loadConnectPausedUntil(db: Db): number {
  const r = db.prepare("SELECT json_extract(data_json,'$.until') AS u FROM events WHERE type='slack.connect_paused' ORDER BY seq DESC LIMIT 1").get() as { u: number | null } | undefined;
  return Number(r?.u ?? 0) || 0;
}

export function markUpdated(db: Db, missionId: string, at: number, data: { ts: string; final: boolean; unchanged?: boolean; stopped?: string }): void {
  appendEvent(db, { missionId, type: "slack.updated", source: "slack", data, at });
}

/** 미션의 Slack 상태: 루트 ts, 루트가 영구 실패했는가, 마지막 갱신 시각(루트 게시 포함), 마지막 갱신이 종료 상태였는가. */
export interface MissionSlackState {
  rootQueued: boolean;
  rootTs: string | null;
  rootFailed: boolean;
  lastWriteAt: number;
  finalUpdated: boolean;
  updatesStopped: boolean;
  unsent: number;
}

export function missionSlackState(db: Db, missionId: string): MissionSlackState {
  const rows = db.prepare("SELECT seq, at, type, data_json FROM events WHERE mission_id=? AND type IN ('slack.pending','slack.sent','slack.failed','slack.updated','slack.update_attempt') ORDER BY seq")
    .all(missionId) as { seq: number; at: number; type: string; data_json: string }[];
  const st: MissionSlackState = { rootQueued: false, rootTs: null, rootFailed: false, lastWriteAt: 0, finalUpdated: false, updatesStopped: false, unsent: 0 };
  const open = new Set<number>();
  for (const r of rows) {
    const d = JSON.parse(r.data_json) as Record<string, unknown>;
    if (r.type === "slack.pending") {
      open.add(r.seq);
      if (d.kind === "root") st.rootQueued = true;
    } else if (r.type === "slack.sent" || r.type === "slack.failed") {
      open.delete(Number(d.pending));
      if (d.kind === "root") {
        if (r.type === "slack.sent" && isValidTs(d.ts)) {
          st.rootTs = d.ts;
          st.lastWriteAt = Math.max(st.lastWriteAt, r.at);
        } else if (r.type === "slack.failed") st.rootFailed = true;
      }
    } else if (r.type === "slack.update_attempt") {
      st.lastWriteAt = Math.max(st.lastWriteAt, r.at);
    } else if (r.type === "slack.updated") {
      if (d.unchanged !== true) st.lastWriteAt = Math.max(st.lastWriteAt, r.at);
      st.finalUpdated = d.final === true;
      if (typeof d.stopped === "string") st.updatesStopped = true;
    }
  }
  st.unsent = open.size;
  return st;
}
