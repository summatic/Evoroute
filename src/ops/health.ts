import { execFile } from "node:child_process";
import fs from "node:fs";
import type { Config } from "../config.js";
import type { Db } from "../db/db.js";
import { type AlertObservation, type ReconcileResult, reconcileAlerts } from "./alerts.js";
import { cleanOpsText } from "./redact.js";

/**
 * 0-토큰 운영 헬스체크(mission-8 ops-scheduler).
 *
 * LLM·에이전트를 호출하지 않고 로컬 OS·DB·Tailscale 상태만 점검한다.
 *  1. 디스크 여유(statfsSync): cfg.ops.diskMinGb 미만이면 disk_low
 *  2. 로그인 만료 임박(events.type = 'agent.signin_expiring'): 이후 정상 실행·probe가 없으면 signin_expiring
 *  3. 데몬 재시작/실행권 회수(daemon.lease_reclaimed, 잦은 daemon.started): daemon_restart
 *  4. 에이전트 사용 불가(agent_health.state = 'unavailable'): agent_unavailable
 *  5. Tailscale(check_tailscale=true일 때만 `tailscale status --json`): tailscale_down
 *
 * 모든 항목이 정상이면 관찰 0건 → reconcileAlerts가 아무것도 쓰지 않는다(알림 0건).
 * 이상(ok→open), 쿨다운 경과 재알림(reminder), 복구(open→resolved) 때만 ops.notify 이벤트를 남긴다.
 */

const GB = 1024 ** 3;
const SIGNIN_WINDOW_MS = 24 * 60 * 60_000;
const RECLAIM_WINDOW_MS = 60 * 60_000;
const FREQUENT_RESTART_WINDOW_MS = 15 * 60_000;
const FREQUENT_RESTART_THRESHOLD = 3;
const TAILSCALE_TIMEOUT_MS = 5_000;

export interface TailscaleCheckResult {
  ok: boolean;
  backendState?: string;
  online?: boolean;
  error?: string;
}

export interface HealthCheckOptions {
  now?: number | (() => number);
  /** 테스트 주입: 경로의 여유 바이트 조회 */
  freeBytes?: (dir: string) => bigint;
  /** 테스트 주입: `tailscale status --json` 점검 대체 */
  checkTailscale?: () => Promise<TailscaleCheckResult>;
  signinWindowMs?: number;
  restartWindowMs?: number;
  frequentRestartWindowMs?: number;
  frequentRestartThreshold?: number;
}

export interface HealthCheckOutcome {
  checkedKinds: string[];
  observed: AlertObservation[];
  reconciled: ReconcileResult;
}

function defaultFreeBytes(dir: string): bigint {
  const st = fs.statfsSync(dir, { bigint: true });
  return st.bavail * st.bsize;
}

export function checkDiskLow(cfg: Config, freeBytes: (dir: string) => bigint = defaultFreeBytes): AlertObservation[] {
  const minGb = cfg.ops.diskMinGb;
  if (!(minGb > 0)) return [];
  let free: bigint;
  try {
    free = freeBytes(cfg.home);
  } catch (e) {
    return [{
      kind: "disk_low",
      fingerprint: "disk_low",
      severity: "warn",
      message: `디스크 여유 확인 실패: ${(e as Error).message}`,
      detail: { home: cfg.home, error: (e as Error).message },
    }];
  }
  const minBytes = BigInt(Math.round(minGb * GB));
  if (free >= minBytes) return [];
  const freeGb = Number(free) / GB;
  return [{
    kind: "disk_low",
    fingerprint: "disk_low",
    severity: free * 2n < minBytes ? "critical" : "warn",
    message: `디스크 여유 부족: ${freeGb.toFixed(2)} GB 남음 (기준 ${minGb} GB)`,
    detail: { freeBytes: Number(free), freeGb: Number(freeGb.toFixed(2)), minGb },
  }];
}

export function checkSignInExpiring(db: Db, now: number, windowMs = SIGNIN_WINDOW_MS): AlertObservation[] {
  const rows = db.prepare(`
    SELECT e.seq, e.at, e.attempt_id, e.data_json, a.agent AS attempt_agent
    FROM events e
    LEFT JOIN attempts a ON a.id = e.attempt_id
    WHERE e.type = 'agent.signin_expiring' AND e.at >= ?
    ORDER BY e.at DESC, e.seq DESC
  `).all(now - windowMs) as {
    seq: number; at: number; attempt_id: string | null; data_json: string | null; attempt_agent: string | null;
  }[];

  const latestByAgent = new Map<string, { at: number; attemptId: string | null; warning: string }>();
  for (const r of rows) {
    let parsed: unknown = null;
    if (r.data_json) {
      try {
        parsed = JSON.parse(r.data_json);
      } catch {
        parsed = r.data_json;
      }
    }
    const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    const agent = r.attempt_agent ?? (typeof obj?.agent === "string" && obj.agent.trim() ? obj.agent.trim() : "unknown");
    if (latestByAgent.has(agent)) continue;
    const warning = typeof parsed === "string"
      ? parsed.trim()
      : typeof obj?.message === "string"
        ? obj.message.trim()
        : typeof obj?.warning === "string"
          ? obj.warning.trim()
          : "로그인 만료 경고가 감지되었습니다";
    latestByAgent.set(agent, { at: r.at, attemptId: r.attempt_id, warning });
  }

  const out: AlertObservation[] = [];
  for (const [agent, info] of latestByAgent) {
    if (agent !== "unknown") {
      // 이후 정상 probe나 경고 없는 성공 attempt가 있으면 이미 갱신된 것으로 본다.
      const probedOk = db.prepare(
        "SELECT 1 FROM agent_health WHERE agent=? AND model='*' AND state='ok' AND probe_failures=0 AND probe_checked_at > ?",
      ).get(agent, info.at);
      if (probedOk) continue;
      const cleanSuccess = db.prepare(`
        SELECT 1 FROM attempts a
        WHERE a.agent=? AND a.status='succeeded' AND a.collected_at > ?
          AND NOT EXISTS (SELECT 1 FROM events e WHERE e.attempt_id=a.id AND e.type='agent.signin_expiring')
        LIMIT 1
      `).get(agent, info.at);
      if (cleanSuccess) continue;
    }
    const snippet = cleanOpsText(info.warning.replace(/\s+/g, " "), 200);
    out.push({
      kind: "signin_expiring",
      fingerprint: `signin_expiring:${agent}`,
      severity: "warn",
      message: `${agent} 로그인 만료 임박: ${snippet}`,
      detail: { agent, attemptId: info.attemptId, at: info.at },
    });
  }
  return out;
}

export function checkDaemonRestart(
  db: Db,
  now: number,
  o: { restartWindowMs?: number; frequentRestartWindowMs?: number; frequentRestartThreshold?: number } = {},
): AlertObservation[] {
  const out: AlertObservation[] = [];
  const reclaimWindowMs = o.restartWindowMs ?? RECLAIM_WINDOW_MS;
  const reclaimed = db.prepare(
    "SELECT seq, at, data_json FROM events WHERE type='daemon.lease_reclaimed' AND at >= ? ORDER BY at DESC, seq DESC",
  ).all(now - reclaimWindowMs) as { seq: number; at: number; data_json: string | null }[];
  if (reclaimed.length > 0) {
    let deadPid: number | null = null;
    try {
      const d = reclaimed[0]!.data_json ? (JSON.parse(reclaimed[0]!.data_json) as { deadPid?: number }) : null;
      if (typeof d?.deadPid === "number") deadPid = d.deadPid;
    } catch { /* ignore */ }
    out.push({
      kind: "daemon_restart",
      fingerprint: "daemon_restart:lease_reclaimed",
      severity: reclaimed.length >= 3 ? "critical" : "warn",
      message: `데몬 비정상 종료 후 실행권 회수 (${reclaimed.length}회, 직전 PID ${deadPid ?? "?"})`,
      detail: { count: reclaimed.length, latestAt: reclaimed[0]!.at, deadPid },
    });
  }

  const freqWindowMs = o.frequentRestartWindowMs ?? FREQUENT_RESTART_WINDOW_MS;
  const freqThreshold = o.frequentRestartThreshold ?? FREQUENT_RESTART_THRESHOLD;
  const started = db.prepare(
    "SELECT count(*) AS n, max(at) AS latest FROM events WHERE type='daemon.started' AND at >= ?",
  ).get(now - freqWindowMs) as { n: number; latest: number | null };
  if (started.n >= freqThreshold) {
    const mins = Math.max(1, Math.round(freqWindowMs / 60_000));
    out.push({
      kind: "daemon_restart",
      fingerprint: "daemon_restart:frequent",
      severity: "warn",
      message: `데몬이 최근 ${mins}분간 ${started.n}회 재시작되었습니다`,
      detail: { count: started.n, windowMinutes: mins, latestAt: started.latest },
    });
  }
  return out;
}

export function checkAgentsUnavailable(db: Db): AlertObservation[] {
  const rows = db.prepare(`
    SELECT agent, model, reason, probe_reason, probe_failures, checked_at, probe_checked_at
    FROM agent_health
    WHERE state = 'unavailable'
    ORDER BY agent, model
  `).all() as {
    agent: string; model: string; reason: string | null; probe_reason: string | null;
    probe_failures: number; checked_at: number; probe_checked_at: number | null;
  }[];

  return rows.map((r) => {
    const label = r.model === "*" ? r.agent : `${r.agent}/${r.model}`;
    const why = r.probe_reason || r.reason || "unavailable";
    return {
      kind: "agent_unavailable" as const,
      fingerprint: `agent_unavailable:${r.agent}/${r.model}`,
      severity: "critical" as const,
      message: `에이전트 사용 불가: ${label} (${why})`,
      detail: { agent: r.agent, model: r.model, reason: why, probeFailures: r.probe_failures, checkedAt: r.checked_at, probeCheckedAt: r.probe_checked_at },
    };
  });
}

export function defaultCheckTailscale(): Promise<TailscaleCheckResult> {
  return new Promise((resolve) => {
    execFile("tailscale", ["status", "--json"], { encoding: "utf8", timeout: TAILSCALE_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code;
        const msg = code === "ENOENT" ? "tailscale CLI를 찾을 수 없습니다" : (stderr.trim() || err.message).split(/\r?\n/, 1)[0] ?? "실행 실패";
        resolve({ ok: false, error: msg });
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as { BackendState?: string; Self?: { Online?: boolean } };
        const state = parsed.BackendState ?? "unknown";
        const online = parsed.Self?.Online;
        if (state === "Running" && online !== false) {
          resolve({ ok: true, backendState: state, ...(online !== undefined ? { online } : {}) });
        } else {
          resolve({
            ok: false,
            backendState: state,
            ...(online !== undefined ? { online } : {}),
            error: state !== "Running" ? `BackendState=${state}` : "Self.Online=false",
          });
        }
      } catch (parseErr) {
        resolve({ ok: false, error: `JSON 해석 실패: ${(parseErr as Error).message}` });
      }
    });
  });
}

export async function checkTailscale(fn: () => Promise<TailscaleCheckResult> = defaultCheckTailscale): Promise<AlertObservation[]> {
  let res: TailscaleCheckResult;
  try {
    res = await fn();
  } catch (e) {
    res = { ok: false, error: (e as Error).message };
  }
  if (res.ok) return [];
  const why = res.error ?? (res.backendState ? `BackendState=${res.backendState}` : "연결 끊김");
  return [{
    kind: "tailscale_down",
    fingerprint: "tailscale_down",
    severity: "warn",
    message: `Tailscale 연결 끊김: ${why}`,
    detail: res,
  }];
}

/** 0-토큰 헬스체크 한 회를 실행하고 ops_alerts·ops.notify에 반영한다. */
export async function runHealthChecks(db: Db, cfg: Config, opts: HealthCheckOptions = {}): Promise<HealthCheckOutcome> {
  const getNow = () => (typeof opts.now === "function" ? opts.now() : (opts.now ?? Date.now()));
  const startNow = getNow();
  const checkedKinds: string[] = ["disk_low", "signin_expiring", "daemon_restart", "agent_unavailable"];
  const observed: AlertObservation[] = [
    ...checkDiskLow(cfg, opts.freeBytes),
    ...checkSignInExpiring(db, startNow, opts.signinWindowMs),
    ...checkDaemonRestart(db, startNow, opts),
    ...checkAgentsUnavailable(db),
  ];
  if (cfg.ops.checkTailscale) {
    checkedKinds.push("tailscale_down");
    observed.push(...(await checkTailscale(opts.checkTailscale)));
  }
  const cooldownMs = cfg.ops.alertCooldownMinutes * 60_000;
  const reconciled = reconcileAlerts(db, observed, checkedKinds, getNow(), cooldownMs);
  return { checkedKinds, observed, reconciled };
}
