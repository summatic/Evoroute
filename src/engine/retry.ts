import { formatCandidateSpec, tryParseCandidateSpec } from "../config.js";
import { MAX_TRANSIENT_REROUTES, type RetrySpec } from "../workflow/types.js";

/**
 * 재시도·승격 판단(설계 5.3 의사코드, 리뷰 R-8, v1.3 Stage 0 (agent, model) 사다리 확장).
 * DB를 모르는 순수 함수라 단위 테스트한다.
 *
 * 시도 n이 실패
 *  ├─ 일시적(limited·lost·launch)? → 사다리 다음 후보(같은 에이전트 하위 모델 또는 다음 에이전트)로 즉시 재라우팅.
 *  │     시그니처·시도 예산에 넣지 않는다. 다른 후보가 없으면 같은 후보로. 단계당 min(max_transient_reroutes, MAX_TRANSIENT_REROUTES)회까지.
 *  ├─ 로그인 화면(blocked)·취소 → failed (설계 10.5)
 *  ├─ 같은 시그니처가 서로 다른 후보에서 2번 → 예산이 남아도 failed
 *  ├─ 처음 보는 시그니처 & same_agent_retries 남음 → 같은 후보 재시도("직전 실패" 첨부)
 *  ├─ max_attempts 남음 → 사다리 다음 칸으로 승격(인계 메모 첨부)
 *  └─ 아니면 failed
 */

export const TRANSIENT_FAIL_CLASSES = ["limited", "lost", "launch"] as const;

export function isTransient(failClass: string | null | undefined): boolean {
  return (TRANSIENT_FAIL_CLASSES as readonly (string | null | undefined)[]).includes(failClass);
}

export interface AttemptFact {
  id: string;
  seq: number;
  agent: string;
  model?: string | null;
  reason: string;
  failClass: string | null;
  failSignature: string | null;
}

export type FailWhy =
  | "transient_reroute_limit"
  | "same_signature_cross_agent"
  | "attempt_budget"
  | "ladder_exhausted"
  | "sign_in"
  | "canceled"
  | "config_restore_failed";

export type Decision =
  | { action: "transient_reroute"; nextAgent: string; transientCount: number }
  | { action: "retry_same"; nextAgent: string }
  | { action: "escalate"; nextAgent: string }
  | { action: "fail"; why: FailWhy };

function candidateAgent(entry: string): string {
  return tryParseCandidateSpec(entry)?.agent ?? entry;
}

function factCandidateKey(fact: Pick<AttemptFact, "agent" | "model">, ladder: readonly string[]): string {
  if (fact.model) {
    const full = `${fact.agent}/${fact.model}`;
    if (ladder.includes(full)) return full;
  }
  if (ladder.includes(fact.agent)) return fact.agent;
  return fact.model ? `${fact.agent}/${fact.model}` : fact.agent;
}

/** history는 이 단계의 attempt를 seq 순으로. 마지막이 방금 실패한 attempt다. */
export function decideRetry(history: readonly AttemptFact[], ladder: readonly string[], retry: RetrySpec): Decision {
  const last = history[history.length - 1];
  const tamperedAgents = new Set(history.filter((a) => a.failClass === "config_tampered").map((a) => a.agent));
  if (!last) throw new Error("decideRetry: 실패한 attempt가 없습니다");
  const lastKey = factCandidateKey(last, ladder);
  const pos = ladder.indexOf(lastKey);
  const isTampered = (entry: string) => tamperedAgents.has(candidateAgent(entry));

  if (isTransient(last.failClass)) {
    const transientCount = history.filter((a) => isTransient(a.failClass)).length;
    const cap = Math.min(retry.max_transient_reroutes, MAX_TRANSIENT_REROUTES); // 검사기가 막지만 한 번 더 묶는다
    if (transientCount > cap) return { action: "fail", why: "transient_reroute_limit" };
    // 사다리에서 다음 후보부터 한 바퀴 돌며 방금 실패한 후보가 아닌 첫 후보(같은 에이전트의 다른 모델 포함). 없으면 같은 후보.
    const n = ladder.length;
    let next = isTampered(lastKey) ? undefined : lastKey;
    for (let k = 1; k <= n; k++) {
      const cand = ladder[(Math.max(pos, 0) + k) % n]!;
      if (cand !== lastKey && !isTampered(cand)) {
        next = cand;
        break;
      }
    }
    if (!next) return { action: "fail", why: "ladder_exhausted" };
    return { action: "transient_reroute", nextAgent: next, transientCount };
  }

  if (last.failClass === "blocked") return { action: "fail", why: "sign_in" };
  if (last.failClass === "canceled") return { action: "fail", why: "canceled" };

  const counted = history.filter((a) => !isTransient(a.failClass));
  const sig = last.failSignature;
  if (sig) {
    const candidates = new Set(counted.filter((a) => a.failSignature === sig).map((a) => factCandidateKey(a, ladder)));
    if (candidates.size >= 2) return { action: "fail", why: "same_signature_cross_agent" };
  }
  const seenBefore = sig !== null && counted.some((a) => a !== last && a.failSignature === sig);
  // 일시적 실패로 끝난 retry_same은 예산을 쓰지 않는다(시도 예산과 같은 기준, 리뷰 1라운드 8번).
  const sameUsed = counted.filter((a) => a.reason === "retry_same").length;
  const budgetUsed = counted.length;

  if (budgetUsed >= retry.max_attempts) return { action: "fail", why: "attempt_budget" };
  if (!tamperedAgents.has(last.agent) && !seenBefore && sameUsed < retry.same_agent_retries) return { action: "retry_same", nextAgent: lastKey };

  const failedCandidates = new Set(counted.map((a) => factCandidateKey(a, ladder)));
  const next = ladder.slice(pos + 1).find((c) => !failedCandidates.has(c) && !isTampered(c));
  if (!next) return { action: "fail", why: "ladder_exhausted" };
  return { action: "escalate", nextAgent: next };
}

/**
 * 단계 사다리: route.prefer(미션 사다리에 있는 것만, 그 순서) 다음에 미션 사다리의 나머지.
 * prefer 항목이 "agent"면 미션 사다리에서 해당 에이전트의 모든 모델 후보("agent" 또는 "agent/model")를 순서대로 앞세운다.
 * prefer 항목이 "agent/model"이면 정확히 일치하는 후보만 앞세운다.
 */
export function stepLadder(prefer: readonly string[], missionLadder: readonly string[]): string[] {
  const head: string[] = [];
  for (const p of prefer) {
    const spec = tryParseCandidateSpec(p);
    if (!spec) continue;
    if (spec.model !== null) {
      const full = formatCandidateSpec(spec);
      if (missionLadder.includes(full)) head.push(full);
    } else {
      for (const entry of missionLadder) {
        if (candidateAgent(entry) === spec.agent) head.push(entry);
      }
    }
  }
  return [...new Set([...head, ...missionLadder])];
}
