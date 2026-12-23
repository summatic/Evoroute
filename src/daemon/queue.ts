import { randomUUID } from "node:crypto";
import { appendEvent, type Db, tx } from "../db/db.js";
import { Engine, type StartOptions } from "../engine/engine.js";
import { closeOpenInteractionsForTargetIn } from "../interactions/store.js";
import { TARGET_MISSION_QUOTA } from "../interactions/types.js";
import { endOpenMission, executionBlocker, openVerifyGroups } from "../limits.js";
import { sameProcessAlive, selfProcessStart } from "../proc.js";
import type { DaemonHolder } from "./lease.js";
import { slackSubmitError } from "../slack/policy.js";
import type { Runner } from "../runner/runner.js";

/**
 * 미션 대기열과 데몬 단일 실행(설계 2.2·5.3, mission-7 daemon).
 *
 * 접수(submit)는 DB에 queued로 넣고 끝난다. 실행은 데몬이 가장 오래된 것부터 꺼내(claimNext) Engine.runMission으로 한다.
 * 접수는 실행이 아니므로 CLI·API·Slack 어느 프로세스에서 넣어도 실행자는 데몬 하나다.
 */

export type SubmitSource = "cli" | "web" | "slack";

export interface SubmitRequest {
  workflow: string;
  inputs: Record<string, string>;
  source: SubmitSource;
  agents?: string[];
  version?: number;
  title?: string;
  rerunOf?: string;
  slack?: { channel?: string; threadTs?: string; user?: string; trigger?: string; triggerAt?: number };
}

export type SubmitResult =
  | { ok: true; missionId: string; bundleId: string; position: number }
  | { ok: false; kind: "limit" | "invalid"; errors: string[] };

/** 시간당 신규·일일 attempt·디스크 여유 상한(10.4)에 걸린 거부인가. 접수 트랜잭션의 admissionError 문구로 가른다. */
const LIMIT_ERROR = /\((max_missions_per_hour|max_attempts_per_day|min_free_bytes)\)/;

/** 입력·상한을 검사하고 queued 미션을 만든다. 상한 검사(admissionError)는 Engine.startMission의 쓰기 트랜잭션 안에서 한다. */
export function submitMission(runner: Runner, req: SubmitRequest): SubmitResult {
  // Slack 출처 접수(슬래시 명령·로컬 API)는 허용 목록 안의 채널·사용자만 받는다. 알림이 그 채널로 나가기 때문이다(리뷰 slack 1라운드 막음 2).
  const slackError = slackSubmitError(runner.cfg.slack, req.source, req.slack);
  if (slackError) return { ok: false, kind: "invalid", errors: [slackError] };
  const engine = new Engine(runner);
  const o: StartOptions = { queued: true, source: req.source };
  if (req.agents?.length) o.agents = req.agents;
  if (req.version !== undefined) o.version = req.version;
  if (req.title !== undefined) o.title = req.title;
  if (req.rerunOf !== undefined) o.rerunOf = req.rerunOf;
  if (req.slack) o.slack = req.slack;
  if (req.source === "slack" && req.slack?.trigger) {
    const { trigger, user, channel, triggerAt } = req.slack;
    // 수신 키(slack.command)를 미션 생성과 같은 쓰기 트랜잭션에 함께 커밋한다(2차 리뷰 권함 1).
    o.onCreated = (missionId) =>
      appendEvent(runner.db, { missionId, type: "slack.command", source: "slack", data: { trigger, user, channel }, at: triggerAt ?? Date.now() });
  }
  let r: ReturnType<Engine["startMission"]>;
  try {
    r = engine.startMission(req.workflow, req.inputs, o);
  } catch (e) {
    // 등록되지 않은 워크플로우·버전 등
    return { ok: false, kind: "invalid", errors: [(e as Error).message] };
  }
  if (!r.ok) return { ok: false, kind: r.errors.some((e) => LIMIT_ERROR.test(e)) ? "limit" : "invalid", errors: r.errors };
  return { ok: true, missionId: r.missionId, bundleId: r.bundleId, position: queuePosition(runner.db, r.missionId) };
}

/** 대기열에서 몇 번째인가(1부터). queued가 아니거나 일시정지 중이면 0. */
export function queuePosition(db: Db, missionId: string): number {
  const row = db.prepare(`
    SELECT CASE WHEN m.status='queued' AND m.held_at IS NULL THEN
      (SELECT count(*) FROM missions q WHERE q.status='queued' AND q.held_at IS NULL AND (q.created_at < m.created_at OR (q.created_at = m.created_at AND q.id <= m.id)))
    ELSE 0 END AS n FROM missions m WHERE m.id=?
  `).get(missionId) as { n: number } | undefined;
  return row?.n ?? 0;
}

export function queueStats(db: Db): { queued: number; running: number } {
  const row = db.prepare(`SELECT
      sum(status='queued') AS queued,
      sum(status IN ('running','waiting_quota')) AS running
    FROM missions`).get() as { queued: number | null; running: number | null };
  return { queued: row.queued ?? 0, running: row.running ?? 0 };
}

/**
 * 일시정지하지 않은 가장 오래된 queued 미션을 running으로 꺼낸다. max_wall_minutes의 시작값(started_at)은 최초 claim에서만 찍는다.
 * 같은 쓰기 트랜잭션에서 두 가지를 확인하고, 어긋나면 꺼내지 않는다(리뷰 daemon 1라운드: 꺼낸 미션이 실행 슬롯을 기다리다
 * 시도 없이 경과 시간 상한에 걸리지 않게).
 *  - 실행 중인 미션(running·waiting_quota, 누가 돌리든)이 maxActive보다 적다. 데몬 밖의 `run`이 돌리는 미션도 센다.
 *  - 실행 슬롯이 비어 있다(수거·검증이 끝나지 않은 attempt가 없다).
 */
export function claimNext(db: Db, maxActive = 1): string | null {
  return tx(db, () => {
    const active = db.prepare("SELECT count(*) AS n FROM missions WHERE status IN ('running','waiting_quota')").get() as { n: number };
    if (active.n >= maxActive || executionBlocker(db)) return null;
    const m = db.prepare("SELECT id, source, started_at FROM missions WHERE status='queued' AND held_at IS NULL ORDER BY created_at, id LIMIT 1").get() as { id: string; source: string; started_at: number | null } | undefined;
    if (!m) return null;
    const now = Date.now();
    if (m.started_at === null) appendEvent(db, { missionId: m.id, type: "mission.started", source: "daemon", data: { source: m.source, pid: process.pid } });
    db.prepare("UPDATE missions SET status='running', started_at=coalesce(started_at, ?) WHERE id=? AND status='queued'").run(now, m.id);
    return m.id;
  });
}

/**
 * 데몬이 이어 갈 미션: running·waiting_quota인 워크플로우 미션 중 실행권이 비었거나 그 주인이 죽은 것(예: 데몬 SIGKILL).
 * 다른 살아 있는 실행기(데몬이 뜨기 전에 시작한 `run` 등)가 쥔 미션은 건드리지 않는다.
 */
export function interruptedMissions(db: Db): string[] {
  const rows = db.prepare(`
    SELECT id, runner_pid, runner_start, runner_token FROM missions
    WHERE status IN ('running','waiting_quota') AND workflow_id <> 'adhoc' AND bundle_id IS NOT NULL
    ORDER BY coalesce(started_at, created_at), id
  `).all() as { id: string; runner_pid: number | null; runner_start: string | null; runner_token: string | null }[];
  return rows.filter((r) => !r.runner_token || !sameProcessAlive(r.runner_pid, r.runner_start)).map((r) => r.id);
}

/**
 * 이어 가기가 거듭 실패한 미션을 failed(daemon_resume_failed)로 닫는다. 닫았으면 true.
 * 실행 슬롯을 쥔 것이 남아 있으면 닫지 않는다(리뷰 daemon 2라운드 막음 2). 미션은 running으로 남아 슬롯을 계속 점유한다.
 *  - 수거되지 않은 attempt(창이 돌거나 종료 기록을 기다림), 수거 뒤 검증 중인 attempt(status running)
 *  - 끝나지 않은 검증 명령 그룹(verify.command_started 뒤 finished·reaped가 없음): 그 그룹이 살아 있으면 다음 미션과 겹친다
 */
export function closeStuckMission(db: Db, missionId: string, message: string): boolean {
  return tx(db, () => {
    if (slotHeldBy(db, missionId)) return false;
    appendEvent(db, { missionId, type: "mission.resume_failed", source: "daemon", data: { message } });
    return endOpenMission(db, missionId, "failed", "daemon_resume_failed");
  });
}

/**
 * 수거할 주인이 없는 one-shot(adhoc) attempt: 접수한 프로세스가 끝났는데(run --detach 등) 아직 수거되지 않은 것.
 * 데몬이 기존 reconcile 경로로 수거해야 adhoc 미션이 닫히고 실행 슬롯·대기열이 풀린다(리뷰 daemon 2라운드 막음 1).
 */
export function orphanAdhocAttempts(db: Db): string[] {
  const rows = db.prepare(`
    SELECT a.id, m.runner_pid, m.runner_start FROM attempts a JOIN missions m ON m.id=a.mission_id
    WHERE m.workflow_id='adhoc' AND a.collected_at IS NULL ORDER BY a.id
  `).all() as { id: string; runner_pid: number | null; runner_start: string | null }[];
  return rows.filter((r) => r.runner_pid === process.pid || !sameProcessAlive(r.runner_pid, r.runner_start)).map((r) => r.id);
}

/** 이 미션이 실행 슬롯을 쥐고 있는 이유(수거·검증 중 attempt나 끝나지 않은 검증 그룹). 없으면 null. */
export function slotHeldBy(db: Db, missionId: string): string | null {
  const a = db.prepare("SELECT id, status, collected_at FROM attempts WHERE mission_id=? AND (collected_at IS NULL OR status='running') ORDER BY id LIMIT 1")
    .get(missionId) as { id: string; status: string; collected_at: number | null } | undefined;
  if (a) return `${a.id}(${a.collected_at === null ? "수거 전" : "검증 중"})`;
  const group = openVerifyGroups(db, missionId)[0];
  return group ? `검증 명령 그룹 ${group.attemptId}:${group.pgid}` : null;
}

export type CancelResult =
  | { ok: true; missionId: string; status: "canceled" | "cancel_requested" }
  | { ok: false; code: "not_found" | "finished" | "unsupported"; status?: string; message: string };

/** requestCancel 본체. 반드시 활성 쓰기 트랜잭션 안에서 호출한다. */
export function requestCancelIn(db: Db, missionId: string, by: SubmitSource, audit?: { user?: string; channel?: string }, now = Date.now()): CancelResult {
  const m = db.prepare("SELECT status, workflow_id, cancel_requested_at FROM missions WHERE id=?").get(missionId) as
    | { status: string; workflow_id: string; cancel_requested_at: number | null }
    | undefined;
  if (!m) return { ok: false as const, code: "not_found" as const, message: `미션 없음: ${missionId}` };
  if (m.status === "queued" || m.status === "waiting_input") {
    endOpenMission(db, missionId, "canceled", "canceled", [m.status], by);
    if (audit) appendEvent(db, { missionId, type: "slack.cancel", source: by, data: { ...audit, status: "canceled" } });
    return { ok: true as const, missionId, status: "canceled" as const };
  }
  if (m.status === "running" || m.status === "waiting_quota") {
    if (m.workflow_id === "adhoc") {
      return { ok: false as const, code: "unsupported" as const, status: m.status, message: "one-shot(run --agent) 미션은 취소할 수 없습니다. 그 run 프로세스를 멈추세요" };
    }
    if (m.cancel_requested_at === null) {
      appendEvent(db, { missionId, type: "mission.cancel_requested", source: by, data: { by } });
      db.prepare("UPDATE missions SET cancel_requested_at=? WHERE id=?").run(now, missionId);
    }
    if (audit) appendEvent(db, { missionId, type: "slack.cancel", source: by, data: { ...audit, status: "cancel_requested" } });
    closeOpenInteractionsForTargetIn(db, TARGET_MISSION_QUOTA, missionId, {
      status: "canceled",
      reason: "미션 취소가 요청되었습니다",
      decidedBy: audit?.user ?? by,
      source: by,
      now,
    });
    return { ok: true as const, missionId, status: "cancel_requested" as const };
  }
  return { ok: false as const, code: "finished" as const, status: m.status, message: `이미 끝난 미션입니다 (${m.status})` };
}

/**
 * 취소. queued면 그 자리에서 canceled로 닫는다. running·waiting_quota면 cancel_requested_at만 적고,
 * 그 미션을 돌리는 엔진이 기존 중단 경로(runner.kill → 수거)로 attempt를 멈춘 뒤 canceled로 닫는다.
 */
export function requestCancel(db: Db, missionId: string, by: SubmitSource, audit?: { user?: string; channel?: string }): CancelResult {
  return tx(db, () => requestCancelIn(db, missionId, by, audit));
}

export type HoldResult =
  | { ok: true; missionId: string; status: string; held: boolean }
  | { ok: false; code: "not_found" | "finished" | "unsupported"; status?: string; message: string };

/**
 * 일시정지(held=true)와 해제. 일시정지한 미션은 새 단계를 시작하지 않는다. 도는 단계는 끝까지 두고, 모두 끝나면
 * 엔진이 미션을 queued로 돌려 실행 자리를 비운다. 풀면 대기열에서 이어 간다. 멈춰 있던 시간은 max_wall_minutes에 넣지 않는다.
 * 같은 요청을 거듭 보내도 된다.
 */
export function setHold(db: Db, missionId: string, held: boolean, by: SubmitSource, now = Date.now()): HoldResult {
  return tx(db, () => {
    const m = db.prepare("SELECT status, workflow_id, held_at FROM missions WHERE id=?").get(missionId) as
      | { status: string; workflow_id: string; held_at: number | null }
      | undefined;
    if (!m) return { ok: false as const, code: "not_found" as const, message: `미션 없음: ${missionId}` };
    if (!["queued", "running", "waiting_quota", "waiting_input"].includes(m.status))
      return { ok: false as const, code: "finished" as const, status: m.status, message: `이미 끝난 미션입니다 (${m.status})` };
    if (m.workflow_id === "adhoc")
      return { ok: false as const, code: "unsupported" as const, status: m.status, message: "one-shot(run --agent) 미션은 단계가 하나라 일시정지할 수 없습니다" };
    if ((m.held_at !== null) !== held) {
      appendEvent(db, { missionId, type: held ? "mission.held" : "mission.released", source: by, data: { by } });
      db.prepare("UPDATE missions SET held_at=? WHERE id=?").run(held ? now : null, missionId);
      // 시작한 적이 있고 지금 대기열에 있는 미션만 여기서 시계를 멈추고 푼다. 입력 대기는 자기 시계를 이미 멈췄다.
      if (held) db.prepare("UPDATE missions SET paused_at=? WHERE id=? AND status='queued' AND started_at IS NOT NULL AND paused_at IS NULL").run(now, missionId);
      else db.prepare("UPDATE missions SET paused_ms=paused_ms+max(0,?-paused_at), paused_at=NULL WHERE id=? AND status='queued' AND paused_at IS NOT NULL").run(now, missionId);
    }
    return { ok: true as const, missionId, status: m.status, held };
  });
}

// ── 데몬 단일 실행 ────────────────────────────────────────────────

export { type DaemonHolder, liveDaemon } from "./lease.js";

/**
 * 데몬 실행권을 잡는다. BEGIN IMMEDIATE 안에서 기존 행의 (pid, 시작 시각)을 확인하므로 두 데몬이 동시에 떠도 하나만 잡는다.
 * 주인이 죽었으면(SIGKILL·재부팅·pid 재사용) 회수한다. 못 잡으면 지금 주인을 돌려준다.
 */
export function acquireDaemonLease(db: Db, version: string): { ok: true; token: string } | { ok: false; holder: DaemonHolder } {
  const token = randomUUID();
  const start = selfProcessStart();
  return tx(db, () => {
    const cur = db.prepare("SELECT pid, start, port, version, acquired_at FROM daemon_lease WHERE id=1").get() as DaemonHolder | undefined;
    if (cur && sameProcessAlive(cur.pid, cur.start)) return { ok: false as const, holder: cur };
    if (cur) appendEvent(db, { type: "daemon.lease_reclaimed", source: "daemon", data: { deadPid: cur.pid, deadStart: cur.start } });
    appendEvent(db, { type: "daemon.started", source: "daemon", data: { pid: process.pid, version } });
    db.prepare("INSERT OR REPLACE INTO daemon_lease (id, pid, start, token, port, version, acquired_at) VALUES (1,?,?,?,NULL,?,?)")
      .run(process.pid, start, token, version, Date.now());
    return { ok: true as const, token };
  });
}

/** 내 lease일 때만 포트를 적는다. */
export function setDaemonPort(db: Db, token: string, port: number): void {
  tx(db, () => {
    db.prepare("UPDATE daemon_lease SET port=? WHERE id=1 AND token=?").run(port, token);
  });
}

export function holdsDaemonLease(db: Db, token: string): boolean {
  return db.prepare("SELECT 1 FROM daemon_lease WHERE id=1 AND token=?").get(token) !== undefined;
}

export function releaseDaemonLease(db: Db, token: string, reason: string): void {
  tx(db, () => {
    const r = db.prepare("DELETE FROM daemon_lease WHERE id=1 AND token=?").run(token);
    if (Number(r.changes) === 1) appendEvent(db, { type: "daemon.stopped", source: "daemon", data: { pid: process.pid, reason } });
  });
}
