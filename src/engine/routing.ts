import type { PermissionProfile } from "../adapters/types.js";
import {
  type CandidateSpec,
  formatCandidateSpec,
  normalizeLadder,
  parseCandidateSpec,
  sameCandidate,
  tryParseCandidateSpec,
} from "../config.js";
import { missingCapabilities, type Tier } from "../workflow/types.js";
import { isTransient, stepLadder } from "./retry.js";

export { type CandidateSpec, formatCandidateSpec, normalizeLadder, parseCandidateSpec, sameCandidate, tryParseCandidateSpec };

export interface Candidate {
  agent: string;
  model: string | null;
}

export interface CandidateHealth {
  unavailable: boolean;
  cooldownUntil: number;
  budgets: { used: number; cap: number }[];
}

export interface FailedCandidate extends Candidate {
  failClass: string | null;
}

export function healthExclusions(health: CandidateHealth, tier: Tier | undefined, now: number): string[] {
  const reasons: string[] = [];
  if (health.unavailable) reasons.push("unavailable");
  if (health.cooldownUntil > now) reasons.push("cooldown");
  if (health.budgets.some(({ used, cap }) => used >= cap)) reasons.push("budget_exhausted");
  else if (tier === "low" && nearBudget(health)) reasons.push("budget_low_tier");
  return reasons;
}

/** 운영자가 정한 사다리의 처음·중간·끝을 low·mid·high로 본다. prefer는 등급 힌트보다 앞선다. */
export function policyLadder(ladder: readonly string[], prefer: readonly string[], tier?: Tier): string[] {
  const tiers: Tier[] = ["low", "mid", "high"];
  const rank = (pos: number) => ladder.length === 1 ? 1 : Math.round(2 * pos / (ladder.length - 1));
  const target = tier ? tiers.indexOf(tier) : 0;
  const ordered = tier
    ? ladder.map((entry, pos) => ({ entry, distance: Math.abs(rank(pos) - target) }))
      .sort((a, b) => a.distance - b.distance).map((item) => item.entry)
    : ladder;
  return stepLadder(prefer, ordered);
}

export interface RouteCandidate extends Candidate {
  excluded: string[];
  nearBudget: boolean;
  cooldownUntil?: number;
  budgets?: { key: string; used: number; cap: number }[];
}

const QUOTA_EXCLUSIONS = ["cooldown", "budget_exhausted", "budget_low_tier"];

/** 이 단계에서 운영자 개입 없이 시간이 지나면 풀릴 수 있는 후보가 있는가. */
export function canWaitForQuota(candidates: readonly RouteCandidate[]): boolean {
  return candidates.some(({ excluded }) => excluded.length > 0 && excluded.every((reason) => QUOTA_EXCLUSIONS.includes(reason)));
}

function matchesCandidateRef(candidate: Candidate, ref: string | CandidateSpec): boolean {
  if (typeof ref === "string") {
    const spec = tryParseCandidateSpec(ref);
    if (!spec) return candidate.agent === ref;
    return spec.model === null ? candidate.agent === spec.agent : candidate.agent === spec.agent && candidate.model === spec.model;
  }
  return sameCandidate(candidate, ref);
}

export function selectCandidate(
  candidates: readonly RouteCandidate[],
  planned: string | CandidateSpec,
  reason: string,
  lastCandidate?: string | CandidateSpec,
): RouteCandidate | undefined {
  const eligible = candidates.filter((c) => c.excluded.length === 0);
  if (reason === "retry_same" && eligible[0] && matchesCandidateRef(eligible[0], planned)) return eligible[0];
  if (reason === "transient_reroute" && lastCandidate !== undefined) {
    const alternatives = eligible.filter((candidate) => !matchesCandidateRef(candidate, lastCandidate));
    if (alternatives.length) return alternatives.find((c) => !c.nearBudget) ?? alternatives[0];
  }
  return eligible.find((c) => !c.nearBudget) ?? eligible[0];
}

export function candidateExclusions(
  candidate: Candidate,
  health: CandidateHealth,
  requirements: { capability: readonly string[]; profile: PermissionProfile; tier?: Tier },
  failures: readonly FailedCandidate[],
  retrySame: boolean,
  now: number,
): string[] {
  const reasons = healthExclusions(health, requirements.tier, now);

  for (const name of missingCapabilities(requirements.capability, requirements.profile)) reasons.push(`capability:${name}`);
  if (failures.some((f) => f.agent === candidate.agent && f.failClass === "config_tampered")) {
    reasons.push("config_tampered");
  } else if (!retrySame && failures.some((f) => f.agent === candidate.agent && f.model === candidate.model && !isTransient(f.failClass))) {
    reasons.push("failed_candidate");
  }
  return reasons;
}

export function nearBudget(health: CandidateHealth): boolean {
  return health.budgets.some(({ used, cap }) => used / cap >= 0.8);
}

export interface OverrideCheckContext {
  step: {
    agent?: string;
    model?: string;
    capability: readonly string[];
    permission_profile: PermissionProfile;
    tier?: Tier;
  };
  /** evaluateRoute와 동일한 기준으로 계산된 유효 사다리(first→policyLadder, 그 외→stepLadder) */
  ladder: readonly string[];
  planned: string;
  reason: string;
  failures: readonly FailedCandidate[];
  health: CandidateHealth;
  now: number;
}

/**
 * 운영자 `[다른 모델 지정]`(step.quota_override) 후보에 대한 단일 권위 검증 함수.
 * engine.ts(evaluateRoute)와 interactions/decide.ts가 같은 함수를 호출해 판정이 갈라지지 않게 한다.
 *  - health·capability·config_tampered·failed_candidate(retrySame=false)
 *  - 단계 고정(d.agent / d.model) 준수 (d.agent만 고정이면 같은 에이전트의 다른 모델 허용, d.model까지 고정이면 거부)
 *  - 미션 유효 사다리 소속(정확 일치 또는 사다리에 포함된 에이전트의 다른 모델 허용, 사다리 밖 에이전트 거부)
 *  - escalate / retry_same 시 escalation_order 준수
 */
export function overrideExclusions(spec: Candidate, ctx: OverrideCheckContext): string[] {
  const candidate: Candidate = { agent: spec.agent, model: spec.model ?? null };
  const reasons = candidateExclusions(
    candidate,
    ctx.health,
    { capability: ctx.step.capability, profile: ctx.step.permission_profile, tier: ctx.step.tier },
    ctx.failures,
    false,
    ctx.now,
  );
  if (ctx.step.agent && (candidate.agent !== ctx.step.agent || (ctx.step.model && candidate.model !== ctx.step.model))) {
    reasons.push("pinned_agent");
  }
  const ladderSpecs = ctx.ladder.map((entry) => parseCandidateSpec(entry));
  const exactIndex = ladderSpecs.findIndex((e) => e.agent === candidate.agent && e.model === candidate.model);
  const agentIndex = ladderSpecs.findIndex((e) => e.agent === candidate.agent);
  if (exactIndex < 0 && agentIndex < 0) {
    reasons.push("outside_ladder");
  }
  if (ctx.reason === "escalate" || ctx.reason === "retry_same") {
    const plannedSpec = tryParseCandidateSpec(ctx.planned) ?? { agent: ctx.planned, model: null };
    let at = ctx.ladder.indexOf(ctx.planned);
    if (at < 0) at = ctx.ladder.indexOf(plannedSpec.agent);
    if (at < 0) at = ladderSpecs.findIndex((e) => e.agent === plannedSpec.agent);
    const candidateIdx = exactIndex >= 0 ? exactIndex : agentIndex;
    if (at >= 0 && candidateIdx >= 0 && candidateIdx < at) {
      reasons.push("escalation_order");
    }
  }
  return reasons;
}

const EXCLUSION_LABELS: Record<string, string> = {
  unavailable: "현재 사용 불가(unavailable)",
  cooldown: "현재 쿨다운 중(cooldown)",
  budget_exhausted: "5시간 예산 한도 초과(budget_exhausted)",
  budget_low_tier: "예산 임박으로 저등급 제한(budget_low_tier)",
  pinned_agent: "단계에 고정된 에이전트/모델 제약 위반(pinned_agent)",
  outside_ladder: "이 미션의 허용 사다리 밖 에이전트(outside_ladder)",
  failed_candidate: "이미 이 단계에서 실패한 후보(failed_candidate)",
  escalation_order: "에스컬레이션 순서상 하위 후보(escalation_order)",
  config_tampered: "설정 변조 감지로 제외된 에이전트(config_tampered)",
};

export function describeOverrideExclusions(candidate: string, excluded: readonly string[]): string {
  const details = excluded.map((r) => EXCLUSION_LABELS[r] ?? r).join(", ");
  return `후보 ${candidate}를 지정할 수 없습니다: ${details}`;
}
