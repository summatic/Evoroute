import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";
import { appendEvent, type Db } from "./db/db.js";
import { closeOpenInteractionsForTargetIn } from "./interactions/store.js";
import { TARGET_MISSION_QUOTA } from "./interactions/types.js";

export const MINUTE_MS = 60_000;
const GB = 1024 ** 3;
export const DEFAULT_LIMITS = {
  timeout_minutes: 20,
  stall_minutes: 10,
  max_attempts_total: 12,
  max_parallel: 1,
  max_wall_minutes: 120,
  max_quota_wait_minutes: 60,
  quota_cooldown_minutes: 30,
  max_missions_per_hour: 6,
  max_attempts_per_day: 60,
  max_workspace_bytes: 5 * GB,
  min_free_bytes: 10 * GB,
};

export type Limits = typeof DEFAULT_LIMITS;
export const LIMIT_KEYS = Object.keys(DEFAULT_LIMITS) as (keyof Limits)[];
export type MissionLimit = "max_attempts_total" | "max_wall_minutes" | "max_quota_wait_minutes" | "max_attempts_per_day" | "max_workspace_bytes";
export type StopReason = "timeout" | "stalled" | "sign_in" | "canceled" | "max_wall_minutes" | "max_workspace_bytes";

export function loadLimits(env: NodeJS.ProcessEnv): Limits {
  const limits = { ...DEFAULT_LIMITS };
  for (const key of LIMIT_KEYS) {
    const envKey = `EVOROUTE_${key.toUpperCase()}`;
    const raw = env[envKey];
    if (raw === undefined) continue;
    const value = Number(raw);
    const valid = key.endsWith("_minutes")
      ? Number.isFinite(value) && value > 0 && value * MINUTE_MS <= 2 ** 31 - 1
      : Number.isSafeInteger(value) && value >= (key === "min_free_bytes" ? 0 : 1);
    if (!valid || !raw.trim()) throw new Error(`${envKey}: 양의 ${key.endsWith("_minutes") ? "분 단위 숫자" : "정수"}가 필요합니다`);
    limits[key] = value;
  }
  return limits;
}

export function effectiveLimits(settings: Limits, workflow: Partial<Limits>): Limits {
  return {
    ...settings, ...workflow,
    max_parallel: Math.min(settings.max_parallel, workflow.max_parallel ?? Infinity),
    max_missions_per_hour: Math.min(settings.max_missions_per_hour, workflow.max_missions_per_hour ?? Infinity),
    max_attempts_per_day: Math.min(settings.max_attempts_per_day, workflow.max_attempts_per_day ?? Infinity),
    min_free_bytes: Math.max(settings.min_free_bytes, workflow.min_free_bytes ?? 0),
  };
}

export function attemptsToday(db: Db, now: number): number {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const row = db.prepare("SELECT count(*) AS n FROM events WHERE type='attempt.preparing' AND at>=?").get(today.getTime()) as { n: number };
  return row.n;
}

/** 미션 접수와 같은 쓰기 트랜잭션에서 검사한다. */
export function admissionError(db: Db, cfg: Config, limits: Limits, now: number): string | null {
  const hour = db.prepare("SELECT count(*) AS n FROM missions WHERE created_at>?").get(now - 60 * MINUTE_MS) as { n: number };
  const hourlyCap = limits.max_missions_per_hour;
  const dailyCap = limits.max_attempts_per_day;
  if (hour.n >= hourlyCap) return `시간당 신규 미션 ${hourlyCap}건 상한(max_missions_per_hour)에 도달했습니다`;
  if (attemptsToday(db, now) >= dailyCap) return `일일 attempt ${dailyCap}건 상한(max_attempts_per_day)에 도달했습니다`;
  const disk = fs.statfsSync(cfg.home, { bigint: true });
  const minBytes = limits.min_free_bytes;
  if (disk.bavail * disk.bsize < BigInt(minBytes)) return `디스크 여유가 ${minBytes}바이트(min_free_bytes) 미만입니다`;
  return null;
}

export interface SlotAttempt {
  id: string;
  mission_id: string;
  step_id: string;
  workflow_id: string;
  status: string;
  collected_at: number | null;
  runner_pid: number | null;
  runner_start: string | null;
  runner_token: string | null;
}

/**
 * 실행 슬롯을 쥔 attempt. 검증까지 끝나야 다음 attempt가 공용 설정 파일을 사용할 수 있다.
 *  - 수거되지 않았거나(창이 돌거나 종료 기록을 기다림) 수거 뒤 검증 중(status running)인 attempt
 *  - 끝나지 않은 검증 명령 그룹이 남은 attempt(죽였는지 확정하지 못한 그룹이 다음 attempt와 겹치지 않게, 리뷰 daemon 2라운드 막음 2)
 * 슬롯은 미션 하나가 쥔다. 미션 안의 동시 실행 수는 엔진이 max_parallel로 정하므로 자기 미션(own)은 뺀다.
 */
export function executionBlocker(db: Db, own = ""): SlotAttempt | undefined {
  const cols = `a.id,a.mission_id,a.step_id,a.status,a.collected_at,m.workflow_id,m.runner_pid,m.runner_start,m.runner_token`;
  const open = db.prepare(`
    SELECT ${cols} FROM attempts a JOIN missions m ON m.id=a.mission_id
    WHERE m.status='running' AND m.id<>? AND (a.collected_at IS NULL OR a.status='running')
    ORDER BY a.collected_at IS NOT NULL, a.id LIMIT 1
  `).get(own) as SlotAttempt | undefined;
  if (open) return open;
  const running = db.prepare("SELECT id FROM missions WHERE status='running' AND id<>? ORDER BY id").all(own) as { id: string }[];
  for (const m of running) {
    const group = openVerifyGroups(db, m.id)[0];
    if (group) return db.prepare(`SELECT ${cols} FROM attempts a JOIN missions m ON m.id=a.mission_id WHERE a.id=?`).get(group.attemptId) as SlotAttempt | undefined;
  }
  return undefined;
}

/** 시작 기록(verify.command_started) 뒤 끝·회수 기록이 없는 검증 명령 그룹 */
export function openVerifyGroups(db: Db, missionId: string): { attemptId: string; pgid: number }[] {
  const rows = db.prepare(`SELECT attempt_id, type, data_json FROM events WHERE mission_id=?
    AND type IN ('verify.command_started','verify.command_finished','verify.command_reaped') ORDER BY seq`).all(missionId) as
    { attempt_id: string; type: string; data_json: string }[];
  const open = new Map<string, { attemptId: string; pgid: number }>();
  for (const r of rows) {
    const pgid = (JSON.parse(r.data_json) as { pgid: number }).pgid;
    const key = `${r.attempt_id}:${pgid}`;
    if (r.type === "verify.command_started") open.set(key, { attemptId: r.attempt_id, pgid });
    else open.delete(key);
  }
  return [...open.values()];
}

/** 소유한 미션 폴더의 논리 크기를 센다. 링크는 따라가지 않고 상한을 넘는 즉시 그만 센다. */
export function workspaceOverLimit(dir: string, max: number): boolean {
  let total = 0;
  function visit(file: string): boolean {
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(file, { throwIfNoEntry: false });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOTDIR") return false;
      if ((e as NodeJS.ErrnoException).code === "EACCES") return false;
      throw e;
    }
    if (!st) return false;
    if (!st.isDirectory()) {
      total += st.size;
      return total > max;
    }
    try {
      const children = fs.opendirSync(file);
      try {
        for (let child = children.readSync(); child; child = children.readSync()) {
          if (visit(path.join(file, child.name))) return true;
        }
      } finally {
        children.closeSync();
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EACCES") return false;
      if (!["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    }
    return false;
  }
  return visit(dir);
}

export function missionWorkspaceOverLimit(cfg: Config, missionId: string, max: number): boolean {
  return workspaceOverLimit(path.join(cfg.workDir, missionId), max);
}

/** 정지한 attempt/step과 미션 종료 상태를 같은 트랜잭션에서 기록한다. */
export function abortMission(db: Db, missionId: string, reason: MissionLimit): void {
  // 이미 취소 요청을 받은 미션은 상한에 걸려 멈춰도 canceled로 닫는다(요청에 202로 답했으므로).
  const m = db.prepare("SELECT cancel_requested_at FROM missions WHERE id=?").get(missionId) as { cancel_requested_at: number | null } | undefined;
  if (m?.cancel_requested_at != null) endOpenMission(db, missionId, "canceled", "canceled");
  else endOpenMission(db, missionId, "aborted_limit", reason);
}

/**
 * 끝나지 않은 단계를 닫고 미션을 종료 상태로 옮긴다(상한 중단·취소 공용). 이미 끝난 미션이면 아무것도 하지 않는다.
 * attempt가 있었거나 pending이 아닌 단계는 failed, 한 번도 시작하지 않은 pending 단계는 upstream_failed가 된다.
 * 호출하는 쪽이 쓰기 트랜잭션 안에서 부른다.
 */
export function endOpenMission(db: Db, missionId: string, status: "aborted_limit" | "canceled" | "failed", reason: string, from: readonly string[] = ["running", "waiting_quota", "waiting_input"], by?: string): boolean {
  const mission = db.prepare("SELECT status FROM missions WHERE id=?").get(missionId) as { status: string } | undefined;
  if (!mission || !from.includes(mission.status)) return false;
  const now = Date.now();
  const open = db.prepare(`
    SELECT s.step_id, s.status,
      (SELECT id FROM attempts a WHERE a.mission_id=s.mission_id AND a.step_id=s.step_id ORDER BY seq DESC LIMIT 1) AS attempt_id
    FROM step_runs s WHERE s.mission_id=? AND s.status NOT IN ('succeeded','failed','skipped_by_condition','upstream_failed')
  `).all(missionId) as { step_id: string; status: string; attempt_id: string | null }[];
  for (const step of open) {
    const stepStatus = step.attempt_id || step.status !== "pending" ? "failed" : "upstream_failed";
    appendEvent(db, { missionId, stepId: step.step_id, attemptId: step.attempt_id, type: `step.${stepStatus}`, source: "engine", data: { reason } });
    db.prepare("UPDATE step_runs SET status=?, final_attempt_id=?, finished_at=? WHERE mission_id=? AND step_id=?")
      .run(stepStatus, step.attempt_id, now, missionId, step.step_id);
  }
  appendEvent(db, { missionId, type: `mission.${status}`, source: "engine", data: { endReason: reason, ...(by ? { by } : {}) } });
  db.prepare("UPDATE missions SET status=?, end_reason=?, finished_at=?, paused_ms=paused_ms+CASE WHEN paused_at IS NULL THEN 0 ELSE max(0,?-paused_at) END, paused_at=NULL WHERE id=?")
    .run(status, reason, now, now, missionId);
  closeOpenInteractionsForTargetIn(db, TARGET_MISSION_QUOTA, missionId, {
    status: "canceled",
    reason: `미션 종료 (${status}: ${reason})`,
    decidedBy: by ?? "engine",
    source: by === "slack" || by === "web" || by === "cli" ? by : "engine",
    now,
  });
  closeOpenInteractionsForTargetIn(db, "mission_input", missionId, {
    status: "canceled", reason: `미션 종료 (${status}: ${reason})`, decidedBy: by ?? "engine",
    source: by === "slack" || by === "web" || by === "cli" ? by : "engine", now,
  });
  return true;
}
