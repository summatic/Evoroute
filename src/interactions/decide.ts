import { getAdapter } from "../adapters/index.js";
import { executeApprovedCapability, TARGET_CAPABILITY } from "../capabilities/registry.js";
import { formatCandidateSpec, tryParseCandidateSpec } from "../config.js";
import { requestCancelIn } from "../daemon/queue.js";
import { appendEvent, type Db, type EventInput, tx } from "../db/db.js";
import { readManifest } from "../engine/bundle.js";
import { stepLadder } from "../engine/retry.js";
import { describeOverrideExclusions, type FailedCandidate, overrideExclusions, policyLadder } from "../engine/routing.js";
import { approveSmsReplyIn, dismissSmsIn } from "../imsg/store.js";
import { applyReminderDecisionIn } from "../reminders/store.js";
import { MemoryConflictError } from "../memory/store.js";
import { finishMemoryApproval, isMemoryApplyTicket, type MemoryApplyTicket, memoryNotes } from "../memory/apply.js";
import { candidateHealth } from "../runner/quota.js";
import type { Runner } from "../runner/runner.js";
import { targetAllowed, userAllowed } from "../slack/policy.js";
import { loadWorkflow } from "../workflow/registry.js";
import { decideAtomicIn, getInteraction } from "./store.js";
import {
  INTERACTION_DECIDED,
  INTERACTION_UPDATED,
  type InteractionAnswer,
  type InteractionView,
  TARGET_MISSION_QUOTA,
  TARGET_MISSION_INPUT,
  TARGET_REMINDER,
  TARGET_SMS,
} from "./types.js";

export type DecideSource = "slack" | "web" | "api" | "cli";

export interface DecideInteractionRequest {
  id: string;
  action: string;
  value?: string;
  decidedBy: string;
  source: DecideSource;
  channel?: string;
  now?: number;
  wake?: () => void;
}

export type DecideErrorCode =
  | "not_found"
  | "already_closed"
  | "expired"
  | "denied"
  | "invalid_action"
  | "invalid_value"
  | "conflict";

export type DecideInteractionResult =
  | {
      ok: true;
      interaction: InteractionView;
      message: string;
      effect?: Record<string, unknown>;
    }
  | {
      ok: false;
      code: DecideErrorCode;
      message: string;
      interaction?: InteractionView;
    };

class RollbackDecision extends Error {
  constructor(readonly failure: Extract<DecideInteractionResult, { ok: false }>) {
    super(failure.message);
  }
}

type SideEffectOutcome =
  | { ok: true; note?: string; data?: Record<string, unknown> }
  | { ok: false; code: DecideErrorCode; message: string };

function eventSourceOf(src: DecideSource): EventInput["source"] {
  return src === "api" ? "web" : src;
}

function runSmsSideEffectIn(
  runner: Runner,
  interaction: InteractionView,
  req: DecideInteractionRequest,
  now: number,
): SideEffectOutcome {
  const db = runner.db;
  const smsId = interaction.target_id;
  const isLocal = req.source === "web" || req.source === "api";
  const channel = isLocal ? "local" : (req.channel ?? interaction.slack_channel ?? "");
  if (req.action === "send_draft" || req.action === "edit") {
    const isDraft = req.action === "send_draft";
    if (!isDraft && (!req.value || !req.value.trim())) {
      return { ok: false, code: "invalid_value", message: "보낼 답장 내용을 입력하세요" };
    }
    const r = approveSmsReplyIn(db, runner.cfg.slack, {
      smsId,
      draft: isDraft,
      ...(isDraft ? {} : { body: req.value! }),
      user: req.decidedBy,
      channel,
      now,
      closeOpenInteractions: false,
      ...(isLocal ? { trustedLocal: true } : {}),
    });
    if (!r.ok) {
      const code: DecideErrorCode =
        r.code === "denied"
          ? "denied"
          : r.code === "not_found"
            ? "not_found"
            : r.code === "no_draft" || r.code === "bad_body"
              ? "invalid_value"
              : "conflict";
      return { ok: false, code, message: r.message };
    }
    const note = r.created
      ? `${isDraft ? "초안" : "수정"} 답장 승인 (${r.replyId})`
      : `이미 승인된 답장 (${r.replyId}, ${r.status})`;
    return { ok: true, note, data: { smsId, replyId: r.replyId, created: r.created, status: r.status } };
  }
  if (req.action === "dismiss") {
    const r = dismissSmsIn(db, {
      smsId,
      user: req.decidedBy,
      channel: channel || "local",
      now,
      closeOpenInteractions: false,
      source: req.source === "slack" ? "slack" : req.source === "cli" ? "cli" : "web",
    });
    if (!r.ok) {
      return { ok: false, code: "not_found", message: r.message };
    }
    const note = r.canceled > 0 ? `무시 처리 (대기 답장 ${r.canceled}건 취소)` : "무시 처리";
    return { ok: true, note, data: { smsId, canceled: r.canceled } };
  }
  return { ok: false, code: "invalid_action", message: `지원하지 않는 문자 카드 동작: ${req.action}` };
}

function runMissionQuotaSideEffectIn(
  runner: Runner,
  interaction: InteractionView,
  req: DecideInteractionRequest,
  now: number,
): SideEffectOutcome {
  const db = runner.db;
  const missionId = interaction.target_id;
  if (req.action === "keep_waiting") {
    return { ok: true, note: "한도 대기를 계속 유지합니다", data: { missionId, action: "keep_waiting" } };
  }
  if (req.action === "cancel_mission") {
    const by = req.source === "slack" ? "slack" : req.source === "cli" ? "cli" : "web";
    const audit = req.source === "slack" && req.channel ? { user: req.decidedBy, channel: req.channel } : undefined;
    const r = requestCancelIn(db, missionId, by, audit, now);
    if (!r.ok) {
      const code: DecideErrorCode = r.code === "not_found" ? "not_found" : "conflict";
      return { ok: false, code, message: r.message };
    }
    const note = r.status === "canceled" ? "미션을 취소했습니다" : "미션 취소를 요청했습니다";
    return { ok: true, note, data: { missionId, cancelStatus: r.status } };
  }
  if (req.action === "select_model") {
    const raw = (req.value ?? "").trim();
    if (!raw) {
      return { ok: false, code: "invalid_value", message: "지정할 모델 후보를 입력하세요 (예: claude/sonnet 또는 codex)" };
    }
    const spec = tryParseCandidateSpec(raw);
    if (!spec) {
      return { ok: false, code: "invalid_value", message: `올바른 후보 형식이 아닙니다: ${raw} ("agent" 또는 "agent/model" 형식 필요)` };
    }
    try {
      getAdapter(spec.agent);
    } catch (e) {
      return { ok: false, code: "invalid_value", message: (e as Error).message };
    }
    const formatted = formatCandidateSpec(spec);
    const mission = db.prepare("SELECT status, workflow_id, workflow_ver, bundle_id FROM missions WHERE id=?").get(missionId) as
      | { status: string; workflow_id: string; workflow_ver: number; bundle_id: string | null }
      | undefined;
    if (!mission) {
      return { ok: false, code: "not_found", message: `미션 없음: ${missionId}` };
    }
    if (mission.status !== "waiting_quota") {
      return { ok: false, code: "conflict", message: `미션이 한도 대기 상태가 아닙니다 (${mission.status})` };
    }
    const metaStep = typeof interaction.payload.meta?.stepId === "string" ? interaction.payload.meta.stepId : null;
    const stepRow = (
      metaStep
        ? db.prepare("SELECT step_id FROM step_runs WHERE mission_id=? AND step_id=? AND status='waiting_quota'").get(missionId, metaStep)
        : db.prepare("SELECT step_id FROM step_runs WHERE mission_id=? AND status='waiting_quota' ORDER BY depth, rowid LIMIT 1").get(missionId)
    ) as { step_id: string } | undefined;
    if (!stepRow) {
      return { ok: false, code: "conflict", message: "현재 한도 대기 중인 단계가 없습니다" };
    }
    const wf = loadWorkflow(db, mission.workflow_id, mission.workflow_ver);
    const stepDef = wf.def.steps.find((s) => s.id === stepRow.step_id);
    if (!stepDef) {
      return { ok: false, code: "conflict", message: `단계 정의 없음: ${stepRow.step_id}` };
    }
    // 미션에 고정된 정책 번들의 사다리(c.ladder)와 engine.evaluateRoute와 동일한 reason/planned 기준을 사용한다.
    const missionLadder = (mission.bundle_id ? readManifest(db, mission.bundle_id).router.ladder : undefined) ?? runner.cfg.ladder;
    const past = db
      .prepare("SELECT agent, model, fail_class FROM attempts WHERE mission_id=? AND step_id=? ORDER BY seq")
      .all(missionId, stepRow.step_id) as { agent: string; model: string | null; fail_class: string | null }[];
    const effectivePast = past.filter((a) => a.fail_class !== "route_changed");
    const failures: FailedCandidate[] = effectivePast.map((a) => ({ agent: a.agent, model: a.model, failClass: a.fail_class }));
    let planned: string;
    let reason: string;
    if (effectivePast.length === 0) {
      const firstLadder = policyLadder(missionLadder, stepDef.prefer, stepDef.tier);
      if (!stepDef.agent) {
        planned = firstLadder[0]!;
      } else if (stepDef.model) {
        planned = firstLadder.find((e) => e === `${stepDef.agent}/${stepDef.model}`)
          ?? firstLadder.find((e) => e === stepDef.agent)
          ?? `${stepDef.agent}/${stepDef.model}`;
      } else {
        planned = firstLadder.find((e) => tryParseCandidateSpec(e)?.agent === stepDef.agent) ?? stepDef.agent;
      }
      reason = "first";
    } else {
      const ev = db
        .prepare("SELECT data_json FROM events WHERE mission_id=? AND step_id=? AND type IN ('step.retry','step.escalated') ORDER BY seq DESC LIMIT 1")
        .get(missionId, stepRow.step_id) as { data_json: string } | undefined;
      if (ev) {
        const parsed = JSON.parse(ev.data_json) as { nextAgent: string; reason: string };
        planned = parsed.nextAgent;
        reason = parsed.reason;
      } else {
        planned = policyLadder(missionLadder, stepDef.prefer, stepDef.tier)[0]!;
        reason = "first";
      }
    }
    const effectiveLadder = reason === "first"
      ? policyLadder(missionLadder, stepDef.prefer, stepDef.tier)
      : stepLadder(stepDef.prefer, missionLadder);
    const health = candidateHealth(db, spec.agent, spec.model, runner.cfg.agentBudgets, now);
    const excluded = overrideExclusions(spec, {
      step: stepDef,
      ladder: effectiveLadder,
      planned,
      reason,
      failures,
      health,
      now,
    });
    if (excluded.length > 0) {
      return { ok: false, code: "invalid_value", message: describeOverrideExclusions(formatted, excluded) };
    }
    const wqEvent = db
      .prepare("SELECT data_json FROM events WHERE mission_id=? AND step_id=? AND type='step.waiting_quota' ORDER BY seq DESC LIMIT 1")
      .get(missionId, stepRow.step_id) as { data_json: string | null } | undefined;
    let resumeFrom: "ready" | "retry_pending" = "ready";
    if (wqEvent?.data_json) {
      try {
        const parsed = JSON.parse(wqEvent.data_json) as { resumeFrom?: string };
        if (parsed.resumeFrom === "retry_pending") resumeFrom = "retry_pending";
      } catch {
        // 기본값 ready 유지
      }
    }
    const src = eventSourceOf(req.source);
    appendEvent(db, {
      missionId,
      stepId: stepRow.step_id,
      type: "step.quota_override",
      source: src,
      data: { candidate: formatted, agent: spec.agent, model: spec.model, decidedBy: req.decidedBy, interactionId: interaction.id },
      at: now,
    });
    appendEvent(db, {
      missionId,
      stepId: stepRow.step_id,
      type: "step.quota_ready",
      source: src,
      data: { overrideCandidate: formatted, interactionId: interaction.id },
      at: now,
    });
    appendEvent(db, {
      missionId,
      stepId: stepRow.step_id,
      type: "mission.quota_ready",
      source: src,
      data: { overrideCandidate: formatted, interactionId: interaction.id },
      at: now,
    });
    db.prepare("UPDATE step_runs SET status=? WHERE mission_id=? AND step_id=? AND status='waiting_quota'")
      .run(resumeFrom, missionId, stepRow.step_id);
    db.prepare("UPDATE missions SET status='running' WHERE id=? AND status='waiting_quota'")
      .run(missionId);
    return {
      ok: true,
      note: `다른 모델(${formatted})로 재개합니다`,
      data: { missionId, stepId: stepRow.step_id, candidate: formatted, agent: spec.agent, model: spec.model },
    };
  }
  return { ok: false, code: "invalid_action", message: `지원하지 않는 한도 대기 카드 동작: ${req.action}` };
}

function runSideEffectIn(
  runner: Runner,
  interaction: InteractionView,
  req: DecideInteractionRequest,
  now: number,
): SideEffectOutcome {
  if (interaction.target_kind === TARGET_SMS) {
    return runSmsSideEffectIn(runner, interaction, req, now);
  }
  if (interaction.target_kind === TARGET_MISSION_QUOTA) {
    return runMissionQuotaSideEffectIn(runner, interaction, req, now);
  }
  if (interaction.target_kind === TARGET_MISSION_INPUT) {
    const missionId = interaction.target_id;
    const stepId = interaction.payload.meta?.stepId;
    if (typeof stepId !== "string") return { ok: false, code: "conflict", message: "대기 단계 정보가 없습니다" };
    const mission = runner.db.prepare("SELECT status, paused_at FROM missions WHERE id=?").get(missionId) as
      | { status: string; paused_at: number | null } | undefined;
    const step = runner.db.prepare("SELECT status FROM step_runs WHERE mission_id=? AND step_id=?").get(missionId, stepId) as { status: string } | undefined;
    if (mission?.status !== "waiting_input" || step?.status !== "waiting_input" || mission.paused_at === null)
      return { ok: false, code: "conflict", message: "미션이 입력 대기 상태가 아닙니다" };
    appendEvent(runner.db, { missionId, stepId, type: "step.input_ready", source: eventSourceOf(req.source), data: { interactionId: interaction.id, action: req.action }, at: now });
    runner.db.prepare("UPDATE step_runs SET status='ready' WHERE mission_id=? AND step_id=?").run(missionId, stepId);
    appendEvent(runner.db, { missionId, type: "mission.input_ready", source: eventSourceOf(req.source), data: { interactionId: interaction.id }, at: now });
    runner.db.prepare(`UPDATE missions SET status='queued', paused_ms=paused_ms+max(0,?-paused_at),
      paused_at=CASE WHEN held_at IS NULL THEN NULL ELSE ? END WHERE id=? AND status='waiting_input'`).run(now, now, missionId);
    return { ok: true, note: "입력 응답을 받았습니다. 미션을 재개합니다", data: { missionId, stepId } };
  }
  if (interaction.target_kind === TARGET_REMINDER) {
    if (req.source === "slack") {
      const ch = req.channel ?? interaction.slack_channel;
      if (interaction.slack_channel && ch !== interaction.slack_channel) {
        return { ok: false, code: "denied", message: "권한 없음" };
      }
      if (ch && ch !== "local") {
        if (!targetAllowed(runner.cfg.slack, { user: req.decidedBy, channel: ch })) {
          return { ok: false, code: "denied", message: "권한 없음" };
        }
      } else if (!userAllowed(runner.cfg.slack, req.decidedBy)) {
        return { ok: false, code: "denied", message: "권한 없음" };
      }
    }
    return applyReminderDecisionIn(runner.db, {
      reminderId: interaction.target_id,
      interactionId: interaction.id,
      action: req.action,
      decidedBy: req.decidedBy,
      source: eventSourceOf(req.source),
      now,
    });
  }
  if (interaction.target_kind === TARGET_CAPABILITY) {
    if (req.source === "slack" && (req.channel !== interaction.slack_channel ||
      !targetAllowed(runner.cfg.slack, { user: req.decidedBy, channel: req.channel })))
      return { ok: false, code: "denied", message: "권한 없음" };
    if (req.action !== "approve" && req.action !== "deny") return { ok: false, code: "invalid_action", message: "승인 또는 거절을 선택하세요" };
    return { ok: true, note: req.action === "approve" ? "도구 실행이 승인되었습니다" : "도구 실행이 거절되었습니다" };
  }
  const opt = interaction.payload.options.find((o) => o.id === req.action);
  const label = opt?.label ?? req.action;
  const note = req.value ? `${label}: ${req.value.slice(0, 200)}` : `${label} 선택됨`;
  return { ok: true, note };
}

/**
 * 범용 interactions 결정 진입점.
 * 단일 BEGIN IMMEDIATE 트랜잭션 안에서 원자적 상태 전이(status='open' → 'answered', generation+1)와
 * 소비자 부수 효과(imsg approveSmsReply/dismissSms, mission_quota 취소/모델 지정 등)를 함께 커밋한다.
 * 검증·권한 오류 시 트랜잭션을 롤백해 카드를 open 상태로 유지한다.
 */
export function decideInteraction(runner: Runner, req: DecideInteractionRequest): DecideInteractionResult {
  const db: Db = runner.db;
  const now = req.now ?? Date.now();
  const before = getInteraction(db, req.id);
  const memoryApproval = req.action === "approve" && before?.payload.meta?.name === "memory.propose";
  // 열린 카드의 결정 전 실패(검증·판정)만 다시 승인을 늦춘다. 승인된 뒤의 적용 재시도는 ops 틱이 같은 표로 정한다.
  if (memoryApproval && before?.status === "open") {
    const retry = db.prepare("SELECT next_at FROM memory_failures WHERE interaction_id=?").get(req.id) as { next_at: number } | undefined;
    if (retry && now < retry.next_at) return { ok: false, code: "conflict", message: "기록 실패 후 잠시 대기해 주세요" };
  }
  let memoryTicket: MemoryApplyTicket | undefined;
  try {
    let out = tx(db, (): DecideInteractionResult => {
      const existing = getInteraction(db, req.id);
      if (!existing) {
        return { ok: false, code: "not_found", message: `상호작용 없음: ${req.id}` };
      }
      if (existing.status === "open" && existing.payload.options.length > 0) {
        const opt = existing.payload.options.find((o) => o.id === req.action);
        if (!opt) {
          throw new RollbackDecision({
            ok: false,
            code: "invalid_action",
            message: `허용되지 않은 선택지입니다: ${req.action}`,
            interaction: existing,
          });
        }
      }
      const answer: InteractionAnswer = {
        action: req.action,
        ...(req.value !== undefined ? { value: req.value } : {}),
      };
      const atomic = decideAtomicIn(db, { id: req.id, answer, decidedBy: req.decidedBy, now });
      if (!atomic.won) {
        if (atomic.reason === "expired") {
          if (atomic.interaction?.payload.meta?.name === "memory.propose")
            db.prepare("DELETE FROM memory_failures WHERE interaction_id=?").run(req.id);
          return {
            ok: false,
            code: "expired",
            message: "응답 기한이 만료된 카드입니다",
            ...(atomic.interaction ? { interaction: atomic.interaction } : {}),
          };
        }
        return {
          ok: false,
          code: atomic.reason === "not_found" ? "not_found" : "already_closed",
          message: atomic.reason === "not_found"
            ? `상호작용 없음: ${req.id}`
            : `이미 처리된 카드입니다 (${atomic.interaction?.status ?? "closed"})`,
          ...(atomic.interaction ? { interaction: atomic.interaction } : {}),
        };
      }
      const effect = runSideEffectIn(runner, atomic.interaction, req, now);
      if (!effect.ok) {
        throw new RollbackDecision({
          ok: false,
          code: effect.code,
          message: effect.message,
          interaction: existing,
        });
      }
      if (atomic.interaction.payload.meta?.name === "memory.propose" && req.action === "deny")
        db.prepare("DELETE FROM memory_failures WHERE interaction_id=?").run(req.id);
      const finalAnswer: InteractionAnswer = effect.note ? { ...answer, note: effect.note } : answer;
      if (effect.note) {
        db.prepare("UPDATE interactions SET answer_json=? WHERE id=?").run(JSON.stringify(finalAnswer), req.id);
        atomic.interaction.answer = finalAnswer;
      }
      const capabilityResult = atomic.interaction.target_kind === TARGET_CAPABILITY && req.action === "approve"
        ? executeApprovedCapability({ runner, user: req.decidedBy, channel: req.channel ?? atomic.interaction.slack_channel ?? "local",
            localApproval: req.source === "api" || req.source === "web" }, req.id)
        : undefined;
      if (atomic.interaction.payload.meta?.name === "memory.propose" && isMemoryApplyTicket(capabilityResult)) {
        // 의도만 커밋한다. 파일 교체와 영수증은 이 트랜잭션이 커밋된 뒤에 한다(아래 finishMemoryApproval).
        memoryTicket = capabilityResult;
        atomic.interaction.answer = { ...finalAnswer, note: memoryNotes.applying(capabilityResult.file) };
        db.prepare("UPDATE interactions SET answer_json=? WHERE id=?").run(JSON.stringify(atomic.interaction.answer), req.id);
        db.prepare("DELETE FROM memory_failures WHERE interaction_id=?").run(req.id);
      } else if (atomic.interaction.payload.meta?.name === "memory.propose" && capabilityResult && typeof capabilityResult === "object") {
        const file = (capabilityResult as { file?: unknown }).file;
        const indexed = (capabilityResult as { indexed?: unknown }).indexed !== false;
        const note = `${typeof file === "string" ? `메모리 기록 완료: ${file}` : "메모리 기록 완료"}${indexed ? "" : " (검색 인덱스 갱신 대기)"}`;
        atomic.interaction.answer = { ...finalAnswer, note };
        db.prepare("UPDATE interactions SET answer_json=? WHERE id=?").run(JSON.stringify(atomic.interaction.answer), req.id);
        db.prepare("DELETE FROM memory_failures WHERE interaction_id=?").run(req.id);
      }
      appendEvent(db, {
        missionId: [TARGET_MISSION_QUOTA, TARGET_MISSION_INPUT].includes(atomic.interaction.target_kind) ? atomic.interaction.target_id : null,
        type: INTERACTION_DECIDED,
        source: eventSourceOf(req.source),
        data: {
          interactionId: atomic.interaction.id,
          targetKind: atomic.interaction.target_kind,
          targetId: atomic.interaction.target_id,
          action: req.action,
          decidedBy: req.decidedBy,
          generation: atomic.interaction.generation,
          ...(effect.data ?? {}),
        },
        at: now,
      });
      return {
        ok: true,
        interaction: atomic.interaction,
        message: atomic.interaction.answer?.note ?? effect.note ?? `${req.action} 처리됨`,
        ...(memoryTicket ? {} : capabilityResult !== undefined ? { effect: { result: capabilityResult } } : effect.data ? { effect: effect.data } : {}),
      };
    });
    if (out.ok && memoryTicket) {
      // 결정·의도는 이미 커밋됐다. 여기서의 실패는 결정을 되돌리지 않고 행 상태(started·queued·failed)로 남아 복구가 마무리한다.
      const ticket = memoryTicket;
      let done: ReturnType<typeof finishMemoryApproval>;
      try {
        done = finishMemoryApproval(db, runner.cfg.memory, ticket, now);
      } catch {
        done = { interactionId: req.id, file: ticket.file, status: "started", code: "receipt_failed", applied: false,
          note: memoryNotes.pending(ticket.file), result: { file: ticket.file, applied: false, indexed: false, status: "started", code: "receipt_failed" } };
      }
      const interaction = getInteraction(db, req.id) ?? out.interaction;
      if (done.status === "failed") {
        req.wake?.();
        return { ok: false, code: "conflict", message: done.note, interaction };
      }
      out = { ok: true, interaction, message: done.note, effect: { result: done.result } };
    }
    if (out.ok) req.wake?.();
    return out;
  } catch (e) {
    if (e instanceof RollbackDecision) return e.failure;
    if (memoryApproval && e instanceof MemoryConflictError) {
      tx(db, () => {
        const changed = db.prepare(`UPDATE interactions SET status='canceled',generation=generation+1,
          answer_json=?,updated_at=? WHERE id=? AND status='open'`)
          .run(JSON.stringify({ action: "conflict", note: e.message }), now, req.id);
        if (Number(changed.changes)) {
          db.prepare("DELETE FROM memory_failures WHERE interaction_id=?").run(req.id);
          appendEvent(db, { type: INTERACTION_UPDATED, source: eventSourceOf(req.source),
            data: { interactionId: req.id }, at: now });
        }
      });
      req.wake?.();
      return { ok: false, code: "conflict", message: e.message, interaction: getInteraction(db, req.id) ?? undefined };
    }
    if (memoryApproval) {
      tx(db, () => {
        const prior = db.prepare("SELECT attempts FROM memory_failures WHERE interaction_id=?").get(req.id) as { attempts: number } | undefined;
        const attempts = Math.min((prior?.attempts ?? 0) + 1, 10);
        const delay = attempts < 2 ? 0 : Math.min(60_000, 1000 * 2 ** (attempts - 2));
        db.prepare("INSERT INTO memory_failures(interaction_id,attempts,next_at) VALUES(?,?,?) ON CONFLICT(interaction_id) DO UPDATE SET attempts=excluded.attempts,next_at=excluded.next_at")
          .run(req.id, attempts, now + delay);
      });
    }
    throw e;
  }
}
