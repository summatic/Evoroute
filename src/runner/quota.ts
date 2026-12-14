import type { QuotaScope } from "../adapters/types.js";
import type { Db } from "../db/db.js";
import { MINUTE_MS } from "../limits.js";

export type { QuotaScope };

export interface QuotaTargetOptions {
  /** "model"이면 (agent, model)만 쿨다운, "account"(기본)이면 (agent, '*') 계정 전체 쿨다운 */
  quotaScope?: QuotaScope;
  /** quotaScope === "model"일 때 대상 모델 이름. 없거나 '*'면 안전하게 계정 전체('*')로 폴백한다 */
  model?: string | null;
}

export const BUDGET_WINDOW_MS = 5 * 60 * MINUTE_MS;

function resolveQuotaTarget(opts?: QuotaTargetOptions): { scope: QuotaScope; modelKey: string } {
  const model = opts?.model?.trim() || null;
  if (opts?.quotaScope === "model" && model && model !== "*") {
    return { scope: "model", modelKey: model };
  }
  return { scope: "account", modelKey: "*" };
}

export function budgetUsage(db: Db, agent: string, model: string | null, caps: Readonly<Record<string, number>>, now: number) {
  const after = now - BUDGET_WINDOW_MS;
  const agentCap = caps[agent];
  const modelCap = model === null ? undefined : caps[`${agent}/${model}`];
  const budgets: { key: string; cap: number; used: number }[] = [];
  if (agentCap !== undefined) {
    const { n } = db.prepare("SELECT (SELECT count(*) FROM attempts WHERE agent=? AND started_at>?) + (SELECT count(*) FROM orchestrator_calls WHERE agent=? AND started_at>?) AS n")
      .get(agent, after, agent, after)!;
    budgets.push({ key: agent, cap: agentCap, used: Number(n) });
  }
  if (modelCap !== undefined) {
    const { n } = db.prepare("SELECT (SELECT count(*) FROM attempts WHERE agent=? AND model=? AND started_at>?) + (SELECT count(*) FROM orchestrator_calls WHERE agent=? AND model=? AND started_at>?) AS n")
      .get(agent, model, after, agent, model, after)!;
    budgets.push({ key: `${agent}/${model}`, cap: modelCap, used: Number(n) });
  }
  return budgets;
}

/**
 * 후보의 가용성·쿨다운·예산을 조회한다.
 * `model`이 지정된 후보(`"agent/model"`)는 계정 전체(`'*'`)와 해당 모델 행을 함께 합산한다.
 * `model === null` 후보(`"agent"` 단독 항목)는 계정 전체(`'*'`)만 보며 개별 모델 스코프 쿨다운은 보지 않는다
 * (모델별 쿨다운 격리가 필요하면 사다리에 `"agent/model"`을 명시한다).
 */
export function candidateHealth(db: Db, agent: string, model: string | null, caps: Readonly<Record<string, number>>, now: number) {
  const state = db.prepare(`SELECT max(cooldown_until) AS cooldown_until, max(state='unavailable') AS unavailable
    FROM agent_health WHERE agent=? AND model IN ('*',?)`).get(agent, model);
  return {
    unavailable: state?.unavailable === 1,
    cooldownUntil: Number(state?.cooldown_until ?? 0),
    budgets: budgetUsage(db, agent, model, caps, now),
  };
}

/** 로그인 대기를 확인한 실행은 즉시 계정 가용성에 반영한다. */
export function markSignInUnavailable(db: Db, agent: string, now: number): void {
  db.prepare(`INSERT INTO agent_health (agent, model, state, checked_at) VALUES (?,'*','unavailable',?)
    ON CONFLICT(agent,model) DO UPDATE SET state='unavailable', checked_at=excluded.checked_at`).run(agent, now);
}

/**
 * 수거 트랜잭션에서 호출한다.
 *  - quotaScope === "account"(기본): model='*'에 구독 계정 단위 쿨다운 기록
 *  - quotaScope === "model": model=<model>에 모델 단위 쿨다운 기록(같은 에이전트의 다른 모델은 영향 없음)
 */
export function recordQuota(
  db: Db,
  agent: string,
  attemptId: string | null,
  now: number,
  baseMinutes: number,
  resetAt?: number,
  opts?: QuotaTargetOptions,
): void {
  const { scope, modelKey } = resolveQuotaTarget(opts);
  const state = db.prepare("SELECT reason, cooldown_until FROM agent_health WHERE agent=? AND model=?").get(agent, modelKey);
  const previousUntil = Number(state?.cooldown_until ?? 0);
  const prior = now - previousUntil < BUDGET_WINDOW_MS ? /^limited:(\d)$/.exec(String(state?.reason ?? "")) : null;
  const streak = Math.min(Number(prior?.[1] ?? 0) + 1, 3);
  const until = resetAt && resetAt > now && resetAt <= 8.64e15
    ? resetAt : Math.max(previousUntil, now + baseMinutes * 2 ** (streak - 1) * MINUTE_MS);
  db.prepare(`
    INSERT INTO agent_health (agent, model, state, cooldown_until, reason, checked_at) VALUES (?,?,'cooldown',?,?,?)
    ON CONFLICT(agent,model) DO UPDATE SET state=CASE WHEN agent_health.state='unavailable' THEN 'unavailable' ELSE 'cooldown' END,
      cooldown_until=excluded.cooldown_until, reason=excluded.reason, checked_at=excluded.checked_at
  `).run(agent, modelKey, until, `limited:${streak}`, now);
  db.prepare("INSERT INTO quota_events (agent, model, at, kind, attempt_id, detail) VALUES (?,?,?,'limited',?,?)")
    .run(
      agent,
      scope === "model" ? modelKey : null,
      now,
      attemptId,
      JSON.stringify({ cooldownUntil: until, streak, quotaScope: scope, ...(scope === "model" ? { model: modelKey } : {}) }),
    );
}

/** 만료된 쿨다운을 해제한다. quotaScope에 따라 (agent, '*') 또는 (agent, model)만 정리한다. */
export function clearQuota(db: Db, agent: string, now: number, opts?: QuotaTargetOptions): void {
  const { modelKey } = resolveQuotaTarget(opts);
  db.prepare(`UPDATE agent_health SET state=CASE WHEN state='unavailable' THEN state ELSE 'ok' END,
    cooldown_until=NULL, reason=NULL, checked_at=? WHERE agent=? AND model=? AND cooldown_until<=?`)
    .run(now, agent, modelKey, now);
}
