import { CAPABILITIES, capability, invokeCapability, validateCapabilityInput, type CapabilityContext, type CapabilityResult, type CapabilityName } from "../capabilities/registry.js";
import { randomUUID } from "node:crypto";
import { tryParseCandidateSpec } from "../config.js";
import { tx } from "../db/db.js";
import { candidateHealth, recordQuota } from "../runner/quota.js";
import { eligibleCapabilities, isCapabilityCallAllowed, registeredWorkflowIds, requestsExternalWebNavigation, requestsWebNavigation, UNSUPPORTED_REPLY } from "./intent.js";
import { containsResultJson, summarizeReads } from "./reply.js";
import { cliDecide, OrchestratorLimited } from "./cli.js";
import type { Orchestrator, OrchestratorInput, OrchestratorPlan } from "./types.js";

/** Stage one: deterministic Korean commands. No model or adapter is touched. */
export function ruleRoute(text: string): { name: CapabilityName; input: Record<string, unknown> } | null {
  const t = text.trim();
  if (/^(상태|미션 상태)(?:\s+\S+)?$/.test(t)) {
    const id = t.split(/\s+/).at(-1)!;
    return id === "상태" ? { name: "missions.list", input: { limit: 10 } } : { name: "missions.status", input: { id } };
  }
  if (/^(목록|미션 목록)$/.test(t)) return { name: "missions.list", input: { limit: 10 } };
  if (/^브리핑$/.test(t)) return { name: "briefing.get", input: {} };
  if (/^문자(?: 목록)?$/.test(t)) return { name: "sms.list", input: { limit: 10 } };
  if (/^워크플로우(?: 목록)?$/.test(t)) return { name: "workflows.list", input: {} };
  if (/^승인(?: 목록)?$/.test(t)) return { name: "interactions.list", input: { limit: 10 } };
  if (/^리마인더(?: 목록)?$/.test(t)) return { name: "reminders.list", input: { limit: 10 } };
  const remCancel = /^리마인더\s+취소\s+(\S+)$/.exec(t);
  if (remCancel) return { name: "reminders.cancel", input: { id: remCancel[1]! } };
  const remAdd = /^리마인더\s+(\d+)\s*(분|시간)(?:\s*(?:뒤|후))?\s+([\s\S]+)$/.exec(t);
  if (remAdd) {
    const qty = Number(remAdd[1]);
    const mult = remAdd[2] === "시간" ? 60 : 1;
    const delayMinutes = qty * mult;
    const msg = remAdd[3]!.trim();
    if (Number.isInteger(delayMinutes) && delayMinutes >= 1 && delayMinutes <= 525_600 && msg) {
      return { name: "reminders.add", input: { delay_minutes: delayMinutes, message: msg } };
    }
  }
  const cancel = /^취소\s+(\S+)$/.exec(t);
  if (cancel) return { name: "missions.cancel", input: { id: cancel[1]! } };
  const run = /^실행\s+(\S+)$/.exec(t);
  if (run) return { name: "missions.run", input: { workflow: run[1]! } };
  const reply = /^문자\s+답장\s+(\S+)\s+([\s\S]+)$/.exec(t);
  if (reply) return { name: "sms.reply", input: { id: reply[1]!, body: reply[2]!.trim() } };
  return null;
}

export class LadderOrchestrator implements Orchestrator {
  constructor(private readonly ctx: CapabilityContext, private readonly ladder: readonly string[],
    private readonly adapter: (agent: string, model: string | null, input: OrchestratorInput) => Promise<OrchestratorPlan> =
      (agent, model, input) => cliDecide(agent, model, input, ctx.runner.cfg),
    private readonly now: () => number = Date.now) {}
  async decide(input: OrchestratorInput): Promise<OrchestratorPlan> {
    // CLI agent profiles can still read files. Never pass untrusted read data to them.
    if (input.readResults !== undefined) return { calls: [] };
    for (const entry of this.ladder) {
      const spec = tryParseCandidateSpec(entry);
      if (!spec) continue;
      const now = this.now();
      const health = candidateHealth(this.ctx.runner.db, spec.agent, spec.model, this.ctx.runner.cfg.agentBudgets, now);
      if (health.unavailable || health.cooldownUntil > now || health.budgets.some((b) => b.used >= b.cap)) continue;
      const callId = randomUUID();
      const admitted = tx(this.ctx.runner.db, () => {
        const active = this.ctx.runner.db.prepare("SELECT count(*) AS n FROM orchestrator_calls WHERE status='running' AND started_at>?")
          .get(now - 120_000) as { n: number };
        if (active.n >= 2) return false;
        this.ctx.runner.db.prepare("INSERT INTO orchestrator_calls (id,agent,model,started_at,status) VALUES (?,?,?,?,'running')")
          .run(callId, spec.agent, spec.model, now);
        return true;
      });
      if (!admitted) return input.readResults !== undefined ? { calls: [] } : { text: "요청이 많아 잠시 대기 중입니다. 곧 다시 시도해 주세요.", calls: [] };
      try {
        const plan = await this.adapter(spec.agent, spec.model, input);
        this.ctx.runner.db.prepare("UPDATE orchestrator_calls SET status='succeeded',finished_at=? WHERE id=?").run(this.now(), callId);
        return plan;
      }
      catch (e) {
        this.ctx.runner.db.prepare("UPDATE orchestrator_calls SET status=?,finished_at=? WHERE id=?")
          .run(e instanceof OrchestratorLimited ? "limited" : "failed", this.now(), callId);
        if (e instanceof OrchestratorLimited) tx(this.ctx.runner.db, () => recordQuota(this.ctx.runner.db, spec.agent, null, now,
          this.ctx.runner.cfg.limits.quota_cooldown_minutes, e.resetAt, { quotaScope: e.scope, model: spec.model }));
        // A broken CLI, timeout or invalid JSON is local to this candidate.
        // The deterministic rules stay available even if every candidate fails.
      }
    }
    return input.readResults !== undefined ? { calls: [] } : { text: "현재 모델 응답을 사용할 수 없습니다. 상태·목록·브리핑·문자·워크플로우·승인·리마인더를 입력하세요.", calls: [] };
  }
}

export class RulesOrchestrator implements Orchestrator {
  async decide(input: OrchestratorInput): Promise<OrchestratorPlan> {
    return input.readResults !== undefined ? { calls: [] } : { text: "현재 기능으로는 요청하신 작업을 수행할 수 없습니다. 상태·목록·브리핑·문자·워크플로우·승인·리마인더를 입력하세요.", calls: [] };
  }
}

const WEB_NAVIGATION_REPLY = "현재 기능으로는 브라우저에서 페이지를 열 수 없습니다.";

export async function route(input: Omit<OrchestratorInput, "capabilities" | "readResults">, ctx: CapabilityContext,
  orchestrator: Orchestrator): Promise<{ text: string; results: CapabilityResult[]; usedModel: boolean }> {
  const direct = ruleRoute(input.text);
  if (!direct && requestsWebNavigation(input.text)) return { text: WEB_NAVIGATION_REPLY, results: [], usedModel: false };
  const workflows = direct ? [] : registeredWorkflowIds(ctx);
  const allowedCapabilities = direct ? CAPABILITIES : eligibleCapabilities(input, workflows);
  // Only when no capability is eligible: isCapabilityCallAllowed shares that decision, so no read or approval is lost.
  if (!direct && allowedCapabilities.length === 0 && requestsExternalWebNavigation(input.text, workflows)) {
    return { text: WEB_NAVIGATION_REPLY, results: [], usedModel: false };
  }
  const plan = direct ? { calls: [direct] } : await orchestrator.decide({ ...input, capabilities: allowedCapabilities });
  if (!Array.isArray(plan.calls) || plan.calls.length > 5) throw new Error("오케스트레이터 계획 형식 오류");
  for (const c of plan.calls) {
    const def = capability(c.name);
    if (!def) throw new Error("알 수 없는 도구");
    validateCapabilityInput(def, c.input);
  }
  const executableCalls = direct
    ? plan.calls
    : plan.calls.filter((c) => isCapabilityCallAllowed(c, input, workflows));
  if (plan.calls.length > 0 && executableCalls.length === 0) {
    return { text: UNSUPPORTED_REPLY, results: [], usedModel: !direct };
  }
  const results = tx(ctx.runner.db, () => executableCalls.map((c) => invokeCapability(ctx, c.name, c.input)));
  if (!results.length) {
    const text = plan.text?.trim();
    return { text: text && !containsResultJson(text) ? text.slice(0, 3400) : UNSUPPORTED_REPLY, results, usedModel: !direct };
  }

  const reads = results.filter((r) => r.kind === "result");
  const approvals = results.filter((r) => r.kind === "approval_required");
  const receipt = approvals.length ? `쓰기 요청 ${approvals.length}건이 승인을 기다리고 있습니다.` : "";
  const answer = await summarizeReads(input, reads, orchestrator);
  return { text: [receipt, answer].filter(Boolean).join("\n"), results, usedModel: !direct };
}
