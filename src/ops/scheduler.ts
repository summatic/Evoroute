import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { type Config, keychainService, type ScheduleConfig, type ScheduleKind } from "../config.js";
import { holdsDaemonLease, submitMission } from "../daemon/queue.js";
import { type Db, tx, withBusyRetry } from "../db/db.js";
import { groupState, matchStart, type ProcSys, processStart, realProcSys, sameProcessAlive, selfProcessStart } from "../proc.js";
import { agentEnvironment } from "../runner/agent-env.js";
import type { Runner } from "../runner/runner.js";
import { appendNotice, raiseAlert, resolveAlert } from "./alerts.js";
import { buildBriefing } from "./briefing.js";
import { collectGoogleBriefing, type GoogleBriefingSections } from "../google/briefing.js";
import { nextRunTime } from "./cron.js";
import { cleanOpsText } from "./redact.js";

/**
 * 내장 경량 스케줄러(mission-8 ops-scheduler).
 *
 * 신뢰 경계·원자성·비밀 보호
 *  - 실행 정의(kind·command·workflow·inputs·agents·timing·silent_token·notify)는 데몬 시작 시 확정한
 *    runner.cfg.schedules만 신뢰한다. DB schedules 표는 상태·시각 추적용이며 DB spec_json의 명령을 신뢰해 실행하지 않는다.
 *  - 조회 CLI(evoroute schedules)는 projectSchedules()로 읽기 전용 투영만 수행한다(DB 쓰기 없음).
 *  - 실행 전 단일 BEGIN IMMEDIATE 트랜잭션에서 (a) 정확한 데몬 lease token 확인, (b) 같은 스케줄의 살아 있는
 *    running 실행 부재 확인, (c) schedule_runs(status='running', slot_at, owner_pid/start/token) INSERT
 *    (UNIQUE(schedule_id, slot_at)), (d) schedules.next_run_at 선진행을 원자적으로 커밋한다.
 *  - script는 agentEnvironment 기반 최소 화이트리스트 환경만 전달해 API 키·토큰 상속을 차단하고,
 *    detached 프로세스 그룹(child_pgid)을 기록해 정상·오류·취소·재시작 모든 경로에서 후손 그룹까지 수거한다.
 *  - workflow는 영속 runId 기반 고유 제목 태그로 at-most-once 복구한다(0건 실패/경보, 1건 연결, 다건 이상 경보).
 */

const DEFAULT_SCRIPT_TIMEOUT_MS = 60_000;
const SCRIPT_OUTPUT_LIMIT = 256 * 1024;
const REAP_WAIT_MS = 2_000;
/** 틱 정산에서 그룹이 비기를 기다리는 시간. 이벤트 루프를 오래 막지 않고, 못 비우면 다음 틱에 다시 본다. */
const TICK_REAP_WAIT_MS = 100;

/** 이 프로세스에서 실행 주체가 아직 돌고 있는 실행 ID. 소유자가 이 프로세스인데 여기에 없는 running 행은 예외로 남은 행이다. */
const ACTIVE_RUNS = new Set<string>();
/** 실행 주체가 예외로 빠져나간 실행의 오류(정산 시 error에 남긴다). 정산되면 지운다. */
const STRANDED_ERRORS = new Map<string, string>();

/**
 * 시작 게이트: 셸이 stdin에서 한 줄을 받은 뒤에야 사용자 명령을 exec한다.
 * child_pgid·child_start가 DB에 커밋되기 전에 부모(스케줄러)가 SIGKILL되면 파이프가 닫혀
 * read가 EOF(종료 코드 125)로 즉시 끝나므로 사용자 명령은 아예 시작되지 않는다.
 */
const SCRIPT_GATED = 'IFS= read -r _ || exit 125; exec /bin/sh -c "$1" </dev/null';

export interface ScheduleSpecData {
  command: string | null;
  workflow: string | null;
  inputs: Record<string, string>;
  agents: string[];
  notify: boolean;
}

export interface ScheduleRow {
  id: string;
  name: string;
  kind: ScheduleKind;
  cron: string | null;
  every_minutes: number | null;
  jitter_sec: number;
  enabled: number;
  silent_token: string | null;
  spec_json: string;
  last_run_at: number | null;
  next_run_at: number | null;
  last_status: string | null;
  last_summary: string | null;
  updated_at: number;
}

export interface ScheduleRunRow {
  id: string;
  schedule_id: string;
  slot_at: number | null;
  status: "running" | "succeeded" | "suppressed" | "failed";
  mission_id: string | null;
  output_summary: string | null;
  error: string | null;
  owner_pid: number | null;
  owner_start: string | null;
  owner_token: string | null;
  child_pgid: number | null;
  child_start: string | null;
  started_at: number;
  finished_at: number | null;
}

export interface ScriptResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error: string | null;
}

export type ScheduleStage = "after_claim" | "after_submit" | "before_finalize";

export interface SchedulerRunOptions {
  now?: number | (() => number);
  wake?: () => void;
  random?: () => number;
  scriptTimeoutMs?: number;
  /** 데몬 실행권 토큰(있으면 claim 트랜잭션 안에서 정확한 lease 소유 여부를 검증한다) */
  leaseToken?: string | null;
  /** 중단 신호(opsAddon.stop 등): 배치를 멈추고 실행 중인 script 프로세스 그룹을 종료한다 */
  signal?: AbortSignal;
  /** 각 스케줄 시작 및 부수효과 직전 계속 진행 가능 여부(실행권 유지·종료 여부 확인) */
  shouldContinue?: () => boolean;
  /** 테스트 주입: script 실행 대체 */
  runScript?: (
    command: string,
    opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal; onSpawn?: (pgid: number, start: string | null) => void },
  ) => Promise<ScriptResult>;
  /** 테스트 주입: 실패 주입 훅(claim 직후·submit 직후·확정 직전) */
  onStage?: (stage: ScheduleStage, info: { runId: string; scheduleId: string; slotAt: number; missionId?: string }) => void;
  /** 중복 실행 방지용 현재 실행 중 schedule ID 집합 */
  inFlight?: Set<string>;
  /** 테스트 주입: 외부 Google 수집. 설정이 켜진 경우에만 호출한다. */
  collectGoogle?: (db: Db, now: number) => Promise<GoogleBriefingSections>;
  logGoogle?: (line: string) => void;
}

export interface ScheduleRunOutcome {
  runId: string;
  scheduleId: string;
  kind: ScheduleKind;
  status: "succeeded" | "suppressed" | "failed";
  missionId: string | null;
  outputSummary: string | null;
  error: string | null;
  notified: boolean;
  nextRunAt: number | null;
}

export interface RecoverScheduleOutcome {
  runId: string;
  scheduleId: string;
  action: "linked_mission" | "marked_failed" | "marked_anomaly" | "skipped_live_owner" | "skipped_live_group";
  missionId?: string;
}

function readClock(now?: number | (() => number)): number {
  return typeof now === "function" ? now() : (now ?? Date.now());
}

/** script 실행용 최소 화이트리스트 환경. 공급자 API 키·Slack 토큰 등 부모 비밀을 넘기지 않는다. */
export function scriptEnvironment(cfg: Config): Record<string, string> {
  const env: Record<string, string> = {
    ...agentEnvironment(cfg.userHome, cfg.accounts),
    EVOROUTE_HOME: cfg.home,
  };
  if (process.env.TZ) env.TZ = process.env.TZ;
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  return env;
}

/** workflow 예약 미션의 충돌 없는 영속 runId 접두사 */
export function workflowRunPrefix(scheduleId: string, runId: string): string {
  return `[schedule:${scheduleId} run:${runId}]`;
}

function specJsonOf(s: ScheduleConfig): string {
  const data: ScheduleSpecData = {
    command: s.command,
    workflow: s.workflow,
    inputs: s.inputs,
    agents: s.agents,
    notify: s.notify,
  };
  return JSON.stringify(data);
}

/**
 * 데몬/애드온 시작 시 config.json의 schedules를 DB schedules 표에 동기화한다(쓰기 전용 경로).
 * 타이밍(cron·every_minutes·jitter_sec)과 활성 상태가 그대로면 기존 next_run_at을 유지한다.
 */
export function syncSchedules(db: Db, configs: readonly ScheduleConfig[], now = Date.now(), random?: () => number): void {
  const existing = new Map(
    (db.prepare("SELECT * FROM schedules").all() as unknown as ScheduleRow[]).map((r) => [r.id, r]),
  );
  const desired = new Set(configs.map((c) => c.id));

  let dirty = false;
  for (const c of configs) {
    const cur = existing.get(c.id);
    const spec = specJsonOf(c);
    const en = c.enabled ? 1 : 0;
    if (
      !cur ||
      cur.name !== c.name ||
      cur.kind !== c.kind ||
      cur.cron !== c.cron ||
      cur.every_minutes !== c.everyMinutes ||
      cur.jitter_sec !== c.jitterSec ||
      cur.enabled !== en ||
      cur.silent_token !== c.silentToken ||
      cur.spec_json !== spec ||
      (c.enabled && cur.next_run_at === null)
    ) {
      dirty = true;
      break;
    }
  }
  if (!dirty) {
    for (const cur of existing.values()) {
      if (!desired.has(cur.id) && (cur.enabled !== 0 || cur.next_run_at !== null)) {
        dirty = true;
        break;
      }
    }
  }
  if (!dirty) return;

  withBusyRetry(() =>
    tx(db, () => {
      const current = new Map(
        (db.prepare("SELECT * FROM schedules").all() as unknown as ScheduleRow[]).map((r) => [r.id, r]),
      );
      for (const c of configs) {
        const cur = current.get(c.id);
        const spec = specJsonOf(c);
        const en = c.enabled ? 1 : 0;
        const timingSame =
          cur !== undefined &&
          cur.cron === c.cron &&
          cur.every_minutes === c.everyMinutes &&
          cur.jitter_sec === c.jitterSec &&
          cur.enabled === 1 &&
          cur.next_run_at !== null;
        const nextAt = !c.enabled
          ? null
          : timingSame
            ? cur.next_run_at
            : nextRunTime({ cron: c.cron, everyMinutes: c.everyMinutes, jitterSec: c.jitterSec }, c.id, now, random);

        db.prepare(`
          INSERT INTO schedules (id, name, kind, cron, every_minutes, jitter_sec, enabled, silent_token, spec_json, next_run_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            kind = excluded.kind,
            cron = excluded.cron,
            every_minutes = excluded.every_minutes,
            jitter_sec = excluded.jitter_sec,
            enabled = excluded.enabled,
            silent_token = excluded.silent_token,
            spec_json = excluded.spec_json,
            next_run_at = excluded.next_run_at,
            updated_at = excluded.updated_at
        `).run(c.id, c.name, c.kind, c.cron, c.everyMinutes, c.jitterSec, en, c.silentToken, spec, nextAt, now);
      }
      for (const cur of current.values()) {
        if (!desired.has(cur.id) && (cur.enabled !== 0 || cur.next_run_at !== null)) {
          db.prepare("UPDATE schedules SET enabled=0, next_run_at=NULL, updated_at=? WHERE id=?").run(now, cur.id);
        }
      }
    }),
  );
}

/**
 * 읽기 전용 스케줄 투영(evoroute schedules CLI용).
 * DB에 한 바이트도 쓰지 않고 DB 이력(last_run_at·last_status·next_run_at)과 현재 설정을 메모리에서 합쳐 돌려준다.
 */
export function projectSchedules(db: Db, configs: readonly ScheduleConfig[], now = Date.now(), random?: () => number): ScheduleRow[] {
  const dbRows = new Map(
    (db.prepare("SELECT * FROM schedules").all() as unknown as ScheduleRow[]).map((r) => [r.id, r]),
  );
  const out: ScheduleRow[] = [];
  const seen = new Set<string>();
  for (const c of configs) {
    seen.add(c.id);
    const cur = dbRows.get(c.id);
    const timingSame =
      cur !== undefined &&
      cur.cron === c.cron &&
      cur.every_minutes === c.everyMinutes &&
      cur.jitter_sec === c.jitterSec &&
      cur.enabled === 1 &&
      cur.next_run_at !== null;
    const nextAt = !c.enabled
      ? null
      : timingSame
        ? cur.next_run_at
        : nextRunTime({ cron: c.cron, everyMinutes: c.everyMinutes, jitterSec: c.jitterSec }, c.id, now, random);
    out.push({
      id: c.id,
      name: c.name,
      kind: c.kind,
      cron: c.cron,
      every_minutes: c.everyMinutes,
      jitter_sec: c.jitterSec,
      enabled: c.enabled ? 1 : 0,
      silent_token: c.silentToken,
      spec_json: specJsonOf(c),
      last_run_at: cur?.last_run_at ?? null,
      next_run_at: nextAt,
      last_status: cur?.last_status ?? null,
      last_summary: cur?.last_summary ?? null,
      updated_at: cur?.updated_at ?? now,
    });
  }
  for (const cur of dbRows.values()) {
    if (!seen.has(cur.id)) out.push({ ...cur, enabled: 0, next_run_at: null });
  }
  return out.sort((a, b) => {
    if (a.enabled !== b.enabled) return b.enabled - a.enabled;
    if ((a.next_run_at === null) !== (b.next_run_at === null)) return a.next_run_at === null ? 1 : -1;
    if (a.next_run_at !== null && b.next_run_at !== null && a.next_run_at !== b.next_run_at) return a.next_run_at - b.next_run_at;
    return a.id.localeCompare(b.id);
  });
}

export function listSchedules(db: Db): ScheduleRow[] {
  return db.prepare(`
    SELECT * FROM schedules
    ORDER BY enabled DESC, next_run_at IS NULL, next_run_at ASC, id ASC
  `).all() as unknown as ScheduleRow[];
}

export function listScheduleRuns(db: Db, scheduleId?: string, limit = 20): ScheduleRunRow[] {
  const n = Math.max(1, Math.min(200, limit));
  return (scheduleId
    ? db.prepare("SELECT * FROM schedule_runs WHERE schedule_id=? ORDER BY started_at DESC, rowid DESC LIMIT ?").all(scheduleId, n)
    : db.prepare("SELECT * FROM schedule_runs ORDER BY started_at DESC, rowid DESC LIMIT ?").all(n)) as unknown as ScheduleRunRow[];
}

/**
 * 죽은 소유자가 남긴 script 프로세스 그룹을 수거한다. 그룹이 비었음을 확인했을 때만 true(수거 완료)다.
 * pgrep·ps가 실패해 그룹 상태를 확인하지 못하면 살아 있는 것으로 보고 false를 돌려, 실행 행을 running으로 두고
 * 같은 스케줄의 다음 실행을 승인하지 않는다.
 */
export function reapProcessGroup(pgid: number, leaderStart: string | null, waitMs = REAP_WAIT_MS, sys: ProcSys = realProcSys): boolean {
  if (!(pgid > 0)) return true;
  if (leaderStart === null) {
    // 시작 시각이 없으면 PID 재사용 여부를 확정할 수 없으므로 그룹 구성원이 비었음을 확인했을 때만 안전하다고 본다.
    return groupState(pgid, sys).kind === "empty";
  }
  const leader = matchStart(pgid, leaderStart, sys);
  if (leader === "other") return true; // 이미 종료되어 다른 프로세스가 PID를 재사용함
  if (leader === "unknown") return false;
  const before = groupState(pgid, sys);
  if (before.kind === "empty") return true;
  if (before.kind === "unknown") return false;
  const target = process.platform !== "win32" ? -pgid : pgid;
  try {
    sys.kill(target, "SIGKILL");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return true;
  }
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (groupState(pgid, sys).kind === "empty") return true;
    if (Date.now() >= deadline) return false;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}

export function runScriptCommand(
  command: string,
  o: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal; onSpawn?: (pgid: number, start: string | null) => void },
): Promise<ScriptResult> {
  if (o.signal?.aborted) {
    return Promise.resolve({ exitCode: null, stdout: "", stderr: "", error: "중단됨" });
  }
  return new Promise((resolve) => {
    const grouped = process.platform !== "win32";
    const child = spawn("/bin/sh", ["-c", SCRIPT_GATED, "evoroute-sched", command], {
      cwd: o.cwd,
      env: o.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: grouped,
    });
    let stdout = "";
    let stderr = "";
    let error: string | null = null;
    const killGroup = () => {
      if (!child.pid) return;
      try {
        process.kill(grouped ? -child.pid : child.pid, "SIGKILL");
      } catch { /* 이미 종료 */ }
    };
    const stop = (reason: string) => {
      if (error !== null) return;
      error = reason;
      killGroup();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    child.stdin.on("error", () => {}); // 셸이 먼저 끝나 파이프가 닫힌 경우(EPIPE) 무시
    if (child.pid) {
      try {
        o.onSpawn?.(child.pid, processStart(child.pid));
        if (o.signal?.aborted) stop("중단됨");
        else if (error === null) child.stdin.end("\n");
      } catch (e) {
        stop((e as Error).message);
      }
    } else {
      child.stdin.destroy();
    }
    const onAbort = () => stop("중단됨");
    o.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => stop(`시간 초과(${Math.round(o.timeoutMs / 1000)}초)`), o.timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > SCRIPT_OUTPUT_LIMIT) stop("출력 크기 상한 초과");
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > SCRIPT_OUTPUT_LIMIT) stop("표준 오류 크기 상한 초과");
    });
    child.once("error", (e: NodeJS.ErrnoException) => {
      error ??= e.message;
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
      // 정상·오류·취소 모든 종료 경로에서 백그라운드 후손 프로세스 그룹까지 수거한다.
      killGroup();
      resolve({ exitCode: code, stdout, stderr, error });
    });
  });
}

function isUniqueConstraintError(e: unknown): boolean {
  const err = e as { errcode?: number; message?: string };
  return /UNIQUE constraint failed/.test(String(err?.message)) || err?.errcode === 2067;
}

/**
 * 데몬 시작 시 미확정 running 스케줄 실행 행을 복구한다.
 *  - 소유자 프로세스(owner_pid, owner_start)가 아직 살아 있으면 건드리지 않는다.
 *  - 소유자가 죽은 뒤 detached script 그룹(child_pgid)이 남아 있으면 SIGKILL로 수거 확인한다(수거 실패 시 중첩 방지 위해 running 유지).
 *  - workflow는 영속 runId 접두사로 missions를 대조한다: 1건이면 연결(succeeded), 0건이면 명시 실패+경보, 다건이면 이상 실패+경보.
 */
export function recoverScheduleRuns(
  db: Db,
  o: { now?: number; cooldownMs?: number; reapGroup?: (pgid: number, leaderStart: string | null) => boolean } = {},
): RecoverScheduleOutcome[] {
  const now = o.now ?? Date.now();
  const cooldownMs = o.cooldownMs ?? 60 * 60_000;
  const reap = o.reapGroup ?? reapProcessGroup;
  const rows = db.prepare(`
    SELECT r.*, s.kind AS schedule_kind, s.name AS schedule_name
    FROM schedule_runs r
    JOIN schedules s ON s.id = r.schedule_id
    WHERE r.status = 'running'
    ORDER BY r.started_at ASC, r.rowid ASC
  `).all() as unknown as RunningRow[];

  const outcomes: RecoverScheduleOutcome[] = [];
  for (const r of rows) {
    if (r.owner_pid !== null && r.owner_start !== null && sameProcessAlive(r.owner_pid, r.owner_start)) {
      outcomes.push({ runId: r.id, scheduleId: r.schedule_id, action: "skipped_live_owner" });
      continue;
    }
    const out = settleRunningRow(db, r, { now, cooldownMs, reap, cause: "restart" });
    if (out) outcomes.push(out);
  }
  return outcomes;
}

type RunningRow = ScheduleRunRow & { schedule_kind: ScheduleKind; schedule_name: string };

/**
 * running 행 하나를 정산한다(기동 복구와 틱 정산 공용). 그룹이 비었음을 확인하지 못하면 running으로 둔다.
 * workflow는 영속 runId 접두사로 접수 미션을 대조한다: 1건 연결, 다건 이상, 0건은 실패. leaseToken이 있으면 쓰기 트랜잭션 안에서
 * lease를 확인하고, 잃었으면 아무것도 쓰지 않고 null을 돌려준다.
 */
function settleRunningRow(
  db: Db,
  r: RunningRow,
  o: { now: number; cooldownMs: number; reap: (pgid: number, leaderStart: string | null) => boolean; cause: "restart" | "exception"; leaseToken?: string | null },
): RecoverScheduleOutcome | null {
  const now = o.now;
  const cooldownMs = o.cooldownMs;
  const lost = () => Boolean(o.leaseToken) && !holdsDaemonLease(db, o.leaseToken!);
  const write = (fn: () => void): boolean => tx(db, () => {
    if (lost()) return false;
    fn();
    return true;
  });
  if (r.child_pgid !== null && r.child_pgid > 0 && !o.reap(r.child_pgid, r.child_start)) {
    return { runId: r.id, scheduleId: r.schedule_id, action: "skipped_live_group" };
  }

  const alertFp = `schedule_failed:${r.schedule_id}`;
  if (r.schedule_kind === "workflow") {
    const prefix = workflowRunPrefix(r.schedule_id, r.id);
    const matches = db.prepare(
      "SELECT id FROM missions WHERE substr(title, 1, length(?)) = ? ORDER BY created_at ASC, id ASC",
    ).all(prefix, prefix) as { id: string }[];

    if (matches.length === 1) {
      const missionId = matches[0]!.id;
      const summary = `복구 연결: 미션 ${missionId}`;
      if (!write(() => {
        db.prepare(
          "UPDATE schedule_runs SET status='succeeded', mission_id=?, output_summary=?, error=NULL, finished_at=? WHERE id=? AND status='running'",
        ).run(missionId, summary, now, r.id);
        db.prepare(
          "UPDATE schedules SET last_status='succeeded', last_summary=?, updated_at=? WHERE id=? AND last_status='running'",
        ).run(summary, now, r.schedule_id);
      })) return null;
      STRANDED_ERRORS.delete(r.id);
      resolveAlert(db, alertFp, now, `예약 작업 복구 연결됨 (${r.schedule_name})`);
      return { runId: r.id, scheduleId: r.schedule_id, action: "linked_mission", missionId };
    }

    if (matches.length > 1) {
      const errMsg = cleanOpsText(`중복 미션 감지 (${matches.length}건): ${matches.map((m) => m.id).join(", ")}`, 500);
      if (!write(() => {
        db.prepare(
          "UPDATE schedule_runs SET status='failed', error=?, finished_at=? WHERE id=? AND status='running'",
        ).run(errMsg, now, r.id);
        db.prepare(
          "UPDATE schedules SET last_status='failed', last_summary=?, updated_at=? WHERE id=? AND last_status='running'",
        ).run(errMsg, now, r.schedule_id);
      })) return null;
      STRANDED_ERRORS.delete(r.id);
      raiseAlert(db, {
        kind: "schedule_failed",
        fingerprint: alertFp,
        severity: "critical",
        message: `예약 작업 복구 이상 (${r.schedule_name}): ${errMsg}`,
        detail: { scheduleId: r.schedule_id, runId: r.id, missionIds: matches.map((m) => m.id) },
      }, now, cooldownMs);
      return { runId: r.id, scheduleId: r.schedule_id, action: "marked_anomaly" };
    }
  }

  const detail = STRANDED_ERRORS.get(r.id);
  const errMsg = o.cause === "restart"
    ? "daemon_restarted_mid_run"
    : cleanOpsText(detail ? `executor_exception: ${detail}` : "executor_exception", 500);
  if (!write(() => {
    db.prepare(
      "UPDATE schedule_runs SET status='failed', error=?, finished_at=? WHERE id=? AND status='running'",
    ).run(errMsg, now, r.id);
    db.prepare(
      "UPDATE schedules SET last_status='failed', last_summary=?, updated_at=? WHERE id=? AND last_status='running'",
    ).run(errMsg, now, r.schedule_id);
  })) return null;
  STRANDED_ERRORS.delete(r.id);
  raiseAlert(db, {
    kind: "schedule_failed",
    fingerprint: alertFp,
    severity: "warn",
    message: o.cause === "restart"
      ? `예약 작업 중단 감지 (${r.schedule_name}): 실행 중 데몬이 재시작되어 미확정 상태로 종료됨`
      : `예약 작업 실행 예외 (${r.schedule_name}): ${errMsg}`,
    detail: { scheduleId: r.schedule_id, runId: r.id, slotAt: r.slot_at, error: errMsg },
  }, now, cooldownMs);
  return { runId: r.id, scheduleId: r.schedule_id, action: "marked_failed" };
}

export interface SettleScheduleRunsOptions {
  now?: number;
  cooldownMs?: number;
  /** 그룹 수거 대체(테스트 주입). 기본은 짧게 기다리는 reapProcessGroup이다. */
  reapGroup?: (pgid: number, leaderStart: string | null) => boolean;
  leaseToken?: string | null;
  /** 다른 프로세스가 소유한 running 행(죽은 소유자의 그룹 불명 등)도 다시 확인한다. 기본 false(ps 호출을 아낀다). */
  includeForeign?: boolean;
  shouldContinue?: () => boolean;
}

export interface SettleScheduleRunsResult {
  outcomes: RecoverScheduleOutcome[];
  errors: { runId: string; scheduleId: string; error: string }[];
}

/**
 * 살아 있는 데몬의 틱 정산(리뷰 종합 F02·B05). 소유자가 이 프로세스인데 실행 주체가 없는(예외로 빠져나간) running 행을 실행 단위로 정산한다.
 * 정산 저장이 실패한 행은 running으로 남아 다음 호출에서 다시 확인된다. includeForeign이면 죽은 소유자의 행도 기동 복구와 같은 판정으로 다시 본다.
 */
export function settleScheduleRuns(db: Db, o: SettleScheduleRunsOptions = {}): SettleScheduleRunsResult {
  const result: SettleScheduleRunsResult = { outcomes: [], errors: [] };
  if (o.shouldContinue?.() === false) return result;
  if (o.leaseToken && !holdsDaemonLease(db, o.leaseToken)) return result;
  const now = o.now ?? Date.now();
  const cooldownMs = o.cooldownMs ?? 60 * 60_000;
  const reap = o.reapGroup ?? ((pgid: number, start: string | null) => reapProcessGroup(pgid, start, TICK_REAP_WAIT_MS));
  let self: string | null = null;
  try { self = selfProcessStart(); } catch { /* 시작 시각을 모르면 이 프로세스가 선점한 행도 없다 */ }
  const rows = db.prepare(`
    SELECT r.*, s.kind AS schedule_kind, s.name AS schedule_name
    FROM schedule_runs r
    JOIN schedules s ON s.id = r.schedule_id
    WHERE r.status = 'running'
    ORDER BY r.started_at ASC, r.rowid ASC
  `).all() as unknown as RunningRow[];
  for (const r of rows) {
    if (o.shouldContinue?.() === false) break;
    const mine = self !== null && r.owner_pid === process.pid && r.owner_start === self;
    if (mine && ACTIVE_RUNS.has(r.id)) continue;
    try {
      if (!mine) {
        if (!o.includeForeign) continue;
        if (r.owner_pid !== null && r.owner_start !== null && sameProcessAlive(r.owner_pid, r.owner_start)) {
          result.outcomes.push({ runId: r.id, scheduleId: r.schedule_id, action: "skipped_live_owner" });
          continue;
        }
      }
      const out = settleRunningRow(db, r, { now, cooldownMs, reap, cause: mine ? "exception" : "restart", leaseToken: o.leaseToken ?? null });
      if (!out) break; // lease 상실
      result.outcomes.push(out);
    } catch (e) {
      result.errors.push({ runId: r.id, scheduleId: r.schedule_id, error: (e as Error).message });
    }
  }
  return result;
}

/** 한 배치에서 예약별로 난 예외. 다른 예약은 계속 진행했으며 그 결과는 outcomes에 있다. */
export class ScheduleBatchError extends Error {
  constructor(
    readonly outcomes: ScheduleRunOutcome[],
    readonly errors: { scheduleId: string; error: unknown }[],
  ) {
    super(errors.map((e) => `${e.scheduleId}: ${(e.error as Error)?.message ?? String(e.error)}`).join("; "));
    this.name = "ScheduleBatchError";
  }
}

interface ClaimedSlot {
  runId: string;
  slotAt: number;
  startedAt: number;
  nextRunAt: number | null;
}

/**
 * 실행 전 단일 BEGIN IMMEDIATE 트랜잭션에서 슬롯을 영속 선점한다.
 *  - leaseToken이 주어지면 트랜잭션 안에서 정확한 데몬 lease 소유 여부를 확인한다.
 *  - 같은 스케줄에 미확정 running 행이 남아 있으면 중첩 실행하지 않는다.
 *  - (schedule_id, slot_at) 부분 유일 인덱스로 동시 실행·재시작 중복을 DB 수준에서 차단한다.
 */
function claimScheduleSlot(
  db: Db,
  cfg: ScheduleConfig,
  expectedSlotAt: number,
  startedAt: number,
  opts: SchedulerRunOptions,
): ClaimedSlot | null {
  return tx(db, () => {
    if (opts.leaseToken && !holdsDaemonLease(db, opts.leaseToken)) return null;
    if (opts.signal?.aborted || opts.shouldContinue?.() === false) return null;

    const row = db.prepare("SELECT id, kind, cron, every_minutes, jitter_sec, enabled, next_run_at FROM schedules WHERE id=?").get(cfg.id) as
      | { id: string; kind: ScheduleKind; cron: string | null; every_minutes: number | null; jitter_sec: number; enabled: number; next_run_at: number | null }
      | undefined;
    if (
      !row ||
      row.enabled !== 1 ||
      row.kind !== cfg.kind ||
      row.cron !== cfg.cron ||
      row.every_minutes !== cfg.everyMinutes ||
      row.jitter_sec !== cfg.jitterSec ||
      row.next_run_at === null ||
      row.next_run_at !== expectedSlotAt ||
      row.next_run_at > startedAt
    ) {
      return null;
    }

    const activeRun = db.prepare("SELECT id FROM schedule_runs WHERE schedule_id=? AND status='running' LIMIT 1").get(cfg.id);
    if (activeRun) return null;

    const nextAt = nextRunTime(
      { cron: cfg.cron, everyMinutes: cfg.everyMinutes, jitterSec: cfg.jitterSec },
      cfg.id,
      Math.max(expectedSlotAt, startedAt),
      opts.random,
    );
    const runId = `sr_${randomUUID()}`;
    try {
      db.prepare(`
        INSERT INTO schedule_runs (id, schedule_id, slot_at, status, owner_pid, owner_start, owner_token, started_at)
        VALUES (?,?,?,'running',?,?,?,?)
      `).run(runId, cfg.id, expectedSlotAt, process.pid, selfProcessStart(), opts.leaseToken ?? null, startedAt);
    } catch (e) {
      if (isUniqueConstraintError(e)) {
        // 이 슬롯은 이미 기록되어 있으므로 next_run_at만 다음 슬롯으로 밀고 중복 실행을 막는다.
        db.prepare("UPDATE schedules SET next_run_at=?, updated_at=? WHERE id=? AND next_run_at=?").run(
          nextAt,
          startedAt,
          cfg.id,
          expectedSlotAt,
        );
        return null;
      }
      throw e;
    }

    db.prepare(
      "UPDATE schedules SET last_run_at=?, next_run_at=?, last_status='running', updated_at=? WHERE id=?",
    ).run(startedAt, nextAt, startedAt, cfg.id);
    return { runId, slotAt: expectedSlotAt, startedAt, nextRunAt: nextAt };
  });
}

function finalizeRun(
  db: Db,
  cfg: ScheduleConfig,
  claim: ClaimedSlot,
  result: {
    status: "succeeded" | "suppressed" | "failed";
    missionId: string | null;
    outputSummary: string | null;
    error: string | null;
    noticeText: string | null;
    noticeCategory: "ops.schedule" | "ops.briefing";
    finishedAt: number;
    cooldownMs: number;
  },
  random?: () => number,
): ScheduleRunOutcome {
  const nextAt = nextRunTime(
    { cron: cfg.cron, everyMinutes: cfg.everyMinutes, jitterSec: cfg.jitterSec },
    cfg.id,
    Math.max(claim.slotAt, claim.startedAt, result.finishedAt),
    random,
  );
  const safeSummary = result.outputSummary !== null ? cleanOpsText(result.outputSummary, 500) : null;
  const safeError = result.error !== null ? cleanOpsText(result.error, 500) : null;

  tx(db, () => {
    db.prepare(`
      UPDATE schedule_runs
      SET status=?, mission_id=?, output_summary=?, error=?, finished_at=?
      WHERE id=?
    `).run(result.status, result.missionId, safeSummary, safeError, result.finishedAt, claim.runId);
    db.prepare(`
      UPDATE schedules
      SET next_run_at=?, last_status=?, last_summary=?, updated_at=?
      WHERE id=?
    `).run(nextAt, result.status, safeError ?? safeSummary, result.finishedAt, cfg.id);
    if (result.noticeText !== null) {
      appendNotice(db, {
        category: result.noticeCategory,
        state: "report",
        scheduleId: cfg.id,
        title: cfg.name,
        text: result.noticeText,
      }, result.finishedAt);
    }
  });

  const alertFp = `schedule_failed:${cfg.id}`;
  if (result.status === "failed") {
    raiseAlert(db, {
      kind: "schedule_failed",
      fingerprint: alertFp,
      severity: "warn",
      message: `예약 작업 실패 (${cfg.name}): ${safeError ?? "알 수 없는 오류"}`,
      detail: { scheduleId: cfg.id, runId: claim.runId, slotAt: claim.slotAt, error: safeError },
    }, result.finishedAt, result.cooldownMs);
  } else {
    resolveAlert(db, alertFp, result.finishedAt, `예약 작업 복구됨 (${cfg.name})`);
  }

  return {
    runId: claim.runId,
    scheduleId: cfg.id,
    kind: cfg.kind,
    status: result.status,
    missionId: result.missionId,
    outputSummary: safeSummary,
    error: safeError,
    notified: result.noticeText !== null,
    nextRunAt: nextAt,
  };
}

/**
 * 단일 스케줄 항목을 신뢰된 ScheduleConfig 기준으로 실행한다.
 * DB schedules.spec_json의 command/workflow/inputs/agents는 실행에 쓰지 않는다.
 */
export async function executeSchedule(
  runner: Runner,
  cfg: ScheduleConfig,
  expectedSlotAt: number,
  opts: SchedulerRunOptions = {},
): Promise<ScheduleRunOutcome | null> {
  if (!cfg.enabled) return null;
  const startedAt = readClock(opts.now);
  const cooldownMs = runner.cfg.ops.alertCooldownMinutes * 60_000;

  // briefing은 순수 DB 조회이므로 claim+집계+확정을 단일 BEGIN IMMEDIATE 트랜잭션으로 원자 처리한다.
  if (cfg.kind === "briefing") {
    let google: GoogleBriefingSections | undefined;
    if (runner.cfg.googleEnabled) {
      try { google = opts.collectGoogle ? await opts.collectGoogle(runner.db, startedAt)
        : await collectGoogleBriefing(runner.db, startedAt, { log: opts.logGoogle, vaultService: keychainService(runner.cfg, "google") }); }
      catch { opts.logGoogle?.("google: 브리핑 수집 실패 (unavailable)"); }
    }
    let outcome: ScheduleRunOutcome | null = null;
    tx(runner.db, () => {
      if (opts.leaseToken && !holdsDaemonLease(runner.db, opts.leaseToken)) return;
      if (opts.signal?.aborted || opts.shouldContinue?.() === false) return;
      const row = runner.db.prepare("SELECT kind, cron, every_minutes, jitter_sec, enabled, next_run_at FROM schedules WHERE id=?").get(cfg.id) as
        | { kind: ScheduleKind; cron: string | null; every_minutes: number | null; jitter_sec: number; enabled: number; next_run_at: number | null }
        | undefined;
      if (
        !row ||
        row.enabled !== 1 ||
        row.kind !== cfg.kind ||
        row.cron !== cfg.cron ||
        row.every_minutes !== cfg.everyMinutes ||
        row.jitter_sec !== cfg.jitterSec ||
        row.next_run_at === null ||
        row.next_run_at !== expectedSlotAt ||
        row.next_run_at > startedAt
      ) return;
      if (runner.db.prepare("SELECT 1 FROM schedule_runs WHERE schedule_id=? AND status='running' LIMIT 1").get(cfg.id)) return;

      const report = buildBriefing(runner.db, startedAt, 24, google);
      const suppressed = report.quiet && cfg.silentToken !== null;
      const status: "succeeded" | "suppressed" = suppressed ? "suppressed" : "succeeded";
      const summary = cleanOpsText(suppressed ? cfg.silentToken! : report.text, 500);
      const noticeText = !suppressed && cfg.notify ? report.text : null;
      const finishedAt = readClock(opts.now);
      const nextAt = nextRunTime(
        { cron: cfg.cron, everyMinutes: cfg.everyMinutes, jitterSec: cfg.jitterSec },
        cfg.id,
        Math.max(expectedSlotAt, startedAt, finishedAt),
        opts.random,
      );
      const runId = `sr_${randomUUID()}`;
      try {
        runner.db.prepare(`
          INSERT INTO schedule_runs (id, schedule_id, slot_at, status, output_summary, owner_pid, owner_start, owner_token, started_at, finished_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)
        `).run(runId, cfg.id, expectedSlotAt, status, summary, process.pid, selfProcessStart(), opts.leaseToken ?? null, startedAt, finishedAt);
      } catch (e) {
        if (isUniqueConstraintError(e)) {
          runner.db.prepare("UPDATE schedules SET next_run_at=?, updated_at=? WHERE id=? AND next_run_at=?").run(nextAt, finishedAt, cfg.id, expectedSlotAt);
          return;
        }
        throw e;
      }
      runner.db.prepare(
        "UPDATE schedules SET last_run_at=?, next_run_at=?, last_status=?, last_summary=?, updated_at=? WHERE id=?",
      ).run(startedAt, nextAt, status, summary, finishedAt, cfg.id);
      if (noticeText !== null) {
        appendNotice(
          runner.db,
          {
            category: "ops.briefing",
            state: "report",
            scheduleId: cfg.id,
            title: cfg.name,
            text: noticeText,
            ...(report.actions.length ? { briefingActions: report.actions } : {}),
          },
          finishedAt,
        );
      }
      outcome = { runId, scheduleId: cfg.id, kind: "briefing", status, missionId: null, outputSummary: summary, error: null, notified: noticeText !== null, nextRunAt: nextAt };
    });
    if (outcome) resolveAlert(runner.db, `schedule_failed:${cfg.id}`, readClock(opts.now), `예약 작업 복구됨 (${cfg.name})`);
    return outcome;
  }

  // script / workflow: 부수효과 전에 영속 claim + next_run_at 선진행 커밋
  const claim = claimScheduleSlot(runner.db, cfg, expectedSlotAt, startedAt, opts);
  if (!claim) return null;
  ACTIVE_RUNS.add(claim.runId);
  try {
    return await executeClaimed(runner, cfg, claim, opts, cooldownMs);
  } catch (e) {
    // 실행 주체가 예외로 빠져나간다. 행이 아직 running이면 오류를 남겨 두고 다음 틱 정산(settleScheduleRuns)이 실행 단위로 마무리한다.
    try {
      const row = runner.db.prepare("SELECT status FROM schedule_runs WHERE id=?").get(claim.runId) as { status: string } | undefined;
      if (row?.status === "running") STRANDED_ERRORS.set(claim.runId, cleanOpsText((e as Error)?.message ?? String(e), 300));
    } catch { /* 정산에서 일반 오류로 기록된다 */ }
    throw e;
  } finally {
    ACTIVE_RUNS.delete(claim.runId);
  }
}

async function executeClaimed(
  runner: Runner,
  cfg: ScheduleConfig,
  claim: ClaimedSlot,
  opts: SchedulerRunOptions,
  cooldownMs: number,
): Promise<ScheduleRunOutcome> {
  opts.onStage?.("after_claim", { runId: claim.runId, scheduleId: cfg.id, slotAt: claim.slotAt });

  const abortedBeforeEffect = () =>
    Boolean(opts.signal?.aborted) ||
    opts.shouldContinue?.() === false ||
    (opts.leaseToken ? !holdsDaemonLease(runner.db, opts.leaseToken) : false);

  if (abortedBeforeEffect()) {
    return finalizeRun(runner.db, cfg, claim, {
      status: "failed",
      missionId: null,
      outputSummary: null,
      error: "중단됨(실행 전 취소)",
      noticeText: null,
      noticeCategory: "ops.schedule",
      finishedAt: readClock(opts.now),
      cooldownMs,
    }, opts.random);
  }

  let status: "succeeded" | "suppressed" | "failed" = "succeeded";
  let missionId: string | null = null;
  let outputSummary: string | null = null;
  let error: string | null = null;
  let noticeText: string | null = null;

  if (cfg.kind === "script") {
    if (!cfg.command) {
      status = "failed";
      error = "실행할 command가 비어 있습니다";
    } else {
      const execFn = opts.runScript ?? runScriptCommand;
      const res = await execFn(cfg.command, {
        cwd: runner.cfg.home,
        env: scriptEnvironment(runner.cfg),
        timeoutMs: opts.scriptTimeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS,
        ...(opts.signal ? { signal: opts.signal } : {}),
        onSpawn: (pgid, start) => {
          if (!start) throw new Error("자식 프로세스 시작 시각 확인 실패");
          tx(runner.db, () => {
            if (abortedBeforeEffect()) throw new Error("중단됨");
            runner.db.prepare("UPDATE schedule_runs SET child_pgid=?, child_start=? WHERE id=? AND status='running'").run(pgid, start, claim.runId);
          });
        },
      });
      if (res.error || res.exitCode !== 0) {
        status = "failed";
        error = res.error ?? (res.stderr.trim() || `종료 코드 ${res.exitCode ?? "signal"}`);
      } else {
        const trimmed = res.stdout.trim();
        if (!trimmed || (cfg.silentToken !== null && trimmed === cfg.silentToken)) {
          status = "suppressed";
          outputSummary = trimmed || "(빈 출력)";
        } else {
          status = "succeeded";
          outputSummary = trimmed;
          if (cfg.notify) noticeText = trimmed;
        }
      }
    }
  } else if (cfg.kind === "workflow") {
    if (!cfg.workflow) {
      status = "failed";
      error = "실행할 workflow가 비어 있습니다";
    } else {
      const r = submitMission(runner, {
        workflow: cfg.workflow,
        inputs: cfg.inputs,
        source: "cli",
        ...(cfg.agents.length ? { agents: cfg.agents } : {}),
        title: `${workflowRunPrefix(cfg.id, claim.runId)} ${cfg.name}`,
      });
      if (!r.ok) {
        status = "failed";
        error = r.errors.join("; ");
      } else {
        status = "succeeded";
        missionId = r.missionId;
        outputSummary = `접수 ${r.missionId} (대기열 ${r.position}번째)`;
        opts.onStage?.("after_submit", { runId: claim.runId, scheduleId: cfg.id, slotAt: claim.slotAt, missionId: r.missionId });
        opts.wake?.();
        if (cfg.notify) noticeText = `워크플로우 ${cfg.workflow} 접수: ${r.missionId} (대기열 ${r.position}번째)`;
      }
    }
  }

  opts.onStage?.("before_finalize", { runId: claim.runId, scheduleId: cfg.id, slotAt: claim.slotAt, ...(missionId ? { missionId } : {}) });
  return finalizeRun(runner.db, cfg, claim, {
    status,
    missionId,
    outputSummary,
    error,
    noticeText,
    noticeCategory: "ops.schedule",
    finishedAt: readClock(opts.now),
    cooldownMs,
  }, opts.random);
}

/** next_run_at이 도래한 활성 스케줄을 신뢰된 runner.cfg.schedules 기준으로 실행한다. */
export async function runDueSchedules(runner: Runner, opts: SchedulerRunOptions = {}): Promise<ScheduleRunOutcome[]> {
  if (opts.signal?.aborted || opts.shouldContinue?.() === false) return [];
  const trustedById = new Map(runner.cfg.schedules.filter((s) => s.enabled).map((s) => [s.id, s]));
  if (trustedById.size === 0) return [];

  const checkNow = readClock(opts.now);
  const due = runner.db.prepare(`
    SELECT id, kind, cron, every_minutes, jitter_sec, next_run_at FROM schedules
    WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
    ORDER BY next_run_at ASC, id ASC
  `).all(checkNow) as { id: string; kind: ScheduleKind; cron: string | null; every_minutes: number | null; jitter_sec: number; next_run_at: number }[];

  const outcomes: ScheduleRunOutcome[] = [];
  const inFlight = opts.inFlight ?? new Set<string>();
  const errors: { scheduleId: string; error: unknown }[] = [];
  for (const row of due) {
    if (opts.signal?.aborted || opts.shouldContinue?.() === false) break;
    const cfg = trustedById.get(row.id);
    // DB 행이 신뢰된 runner.cfg.schedules와 다르면(미등록·비활성·kind/timing 불일치) 실행하지 않는다.
    if (
      !cfg ||
      !cfg.enabled ||
      cfg.kind !== row.kind ||
      cfg.cron !== row.cron ||
      cfg.everyMinutes !== row.every_minutes ||
      cfg.jitterSec !== row.jitter_sec
    ) continue;
    if (inFlight.has(cfg.id)) continue;
    inFlight.add(cfg.id);
    try {
      const out = await executeSchedule(runner, cfg, row.next_run_at, opts);
      if (out) outcomes.push(out);
    } catch (e) {
      // 한 예약의 예외로 배치를 멈추지 않는다. 남은 running 행은 다음 틱 정산이 맡는다.
      errors.push({ scheduleId: cfg.id, error: e });
    } finally {
      inFlight.delete(cfg.id);
    }
  }
  if (errors.length) throw new ScheduleBatchError(outcomes, errors);
  return outcomes;
}
