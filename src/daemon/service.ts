import type { Db } from "../db/db.js";
import { readRouteDecisions } from "../engine/route-decisions.js";
import { validateWorkflow } from "../workflow/validate.js";
import { queuePosition } from "./queue.js";

/**
 * 조회 함수. HTTP API 핸들러가 부르고, 데몬 안에 붙는 Slack 클라이언트·대시보드도 HTTP 없이 바로 부를 수 있다.
 * 접수·취소는 queue.ts의 submitMission·requestCancel을 쓴다(이 모듈이 다시 내보낸다).
 * 돌려주는 값은 JSON으로 그대로 보낼 수 있는 평범한 객체다. 실행권 토큰(runner_token)은 내보내지 않는다.
 */
export { queuePosition, queueStats, requestCancel, setHold, submitMission } from "./queue.js";
export type { CancelResult, SubmitRequest, SubmitResult, SubmitSource } from "./queue.js";
/** 문자(imsg-bridge) 서비스: 수집·트리아지 반영·목록·승인·무시·발송 큐 claim/결과·리마인드. 구현은 src/imsg/store.ts·remind.ts */
export {
  ackSmsOutbox, approveSmsReply, claimSmsOutbox, dismissSms, ingestSms, listSms, normalizeSmsId, parseIngestBody, SmsInputError, startSmsSend, syncSmsTriage,
} from "../imsg/store.js";
export { remindDueSms } from "../imsg/remind.js";
/** 범용 interactions 저장소(mission-9 Stage 1): 조회·생성·만료·API 재마스킹 (decide는 순환 import 방지를 위해 interactions/decide.ts에서 직접 참조) */
export {
  createInteraction, expireInteractions, getInteraction, listInteractions, sanitizeInteractionForApi,
} from "../interactions/store.js";
export { InteractionInputError } from "../interactions/types.js";
export type {
  CreateInteractionInput, InteractionFilter,
} from "../interactions/store.js";
export type {
  InteractionAnswer, InteractionKind, InteractionOption, InteractionPayload, InteractionStatus, InteractionView,
} from "../interactions/types.js";
/** 동적 리마인더 저장소(mission-10 Stage 3-A, DB v9) */
export {
  cancelReminder, createReminder, fireDueReminders, getReminder, listReminders, ReminderInputError,
} from "../reminders/store.js";
export type {
  CancelReminderResult, CreateReminderInput, FiredReminder, ReminderFilter, ReminderRow, ReminderStatus,
} from "../reminders/store.js";

export class QueryError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface MissionFilter {
  /** 여러 값이면 그중 하나 */
  status?: string[];
  workflow?: string[];
  source?: string[];
  /** 이 에이전트 중 하나로 시도한 적이 있는 미션 */
  agent?: string[];
  /** 접수 시각 범위(unix ms, from 이상 to 미만) */
  from?: number;
  to?: number;
  /** 이전 페이지의 next_cursor(미션 ID) */
  cursor?: string;
  limit?: number;
}

export const LIST_LIMIT = 50;
export const LIST_MAX = 200;

export interface MissionListItem {
  id: string;
  workflow_id: string;
  workflow_ver: number;
  title: string | null;
  status: string;
  end_reason: string | null;
  source: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  cancel_requested_at: number | null;
  held_at: number | null;
  steps_total: number;
  steps_done: number;
  agents: string[];
}

/** 최근 것부터. 커서 페이지(created_at, id). */
export function listMissions(db: Db, f: MissionFilter = {}): { missions: MissionListItem[]; next_cursor: string | null } {
  const where: string[] = [];
  const args: (string | number)[] = [];
  for (const [values, col] of [[f.status, "status"], [f.workflow, "workflow_id"], [f.source, "source"]] as const) {
    const vs = (values ?? []).filter(Boolean).slice(0, 10);
    if (vs.length) {
      where.push(`m.${col} IN (${vs.map(() => "?").join(",")})`);
      args.push(...vs);
    }
  }
  const agents = (f.agent ?? []).filter(Boolean).slice(0, 10);
  if (agents.length) {
    where.push(`EXISTS (SELECT 1 FROM attempts a WHERE a.mission_id=m.id AND a.agent IN (${agents.map(() => "?").join(",")}))`);
    args.push(...agents);
  }
  if (f.from !== undefined) {
    where.push("m.created_at >= ?");
    args.push(f.from);
  }
  if (f.to !== undefined) {
    where.push("m.created_at < ?");
    args.push(f.to);
  }
  if (f.cursor) {
    const c = db.prepare("SELECT created_at, id FROM missions WHERE id=?").get(f.cursor) as { created_at: number; id: string } | undefined;
    if (!c) throw new QueryError("bad_cursor", "cursor가 가리키는 미션이 없습니다");
    where.push("(m.created_at < ? OR (m.created_at = ? AND m.id < ?))");
    args.push(c.created_at, c.created_at, c.id);
  }
  const limit = f.limit ?? LIST_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX) throw new QueryError("bad_limit", `limit은 1~${LIST_MAX} 정수입니다`);
  const rows = db.prepare(`
    SELECT m.id, m.workflow_id, m.workflow_ver, m.title, m.status, m.end_reason, m.source, m.created_at, m.started_at, m.finished_at, m.cancel_requested_at, m.held_at,
      (SELECT count(*) FROM step_runs s WHERE s.mission_id=m.id) AS steps_total,
      (SELECT count(*) FROM step_runs s WHERE s.mission_id=m.id AND s.status IN ('succeeded','skipped_by_condition')) AS steps_done,
      (SELECT group_concat(DISTINCT agent) FROM attempts a WHERE a.mission_id=m.id) AS agents
    FROM missions m ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY m.created_at DESC, m.id DESC LIMIT ?
  `).all(...args, limit + 1) as (Omit<MissionListItem, "agents"> & { agents: string | null })[];
  const page = rows.slice(0, limit).map((r) => ({ ...r, agents: r.agents ? r.agents.split(",") : [] }));
  return { missions: page, next_cursor: rows.length > limit ? page[page.length - 1]!.id : null };
}

/** 미션, 단계별 attempt와 검증, 라우팅 이력. 없으면 null. */
export function getMission(db: Db, id: string) {
  const m = db.prepare(`SELECT id, workflow_id, workflow_ver, title, inputs_json, status, end_reason, source, slack_channel, slack_thread_ts,
      requested_by, bundle_id, created_at, started_at, finished_at, cancel_requested_at, held_at, runner_pid FROM missions WHERE id=?`).get(id) as Record<string, unknown> | undefined;
  if (!m) return null;
  const steps = db.prepare(`SELECT step_id, kind, depends_on, depth, status, attempts_used, final_attempt_id, output_summary, started_at, finished_at, workspace
      FROM step_runs WHERE mission_id=? ORDER BY depth, rowid`).all(id) as Record<string, unknown>[];
  const attempts = db.prepare(`SELECT id, step_id, seq, agent, model, effort, model_resolved, reason, status, fail_class, fail_signature, exit_code, workspace, tmux_target, run_dir,
      collected_at, started_at, finished_at, handoff_md, route_decision_id FROM attempts WHERE mission_id=? ORDER BY step_id, seq`).all(id) as Record<string, unknown>[];
  const verifications = db.prepare(`SELECT v.attempt_id, v.idx, v.type, v.verdict, v.evidence, v.reruns, v.created_at FROM verifications v
      JOIN attempts a ON a.id=v.attempt_id WHERE a.mission_id=? ORDER BY v.attempt_id, v.idx`).all(id) as Record<string, unknown>[];
  const byAttempt = new Map<string, Record<string, unknown>[]>();
  for (const v of verifications) byAttempt.set(String(v.attempt_id), [...(byAttempt.get(String(v.attempt_id)) ?? []), v]);
  const byStep = new Map<string, Record<string, unknown>[]>();
  for (const a of attempts) byStep.set(String(a.step_id), [...(byStep.get(String(a.step_id)) ?? []), { ...a, verifications: byAttempt.get(String(a.id)) ?? [] }]);
  const { inputs_json, ...rest } = m;
  const clone = db.prepare("SELECT json_extract(data_json,'$.workspace') AS workspace FROM events WHERE mission_id=? AND type='mission.clone_ready' LIMIT 1").get(id);
  return {
    mission: { ...rest, inputs: JSON.parse(String(inputs_json)) as unknown, queue_position: queuePosition(db, id), workspace: clone?.workspace ?? null },
    steps: steps.map((s) => ({ ...s, depends_on: JSON.parse(String(s.depends_on)) as unknown, attempts: byStep.get(String(s.step_id)) ?? [] })),
    route_decisions: readRouteDecisions(db, id),
  };
}

export interface WorkflowInfo {
  id: string;
  version: number;
  latest: boolean;
  description: string | null;
  sha256: string;
  created_at: number;
  inputs: { name: string; type: string; required: boolean; default: string | number | boolean | null; description: string | null }[];
  steps: { id: string; depends_on: string[] }[];
  /** 저장된 정의를 지금 검사기로 해석하지 못하면 이유(접수도 거부된다) */
  error: string | null;
}

/** 등록된 워크플로우의 모든 버전. latest는 접수 때 version을 생략하면 쓰는 버전이다. */
export function listWorkflowDefs(db: Db, o: { latestOnly?: boolean } = {}): WorkflowInfo[] {
  const rows = db.prepare("SELECT id, version, sha256, created_at, yaml, files_json FROM workflow_defs WHERE id <> 'adhoc' ORDER BY id, version").all() as {
    id: string; version: number; sha256: string; created_at: number; yaml: string; files_json: string | null;
  }[];
  const latest = new Map<string, number>();
  for (const r of rows) latest.set(r.id, Math.max(latest.get(r.id) ?? 0, r.version));
  return rows
    .filter((r) => !o.latestOnly || latest.get(r.id) === r.version)
    .map((r) => {
      const v = validateWorkflow({ yaml: r.yaml, files: r.files_json ? (JSON.parse(r.files_json) as Record<string, string>) : {} }, undefined, "stored");
      const base = { id: r.id, version: r.version, latest: latest.get(r.id) === r.version, sha256: r.sha256, created_at: r.created_at };
      if (!v.ok) return { ...base, description: null, inputs: [], steps: [], error: v.errors.join("; ") };
      return {
        ...base,
        description: v.def.description ?? null,
        inputs: Object.entries(v.def.inputs).map(([name, s]) => ({ name, type: s.type, required: s.required, default: s.default ?? null, description: s.description ?? null })),
        steps: v.def.steps.map((s) => ({ id: s.id, depends_on: s.depends_on })),
        error: null,
      };
    });
}
