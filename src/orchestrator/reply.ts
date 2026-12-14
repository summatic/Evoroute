import type { ReadResult } from "../capabilities/registry.js";
import { redactOpsJson } from "../ops/redact.js";
import { redactIngress } from "../security/redact-ingress.js";
import { missionLabel } from "../slack/format.js";
import type { Orchestrator, OrchestratorInput } from "./types.js";

function list(title: string, rows: string[]): string {
  return rows.length ? [title, ...rows.map((row) => `• ${row}`)].join("\n") : `${title} — 조회된 항목이 없습니다.`;
}

/** Plain text only. The Slack transport escapes it once, immediately before posting. */
function renderRead(result: ReadResult): string {
  switch (result.name) {
    case "missions.list":
      return list("최근 미션", result.value.missions.map((m) =>
        `${m.workflow_id} · ${missionLabel(m.status)} · ${m.steps_done}/${m.steps_total} 단계 (${m.id})`));
    case "missions.status": {
      if (!result.value) return "해당 미션을 찾을 수 없습니다.";
      const { mission, steps } = result.value;
      return [`${mission.workflow_id} (${mission.id}) · ${missionLabel(String(mission.status))}`,
        ...steps.map((s) => `• ${s.step_id} · ${missionLabel(String(s.status))}`)].join("\n");
    }
    case "workflows.list":
      return list("등록된 워크플로우", result.value.map((w) => `${w.id} v${w.version}${w.description ? ` — ${w.description}` : ""}`));
    case "sms.list":
      return list("답장 대기 문자", result.value.map((s) => `${s.sender_label ?? "발신자 미상"} · ${s.has_draft ? "초안 있음" : "초안 없음"} (${s.id})`));
    case "briefing.get":
      return result.value.text;
    case "interactions.list":
      return list("승인·입력 요청", result.value.map((i) => `${i.target_kind} · ${i.status} (${i.id})`));
    case "reminders.list":
      return list("리마인더", result.value.map((r) => `${new Date(r.fire_at).toISOString()} · ${r.message} · ${r.status} (${r.id})`));
  }
}

/** The final turn consumes completed reads. Only the planning turn can dispatch capabilities. */
export async function summarizeReads(input: Omit<OrchestratorInput, "capabilities" | "readResults">,
  reads: readonly ReadResult[], orchestrator?: Orchestrator): Promise<string> {
  if (!reads.length) return "";
  if (orchestrator) {
    // Mask before truncating and reserve space for every result in a multi-read plan.
    const readResults = reads.map((r) => {
      const data = redactIngress(redactOpsJson(r.value, Infinity), { forPrompt: true, max: Math.floor(6000 / reads.length) });
      return `${r.name}\n${data.text}`;
    }).join("\n");
    try {
      const final = await orchestrator.decide({ ...input, capabilities: [], readResults });
      const text = final.text?.trim();
      if (Array.isArray(final.calls) && final.calls.length === 0 && text && !containsResultJson(text)) {
        return redactIngress(text, { max: 3200 }).text;
      }
    } catch { /* The reads succeeded. Use the same local summary as a rule command. */ }
  }
  return reads.map((r) => {
    const text = redactIngress(renderRead(r), { max: Math.floor(3000 / reads.length) }).text;
    return containsResultJson(text) ? "조회가 완료되었지만 결과에 구조화된 데이터가 있어 표시하지 않았습니다." : text;
  }).join("\n");
}

// A model can echo its input even when asked for prose (including inside a Markdown fence).
export function containsResultJson(text: string): boolean {
  return /```json\b|\{\s*(?:"(?:[^"\\]|\\.)*"\s*:|\})|\[\s*(?:\]|"|(?:-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|true|false|null)\s*[,\]])/i.test(text);
}
