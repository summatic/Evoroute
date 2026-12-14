import { createHash } from "node:crypto";
import fs from "node:fs";
import type { Db } from "../db/db.js";
import type { MissionListItem, WorkflowInfo } from "../daemon/service.js";
import type { OpsNotice } from "../ops/alerts.js";
import { combineOpsRedactor } from "../ops/redact.js";
import type { Redactor } from "./redact.js";

/**
 * Slack에 보내는 글. 미션 입력·에이전트 출력·거부 사유처럼 바깥에서 온 글은 모두 esc()를 거친다:
 * `<!channel>`·`<@U…>`·`<http://…|…>` 같은 Slack 제어 문법이 알림·링크로 해석되지 않게 &, <, >를 엔티티로 바꾼다.
 */

export const OUTPUT_PREVIEW_CHARS = 2_000;
/** 첨부 파일로 올릴 출력 상한(이보다 크면 앞부분만 올리고 그 범위를 정확히 적는다) */
export const OUTPUT_FILE_MAX_BYTES = 8 * 1024 * 1024;
/** 신원(해시)을 확인하려고 끝까지 읽는 파일 크기 상한. 넘으면 파일은 읽지 않고 DB 사본만 쓴다. */
const OUTPUT_HASH_MAX_BYTES = 256 * 1024 * 1024;
const STEP_SUMMARY_CHARS = 120;

export function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** 코드 블록 안에서도 같은 이스케이프가 필요하다. 본문의 연속 백틱(길이와 관계없이)은 블록을 닫지 않게 사이마다 끊는다. */
export function codeBlock(text: string): string {
  return "```\n" + esc(text).replace(/`{2,}/g, (m) => m.split("").join("\u200b")) + "\n```";
}

export function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max).join("")}…`;
}

/**
 * &, <, >를 이스케이프하면서 최종 문자열 길이(UTF-16, Slack Block Kit 상한 기준)가 max를 절대 넘지 않고
 * HTML 엔터티(&amp;·&lt;·&gt;)나 서로게이트 페어 중간이 잘리지 않게 자른다.
 */
export function escCut(text: string, max: number): string {
  if (max <= 0) return "";
  let out = "";
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const piece = ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch;
    const hasMore = i + 1 < chars.length;
    const limit = hasMore ? max - 1 : max;
    if (out.length + piece.length > limit) {
      return max >= 1 ? `${out}…` : "";
    }
    out += piece;
  }
  return out;
}

/**
 * 이미 이스케이프된 mrkdwn 문자열을 max 이하로 안전하게 자른다.
 * 끝부분의 잘린 HTML 엔터티(&amp;·&lt;·&gt;)나 닫히지 않은 Slack 제어 태그(<!date^…>)를 제거한다.
 */
export function clampMrkdwn(escaped: string, max: number): string {
  if (max <= 0) return "";
  if (escaped.length <= max) return escaped;
  const budget = Math.max(0, max - 1);
  let end = 0;
  for (const ch of escaped) {
    if (end + ch.length > budget) break;
    end += ch.length;
  }
  let slice = escaped.slice(0, end);
  slice = slice.replace(/&[a-z]{0,3}$/i, "");
  const lastOpen = slice.lastIndexOf("<");
  if (lastOpen >= 0 && slice.indexOf(">", lastOpen) === -1) {
    slice = slice.slice(0, lastOpen);
  }
  return `${slice}…`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}초`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}분 ${s % 60}초`;
  return `${Math.floor(m / 60)}시간 ${m % 60}분`;
}

/** 보는 사람의 시간대로 그리는 Slack 날짜 표기 */
export function slackTime(ms: number): string {
  const sec = Math.floor(ms / 1000);
  return `<!date^${sec}^{time_secs}|${new Date(ms).toISOString()}>`;
}

const STEP_ICON: Record<string, string> = {
  pending: "⬜", ready: "⬜", routing: "⏳", running: "⏳", verifying: "⏳", retry_pending: "🔁", waiting_quota: "⏸", waiting_input: "❓",
  succeeded: "✅", failed: "❌", skipped_by_condition: "⏭", upstream_failed: "⛔",
};

const MISSION_LABEL: Record<string, string> = {
  queued: "⬜ 대기 중", running: "⏳ 실행 중", waiting_quota: "⏸ 한도 대기", waiting_input: "❓ 입력 대기", succeeded: "✅ 성공", failed: "❌ 실패", canceled: "🚫 취소", aborted_limit: "⛔ 상한 중단",
};

export const TERMINAL_MISSION = ["succeeded", "failed", "canceled", "aborted_limit"];

export function missionLabel(status: string): string {
  return MISSION_LABEL[status] ?? status;
}

interface StepView {
  step_id: string;
  status: string;
  started_at: number | null;
  finished_at: number | null;
  output_summary: string | null;
  final_attempt_id: string | null;
  attempts: { agent: string; seq: number; status: string }[];
}

export interface MissionView {
  mission: {
    id: string; workflow_id: string; workflow_ver: number; status: string; end_reason: string | null; created_at: number;
    started_at: number | null; finished_at: number | null; queue_position: number; cancel_requested_at: number | null;
  };
  steps: StepView[];
}

function stepChip(s: StepView): string {
  const icon = STEP_ICON[s.status] ?? "•";
  const last = s.attempts[s.attempts.length - 1];
  if (!last) return `${icon} ${esc(s.step_id)}`;
  const extra = s.attempts.length > 1 ? `, ${s.attempts.length}회차` : "";
  return `${icon} ${esc(s.step_id)}(${esc(last.agent)}${extra})`;
}

/** 루트(접수) 메시지. 같은 메시지를 chat.update로 고쳐 쓴다(설계 9.3의 1·2). */
export function renderRoot(v: MissionView, now: number): string {
  const m = v.mission;
  const head = `*접수 ${esc(m.id)} · ${esc(m.workflow_id)}* — ${missionLabel(m.status)}${m.status === "queued" && m.queue_position ? ` (${m.queue_position}번째)` : ""}`;
  const extra = m.cancel_requested_at && !TERMINAL_MISSION.includes(m.status) ? " · 취소 요청됨" : "";
  const done = v.steps.filter((s) => s.status === "succeeded" || s.status === "skipped_by_condition").length;
  const steps = v.steps.map(stepChip).join(" · ");
  const end = TERMINAL_MISSION.includes(m.status) && m.end_reason ? ` · ${esc(m.end_reason)}` : "";
  return `${head}${extra}\n${steps || "단계 준비 중"}\n${done}/${v.steps.length} 단계${end} · 갱신 ${slackTime(now)}`;
}

function stepLine(s: StepView): string {
  const icon = STEP_ICON[s.status] ?? "•";
  const agents = [...new Set(s.attempts.map((a) => a.agent))].join("→");
  const took = s.started_at && s.finished_at ? ` · ${duration(s.finished_at - s.started_at)}` : "";
  const tries = s.attempts.length ? ` · ${esc(agents)} · ${s.attempts.length}회` : "";
  const label = s.status === "skipped_by_condition" ? " · 조건이 거짓이라 건너뜀" : s.status === "upstream_failed" ? " · 앞 단계 실패로 실행 안 함" : "";
  const summary = s.output_summary ? ` — ${esc(cut(oneLine(s.output_summary), STEP_SUMMARY_CHARS))}` : "";
  return `• ${icon} ${esc(s.step_id)}${tries}${took}${label}${summary}`;
}

export interface FinalOutput {
  stepId: string;
  /** 보여 주고 첨부할 글(전문 또는 앞부분) */
  text: string;
  /** 산출물 전체 바이트(수거 때 기록) */
  bytes: number;
  /** text가 전문인가 */
  complete: boolean;
  /** text의 출처: DB 사본(수거 때 저장, 앞 64K자) 또는 해시를 확인한 산출물 파일 */
  source: "db" | "file";
  /** 파일을 쓰지 못한 이유(신원 불일치 등). 있으면 안내에 적는다 */
  note?: string;
}

/**
 * 미션의 최종 출력: 워크플로우 순서에서 마지막으로 성공한 단계의 출력(리뷰 1라운드 막음 3).
 *  - DB 사본(artifacts.inline_text)이 전문이면 그것을 쓴다(파일을 읽지 않는다).
 *  - 아니면 산출물 파일을 O_NOFOLLOW fd 하나로 열어 일반 파일이고 크기가 수거 때 기록과 같은지 보고, 끝까지 읽어 수거 때 기록한
 *    sha256(attempt.collected의 finalSha256)과 대조한다. 맞을 때만 파일 내용을 쓰고, 아니면 DB 사본(앞부분)만 쓰고 이유를 남긴다.
 */
export function finalOutputOf(db: Db, v: MissionView, maxBytes = OUTPUT_FILE_MAX_BYTES): FinalOutput | null {
  const step = [...v.steps].reverse().find((s) => s.status === "succeeded" && s.final_attempt_id);
  if (!step) return null;
  const r = db.prepare("SELECT path, inline_text, bytes FROM artifacts WHERE attempt_id=? AND kind='final' ORDER BY id DESC LIMIT 1").get(step.final_attempt_id) as
    | { path: string | null; inline_text: string | null; bytes: number | null }
    | undefined;
  if (!r) {
    const text = step.output_summary ?? "";
    return { stepId: step.step_id, text, bytes: Buffer.byteLength(text), complete: false, source: "db" };
  }
  const inline = r.inline_text ?? "";
  const bytes = Number(r.bytes ?? Buffer.byteLength(inline));
  const fromDb = (note?: string): FinalOutput => ({ stepId: step.step_id, text: inline, bytes, complete: Buffer.byteLength(inline) === bytes, source: "db", ...(note ? { note } : {}) });
  if (Buffer.byteLength(inline) === bytes || !r.path) return fromDb();
  const ev = db.prepare(`SELECT json_extract(data_json,'$.finalSha256') AS sha FROM events
    WHERE mission_id=? AND attempt_id=? AND type='attempt.collected' ORDER BY seq DESC LIMIT 1`).get(v.mission.id, step.final_attempt_id) as { sha: string | null } | undefined;
  if (!ev?.sha) return fromDb("수거 기록에 산출물 해시가 없어 파일 대신 DB 사본(앞부분)만 씁니다");
  const got = readVerified(r.path, bytes, ev.sha, maxBytes);
  if (!got.ok) return fromDb(got.why);
  return { stepId: step.step_id, text: got.text, bytes, complete: got.complete, source: "file" };
}

/** fd 하나로 열어 끝까지 읽으며 해시를 낸다. 앞 keep바이트(UTF-8 글자 경계)만 돌려준다. */
function readVerified(file: string, bytes: number, sha: string, keep: number): { ok: true; text: string; complete: boolean } | { ok: false; why: string } {
  const changed = "산출물 파일이 수거 때와 달라 DB 사본(앞부분)만 씁니다";
  if (bytes > OUTPUT_HASH_MAX_BYTES) return { ok: false, why: "산출물이 커서 파일 대신 DB 사본(앞부분)만 씁니다" };
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    return { ok: false, why: "산출물 파일을 열지 못해 DB 사본(앞부분)만 씁니다" };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size !== bytes) return { ok: false, why: changed };
    const hash = createHash("sha256");
    const head: Buffer[] = [];
    let kept = 0;
    let total = 0;
    const buf = Buffer.alloc(Math.min(1024 * 1024, Math.max(4096, bytes)));
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      const chunk = buf.subarray(0, n);
      hash.update(chunk);
      total += n;
      if (total > bytes) break;
      if (kept < keep) {
        const take = Buffer.from(chunk.subarray(0, Math.min(n, keep - kept)));
        head.push(take);
        kept += take.length;
      }
    }
    if (total !== bytes || hash.digest("hex") !== sha) return { ok: false, why: changed };
    // stream 디코딩은 끝에서 잘린 UTF-8 글자를 내보내지 않는다(대체 문자 없이 글자 경계에서 끊김).
    const text = new TextDecoder("utf-8").decode(Buffer.concat(head), { stream: kept < total });
    return { ok: true, text, complete: kept === total };
  } catch {
    return { ok: false, why: "산출물 파일을 읽지 못해 DB 사본(앞부분)만 씁니다" };
  } finally {
    fs.closeSync(fd);
  }
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

/** 첨부 여부와 안내. 전문 여부와 길이로 결정한다(공백만 길거나 앞부분이 공백인 부분 사본도 첨부·범위 안내). */
export function attachmentPlan(out: FinalOutput | null): { needsFile: boolean; notice: string | null } {
  if (!out || (out.text.length === 0 && (out.complete || out.bytes === 0))) return { needsFile: false, notice: null };
  const chars = Array.from(out.text).length;
  const needsFile = chars > OUTPUT_PREVIEW_CHARS || !out.complete;
  if (!needsFile) return { needsFile, notice: out.note ?? null };
  const range = out.complete
    ? `전문(${fmtBytes(out.bytes)})은 이 스레드의 첨부 파일입니다`
    : `첨부 파일은 전체 ${fmtBytes(out.bytes)} 중 앞 ${fmtBytes(Buffer.byteLength(out.text))}입니다`;
  const shown = chars > OUTPUT_PREVIEW_CHARS ? `출력이 ${chars.toLocaleString("en-US")}자${out.complete ? "" : " 이상"}이라 앞 ${OUTPUT_PREVIEW_CHARS.toLocaleString("en-US")}자만 보입니다. ` : "";
  return { needsFile, notice: `${shown}${range}${out.note ? `. ${out.note}` : ""}` };
}

export function dashboardLine(base: string | null, missionId: string): string {
  if (!base) return "";
  return `대시보드: ${base}/m/${encodeURIComponent(missionId)} (데몬이 도는 이 Mac에서만 열립니다)`;
}

/** 종료 보고(설계 9.3의 4): 결과, 단계별 한 줄, 출력 앞부분 2,000자, 대시보드 링크. */
export function renderFinal(v: MissionView, out: FinalOutput | null, dashboard: string | null): { text: string; needsFile: boolean } {
  const m = v.mission;
  const took = m.started_at && m.finished_at ? ` · 소요 ${duration(m.finished_at - m.started_at)}` : "";
  const lines = [`${missionLabel(m.status)} · *${esc(m.id)}* · ${esc(m.workflow_id)}${m.end_reason ? ` (${esc(m.end_reason)})` : ""}${took}`, "*단계*", ...v.steps.map(stepLine)];
  const plan = attachmentPlan(out);
  if (out && (out.text.length > 0 || (!out.complete && out.bytes > 0))) {
    if (out.text.trim()) {
      lines.push(`*출력* (${esc(out.stepId)})`, codeBlock(Array.from(out.text).slice(0, OUTPUT_PREVIEW_CHARS).join("")));
    } else {
      lines.push(`*출력* (${esc(out.stepId)})`, `_공백 출력 (${fmtBytes(out.bytes)})_`);
    }
    if (plan.notice) lines.push(`_${esc(plan.notice)}_`);
  } else {
    lines.push("_출력 없음_");
  }
  const dash = dashboardLine(dashboard, m.id);
  if (dash) lines.push(dash);
  return { text: lines.join("\n"), needsFile: plan.needsFile };
}

export function renderEscalated(step: string, data: { fromAgent?: string; nextAgent?: string; failClass?: string | null }): string {
  return `↗ 승격: 단계 *${esc(step)}* ${esc(data.fromAgent ?? "?")} → ${esc(data.nextAgent ?? "?")}${data.failClass ? ` (직전 실패: ${esc(data.failClass)})` : ""}`;
}

export function renderWaitingQuota(step: string | null): string {
  return `⏸ 한도 대기: ${step ? `단계 *${esc(step)}*의 ` : ""}후보 에이전트가 모두 사용량 한도입니다. 쿨다운이 풀리면 이어 갑니다`;
}

export function renderWaitingInput(step: string | null): string {
  return `❓ 입력 대기: ${step ? `단계 *${esc(step)}*에서 ` : ""}사용자 입력을 기다립니다`;
}

// ── 명령 응답 ─────────────────────────────────────────────────────

export function renderStatus(v: MissionView, dashboard: string | null): string {
  const m = v.mission;
  const lines = [
    `*${esc(m.id)}* · ${esc(m.workflow_id)} v${m.workflow_ver} — ${missionLabel(m.status)}${m.status === "queued" && m.queue_position ? ` (${m.queue_position}번째)` : ""}${m.end_reason ? ` (${esc(m.end_reason)})` : ""}${m.cancel_requested_at && !TERMINAL_MISSION.includes(m.status) ? " · 취소 요청됨" : ""}`,
    ...v.steps.map(stepLine),
  ];
  const dash = dashboardLine(dashboard, m.id);
  if (dash) lines.push(dash);
  return lines.join("\n");
}

export function renderList(items: MissionListItem[], title = "최근 미션"): string {
  if (!items.length) return `${title}: 없음`;
  return [`*${title}*`, ...items.map((m) => `• ${missionLabel(m.status)} \`${esc(m.id)}\` ${esc(m.workflow_id)} · ${m.steps_done}/${m.steps_total} 단계 · ${esc(m.source)}${m.agents.length ? ` · ${esc(m.agents.join(","))}` : ""}`)].join("\n");
}

export function renderWorkflows(defs: WorkflowInfo[]): string {
  if (!defs.length) return "등록된 워크플로우가 없습니다(evoroute workflow add <파일>)";
  return [
    "*워크플로우*",
    ...defs.map((w) => {
      if (w.error) return `• \`${esc(w.id)}\` v${w.version} — 해석 오류: ${esc(cut(w.error, 200))}`;
      const inputs = w.inputs.map((i) => `${esc(i.name)}${i.required ? "*" : ""}:${esc(i.type)}`).join(" ");
      return `• \`${esc(w.id)}\` v${w.version}${w.description ? ` — ${esc(cut(oneLine(w.description), 120))}` : ""}${inputs ? `\n    입력: ${inputs}` : ""}`;
    }),
    "_*는 필수 입력. 예: /evo run <워크플로우> key=value …_",
  ].join("\n");
}

function opsIcon(n: OpsNotice): string {
  if (n.category === "ops.briefing") return "📋";
  if (n.category === "ops.schedule") return "🗓️";
  if (n.state === "resolved") return "✅";
  if (n.severity === "critical") return "🚨";
  if (n.severity === "warn") return "⚠️";
  return "ℹ️";
}

function opsStateLabel(n: OpsNotice): string {
  if (n.category === "ops.briefing") return "요약 브리핑";
  if (n.category === "ops.schedule") return "예약 실행";
  if (n.state === "resolved") return "복구";
  if (n.state === "reminder") return "재알림";
  return "경보";
}

/** 운영 경보·브리핑·스케줄 알림을 Slack mrkdwn으로 그린다. 비밀·URL을 먼저 가린 뒤 길이를 자르고 제어 문자를 이스케이프한다. */
export function renderOpsNotice(n: OpsNotice, at: number, redact?: Redactor): string {
  const mask = combineOpsRedactor(redact);
  const safeTitle = esc(cut(mask(n.title), 200));
  const safeText = esc(cut(mask(n.text), 3_000));
  const tag = opsStateLabel(n);
  return `${opsIcon(n)} *[${tag}] ${safeTitle}* · ${slackTime(at)}\n${safeText}`;
}
