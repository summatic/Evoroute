import path from "node:path";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { getAdapter } from "../adapters/index.js";
import { allowFullNow, type CandidateSpec } from "../config.js";
import { otherDaemonAlive } from "../daemon/lease.js";
import { processStart, reapGroup, sameProcessAlive, selfProcessStart } from "../proc.js";
import { appendEvent, type Db, tx } from "../db/db.js";
import { nextAttemptId, nextMissionId } from "../ids.js";
import { closeOpenInteractionsForTargetIn, createInteractionIn } from "../interactions/store.js";
import { TARGET_MISSION_QUOTA, type InteractionPayload } from "../interactions/types.js";
import { parseInputRequest, pauseMissionForInputIn } from "./input.js";
import { abortMission, admissionError, attemptsToday, effectiveLimits, endOpenMission, executionBlocker, type Limits, MINUTE_MS } from "../limits.js";
import { candidateHealth } from "../runner/quota.js";
import { sanitizeForPrompt } from "../security/redact-ingress.js";
import { type Runner, signature, type Started } from "../runner/runner.js";
import { channelAllowed, targetAllowed } from "../slack/policy.js";
import { evalExpr, getPath, parseJsonOutput } from "../workflow/expr.js";
import { loadWorkflow, type StoredWorkflow } from "../workflow/registry.js";
import { renderTemplate, type StepView } from "../workflow/template.js";
import type { StepDef } from "../workflow/types.js";
import { resolveInputs } from "../workflow/validate.js";
import { buildManifest, ensureBundle, readManifest } from "./bundle.js";
import { handoffMemo, mergeResumeHandoff, type PastAttempt, resumeHandoffMemo, retargetResumeHandoff, retryNote } from "./handoff.js";
import { type AttemptFact, type Decision, decideRetry, isTransient, stepLadder } from "./retry.js";
import { recordRouteDecision } from "./route-decisions.js";
import {
  canWaitForQuota,
  candidateExclusions,
  formatCandidateSpec,
  healthExclusions,
  nearBudget,
  overrideExclusions,
  parseCandidateSpec,
  policyLadder,
  type RouteCandidate,
  selectCandidate,
  tryParseCandidateSpec,
} from "./routing.js";
import { runChecks, verifySignature } from "./verify.js";
import { commitWorkspace, isolatedWorkspace, mergeWorkspace, prepareWorkspace, workspaceInput } from "./workspace.js";

/**
 * 워크플로우 실행 엔진(설계 5.3).
 *
 * 단계 상태: pending → ready → running → verifying → succeeded
 *                                   ↘ retry_pending → ready(재시도·승격) | failed
 *            pending → skipped_by_condition (when 거짓, 뒤 단계에는 충족)
 *            pending → upstream_failed      (앞 단계 failed·upstream_failed, 리뷰 R-7)
 * 동시 실행 1. ready 중 깊이가 얕은 것, 같으면 정의 순으로 고른다.
 * 모든 상태 변경은 events를 먼저 쓰고 step_runs·attempts·missions를 같은 트랜잭션에서 고친다.
 * 진행 상태는 DB에만 있으므로 엔진을 새로 만들어 runMission을 부르면 이어서 돈다. 수거된 attempt는 다시 돌리지 않는다.
 */

export const TERMINAL_STEP = ["succeeded", "failed", "skipped_by_condition", "upstream_failed"] as const;
const SATISFIED = ["succeeded", "skipped_by_condition"];
const BROKEN = ["failed", "upstream_failed"];
const SUMMARY_LIMIT = 600;
const LIMIT_POLL_MS = 300;

export interface EngineOptions {
  /** 기본 사다리. 없으면 runner.cfg.ladder */
  ladder?: string[];
  /** 진행 상황 한 줄 출력(CLI용) */
  log?: (line: string) => void;
}

export interface StartOptions {
  version?: number;
  /** 이 미션에서 쓸 사다리(= 쓸 수 있는 에이전트와 순서). 정책 묶음에 고정된다. */
  agents?: string[];
  title?: string;
  source?: "cli" | "slack" | "web";
  /** true면 실행하지 않고 대기열(status=queued)에 넣는다. 데몬이 가장 오래된 것부터 꺼내 started_at을 찍는다. */
  queued?: boolean;
  /** 다시 실행을 요청한 원본 미션 */
  rerunOf?: string;
  /** Slack에서 접수한 미션의 채널·스레드·요청자(설계 7장 missions 열) */
  slack?: { channel?: string; threadTs?: string; user?: string };
  /** 미션 생성과 같은 쓰기 트랜잭션 안에서 실행할 추가 기록(예: Slack 수신 키 slack.command) */
  onCreated?: (missionId: string) => void;
}

export interface StepRow {
  mission_id: string;
  step_id: string;
  status: string;
  depth: number;
  attempts_used: number;
  final_attempt_id: string | null;
  output_summary: string | null;
}

interface AttemptRowFull {
  id: string;
  seq: number;
  agent: string;
  model: string | null;
  effort: string | null;
  reason: string;
  status: string;
  fail_class: string | null;
  fail_signature: string | null;
  workspace: string;
  run_dir: string;
  handoff_md: string | null;
  collected_at: number | null;
  started_at: number | null;
  tmux_target: string | null;
}

export interface MissionSummary {
  missionId: string;
  status: string;
  endReason: string | null;
  steps: { id: string; status: string; attempts: number }[];
}

interface MissionCtx {
  id: string;
  bundleId: string;
  wf: StoredWorkflow;
  inputs: Record<string, string>;
  ladder: string[];
  status: string;
  source?: string;
  wallDeadline: number;
  limits: Limits;
}

export class Engine {
  readonly db: Db;
  private readonly ctxCache = new Map<string, MissionCtx>();
  /** 이 엔진이 쥔 미션 실행권 토큰 */
  private readonly tokens = new Map<string, string>();

  constructor(
    readonly runner: Runner,
    private readonly opts: EngineOptions = {},
  ) {
    this.db = runner.db;
  }

  private log(line: string): void {
    this.opts.log?.(line);
  }

  /**
   * full 권한 단계가 이 실행기 설정으로 허용되지 않으면 그 이유. 접수 때와 attempt를 만들고 띄우기 직전에 다시 본다
   * (리뷰 daemon 1라운드 막음 2: 접수한 프로세스와 실행하는 데몬의 설정이 다르거나 접수 뒤 허용을 끈 경우).
   */
  private fullDenied(def: { steps: StepDef[] }, step: StepDef): string | null {
    if (step.permission_profile !== "full") return null;
    const usesClone = def.steps.some((s) => s.workspace === "clone");
    if (step.full_reason?.trim() && allowFullNow(this.runner.cfg) && (step.workspace === "scratch" || (step.workspace === "copy" && !usesClone))) return null;
    return `단계 ${step.id}: full에는 full_reason, scratch 또는 copy, allow_full(config.json) 또는 EVOROUTE_ALLOW_FULL=1이 필요합니다`;
  }

  /** 접수 전 검사: 정의·입력·권한·사다리. 한도와 대기열은 보지 않는다(예약을 저장할 때도 쓴다). */
  checkMission(workflowId: string, given: Record<string, string>, o: Pick<StartOptions, "agents" | "version"> = {}) {
    const wf = loadWorkflow(this.db, workflowId, o.version, this.runner.cfg.limits);
    const r = resolveInputs(wf.def, given);
    if (!r.ok) return { ok: false as const, errors: r.errors };
    const denied = wf.def.steps.flatMap((step) => {
      const why = this.fullDenied(wf.def, step);
      return why ? [why] : [];
    });
    if (denied.length) return { ok: false as const, errors: denied };
    try {
      workspaceInput(wf.def, r.inputs);
    } catch (e) {
      return { ok: false as const, errors: [(e as Error).message] };
    }
    const rawLadder = o.agents?.length ? o.agents : (this.opts.ladder ?? this.runner.cfg.ladder);
    const ladder: string[] = [];
    const ladderSpecs: { agent: string; model: string | null }[] = [];
    const seenLadder = new Set<string>();
    const bad: string[] = [];
    for (const entry of rawLadder) {
      const spec = tryParseCandidateSpec(entry);
      if (!spec) {
        bad.push(`agents: 사다리 항목 형식이 올바르지 않습니다: '${entry}'`);
        continue;
      }
      try {
        getAdapter(spec.agent);
      } catch (e) {
        bad.push(`agents: ${(e as Error).message}`);
        continue;
      }
      const key = formatCandidateSpec(spec);
      if (!seenLadder.has(key)) {
        seenLadder.add(key);
        ladder.push(key);
        ladderSpecs.push(spec);
      }
    }
    if (ladder.length === 0 && bad.length === 0) return { ok: false as const, errors: ["agents: 사다리가 비어 있습니다"] };
    for (const step of wf.def.steps) {
      if (step.agent && !ladderSpecs.some((s) => s.agent === step.agent && (!step.model || s.model === null || s.model === step.model))) {
        const label = step.model ? `${step.agent}/${step.model}` : step.agent;
        bad.push(`단계 ${step.id}.route.agent: '${label}'가 미션 사다리에 없습니다`);
      }
    }
    if (bad.length) return { ok: false as const, errors: bad };
    return { ok: true as const, wf, inputs: r.inputs, ladder };
  }

  /** 입력을 검사하고 미션·정책 묶음·단계 행을 만든다. 실행은 runMission. */
  startMission(workflowId: string, given: Record<string, string>, o: StartOptions = {}): { ok: true; missionId: string; bundleId: string; queued: boolean } | { ok: false; errors: string[] } {
    const checked = this.checkMission(workflowId, given, o);
    if (!checked.ok) return checked;
    const { wf, inputs, ladder } = checked;
    return tx(this.db, () => {
      const now = Date.now();
      const blocked = admissionError(this.db, this.runner.cfg, effectiveLimits(this.runner.cfg.limits, wf.def.limits), now);
      if (blocked) return { ok: false as const, errors: [blocked] };
      const missionId = nextMissionId(this.db, now);
      const bundleId = ensureBundle(this.db, buildManifest(wf, ladder), missionId);
      const source = o.source ?? "cli";
      // 직접 실행(run)도 데몬과 같은 쓰기 잠금 안에서 중재한다: 데몬이 살아 있으면 대기열에 넣는다(리뷰 daemon 1라운드 막음 3).
      // 데몬 실행권 획득과 이 접수는 같은 DB 쓰기 잠금으로 직렬화되므로, 데몬이 먼저면 여기서 보이고 이 접수가 먼저면 데몬이
      // 이 running 미션을 실행 중 미션으로 세어 대기열을 꺼내지 않는다.
      const queued = o.queued === true || otherDaemonAlive(this.db) !== undefined;
      appendEvent(this.db, {
        missionId,
        type: "mission.created",
        source: "engine",
        data: { workflow: wf.def.id, version: wf.def.version, inputs, bundleId, ladder, source, queued },
      });
      this.db
        .prepare(
          `INSERT INTO missions (id, workflow_id, workflow_ver, title, inputs_json, status, source, slack_channel, slack_thread_ts, requested_by, bundle_id, created_at, started_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(missionId, wf.def.id, wf.def.version, o.title ?? `${wf.def.id} v${wf.def.version}`, JSON.stringify(inputs), queued ? "queued" : "running", source,
          o.slack?.channel ?? null, o.slack?.threadTs ?? null, o.slack?.user ?? null, bundleId, now, queued ? null : now);
      const ins = this.db.prepare(
        "INSERT INTO step_runs (mission_id, step_id, kind, depends_on, depth, status) VALUES (?,?,?,?,?,'pending')",
      );
      for (const s of wf.def.steps) {
        appendEvent(this.db, { missionId, stepId: s.id, type: "step.pending", source: "engine", data: { depth: s.depth, depends_on: s.depends_on } });
        ins.run(missionId, s.id, s.kind, JSON.stringify(s.depends_on), s.depth);
      }
      if (queued) appendEvent(this.db, { missionId, type: "mission.queued", source: "engine", data: { source } });
      o.onCreated?.(missionId);
      if (o.rerunOf) appendEvent(this.db, { missionId, type: "mission.rerun", source, data: { from: o.rerunOf } });
      return { ok: true as const, missionId, bundleId, queued };
    });
  }

  private ctx(missionId: string): MissionCtx {
    const m = this.db.prepare("SELECT id, workflow_id, workflow_ver, inputs_json, bundle_id, status, paused_ms, coalesce(started_at,created_at) AS started_at FROM missions WHERE id=?").get(missionId) as
      | { id: string; workflow_id: string; workflow_ver: number; inputs_json: string; bundle_id: string | null; status: string; started_at: number; paused_ms: number }
      | undefined;
    if (!m) throw new Error(`미션 없음: ${missionId}`);
    const cached = this.ctxCache.get(missionId);
    if (cached) {
      cached.status = m.status;
      cached.wallDeadline = m.started_at + cached.limits.max_wall_minutes * MINUTE_MS + m.paused_ms;
      return cached;
    }
    if (!m.bundle_id) throw new Error(`워크플로우 미션이 아닙니다(정책 묶음 없음): ${missionId}`);
    const manifest = readManifest(this.db, m.bundle_id);
    const wf = loadWorkflow(this.db, m.workflow_id, m.workflow_ver, this.runner.cfg.limits, !manifest.workspaceIsolation);
    const limits = effectiveLimits(this.runner.cfg.limits, wf.def.limits);
    const c: MissionCtx = {
      id: m.id,
      bundleId: m.bundle_id,
      wf,
      limits,
      wallDeadline: m.started_at + limits.max_wall_minutes * MINUTE_MS + m.paused_ms,
      inputs: JSON.parse(m.inputs_json) as Record<string, string>,
      ladder: manifest.router.ladder,
      status: m.status,
    };
    const source = Object.keys(c.wf.def.inputs).find((name) => c.wf.def.inputs[name]?.type === "path" && c.inputs[name]);
    c.source = source ? c.inputs[source] : undefined;
    this.ctxCache.set(missionId, c);
    return c;
  }

  steps(missionId: string): StepRow[] {
    return this.db.prepare("SELECT * FROM step_runs WHERE mission_id=?").all(missionId) as unknown as StepRow[];
  }

  private stepDef(c: MissionCtx, stepId: string): StepDef {
    const d = c.wf.def.steps.find((s) => s.id === stepId);
    if (!d) throw new Error(`정의에 없는 단계: ${stepId}`);
    return d;
  }

  private attempts(missionId: string, stepId: string): AttemptRowFull[] {
    return this.db
      .prepare("SELECT * FROM attempts WHERE mission_id=? AND step_id=? ORDER BY seq")
      .all(missionId, stepId) as unknown as AttemptRowFull[];
  }

  /** 최종 출력 전문. 수거 때 run 폴더에 남긴 파일을 읽고, 없을 때만(1단계 행) 표시용 inline_text를 쓴다(리뷰 1라운드 3번). */
  private finalOutput(attemptId: string | null): string {
    if (!attemptId) return "";
    const r = this.db.prepare("SELECT path, inline_text FROM artifacts WHERE attempt_id=? AND kind='final' ORDER BY id DESC LIMIT 1").get(attemptId) as
      | { path: string | null; inline_text: string | null }
      | undefined;
    if (r?.path) {
      try {
        return fs.readFileSync(r.path, "utf8");
      } catch {
        // 파일이 지워졌으면 아래 inline_text로
      }
    }
    return r?.inline_text ?? "";
  }

  private views(missionId: string): Record<string, StepView> {
    const out = Object.create(null) as Record<string, StepView>;
    for (const s of this.steps(missionId)) {
      out[s.step_id] = {
        skipped: s.status === "skipped_by_condition",
        output: s.status === "succeeded" ? this.finalOutput(s.final_attempt_id) : "",
      };
    }
    return out;
  }

  private setStep(missionId: string, stepId: string, status: string, ev: { type?: string; attemptId?: string; data?: unknown }, extra: Record<string, unknown> = {}): void {
    appendEvent(this.db, { missionId, stepId, attemptId: ev.attemptId ?? null, type: ev.type ?? `step.${status}`, source: "engine", data: ev.data });
    const cols = Object.keys(extra);
    this.db
      .prepare(`UPDATE step_runs SET status=?${cols.map((k) => `, ${k}=?`).join("")} WHERE mission_id=? AND step_id=?`)
      .run(status, ...(Object.values(extra) as (string | number | null)[]), missionId, stepId);
  }

  /** pending 단계를 ready·skipped_by_condition·upstream_failed로 옮긴다. 바뀐 것이 있으면 true. */
  advance(missionId: string): boolean {
    const c = this.ctx(missionId);
    return tx(this.db, () => {
      let changed = false;
      const status = new Map(this.steps(missionId).map((s) => [s.step_id, s.status]));
      const order = [...c.wf.def.steps].sort((a, b) => a.depth - b.depth || a.index - b.index);
      for (const d of order) {
        if (status.get(d.id) !== "pending") continue;
        const deps = d.depends_on.map((x) => [x, status.get(x) ?? "pending"] as const);
        const broken = deps.find(([, st]) => BROKEN.includes(st));
        if (broken) {
          this.setStep(missionId, d.id, "upstream_failed", { data: { because: broken[0], status: broken[1] } }, { finished_at: Date.now() });
          status.set(d.id, "upstream_failed");
          changed = true;
          continue;
        }
        if (!deps.every(([, st]) => SATISFIED.includes(st))) continue;
        if (d.when) {
          const views = this.views(missionId);
          const values: Record<string, unknown> = {};
          const ok = evalExpr(d.when, (ref) => {
            if (ref.root !== "step") return undefined;
            const v = Object.hasOwn(views, ref.stepId) ? views[ref.stepId] : undefined;
            const val = v && !v.skipped ? getPath(parseJsonOutput(v.output), ref.path) : undefined;
            values[`steps.${ref.stepId}.output.${ref.path.join(".")}`] = val ?? null;
            return val;
          });
          if (!ok) {
            this.setStep(missionId, d.id, "skipped_by_condition", { type: "step.skipped", data: { when: d.when.source, values } }, { finished_at: Date.now() });
            status.set(d.id, "skipped_by_condition");
            changed = true;
            continue;
          }
          this.setStep(missionId, d.id, "ready", { data: { when: d.when.source, values } });
        } else {
          this.setStep(missionId, d.id, "ready", {});
        }
        status.set(d.id, "ready");
        changed = true;
      }
      return changed;
    });
  }

  private renderPrompt(c: MissionCtx, d: StepDef, handoff: string | null): string {
    const base = renderTemplate(d.promptTemplate, { inputs: c.inputs, steps: this.views(c.id) }, Object.keys(c.wf.def.inputs), c.wf.def.steps.map((s) => s.id));
    return `${base.trimEnd()}${this.answeredQuestions(c.id, d.id)}${handoff ? `\n\n${handoff}` : ""}\n`;
  }

  /** 새 attempt는 앞 대화를 모르므로 이 단계가 물은 질문과 받은 답을 물은 순서대로 모두 적는다. */
  private answeredQuestions(missionId: string, stepId: string): string {
    const rows = this.db.prepare(`SELECT payload_json, answer_json FROM interactions WHERE target_kind='mission_input' AND target_id=?
      AND status='answered' AND json_extract(payload_json,'$.meta.stepId')=? ORDER BY decided_at, id`)
      .all(missionId, stepId) as { payload_json: string; answer_json: string }[];
    return rows.map(({ payload_json, answer_json }) => {
      const { title, text, options } = JSON.parse(payload_json) as InteractionPayload;
      const { action } = JSON.parse(answer_json) as { action: string };
      const question = { title, text, choice: options.find((o) => o.id === action)?.label ?? action };
      return `\n\n앞서 한 질문(JSON): ${sanitizeForPrompt(JSON.stringify(question), 4000)}\n사용자 입력 응답(JSON): ${sanitizeForPrompt(answer_json, 4000)}\n`;
    }).join("");
  }

  private firstPlannedCandidate(c: MissionCtx, d: StepDef): string {
    const firstLadder = policyLadder(c.ladder, d.prefer, d.tier);
    if (!d.agent) return firstLadder[0]!;
    if (d.model) {
      return firstLadder.find((e) => e === `${d.agent}/${d.model}`)
        ?? firstLadder.find((e) => e === d.agent)
        ?? `${d.agent}/${d.model}`;
    }
    return firstLadder.find((e) => tryParseCandidateSpec(e)?.agent === d.agent) ?? d.agent;
  }

  /** 다음에 쓸 후보·이유·덧붙일 글: 첫 시도면 사다리 첫 칸, 아니면 마지막 결정 이벤트. */
  private plan(c: MissionCtx, d: StepDef): { agent: string; reason: string; handoff: string | null } {
    const prior = this.attempts(c.id, d.id).filter((a) => a.fail_class !== "route_changed");
    if (prior.length === 0) return { agent: this.firstPlannedCandidate(c, d), reason: "first", handoff: null };
    const lastFlow = this.db.prepare("SELECT type FROM events WHERE mission_id=? AND step_id=? AND type IN ('step.input_ready','attempt.preparing') ORDER BY seq DESC LIMIT 1")
      .get(c.id, d.id) as { type: string } | undefined;
    if (lastFlow?.type === "step.input_ready") return { agent: this.firstPlannedCandidate(c, d), reason: "first", handoff: null };
    const ev = this.db
      .prepare("SELECT data_json FROM events WHERE mission_id=? AND step_id=? AND type IN ('step.retry','step.escalated') ORDER BY seq DESC LIMIT 1")
      .get(c.id, d.id) as { data_json: string } | undefined;
    if (!ev) throw new Error(`재시도 결정 이벤트가 없습니다: ${c.id}/${d.id}`);
    const data = JSON.parse(ev.data_json) as { nextAgent: string; reason: string; handoff: string | null };
    return { agent: data.nextAgent, reason: data.reason, handoff: data.handoff };
  }

  private evaluateRoute(c: MissionCtx, d: StepDef, planned: string, reason: string, now: number) {
    const ladder = reason === "first" ? policyLadder(c.ladder, d.prefer, d.tier) : stepLadder(d.prefer, c.ladder);
    const past = this.attempts(c.id, d.id).filter((a) => (a.status === "failed" || a.status === "lost") && a.fail_class !== "route_changed");
    const last = past.at(-1);
    const failures = past.map((a) => ({ agent: a.agent, model: a.model, failClass: a.fail_class }));
    // 시그니처 재시도가 일시적 실패로 끝났다면(중간에 다른 에이전트의 transient_reroute가 이어져도)
    // 같은 후보에 이미 승인된 재시도는 소진되지 않았다.
    const retry = [...past].reverse().find((a) => a.reason !== "transient_reroute" || !isTransient(a.fail_class));
    const continuingRetry = reason === "transient_reroute" &&
      retry?.reason === "retry_same" && isTransient(retry.fail_class);
    const plannedSpec = tryParseCandidateSpec(planned) ?? { agent: planned, model: null };
    const plannedModel = plannedSpec.model ?? (d.agent === plannedSpec.agent ? d.model ?? null : null);
    let at = ladder.indexOf(planned);
    if (at < 0) at = ladder.indexOf(plannedSpec.agent);
    const order = at < 0 ? ladder : [...ladder.slice(at), ...ladder.slice(0, at)];
    const candidates: RouteCandidate[] = order.map((entry) => {
      const spec = parseCandidateSpec(entry);
      const model = spec.model ?? (d.agent === spec.agent ? d.model ?? null : null);
      const candidate = { agent: spec.agent, model };
      const health = candidateHealth(this.db, candidate.agent, candidate.model, this.runner.cfg.agentBudgets, now);
      const retrySame = (reason === "retry_same" && candidate.agent === plannedSpec.agent && candidate.model === plannedModel) ||
        (continuingRetry && candidate.agent === retry.agent && candidate.model === retry.model);
      const excluded = candidateExclusions(candidate, health,
        { capability: d.capability, profile: d.permission_profile, tier: d.tier },
        failures, retrySame, now);
      if (d.agent && (candidate.agent !== d.agent || (d.model && candidate.model !== d.model))) excluded.push("pinned_agent");
      if ((reason === "escalate" || reason === "retry_same") && ladder.indexOf(entry) < at) excluded.push("escalation_order");
      return { ...candidate, excluded, nearBudget: nearBudget(health), cooldownUntil: health.cooldownUntil, budgets: health.budgets };
    });
    if (d.agent && !candidates.some((cand) => cand.agent === d.agent && (!d.model || cand.model === d.model))) {
      candidates.push({ agent: d.agent, model: d.model ?? null, excluded: ["outside_ladder"], nearBudget: false });
    }
    const override = this.quotaOverride(c.id, d.id);
    let rejectedOverride: { candidate: string; excluded: string[] } | undefined;
    if (override) {
      const health = candidateHealth(this.db, override.agent, override.model, this.runner.cfg.agentBudgets, now);
      const excluded = overrideExclusions(override, {
        step: d,
        ladder,
        planned,
        reason,
        failures,
        health,
        now,
      });
      const overrideCandidate: RouteCandidate = {
        agent: override.agent,
        model: override.model,
        excluded,
        nearBudget: nearBudget(health),
        cooldownUntil: health.cooldownUntil,
        budgets: health.budgets,
      };
      const rest = candidates.filter((cand) => !(cand.agent === override.agent && cand.model === override.model));
      candidates.splice(0, candidates.length, overrideCandidate, ...rest);
      if (overrideCandidate.excluded.length === 0) {
        return { candidates, choice: overrideCandidate, waitable: true, rejectedOverride: undefined };
      }
      rejectedOverride = { candidate: formatCandidateSpec(override), excluded };
    }
    const lastRef = last ? { agent: last.agent, model: last.model } : undefined;
    return {
      candidates,
      choice: selectCandidate(candidates, { agent: plannedSpec.agent, model: plannedModel }, reason, lastRef),
      waitable: canWaitForQuota(candidates),
      rejectedOverride,
    };
  }

  private quotaOverride(missionId: string, stepId: string): CandidateSpec | null {
    const ev = this.db.prepare(`
      SELECT data_json FROM events
      WHERE mission_id=? AND step_id=? AND type='step.quota_override'
        AND seq > coalesce((SELECT max(seq) FROM events WHERE mission_id=? AND step_id=? AND type IN ('attempt.preparing','step.quota_override_rejected')), 0)
      ORDER BY seq DESC LIMIT 1
    `).get(missionId, stepId, missionId, stepId) as { data_json: string | null } | undefined;
    if (!ev?.data_json) return null;
    try {
      const parsed = JSON.parse(ev.data_json) as { agent?: unknown; model?: unknown };
      if (typeof parsed.agent === "string" && parsed.agent) {
        return { agent: parsed.agent, model: typeof parsed.model === "string" ? parsed.model : null };
      }
    } catch {
      // ignore
    }
    return null;
  }

  private quotaNotifyTarget(missionId: string): { channel: string; isMissionThread: boolean } | null {
    const cfg = this.runner.cfg;
    const m = this.db.prepare("SELECT source, slack_channel, requested_by FROM missions WHERE id=?").get(missionId) as
      | { source: string; slack_channel: string | null; requested_by: string | null }
      | undefined;
    if (m?.source === "slack" && m.slack_channel && targetAllowed(cfg.slack, { user: m.requested_by, channel: m.slack_channel })) {
      return { channel: m.slack_channel, isMissionThread: true };
    }
    const alertCh = cfg.ops?.alertChannel ?? null;
    if (alertCh && channelAllowed(cfg.slack, alertCh)) {
      return { channel: alertCh, isMissionThread: false };
    }
    return null;
  }

  private failRouting(c: MissionCtx, d: StepDef, candidates: RouteCandidate[], planned: string, now: number): void {
    const reason = "no_eligible_candidate";
    const unavailable = candidates.some((candidate) => (!d.agent || d.agent === candidate.agent) && candidate.excluded.includes("unavailable"));
    const message = unavailable
      ? "라우팅할 에이전트가 없습니다. 비가용 에이전트는 evoroute doctor --probe로 확인하세요."
      : "라우팅할 에이전트가 없습니다. 라우팅 이력에서 후보별 제외 사유를 확인하세요.";
    recordRouteDecision(this.db, { missionId: c.id, bundleId: c.bundleId, step: d, now }, { candidates, planned, reason });
    this.setStep(c.id, d.id, "failed", { data: { reason, message } }, { output_summary: message, finished_at: now });
    this.db.prepare("UPDATE missions SET status='running' WHERE id=? AND status='waiting_quota'").run(c.id);
    closeOpenInteractionsForTargetIn(this.db, TARGET_MISSION_QUOTA, c.id, {
      status: "canceled",
      reason: "라우팅 가능한 후보가 없어 실패했습니다",
      decidedBy: "engine",
      source: "engine",
      now,
    });
    this.log(`  ✗ ${d.id} · ${message}`);
  }

  /** 시간 경과로 풀릴 후보가 있으면 단계와 미션을 함께 대기 상태로 옮긴다. 알림 대상 Slack 채널이 있으면 선택지 카드를 만든다. */
  private waitForQuota(c: MissionCtx, stepId: string, resumeFrom: "ready" | "retry_pending", now: number, candidates: readonly RouteCandidate[] = []): void {
    const prior = this.db.prepare(`SELECT json_extract(data_json,'$.since') AS since FROM events
      WHERE mission_id=? AND step_id=? AND type='step.waiting_quota'
        AND seq>coalesce((SELECT max(seq) FROM events WHERE mission_id=? AND step_id=? AND type='attempt.running'),0)
      ORDER BY seq LIMIT 1`).get(c.id, stepId, c.id, stepId);
    const since = Number(prior?.since ?? now);
    this.setStep(c.id, stepId, "waiting_quota", { data: { resumeFrom, since } });
    const target = this.quotaNotifyTarget(c.id);
    let interactionId: string | undefined;
    if (target) {
      const candidateList = candidates.map((cand) => formatCandidateSpec(cand));
      const summary = candidateList.length
        ? `자동 후보(${candidateList.join(", ")})가 모두 쿨다운 또는 예산 한도에 도달했습니다.`
        : "자동 후보 모델이 모두 사용량 한도에 도달했습니다.";
      const ix = createInteractionIn(this.db, {
        kind: "choice",
        targetKind: TARGET_MISSION_QUOTA,
        targetId: c.id,
        payload: {
          title: `한도 대기 선택 · ${c.id} (${stepId})`,
          text: `${summary}\n대기를 유지하거나 다른 모델을 지정하거나 미션을 취소할 수 있습니다.`,
          options: [
            { id: "keep_waiting", label: "대기 유지" },
            {
              id: "select_model",
              label: "다른 모델 지정",
              style: "primary",
              modal: {
                title: "다른 모델 지정",
                inputLabel: "실행할 에이전트 또는 에이전트/모델",
                placeholder: "예: claude/sonnet 또는 codex",
                submitLabel: "모델 적용",
                multiline: false,
                maxLength: 160,
              },
            },
            { id: "cancel_mission", label: "미션 취소", style: "danger" },
          ],
          meta: { missionId: c.id, stepId, candidates: candidateList },
        },
        slackChannel: target.channel,
        expiresAt: since + c.limits.max_quota_wait_minutes * MINUTE_MS,
        dedupeOpen: true,
        missionId: c.id,
        source: "engine",
        managedByNotice: target.isMissionThread,
      }, now);
      interactionId = ix.id;
    }
    appendEvent(this.db, {
      missionId: c.id,
      stepId,
      type: "mission.waiting_quota",
      source: "engine",
      ...(interactionId ? { data: { interactionId } } : {}),
    });
    this.db.prepare("UPDATE missions SET status='waiting_quota' WHERE id=?").run(c.id);
    this.log(`  ⏸ ${stepId} · 에이전트 쿼터 대기`);
  }

  private async driveQuota(c: MissionCtx, stepId: string): Promise<void> {
    const event = this.db.prepare("SELECT data_json FROM events WHERE mission_id=? AND step_id=? AND type='step.waiting_quota' ORDER BY seq DESC LIMIT 1")
      .get(c.id, stepId);
    const { resumeFrom, since } = JSON.parse(String(event?.data_json)) as { resumeFrom: "ready" | "retry_pending"; since: number };
    const now = Date.now();
    const deadline = since + c.limits.max_quota_wait_minutes * MINUTE_MS;
    const d = this.stepDef(c, stepId);
    const planned = resumeFrom === "ready" ? this.plan(c, d) : { agent: this.firstPlannedCandidate(c, d), reason: "first" };
    const observed = this.evaluateRoute(c, d, planned.agent, planned.reason, now);
    const changed = (observed.choice || !observed.waitable || !!observed.rejectedOverride || now >= deadline) && tx(this.db, () => {
      if (this.cancelRequested(c.id)) return true;
      const time = Date.now();
      const route = this.evaluateRoute(c, d, planned.agent, planned.reason, time);
      if (route.rejectedOverride) {
        appendEvent(this.db, {
          missionId: c.id,
          stepId,
          type: "step.quota_override_rejected",
          source: "engine",
          data: route.rejectedOverride,
          at: time,
        });
      }
      if (!route.choice && !route.waitable) {
        this.failRouting(c, d, route.candidates, planned.agent, time);
        return true;
      }
      if (time >= deadline) {
        abortMission(this.db, c.id, "max_quota_wait_minutes");
        return true;
      }
      if (route.choice) {
        this.setStep(c.id, stepId, resumeFrom, { type: "step.quota_ready" });
        appendEvent(this.db, { missionId: c.id, stepId, type: "mission.quota_ready", source: "engine" });
        this.db.prepare("UPDATE missions SET status='running' WHERE id=? AND status='waiting_quota'").run(c.id);
        closeOpenInteractionsForTargetIn(this.db, TARGET_MISSION_QUOTA, c.id, {
          status: "canceled",
          reason: "한도가 회복되어 자동으로 재개되었습니다",
          decidedBy: "engine",
          source: "engine",
          now: time,
        });
        return true;
      }
      return false;
    });
    if (!changed) await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.min(LIMIT_POLL_MS, deadline - now, c.wallDeadline - now))));
  }

  /**
   * ready 단계 하나를 골라 attempt를 만들고 실행한다(기다리지 않음). 없으면 null.
   * runMission 밖에서 부르면(테스트·수동) 이 엔진이 미션 실행권을 먼저 잡는다.
   */
  launchNext(missionId: string): Started | null {
    if (!this.tokens.has(missionId) && !this.acquireLease(missionId)) return null;
    const p = this.prepareNext(missionId);
    if (!p) return null;
    return this.launchPrepared(this.ctx(missionId), p.step, p.attemptId);
  }

  /**
   * ready 단계 하나를 골라 attempt 행(preparing)을 만들고 단계를 running으로 옮긴다. 창은 열지 않는다.
   * 고르기·계획·행 생성을 한 쓰기 트랜잭션에서 하므로, 그 사이 다른 실행기가 같은 단계를 가져갈 수 없다.
   */
  prepareNext(missionId: string): { step: StepDef; attemptId: string } | null {
    const c = this.ctx(missionId);
    const out = tx(this.db, () => {
      const now = Date.now();
      if (c.status !== "running") return null;
      // 취소 요청이 들어왔으면 새 attempt를 만들지 않는다(루프 맨 앞의 cancelActive가 닫는다).
      if (this.cancelRequested(missionId)) return null;
      // 일시정지: 도는 단계만 끝낸다. 모두 끝나면 park가 실행 자리를 비운다.
      if (this.held(missionId)) return null;
      const beside = this.openAttempts(missionId);
      const ready = new Set(this.steps(missionId).filter((s) => s.status === "ready").map((s) => s.step_id));
      const d = [...c.wf.def.steps].sort((a, b) => a.depth - b.depth || a.index - b.index)
        .find((s) => ready.has(s.id) && !this.sharesWritable(c, s, beside));
      if (!d) return null;
      const count = this.db.prepare("SELECT count(*) AS n FROM attempts WHERE mission_id=?").get(missionId) as { n: number };
      if (count.n >= c.limits.max_attempts_total) {
        if (beside.length) return null; // 돌고 있는 단계는 끝까지 두고 그다음에 멈춘다
        abortMission(this.db, missionId, "max_attempts_total");
        return null;
      }
      if (attemptsToday(this.db, now) >= c.limits.max_attempts_per_day) {
        if (beside.length) return null;
        abortMission(this.db, missionId, "max_attempts_per_day");
        return null;
      }
      const p = this.plan(c, d);
      const { candidates, choice, waitable, rejectedOverride } = this.evaluateRoute(c, d, p.agent, p.reason, now);
      if (rejectedOverride) {
        appendEvent(this.db, {
          missionId,
          stepId: d.id,
          type: "step.quota_override_rejected",
          source: "engine",
          data: rejectedOverride,
          at: now,
        });
      }
      const routeContext = { missionId, bundleId: c.bundleId, step: d, now };
      // 쿼터 대기는 미션 전체를 멈추므로 돌고 있는 단계가 끝난 뒤에 들어간다.
      if (!choice && waitable && beside.length) return null;
      if (!choice) {
        if (waitable) {
          recordRouteDecision(this.db, routeContext, { candidates, planned: p.agent, reason: "waiting_quota" });
          this.waitForQuota(c, d.id, "ready", now, candidates);
        } else {
          this.failRouting(c, d, candidates, p.agent, now);
        }
        return null;
      }
      const { agent, model } = choice;
      if (beside.length >= c.limits.max_parallel || executionBlocker(this.db, missionId)) return null;
      const fullDenied = this.fullDenied(c.wf.def, d);
      if (fullDenied) {
        // 실행기 설정이 full을 허용하지 않는다: attempt를 만들지 않고 미션을 실패로 닫는다.
        appendEvent(this.db, { missionId, stepId: d.id, type: "step.full_not_allowed", source: "engine", data: { message: fullDenied } });
        endOpenMission(this.db, missionId, "failed", `full_not_allowed:${d.id}`);
        return null;
      }
      const plannedSpec = tryParseCandidateSpec(p.agent) ?? { agent: p.agent, model: null };
      const plannedModel = plannedSpec.model ?? (d.agent === plannedSpec.agent ? d.model ?? null : null);
      const chosenLabel = formatCandidateSpec({ agent, model });
      const candidateChanged = agent !== plannedSpec.agent || model !== plannedModel;
      const changedAgent = candidateChanged && (p.reason === "retry_same" || p.reason === "escalate");
      const reason = changedAgent ? "escalate" : p.reason;
      const handoff = changedAgent
        ? handoffMemo(d.id, this.pastAttempts(c.id, d.id), chosenLabel)
        : candidateChanged && p.reason === "transient_reroute"
          ? retargetResumeHandoff(p.handoff, chosenLabel)
          : p.handoff;
      if (changedAgent) appendEvent(this.db, { missionId, stepId: d.id, type: "step.quota_rerouted", source: "engine", data: { fromAgent: p.agent, nextAgent: chosenLabel } });
      const seq = this.attempts(missionId, d.id).length + 1;
      const id = nextAttemptId(this.db);
      // 이미 시작된 단계는 고정해 둔 작업 폴더를 이어 쓴다(재시도·승격이 앞 attempt의 파일 위에서 일한다).
      const pinned = this.db.prepare("SELECT workspace FROM step_runs WHERE mission_id=? AND step_id=?").get(missionId, d.id) as { workspace: string | null };
      const first = this.attempts(missionId, d.id)[0]?.workspace;
      const workspace = pinned.workspace ?? first ?? this.workspace(c, d);
      const runDir = this.runner.runDirFor(missionId, d.index, id);
      const routeDecisionId = recordRouteDecision(this.db, routeContext, { candidates, choice, planned: p.agent, reason });
      appendEvent(this.db, { missionId, stepId: d.id, attemptId: id, type: "attempt.preparing", source: "engine", data: { agent, reason, seq } });
      this.db
        .prepare(
          `INSERT INTO attempts (id, mission_id, step_id, seq, agent, model, effort, reason, status, workspace, run_dir, handoff_md, route_decision_id)
           VALUES (?,?,?,?,?,?,?,?,'preparing',?,?,?,?)`,
        )
        .run(id, missionId, d.id, seq, agent, model, d.effort ?? null, reason, workspace, runDir, handoff, routeDecisionId);
      appendEvent(this.db, { missionId, stepId: d.id, attemptId: id, type: "step.running", source: "engine", data: { agent, reason, seq } });
      this.db
        .prepare(
          "UPDATE step_runs SET status='running', attempts_used=attempts_used+1, started_at=coalesce(started_at, ?), workspace=coalesce(workspace, ?) WHERE mission_id=? AND step_id=? AND status='ready'",
        )
        .run(now, workspace, missionId, d.id);
      this.log(`  ▶ ${d.id} · ${id} · ${chosenLabel} (${reason})`);
      return { step: d, attemptId: id };
    });
    return out;
  }

  private workspace(c: MissionCtx, d: StepDef): string {
    if (d.workspace === "scratch") return this.runner.workspaceFor(c.id, d.index);
    if (d.workspace === "shared_readonly") return c.source!;
    return this.worksBeside(c, d) ? this.stepClone(c, d) : isolatedWorkspace(this.runner.cfg.workDir, c.id);
  }

  /** 동시에 돌 수 있는 단계의 복제본. 미션의 작업 폴더에서 복제하고, 성공하면 결과를 그 폴더에 합친다. */
  private stepClone(c: MissionCtx, d: StepDef): string {
    return path.join(this.runner.workspaceFor(c.id, d.index), "project");
  }

  /** 앞뒤로 이어지지 않아 동시에 돌 수 있는 다른 단계도 미션의 작업 폴더를 쓰는가 */
  private worksBeside(c: MissionCtx, d: StepDef): boolean {
    if (c.limits.max_parallel < 2 || d.workspace !== "clone") return false;
    const byId = new Map(c.wf.def.steps.map((s) => [s.id, s]));
    const before = (s: StepDef): Set<string> => {
      const seen = new Set(s.depends_on);
      for (const id of seen) for (const dep of byId.get(id)!.depends_on) seen.add(dep);
      return seen;
    };
    const earlier = before(d);
    return c.wf.def.steps.some((s) => s.id !== d.id && (s.workspace === "clone" || s.workspace === "copy") && !earlier.has(s.id) && !before(s).has(d.id));
  }

  /** 미션의 작업 폴더는 한 번에 한 단계만 쓴다. */
  private sharesWritable(c: MissionCtx, d: StepDef, beside: { workspace: string }[]): boolean {
    const project = isolatedWorkspace(this.runner.cfg.workDir, c.id);
    return this.workspace(c, d) === project && beside.some((a) => a.workspace === project);
  }

  /** 수거나 검증이 끝나지 않은 attempt */
  private openAttempts(missionId: string): { id: string; workspace: string }[] {
    return this.db.prepare("SELECT id, workspace FROM attempts WHERE mission_id=? AND (collected_at IS NULL OR status='running') ORDER BY id")
      .all(missionId) as { id: string; workspace: string }[];
  }

  // clone과 copy가 함께 있으면 처음부터 clone을 준비해 두 모드가 같은 파일과 Git 이력을 사용한다.
  private isolatedMode(c: MissionCtx, workspace: string): "clone" | "copy" | undefined {
    if (c.wf.def.steps.some((step) => step.workspace === "clone" && workspace === this.stepClone(c, step))) return "clone";
    if (workspace !== isolatedWorkspace(this.runner.cfg.workDir, c.id)) return undefined;
    return c.wf.def.steps.some((step) => step.workspace === "clone") ? "clone" : "copy";
  }

  /** preparing 상태로 남은 attempt를 실행한다. 프롬프트는 DB 내용(입력·앞 단계 출력·handoff_md)으로 다시 만든다. */
  private launchPrepared(c: MissionCtx, d: StepDef, attemptId: string): Started {
    const a = this.db.prepare("SELECT * FROM attempts WHERE id=?").get(attemptId) as unknown as AttemptRowFull;
    const initialLimit = this.activeLimit(c);
    if (initialLimit) return this.runner.failLaunch(a.id, initialLimit, initialLimit);
    const fullDenied = this.fullDenied(c.wf.def, d);
    if (fullDenied) {
      // 준비해 둔 attempt(이전 실행기가 만들고 죽음)도 띄우기 직전에 다시 본다. 띄우지 않고 실패로 수거한 뒤 미션을 닫는다.
      const started = this.runner.failLaunch(a.id, `full_not_allowed: ${fullDenied}`);
      tx(this.db, () => {
        appendEvent(this.db, { missionId: c.id, stepId: d.id, attemptId: a.id, type: "step.full_not_allowed", source: "engine", data: { message: fullDenied } });
        endOpenMission(this.db, c.id, "failed", `full_not_allowed:${d.id}`);
      });
      return started;
    }
    const mode = this.isolatedMode(c, a.workspace);
    const newWorkspace = mode && !fs.existsSync(a.workspace);
    try {
      if (mode) {
        const excluded = (file: string) => {
          appendEvent(this.db, { missionId: c.id, stepId: d.id, attemptId: a.id, type: "workspace.symlink_excluded", source: "engine", data: { path: file } });
        };
        const project = isolatedWorkspace(this.runner.cfg.workDir, c.id);
        prepareWorkspace(project, c.source!, mode, c.id, excluded);
        if (a.workspace !== project) prepareWorkspace(a.workspace, project, mode, c.id, excluded);
        if (mode === "clone") tx(this.db, () => {
          if (this.db.prepare("SELECT 1 FROM events WHERE mission_id=? AND type='mission.clone_ready'").get(c.id)) return;
          appendEvent(this.db, { missionId: c.id, type: "mission.clone_ready", source: "engine", data: { workspace: project } });
        });
      } else if (d.workspace === "shared_readonly" && !fs.lstatSync(a.workspace).isDirectory()) {
        throw new Error(`원본 작업 폴더가 없습니다: ${a.workspace}`);
      }
    } catch (e) {
      return this.runner.failLaunch(a.id, (e as Error).message);
    }
    const preparedLimit = this.activeLimit(c, Boolean(newWorkspace));
    if (preparedLimit) return this.runner.failLaunch(a.id, preparedLimit, preparedLimit);
    const started = this.runner.launch({
      missionId: c.id,
      stepId: d.id,
      attemptId,
      agent: a.agent,
      model: a.model ?? undefined,
      effort: a.effort ?? undefined,
      promptText: this.renderPrompt(c, d, a.handoff_md),
      workspace: a.workspace,
      runDir: a.run_dir,
      profile: d.permission_profile,
      guard: d.guard,
      existingWorkspace: d.workspace !== "scratch",
      quotaCooldownMinutes: c.limits.quota_cooldown_minutes,
      maxWorkspaceBytes: c.limits.max_workspace_bytes,
      timeoutMs: d.timeout_minutes * MINUTE_MS,
      ...(this.tokens.has(c.id) ? { leaseToken: this.tokens.get(c.id)! } : {}),
      // 작업 폴더·보호 설정 사본 준비가 끝난 뒤의 시작 승인 경계에서 취소와 full 허용을 다시 본다(리뷰 daemon 2라운드 막음 3·4).
      gate: () => {
        if (this.cancelRequested(c.id)) return { failClass: "canceled", message: "취소 요청" };
        const denied = this.fullDenied(c.wf.def, d);
        if (denied) return { failClass: "full_not_allowed", message: denied };
        const now = Date.now();
        const health = candidateHealth(this.db, a.agent, a.model, this.runner.cfg.agentBudgets, now);
        const excluded = healthExclusions(health, d.tier, now);
        return excluded.length ? { failClass: "route_changed", message: excluded.join(", ") } : null;
      },
    });
    const failClass = (this.db.prepare("SELECT fail_class FROM attempts WHERE id=?").get(a.id) as { fail_class: string | null }).fail_class;
    if (failClass === "full_not_allowed") {
      tx(this.db, () => {
        appendEvent(this.db, { missionId: c.id, stepId: d.id, attemptId: a.id, type: "step.full_not_allowed", source: "engine", data: { message: "시작 승인 경계에서 거부" } });
        endOpenMission(this.db, c.id, "failed", `full_not_allowed:${d.id}`);
      });
    }
    return started;
  }

  /** running 단계: 마지막 attempt를 창·종료 기록과 맞추고, 아직 돌면 끝날 때까지 기다려 수거한다. */
  private async driveRunning(c: MissionCtx, stepId: string): Promise<void> {
    const d = this.stepDef(c, stepId);
    const all = this.attempts(c.id, stepId);
    const a = all[all.length - 1];
    if (!a) throw new Error(`running인데 attempt가 없습니다: ${c.id}/${stepId}`);
    if (a.status === "preparing" && a.collected_at === null && a.tmux_target === null) {
      // 행만 만들고 창을 열기 전에 멈춘 경우: 한 번도 실행되지 않았으므로 지금 실행한다.
      this.launchPrepared(c, d, a.id);
    } else {
      const token = this.tokens.get(c.id);
      const action = this.runner.reconcile(a.id, { leaseToken: token, timeoutMs: d.timeout_minutes * MINUTE_MS });
      if (action !== "still_running") return;
    }
    const cur = this.runner.getAttempt(a.id);
    if (!cur || cur.collected_at !== null) return;
    const budget = d.timeout_minutes * MINUTE_MS;
    await this.runner.waitAndCollect(a.id, {
      timeoutMs: budget, deadline: (cur.started_at ?? Date.now()) + budget, stallMs: d.stall_minutes * MINUTE_MS,
      wallDeadline: c.wallDeadline, maxWorkspaceBytes: c.limits.max_workspace_bytes,
      stop: () => (this.cancelRequested(c.id) || this.ended(c.id) ? "canceled" : undefined),
    });
  }

  /** verifying 단계: 마지막 attempt의 출력으로 verify 목록을 돌리고 succeeded 또는 retry_pending으로 옮긴다. */
  private async verifyStep(c: MissionCtx, stepId: string): Promise<void> {
    const d = this.stepDef(c, stepId);
    const all = this.attempts(c.id, stepId);
    const a = all[all.length - 1]!;
    // 부작용(command)이 있기 전에 지금도 이 attempt를 검증할 차례인지 다시 본다.
    const st = this.db.prepare("SELECT status FROM step_runs WHERE mission_id=? AND step_id=?").get(c.id, stepId) as { status: string };
    if (st.status !== "verifying" || a.collected_at === null || a.status !== "running") return;
    // 취소 요청이 이미 있으면 검증 명령(부작용)을 시작하지 않는다(루프 맨 앞의 cancelActive가 닫는다).
    if (this.cancelRequested(c.id)) return;
    const output = this.finalOutput(a.id);
    const inputRequest = parseInputRequest(output);
    if (inputRequest) {
      const attempt = this.runner.getAttempt(a.id)!;
      const changes = this.runner.inspectConfig(attempt);
      if (changes.length === 0) {
        let obsolete: string | undefined;
        tx(this.db, () => {
          if (this.cancelRequested(c.id)) return;
          const current = this.db.prepare("SELECT status FROM step_runs WHERE mission_id=? AND step_id=?").get(c.id, stepId) as { status: string };
          if (current.status !== "verifying") return;
          obsolete = this.runner.checkpointConfig(attempt, changes);
          appendEvent(this.db, { missionId: c.id, stepId, attemptId: a.id, type: "attempt.verified", source: "engine", data: { status: "succeeded", waitingInput: true } });
          this.db.prepare("UPDATE attempts SET status='succeeded' WHERE id=?").run(a.id);
          pauseMissionForInputIn(this.db, c.id, stepId, inputRequest);
        });
        this.runner.pruneConfig(a.id, obsolete);
        return;
      }
    }
    // 검증 명령의 프로세스 그룹을 시작 직후 기록한다. 실행기가 죽으면 다음 실행기가 이 기록으로 그룹을 정리한 뒤 다시 돌린다.
    const results = await runChecks(d.verify, { output, workspace: a.workspace }, {
      home: this.runner.cfg.userHome,
      stop: () => this.activeLimit(c) !== null || this.cancelRequested(c.id) || this.ended(c.id),
      deadline: c.wallDeadline,
      // 검증 명령의 시작 게이트: 시작 기록과 같은 쓰기 트랜잭션에서 취소 요청을 본다. 요청이 먼저면 기록하지 않고 던져
      // runCommand가 게이트를 열지 않은 채 그룹을 죽인다(리뷰 daemon 2라운드 막음 3).
      onStart: (pgid) => this.recordCommand(c.id, stepId, a.id, "verify.command_started", { pgid, start: processStart(pgid) }, () => {
        if (this.cancelRequested(c.id)) throw new Error("취소 요청");
      }),
      onFinish: (pgid) => this.recordCommand(c.id, stepId, a.id, "verify.command_finished", { pgid }),
    });
    // 취소 요청이면 결과를 기록하지 않고 루프 맨 앞의 취소 처리(cancelActive)에 맡긴다. 다른 단계가 미션을 끝냈을 때도 루프가 정리한다.
    if (this.cancelRequested(c.id) || this.ended(c.id)) return;
    const limit = this.activeLimit(c, d.verify.some((check) => check.type === "command"));
    if (limit) {
      // 다른 단계가 아직 돌면 루프가 모두 멈춘 뒤 같은 상한으로 닫는다.
      if (this.openAttempts(c.id).length === 1) await this.abortActiveMission(c, limit);
      return;
    }
    const failed = results.find((r) => r.verdict === "fail" || r.verdict === "error");
    const attempt = this.runner.getAttempt(a.id)!;
    const changes = this.runner.inspectConfig(attempt);
    const commitError = !changes.length && !failed ? this.commitStep(c, d, a, true) : null;
    let obsolete: string | undefined;
    const now = Date.now();
    tx(this.db, () => {
      const cur = this.db.prepare("SELECT status FROM step_runs WHERE mission_id=? AND step_id=?").get(c.id, stepId) as { status: string };
      const att = this.db.prepare("SELECT status FROM attempts WHERE id=?").get(a.id) as { status: string };
      if (cur.status !== "verifying" || att.status !== "running") return;
      // 검증 도중 접수된 취소: 결과를 성공으로 적지 않는다. attempt는 running(수거됨)으로 남고 cancelActive가 canceled로 닫는다.
      if (this.cancelRequested(c.id)) return;
      const tampered = this.runner.recordConfigChanges(attempt, changes);
      obsolete = this.runner.checkpointConfig(attempt, changes);
      const base = (this.db.prepare("SELECT coalesce(max(idx), -1) + 1 AS n FROM verifications WHERE attempt_id=?").get(a.id) as { n: number }).n;
      const ins = this.db.prepare("INSERT INTO verifications (attempt_id, idx, type, verdict, evidence, reruns, created_at) VALUES (?,?,?,?,?,?,?)");
      results.forEach((r, i) => {
        appendEvent(this.db, { missionId: c.id, stepId, attemptId: a.id, type: "verify.result", source: "engine", data: { idx: base + i, type: r.type, verdict: r.verdict, evidence: r.evidence.slice(0, 500), reruns: r.reruns } });
        ins.run(a.id, base + i, r.type, r.verdict, r.evidence, r.reruns, now);
      });
      if (!tampered && !failed && !commitError) {
        appendEvent(this.db, { missionId: c.id, stepId, attemptId: a.id, type: "attempt.verified", source: "engine", data: { status: "succeeded" } });
        this.db.prepare("UPDATE attempts SET status='succeeded' WHERE id=?").run(a.id);
        this.setStep(c.id, stepId, "succeeded", { attemptId: a.id }, { final_attempt_id: a.id, output_summary: output.slice(0, SUMMARY_LIMIT), finished_at: now });
        return;
      }
      const failClass = tampered ? "config_tampered" : "verify";
      const summary = tampered ? "보호 파일이 변경되었습니다" : failed ? `${failed.type}: ${failed.evidence}`.slice(0, SUMMARY_LIMIT) : commitError!;
      const sig = !tampered && failed ? verifySignature(failed) : signature(failClass, summary);
      appendEvent(this.db, { missionId: c.id, stepId, attemptId: a.id, type: "attempt.verified", source: "engine", data: { status: "failed", failClass, signature: sig } });
      this.db.prepare("UPDATE attempts SET status='failed', fail_class=?, fail_signature=? WHERE id=?").run(failClass, sig, a.id);
      this.setStep(c.id, stepId, "retry_pending", { attemptId: a.id, data: { failClass, signature: sig, summary } }, { output_summary: `[${failClass}] ${summary}` });
    });
    this.runner.pruneConfig(a.id, obsolete);
    const succeeded = this.runner.getAttempt(a.id)?.status === "succeeded";
    this.log(`  ${succeeded ? "✓" : "✗"} ${stepId} · ${a.id} 검증 ${succeeded ? "통과" : "실패"}`);
  }

  private failureOf(missionId: string, stepId: string, attemptId: string): string {
    const ev = this.db
      .prepare("SELECT data_json FROM events WHERE mission_id=? AND step_id=? AND attempt_id=? AND type='step.retry_pending' ORDER BY seq DESC LIMIT 1")
      .get(missionId, stepId, attemptId) as { data_json: string | null } | undefined;
    const data = ev?.data_json ? (JSON.parse(ev.data_json) as { summary?: string }) : {};
    return data.summary ?? "(요약 없음)";
  }

  private pastAttempts(missionId: string, stepId: string, all = this.attempts(missionId, stepId)): PastAttempt[] {
    return all
      .filter((a) => (a.status === "failed" || a.status === "lost") && a.fail_class !== "route_changed")
      .map((a) => ({ id: a.id, agent: a.agent, reason: a.reason, failClass: a.fail_class, failure: this.failureOf(missionId, stepId, a.id), output: this.finalOutput(a.id), runDir: a.run_dir }));
  }

  /** retry_pending 단계: 재시도·승격·실패를 정한다(설계 5.3, 리뷰 R-8). */
  private async decide(c: MissionCtx, stepId: string): Promise<void> {
    const d = this.stepDef(c, stepId);
    const all = this.attempts(c.id, stepId);
    const last = all[all.length - 1]!;
    if (last.fail_class === "route_changed") {
      tx(this.db, () => this.setStep(c.id, stepId, "ready", { type: "step.route_changed", attemptId: last.id }, { output_summary: null }));
      return;
    }
    const facts: AttemptFact[] = all.filter((a) => a.fail_class !== "route_changed")
      .map((a) => ({ id: a.id, seq: a.seq, agent: a.agent, model: a.model, reason: a.reason, failClass: a.fail_class, failSignature: a.fail_signature }));
    const ladder = stepLadder(d.prefer, c.ladder).filter((entry) => {
      const spec = parseCandidateSpec(entry);
      if (d.agent && spec.agent !== d.agent) return false;
      if (d.agent && d.model && spec.model !== null && spec.model !== d.model) return false;
      return true;
    });
    const restoreFailed = last.fail_class === "config_tampered" && this.db.prepare(`
      SELECT 1 FROM events WHERE attempt_id=? AND type='attempt.config_tampered' AND json_extract(data_json,'$.restoreError') IS NOT NULL
    `).get(last.id) !== undefined;
    const decision: Decision = restoreFailed ? { action: "fail", why: "config_restore_failed" } : decideRetry(facts, ladder, d.retry);
    const past = this.pastAttempts(c.id, stepId, all);
    const lastPast = past[past.length - 1]!;
    const fromCandidate = last.model && ladder.includes(`${last.agent}/${last.model}`) ? `${last.agent}/${last.model}` : last.agent;
    const base = { attemptId: last.id, fromAgent: fromCandidate, failClass: last.fail_class, signature: last.fail_signature };
    const now = Date.now();

    if (decision.action === "fail" && last.fail_class !== "config_tampered") this.commitStep(c, d, last, false);
    // 이어달리기·인계 메모(파일 읽기·git status/diff --stat)는 SQLite 쓰기 잠금 밖에서 미리 만든다.
    let preparedHandoff: string | null = null;
    let eventType = "step.retry";
    if (decision.action === "transient_reroute") {
      if (last.fail_class === "limited") {
        const resume = await resumeHandoffMemo(
          stepId,
          { ...lastPast, model: last.model, workspace: last.workspace },
          decision.nextAgent,
        );
        preparedHandoff = mergeResumeHandoff(last.handoff_md, resume);
      } else {
        preparedHandoff = last.handoff_md; // 한도 외 일시 실패(lost·launch)는 받은 글을 그대로 넘긴다
      }
    } else if (decision.action === "retry_same") {
      preparedHandoff = retryNote(lastPast);
    } else if (decision.action === "escalate") {
      eventType = "step.escalated";
      preparedHandoff = handoffMemo(stepId, past, decision.nextAgent);
    }
    tx(this.db, () => {
      const cur = this.db.prepare("SELECT status FROM step_runs WHERE mission_id=? AND step_id=?").get(c.id, stepId) as { status: string };
      if (cur.status !== "retry_pending") return;
      if (decision.action === "fail") {
        const { candidates } = this.evaluateRoute(c, d, fromCandidate, "escalate", now);
        for (const candidate of candidates) candidate.excluded.push(`retry_stopped:${decision.why}`);
        recordRouteDecision(this.db, { missionId: c.id, bundleId: c.bundleId, step: d, now },
          { candidates, planned: fromCandidate, reason: decision.why });
        this.setStep(c.id, stepId, "failed", { attemptId: last.id, data: { ...base, reason: decision.why } }, {
          final_attempt_id: last.id,
          output_summary: `[${decision.why}] ${lastPast.failure}`.slice(0, SUMMARY_LIMIT),
          finished_at: now,
        });
        if (decision.why === "sign_in") {
          for (const step of this.steps(c.id)) {
            if (step.status === "pending" || step.status === "ready") {
              this.setStep(c.id, step.step_id, "upstream_failed", { data: { because: stepId, reason: "sign_in" } }, { finished_at: now });
            }
          }
        }
        return;
      }
      appendEvent(this.db, {
        missionId: c.id,
        stepId,
        attemptId: last.id,
        type: eventType,
        source: "engine",
        data: { ...base, reason: decision.action, nextAgent: decision.nextAgent, ...(decision.action === "transient_reroute" ? { transientCount: decision.transientCount } : {}), handoff: preparedHandoff },
      });
      this.setStep(c.id, stepId, "ready", { attemptId: last.id });
    });
    this.log(`  ↻ ${stepId} · ${last.id} [${last.fail_class}] → ${decision.action === "fail" ? `failed (${decision.why})` : `${decision.action} → ${decision.nextAgent}`}`);
  }

  /** 작업 폴더를 커밋한다. 자기 복제본에서 일한 단계가 성공했으면(merge) 미션의 작업 폴더에도 합친다. */
  private commitStep(c: MissionCtx, d: StepDef, a: AttemptRowFull, merge: boolean): string | null {
    if (this.isolatedMode(c, a.workspace) !== "clone" || a.started_at === null) return null;
    try {
      const own = commitWorkspace(a.workspace, c.id, d.id);
      const project = isolatedWorkspace(this.runner.cfg.workDir, c.id);
      const commit = merge && a.workspace !== project ? mergeWorkspace(project, a.workspace, c.id, d.id) : own;
      tx(this.db, () => {
        if (!this.db.prepare(`SELECT 1 FROM events WHERE attempt_id=? AND type='workspace.committed'
          AND json_extract(data_json,'$.commit')=?`).get(a.id, commit)) {
          appendEvent(this.db, { missionId: c.id, stepId: d.id, attemptId: a.id, type: "workspace.committed", source: "engine", data: { commit } });
        }
      });
      return null;
    } catch (e) {
      const message = (e as Error).message.slice(0, SUMMARY_LIMIT);
      appendEvent(this.db, { missionId: c.id, stepId: d.id, attemptId: a.id, type: "step.commit_failed", source: "engine", data: { message } });
      return message;
    }
  }

  /** 모든 단계가 끝났으면 미션을 닫는다. */
  private finish(c: MissionCtx): void {
    const rows = this.steps(c.id);
    const open = rows.filter((s) => !(TERMINAL_STEP as readonly string[]).includes(s.status));
    if (open.length > 0) throw new Error(`진행할 단계가 없는데 끝나지 않은 단계가 있습니다: ${open.map((s) => `${s.step_id}=${s.status}`).join(", ")}`);
    const order = new Map(c.wf.def.steps.map((s) => [s.id, s.index]));
    const failed = rows.filter((s) => s.status === "failed").sort((a, b) => order.get(a.step_id)! - order.get(b.step_id)!)[0];
    const status = failed ? "failed" : "succeeded";
    const endReason = failed ? `step_failed:${failed.step_id}` : "all_steps_done";
    const final = tx(this.db, () => {
      // 취소 요청(202 cancel_requested)을 받은 미션은 그 뒤 단계가 모두 끝났더라도 canceled로 닫는다.
      // 요청과 이 종료는 같은 쓰기 잠금으로 직렬화되므로, 요청이 먼저면 여기서 보이고 종료가 먼저면 요청이 finished로 거부된다.
      if (this.cancelRequested(c.id)) {
        endOpenMission(this.db, c.id, "canceled", "canceled");
        return "canceled";
      }
      const finishedAt = Date.now();
      appendEvent(this.db, { missionId: c.id, type: `mission.${status}`, source: "engine", data: { endReason } });
      this.db.prepare("UPDATE missions SET status=?, end_reason=?, finished_at=? WHERE id=? AND status='running'").run(status, endReason, finishedAt, c.id);
      closeOpenInteractionsForTargetIn(this.db, TARGET_MISSION_QUOTA, c.id, {
        status: "canceled",
        reason: `미션 종료 (${status})`,
        decidedBy: "engine",
        source: "engine",
        now: finishedAt,
      });
      return status;
    });
    this.log(`■ ${c.id} ${final}${final === status ? ` (${endReason})` : ""}`);
  }

  /**
   * 미션이 끝날 때까지 돈다. 재시작 후 같은 미션에 다시 불러도 된다:
   * running이면 남은 attempt를 맞춰 보고(수거됐으면 다시 돌리지 않음), verifying이면 검증부터, retry_pending이면 판단부터 잇는다.
   */
  async runMission(missionId: string, o: { ifFree?: boolean } = {}): Promise<MissionSummary> {
    // ifFree: 다른 살아 있는 실행기가 실행권을 쥐고 있으면 던지지 않고 그냥 돌아온다(데몬이 쓴다).
    const token = this.acquireLease(missionId, o.ifFree === true);
    if (!token) return this.summary(missionId);
    try {
      await this.reapOrphanCommands(missionId);
      return await this.loop(missionId, token);
    } finally {
      this.releaseLease(missionId, token);
      this.runner.forgetWorkspaceSample(missionId);
    }
  }

  private recordCommand(missionId: string, stepId: string, attemptId: string, type: string, data: unknown, guard?: () => void): void {
    tx(this.db, () => {
      guard?.();
      appendEvent(this.db, { missionId, stepId, attemptId, type, source: "engine", data });
    });
  }

  /**
   * 앞 실행기가 죽으며 남긴 검증 명령 그룹을 정리한다(리뷰 2라운드 A). started만 있고 finished·reaped가 없는 그룹이
   * 같은 시작 시각으로 살아 있으면 그룹째 죽이고 비워진 것을 확인한 뒤에야 진행한다. 그래야 옛 명령과 새 명령이 겹치지 않는다.
   */
  private async reapOrphanCommands(missionId: string): Promise<void> {
    const rows = this.db
      .prepare("SELECT step_id, attempt_id, type, data_json FROM events WHERE mission_id=? AND type IN ('verify.command_started','verify.command_finished','verify.command_reaped') ORDER BY seq")
      .all(missionId) as { step_id: string; attempt_id: string; type: string; data_json: string }[];
    const open = new Map<string, { stepId: string; attemptId: string; pgid: number; start: string | null }>();
    for (const r of rows) {
      const d = JSON.parse(r.data_json) as { pgid: number; start?: string | null };
      const key = `${r.attempt_id}:${d.pgid}`;
      if (r.type === "verify.command_started") open.set(key, { stepId: r.step_id, attemptId: r.attempt_id, pgid: d.pgid, start: d.start ?? null });
      else open.delete(key);
    }
    for (const o of open.values()) {
      const result = await reapGroup(o.pgid, o.start);
      if (result === "stuck") throw new Error(`앞 실행기의 검증 명령(프로세스 그룹 ${o.pgid})이 끝나지 않습니다. 정리한 뒤 resume 하세요`);
      this.recordCommand(missionId, o.stepId, o.attemptId, "verify.command_reaped", { pgid: o.pgid, result });
      this.log(`  ⌫ 앞 실행기가 남긴 검증 명령 그룹 ${o.pgid}: ${result}`);
    }
  }

  /**
   * 미션 실행권(리뷰 1·2라운드). 부작용(창 열기·검증 명령)보다 먼저 BEGIN IMMEDIATE로 잡는다.
   * 잡은 쪽은 (pid, 프로세스 시작 시각)으로 기록한다. 같은 (pid, 시작 시각)이 살아 있으면 거부하고,
   * 죽었거나 pid가 다른 프로세스에 재사용됐으면 회수한다. 끝난 미션이면 null.
   */
  acquireLease(missionId: string, ignoreBusy = false): string | null {
    const token = randomUUID();
    const myStart = selfProcessStart();
    const got = tx(this.db, () => {
      const m = this.db.prepare("SELECT status, runner_pid, runner_start, runner_token FROM missions WHERE id=?").get(missionId) as
        | { status: string; runner_pid: number | null; runner_start: string | null; runner_token: string | null }
        | undefined;
      if (!m) throw new Error(`미션 없음: ${missionId}`);
      if (m.status !== "running" && m.status !== "waiting_quota") return null;
      if (m.runner_token) {
        if (sameProcessAlive(m.runner_pid, m.runner_start)) {
          if (ignoreBusy) return null;
          throw new Error(`미션 ${missionId}은(는) 다른 실행기(pid ${m.runner_pid})가 돌리고 있습니다. 그 프로세스가 끝난 뒤 resume 하세요`);
        }
        appendEvent(this.db, { missionId, type: "mission.lease_reclaimed", source: "engine", data: { deadPid: m.runner_pid, deadStart: m.runner_start } });
      }
      appendEvent(this.db, { missionId, type: "mission.lease_acquired", source: "engine", data: { pid: process.pid, start: myStart } });
      this.db
        .prepare("UPDATE missions SET runner_pid=?, runner_start=?, runner_token=?, runner_lease_at=? WHERE id=?")
        .run(process.pid, myStart, token, Date.now(), missionId);
      return token;
    });
    if (got) this.tokens.set(missionId, got);
    return got;
  }

  releaseLease(missionId: string, token: string): void {
    tx(this.db, () => {
      const m = this.db.prepare("SELECT runner_token FROM missions WHERE id=?").get(missionId) as { runner_token: string | null } | undefined;
      if (m?.runner_token !== token) return;
      appendEvent(this.db, { missionId, type: "mission.lease_released", source: "engine", data: { pid: process.pid } });
      this.db.prepare("UPDATE missions SET runner_pid=NULL, runner_start=NULL, runner_token=NULL, runner_lease_at=NULL WHERE id=?").run(missionId);
    });
    if (this.tokens.get(missionId) === token) this.tokens.delete(missionId);
  }

  private activeLimit(c: MissionCtx, measureNow = false): "max_wall_minutes" | "max_workspace_bytes" | null {
    if (Date.now() >= c.wallDeadline) return "max_wall_minutes";
    if (this.runner.workspaceExceeds(c.id, c.limits.max_workspace_bytes, measureNow)) return "max_workspace_bytes";
    return null;
  }

  /**
   * 열린 attempt를 모두 끝낸다. 도는 것은 kill로 멈춰 수거하고, 검증을 기다리던 것은 보호 파일을 확인한 뒤 실패로 닫는다.
   * endIn은 마지막 attempt와 같은 트랜잭션에서 미션을 닫을 때 쓴다.
   */
  private async closeOpenAttempts(c: MissionCtx, reason: "max_wall_minutes" | "max_workspace_bytes" | "canceled", endIn?: () => void): Promise<void> {
    const open = this.openAttempts(c.id);
    for (const [i, { id }] of open.entries()) {
      const a = this.runner.getAttempt(id)!;
      if (a.collected_at === null) {
        // 현재 실행권 안에서 stop을 기록하고 창을 닫는다. 상한이면 수거가 미션 종료까지 한 번에 투영한다.
        await this.runner.kill(a.id, reason);
        continue;
      }
      const changes = this.runner.inspectConfig(a);
      const obsolete = tx(this.db, () => {
        const failure = this.runner.recordConfigChanges(a, changes) ? "config_tampered" : reason;
        appendEvent(this.db, { missionId: c.id, stepId: a.step_id, attemptId: a.id, type: "attempt.verified", source: "engine", data: { status: "failed", failClass: failure } });
        this.db.prepare("UPDATE attempts SET status='failed', fail_class=?, fail_signature=? WHERE id=? AND status='running'")
          .run(failure, signature(failure, reason), a.id);
        if (i === open.length - 1) endIn?.();
        return this.runner.checkpointConfig(a, changes);
      });
      this.runner.pruneConfig(a.id, obsolete);
    }
  }

  private async abortActiveMission(c: MissionCtx, reason: "max_wall_minutes" | "max_workspace_bytes"): Promise<void> {
    await this.closeOpenAttempts(c, reason, () => abortMission(this.db, c.id, reason));
    tx(this.db, () => abortMission(this.db, c.id, reason));
    this.log(`■ ${c.id} aborted_limit (${reason})`);
  }

  private ended(missionId: string): boolean {
    const { status } = this.db.prepare("SELECT status FROM missions WHERE id=?").get(missionId) as { status: string };
    return status !== "running" && status !== "waiting_quota";
  }

  /** 실행 중 미션의 취소 요청(missions.cancel_requested_at). 요청은 데몬 API·CLI가 다른 프로세스에서 적을 수 있다. */
  cancelRequested(missionId: string): boolean {
    const m = this.db.prepare("SELECT cancel_requested_at FROM missions WHERE id=?").get(missionId) as { cancel_requested_at: number | null } | undefined;
    return m?.cancel_requested_at != null;
  }

  private held(missionId: string): boolean {
    return this.db.prepare("SELECT 1 FROM missions WHERE id=? AND held_at IS NOT NULL").get(missionId) !== undefined;
  }

  /** 도는 단계가 없는 일시정지 미션을 대기열로 돌려 실행 자리를 비운다. 그사이 풀렸거나 취소됐으면 false. */
  private park(missionId: string): boolean {
    return tx(this.db, () => {
      const now = Date.now();
      const parked = this.db.prepare("UPDATE missions SET status='queued', paused_at=? WHERE id=? AND status='running' AND held_at IS NOT NULL AND cancel_requested_at IS NULL")
        .run(now, missionId).changes === 1;
      if (parked) appendEvent(this.db, { missionId, type: "mission.parked", source: "engine", at: now });
      return parked;
    });
  }

  /**
   * 취소 요청을 처리한다. 상한 중단(abortActiveMission)과 같은 경로: 수거되지 않은 attempt는 runner.kill(canceled)로
   * C-c → 창 종료 → 수거하고, 검증을 기다리던 attempt는 보호 파일을 확인한 뒤 canceled로 실패시킨다. 그다음 미션을 canceled로 닫는다.
   */
  private async cancelActive(c: MissionCtx): Promise<void> {
    await this.closeOpenAttempts(c, "canceled");
    tx(this.db, () => endOpenMission(this.db, c.id, "canceled", "canceled"));
    this.log(`■ ${c.id} canceled`);
  }

  private async recoverSlot(requester: string): Promise<void> {
    const blocker = executionBlocker(this.db, requester);
    if (!blocker) return;
    const ownerAlive = blocker.runner_token && sameProcessAlive(blocker.runner_pid, blocker.runner_start);
    let recoveryError: string | undefined;
    if (!ownerAlive) {
      if (blocker.collected_at === null) this.runner.reconcile(blocker.id);
      const current = this.runner.getAttempt(blocker.id);
      // 수거 뒤 검증 중이거나, 끝나지 않은 검증 명령 그룹만 남은 attempt: 실행권을 넘겨받아 그룹을 정리하고 검증을 마친다.
      if (current?.collected_at != null && blocker.workflow_id !== "adhoc") {
        const token = this.acquireLease(blocker.mission_id, true);
        if (token) {
          try {
            // 열린 그룹을 먼저 확인·정리한다. 확인하지 못하면(stuck) 던져 취소·검증 어느 쪽도 정산하지 않고 슬롯을 지킨다.
            await this.reapOrphanCommands(blocker.mission_id);
            const recovered = this.ctx(blocker.mission_id);
            const limit = this.activeLimit(recovered);
            if (this.cancelRequested(blocker.mission_id)) {
              // 취소 요청을 받은 고아: verifyStep은 취소면 아무것도 하지 않고 돌아오므로(취소 정산은 실행 루프 맨 앞의 몫)
              // 여기서 실행 루프와 같은 우선순위(취소 → 마감 → 검증)로 종결해야 attempt가 running으로 남아 슬롯을 쥐지 않는다.
              await this.cancelActive(recovered);
            } else if (current.status !== "running") {
              // 검증은 끝났고 그룹만 남았던 경우: 정리됐으면 더 할 일이 없다
            } else if (limit) await this.abortActiveMission(recovered, limit);
            else await this.verifyStep(recovered, blocker.step_id);
          } catch (e) {
            recoveryError = (e as Error).message;
          } finally {
            this.releaseLease(blocker.mission_id, token);
            this.runner.forgetWorkspaceSample(blocker.mission_id);
          }
        }
      }
    }
    const stillBlocked = executionBlocker(this.db, requester);
    if (!stillBlocked) return;
    const data = { missionId: stillBlocked.mission_id, attemptId: stillBlocked.id, status: stillBlocked.status, recoveryError };
    const previous = this.db.prepare("SELECT data_json FROM events WHERE mission_id=? AND type='mission.waiting_slot' ORDER BY seq DESC LIMIT 1").get(requester);
    if (previous?.data_json !== JSON.stringify(data)) {
      appendEvent(this.db, { missionId: requester, type: "mission.waiting_slot", source: "engine", data });
      this.log(`  ⏸ 실행 슬롯 대기 · ${data.missionId} / ${data.attemptId}${recoveryError ? ` · ${recoveryError}` : ""}`);
    }
    await new Promise((resolve) => setTimeout(resolve, LIMIT_POLL_MS));
  }

  /** 마지막 attempt가 질문으로 끝나 검증을 기다리는가. 질문은 미션 전체를 멈춘다. */
  private asksUser(missionId: string, stepId: string): boolean {
    const last = this.attempts(missionId, stepId).at(-1);
    return last !== undefined && parseInputRequest(this.finalOutput(last.id)) !== null;
  }

  private async loop(missionId: string, token: string): Promise<MissionSummary> {
    // 지금 이 엔진이 진행 중인 단계. 단계마다 한 칸씩만 옮기고 돌아와 다음 할 일을 다시 고른다.
    const busy = new Map<string, Promise<void>>();
    const errors: unknown[] = [];
    const drive = (stepId: string, work: Promise<void>) => {
      busy.set(stepId, work.catch((e: unknown) => void errors.push(e)).finally(() => busy.delete(stepId)));
    };
    try {
      for (;;) {
        const c = this.ctx(missionId);
        const live = c.status === "running" || c.status === "waiting_quota";
        const canceled = live && this.cancelRequested(missionId);
        const limit = live && !canceled ? this.activeLimit(c) : null;
        if (errors.length || !live || canceled || limit) {
          // 도는 단계는 같은 사유를 스스로 보고 멈춘다. 모두 돌아온 뒤에 미션을 닫는다.
          await Promise.all(busy.values());
          if (errors.length) throw errors[0];
          if (!live) {
            if (c.status !== "waiting_input") await this.closeOpenAttempts(c, "canceled");
            return this.summary(missionId);
          }
        }
        const held = this.db.prepare("SELECT runner_token FROM missions WHERE id=?").get(missionId) as { runner_token: string | null };
        if (held.runner_token !== token) throw new Error(`미션 ${missionId}의 실행권을 잃었습니다`);
        if (canceled) {
          await this.cancelActive(c);
          continue;
        }
        if (limit) {
          await this.abortActiveMission(c, limit);
          continue;
        }
        const order = (s: StepRow) => this.stepDef(c, s.step_id);
        const rows = this.steps(missionId).filter((s) => !busy.has(s.step_id))
          .sort((a, b) => order(a).depth - order(b).depth || order(a).index - order(b).index);
        const pick = (st: string) => rows.find((s) => s.status === st);

        const waiting = pick("waiting_quota");
        if (waiting) {
          await Promise.all(busy.values());
          if (!errors.length) await this.driveQuota(c, waiting.step_id);
          continue;
        }
        const asking = rows.filter((s) => s.status === "verifying" && this.asksUser(missionId, s.step_id));
        for (const s of rows) {
          if (asking.includes(s)) continue;
          if (s.status === "running") drive(s.step_id, this.driveRunning(c, s.step_id));
          else if (s.status === "verifying") drive(s.step_id, this.verifyStep(c, s.step_id));
          else if (s.status === "retry_pending") drive(s.step_id, this.decide(c, s.step_id));
        }
        if (asking[0]) {
          // 새 단계는 시작하지 않고, 도는 단계가 끝난 뒤에 묻는다.
          if (busy.size) await Promise.race(busy.values());
          else await this.verifyStep(c, asking[0].step_id);
          continue;
        }
        if (busy.size < c.limits.max_parallel && (this.advance(missionId) || this.launchNext(missionId))) continue;
        if (busy.size) {
          await Promise.race(busy.values());
          continue;
        }
        if (this.ctx(missionId).status !== "running") continue;
        if (pick("ready")) {
          if (!this.park(missionId)) await this.recoverSlot(missionId);
          continue;
        }
        this.finish(c);
      }
    } finally {
      await Promise.all(busy.values());
    }
  }

  summary(missionId: string): MissionSummary {
    const m = this.db.prepare("SELECT status, end_reason FROM missions WHERE id=?").get(missionId) as { status: string; end_reason: string | null };
    const c = this.ctx(missionId);
    const rows = new Map(this.steps(missionId).map((s) => [s.step_id, s]));
    return {
      missionId,
      status: m.status,
      endReason: m.end_reason,
      steps: c.wf.def.steps.map((d) => ({ id: d.id, status: rows.get(d.id)?.status ?? "?", attempts: rows.get(d.id)?.attempts_used ?? 0 })),
    };
  }
}
