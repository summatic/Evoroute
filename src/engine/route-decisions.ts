import { randomUUID } from "node:crypto";
import type { Db } from "../db/db.js";
import type { StepDef } from "../workflow/types.js";
import type { Candidate, RouteCandidate } from "./routing.js";

/** 호출자는 선택한 attempt 생성 또는 대기·실패 전이를 같은 트랜잭션에 넣는다. */
export function recordRouteDecision(db: Db, context: { missionId: string; bundleId: string; step: StepDef; now: number },
  route: { candidates: RouteCandidate[]; choice?: Candidate; planned: string; reason: string }): string {
  const id = `r_${randomUUID()}`;
  const { missionId, bundleId, step, now } = context;
  const { candidates, choice, planned, reason } = route;
  const decidedBy = choice && (step.agent || candidates.filter((c) => c.excluded.length === 0).length > 1) ? "policy" : "rule";
  const input = {
    kind: step.kind, agent: step.agent ?? null, model: step.model ?? null, planned,
    prefer: step.prefer, tier: step.tier ?? null, capability: step.capability, permission_profile: step.permission_profile,
  };
  db.prepare(`INSERT INTO route_decisions
    (id, mission_id, step_id, candidates_json, chosen_agent, chosen_model, decided_by, bundle_id, created_at, reason, input_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, missionId, step.id, JSON.stringify(candidates), choice?.agent ?? null,
    choice?.model ?? null, decidedBy, bundleId, now, reason, JSON.stringify(input));
  return id;
}

interface StoredDecision {
  id: string;
  step_id: string;
  candidates_json: string;
  input_json: string | null;
  chosen_agent: string | null;
  chosen_model: string | null;
  decided_by: string;
  bundle_id: string | null;
  created_at: number;
  reason: string | null;
}

export function readRouteDecisions(db: Db, missionId: string) {
  const rows = db.prepare(`SELECT id,step_id,candidates_json,input_json,chosen_agent,chosen_model,decided_by,bundle_id,created_at,reason
    FROM route_decisions WHERE mission_id=? ORDER BY created_at,rowid`).all(missionId) as unknown as StoredDecision[];
  return rows.map(({ candidates_json, input_json, ...row }) => ({
    ...row, candidates: JSON.parse(candidates_json) as RouteCandidate[], input: input_json && JSON.parse(input_json) as unknown,
  }));
}
