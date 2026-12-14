import { REAL_AGENTS } from "../adapters/index.js";
import type { Config } from "../config.js";
import { appendEvent, type Db } from "../db/db.js";
import { probeAvailability } from "../doctor.js";
import { executionBlocker } from "../limits.js";
import { jitterMs } from "./cron.js";

/**
 * 주기 doctor --probe(mission-8 ops-scheduler).
 *
 *  - 유휴 슬롯일 때만 실행한다(실행 중 미션·수거/검증 대기 attempt가 하나라도 있으면 건너뛴다).
 *  - unavailable 에이전트가 있으면 해당 에이전트만 probe_recovery_minutes(기본 15분) 간격으로 복구 확인한다.
 *  - 모든 에이전트가 정상이면 probe_daily_hour(기본 지역 시각 4시)+지터 이후 하루 1회 정기 점검한다.
 *  - 점검 결과는 agent_health에 기록되고 ops.probe 이벤트를 남긴다. 직후 헬스체크가 상태 전환(ok↔unavailable)을 감지해 알린다.
 */

const MINUTE = 60_000;
const DEFAULT_RECOVERY_JITTER_SEC = 30;
const DEFAULT_DAILY_JITTER_SEC = 300;

export type ProbeMode = "recovery" | "daily";

export interface ProbePlan {
  run: boolean;
  mode?: ProbeMode;
  agents?: string[];
  reason?: "busy" | "recovery_wait" | "daily_not_due" | "no_agents";
}

export interface ProbeOptions {
  now?: number | (() => number);
  /** 데몬의 메모리 슬롯 점유 여부(있으면 DB 체크와 함께 본다) */
  isBusy?: () => boolean;
  /** 점검 대상 에이전트 목록(기본 REAL_AGENTS) */
  agents?: readonly string[];
  /** 테스트 주입: 실제 CLI probe 대신 */
  probe?: typeof probeAvailability;
  /** 복구 probe 지터 상한(초, 기본 30. 0이면 지터 없음) */
  recoveryJitterSec?: number;
  /** 일 1회 정기 probe 지터 상한(초, 기본 300. 0이면 지터 없음) */
  dailyJitterSec?: number;
  /** 테스트용 결정/난수 함수 */
  random?: () => number;
}

export interface ProbeOutcome {
  ran: boolean;
  mode?: ProbeMode;
  agents?: string[];
  reason?: ProbePlan["reason"];
  results?: Awaited<ReturnType<typeof probeAvailability>>;
}

/** 실행 슬롯이 완전히 비어 있는가(미션·attempt·검증 그룹 모두 없음). */
export function isSlotIdle(db: Db, isBusy?: () => boolean): boolean {
  if (isBusy?.()) return false;
  if (executionBlocker(db)) return false;
  const active = db.prepare("SELECT count(*) AS n FROM missions WHERE status IN ('running','waiting_quota')").get() as { n: number };
  return active.n === 0;
}

/** 지역 시각 기준으로 해당 날짜의 dailyHour:00:00.000 시각(ms)과 지터가 더해진 목표 시각을 계산한다. */
export function dailyProbeWindow(now: number, dailyHour: number, jitterSec: number, random?: () => number): { dayStart: number; targetAt: number } {
  const d = new Date(now);
  d.setHours(dailyHour, 0, 0, 0);
  const dayStart = d.getTime();
  const targetAt = dayStart + jitterMs("probe:daily", dayStart, jitterSec, random);
  return { dayStart, targetAt };
}

/** 오늘(dayStart 이후) 정기 daily probe를 이미 실행했는가 */
function hasDailyProbeRun(db: Db, dayStart: number): boolean {
  return db.prepare(
    "SELECT 1 FROM events WHERE type='ops.probe' AND json_extract(data_json,'$.mode')='daily' AND at >= ? LIMIT 1",
  ).get(dayStart) !== undefined;
}

/** 해당 에이전트의 마지막 recovery probe 이벤트 시각(없으면 0) */
function lastRecoveryProbeAt(db: Db, agent: string): number {
  const rows = db.prepare(
    "SELECT at, data_json FROM events WHERE type='ops.probe' AND json_extract(data_json,'$.mode')='recovery' ORDER BY at DESC, seq DESC LIMIT 20",
  ).all() as { at: number; data_json: string | null }[];
  for (const r of rows) {
    if (!r.data_json) continue;
    try {
      const d = JSON.parse(r.data_json) as { agents?: unknown };
      if (Array.isArray(d.agents) && d.agents.includes(agent)) return r.at;
    } catch { /* ignore */ }
  }
  return 0;
}

/** 지금 주기 probe를 실행할 차례인지 판단한다(읽기 전용). */
export function planPeriodicProbe(db: Db, cfg: Config, opts: ProbeOptions = {}): ProbePlan {
  const now = typeof opts.now === "function" ? opts.now() : (opts.now ?? Date.now());
  const allowed = [...new Set(opts.agents ?? REAL_AGENTS)];
  if (!allowed.length) return { run: false, reason: "no_agents" };
  if (!isSlotIdle(db, opts.isBusy)) return { run: false, reason: "busy" };

  const unavailable = db.prepare(`
    SELECT agent, checked_at, probe_checked_at
    FROM agent_health
    WHERE state = 'unavailable' AND model = '*'
    ORDER BY agent
  `).all() as { agent: string; checked_at: number; probe_checked_at: number | null }[];

  const targets = unavailable.filter((r) => allowed.includes(r.agent));
  if (targets.length > 0) {
    const intervalMs = cfg.ops.probeRecoveryMinutes * MINUTE;
    const maxJitter = Math.min(opts.recoveryJitterSec ?? DEFAULT_RECOVERY_JITTER_SEC, Math.floor(intervalMs / 2_000));
    const due: string[] = [];
    for (const r of targets) {
      const last = Math.max(r.probe_checked_at ?? 0, r.checked_at ?? 0, lastRecoveryProbeAt(db, r.agent));
      const base = last + intervalMs;
      const dueAt = base + jitterMs(`probe:recovery:${r.agent}`, base, maxJitter, opts.random);
      if (now >= dueAt) due.push(r.agent);
    }
    if (due.length > 0) return { run: true, mode: "recovery", agents: due };
    return { run: false, reason: "recovery_wait" };
  }

  const dailyJitterSec = opts.dailyJitterSec ?? DEFAULT_DAILY_JITTER_SEC;
  const { dayStart, targetAt } = dailyProbeWindow(now, cfg.ops.probeDailyHour, dailyJitterSec, opts.random);
  if (now >= targetAt && !hasDailyProbeRun(db, dayStart)) {
    return { run: true, mode: "daily", agents: allowed };
  }
  return { run: false, reason: "daily_not_due" };
}

/** 유휴 슬롯·주기 조건이 맞을 때만 doctor --probe를 실행하고 ops.probe 이벤트를 남긴다. */
export async function runPeriodicProbe(db: Db, cfg: Config, opts: ProbeOptions = {}): Promise<ProbeOutcome> {
  const plan = planPeriodicProbe(db, cfg, opts);
  if (!plan.run || !plan.mode || !plan.agents?.length) {
    return { ran: false, ...(plan.reason ? { reason: plan.reason } : {}) };
  }
  const probe = opts.probe ?? probeAvailability;
  const results = await probe(cfg, plan.agents);
  const at = typeof opts.now === "function" ? opts.now() : (opts.now ?? Date.now());
  appendEvent(db, {
    type: "ops.probe",
    source: "ops",
    at,
    data: {
      mode: plan.mode,
      agents: plan.agents,
      results: results.map((r) => ({ agent: r.agent, state: r.state, failure: r.failure, reason: r.reason, streak: r.streak })),
    },
  });
  return { ran: true, mode: plan.mode, agents: plan.agents, results };
}
