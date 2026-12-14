import type { SlackConfig } from "../config.js";
import type { Runner } from "../runner/runner.js";
import {
  approveSmsReply, dismissSms, getMission, listMissions, listSms, listWorkflowDefs, normalizeSmsId, requestCancel, submitMission,
} from "../daemon/service.js";
import { isKey } from "../workflow/types.js";
import { targetAllowed } from "./policy.js";
import { cut, esc, type MissionView, renderList, renderStatus, renderWorkflows } from "./format.js";
import { makeRedactor, type Redactor } from "./redact.js";
import type { AckResponse, SlashCommand } from "./transport.js";

/**
 * `/evo` 슬래시 명령(설계 9.2). 데몬 안에서 service.ts를 직접 부른다(HTTP를 거치지 않음).
 *
 *   /evo run <워크플로우> key=value … [--agents a,b] [--version N]   (둘째 줄부터는 마지막 string 입력의 본문)
 *   /evo status [미션ID]   /evo cancel <미션ID>   /evo list   /evo workflows   /evo help
 *   /evo sms list   /evo sms reply <문자ID> (--draft | <본문>)   /evo sms dismiss <문자ID>     (mission-8 imsg-bridge)
 *
 * 허용 목록(config.json slack.allowed_users·allowed_channels) 밖이면 다른 일은 하지 않고 "권한 없음"만 답한다. DM은 받지 않는다.
 * 응답은 명령을 친 사람에게만 보이는 ephemeral이다. 접수한 미션의 진행은 SlackBridge가 채널에 스레드로 올린다.
 * 허용 사용자는 운영자(한 명 전제)로 보고 서로의 미션도 조회·취소할 수 있다. 취소한 사람은 slack.cancel 이벤트에 남긴다.
 * ack가 유실돼 Slack이 같은 명령(같은 trigger_id)을 다시 보내면 새로 접수하지 않고 처음 접수한 미션을 알려 준다.
 */

export const DENIED = "권한 없음";
const MAX_ACK_CHARS = 2_900;
const MISSION_ID = /^[\w.-]{1,80}$/;

export interface CommandContext {
  runner: Runner;
  cfg: SlackConfig;
  /** 접수 뒤 데몬 루프를 깨운다 */
  wake: () => void;
  /** 접수 뒤 Slack 쪽(루트 게시)을 깨운다 */
  submitted: (missionId: string) => void;
  dashboard: () => string | null;
  now?: () => number;
  /** ACK·오류 문구에 들어가는 토큰·URL을 자르기 전에 가린다 */
  redact?: Redactor;
}

export function isAllowed(cfg: SlackConfig, body: Pick<SlashCommand, "user_id" | "channel_id">): boolean {
  return targetAllowed(cfg, { user: body.user_id, channel: body.channel_id });
}

/** 같은 trigger_id로 이미 접수한 미션(재전달 확인 창: 1시간) */
const REDELIVERY_WINDOW_MS = 60 * 60_000;

/** ACK는 자르기 전에 비밀과 URL을 가린다. 단, status 응답이 만든 로컬 대시보드 링크만 예외로 둔다(2차 리뷰 막음 1). */
function reply(ctx: CommandContext, text: string, allowDashboard = false): AckResponse {
  const redact = ctx.redact ?? makeRedactor();
  const base = allowDashboard ? ctx.dashboard() : null;
  const saved: string[] = [];
  let work = text;
  if (base && /^http:\/\/127\.0\.0\.1:\d+$/.test(base)) {
    const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    work = work.replace(new RegExp(`${escaped}/m/[\\w.-]{1,80}`, "g"), (m) => {
      const idx = saved.push(m) - 1;
      return `\u0000DASH${idx}\u0000`;
    });
  }
  let safe = redact(work);
  for (let i = 0; i < saved.length; i++) safe = safe.replace(`\u0000DASH${i}\u0000`, saved[i]!);
  return { response_type: "ephemeral", text: cut(safe, MAX_ACK_CHARS) };
}

const USAGE = [
  "*사용법*",
  "• `/evo run <워크플로우> key=value … [--agents a,b] [--version N]` — 미션 시작(값에 공백이 있으면 큰따옴표 \"…\", 그 안의 \\\" 는 따옴표. 둘째 줄부터는 마지막 글 입력의 본문)",
  "• `/evo status [미션ID]` — 미션 상태(ID가 없으면 진행 중인 미션)",
  "• `/evo cancel <미션ID>` — 취소",
  "• `/evo list` — 최근 10건",
  "• `/evo workflows` — 워크플로우와 입력",
  "• `/evo sms list` — 답장 대기 문자",
  "• `/evo sms reply <문자ID> --draft` 또는 `/evo sms reply <문자ID> <본문>` — 답장 승인(이 명령으로만 문자가 나갑니다)",
  "• `/evo sms dismiss <문자ID>` — 답장 안 함",
].join("\n");

export async function handleSlash(ctx: CommandContext, body: SlashCommand): Promise<AckResponse> {
  const redact = ctx.redact ?? makeRedactor();
  // 허용 목록을 가장 먼저 본다: 목록 밖이면 명령 내용과 관계없이 같은 답만 한다.
  if (!isAllowed(ctx.cfg, body)) return reply(ctx, DENIED);
  if (body.command !== "/evo") return reply(ctx, `모르는 명령입니다: ${esc(redact(body.command))}`);
  const text = decodeSlackText(body.text ?? "");
  // 문자 명령은 본문(따옴표·줄바꿈 포함)을 그대로 써야 해서 토큰으로 나누기 전에 가른다
  const sms = /^\s*sms(?:\s+([\s\S]*))?$/i.exec(text);
  if (sms) return reply(ctx, smsCommand(ctx, body, sms[1] ?? ""));
  const [first = "", ...rest] = text.split(/\r?\n/);
  let tokens: string[];
  try {
    tokens = tokenize(first);
  } catch (e) {
    return reply(ctx, `명령을 읽지 못했습니다: ${esc(redact((e as Error).message))}\n${USAGE}`);
  }
  const [sub = "help", ...args] = tokens;
  const db = ctx.runner.db;
  switch (sub.toLowerCase()) {
    case "run":
      return reply(ctx, run(ctx, body, args, rest.join("\n")));
    case "status": {
      if (args.length > 1) return reply(ctx, "사용법: `/evo status [미션ID]`");
      if (args.length === 0) {
        const open = listMissions(db, { status: ["running", "waiting_quota", "waiting_input", "queued"], limit: 10 }).missions;
        return reply(ctx, renderList(open, "진행 중·대기 중 미션"));
      }
      const id = args[0]!;
      if (!MISSION_ID.test(id)) return reply(ctx, "미션 ID 모양이 아닙니다");
      const m = getMission(db, id) as MissionView | null;
      return reply(ctx, m ? renderStatus(m, ctx.dashboard()) : `미션 없음: ${esc(id)}`, !!m);
    }
    case "cancel": {
      const id = args[0];
      if (!id || args.length !== 1) return reply(ctx, "사용법: `/evo cancel <미션ID>`");
      if (!MISSION_ID.test(id)) return reply(ctx, "미션 ID 모양이 아닙니다");
      const r = requestCancel(db, id, "slack", { user: body.user_id, channel: body.channel_id });
      if (r.ok) return reply(ctx, r.status === "canceled" ? `🚫 ${esc(id)} 취소했습니다(대기 중이었음)` : `🚫 ${esc(id)} 취소를 요청했습니다. 실행 중인 attempt를 멈춘 뒤 canceled로 닫습니다`);
      return reply(ctx, `취소하지 못했습니다: ${esc(r.message)}`);
    }
    case "list":
      if (args.length) return reply(ctx, "사용법: `/evo list`");
      return reply(ctx, renderList(listMissions(db, { limit: 10 }).missions));
    case "workflows":
      if (args.length) return reply(ctx, "사용법: `/evo workflows`");
      return reply(ctx, renderWorkflows(listWorkflowDefs(db, { latestOnly: true })));
    case "help":
      return reply(ctx, USAGE);
    default:
      return reply(ctx, `모르는 하위 명령입니다: ${esc(redact(sub))}\n${USAGE}`);
  }
}

/** Slack 재전달을 알아보는 열쇠(trigger_id, 없으면 envelope_id) */
function slackTrigger(body: SlashCommand): string | null {
  const raw = body.trigger_id || body.envelope_id;
  return typeof raw === "string" && raw.length > 0 && raw.length <= 200 ? raw : null;
}

function run(ctx: CommandContext, body: SlashCommand, args: string[], extra: string): string {
  const db = ctx.runner.db;
  const now = (ctx.now ?? Date.now)();
  const trigger = slackTrigger(body);
  if (trigger) {
    const prev = db.prepare("SELECT mission_id FROM events WHERE type='slack.command' AND at >= ? AND json_extract(data_json,'$.trigger')=? LIMIT 1")
      .get(now - REDELIVERY_WINDOW_MS, trigger) as { mission_id: string } | undefined;
    if (prev) return `이미 접수한 명령입니다: ${esc(prev.mission_id)}`;
  }
  const [workflow, ...rest] = args;
  if (!workflow) return `사용법: \`/evo run <워크플로우> key=value …\`\n워크플로우 목록은 \`/evo workflows\``;
  const inputs: Record<string, string> = Object.create(null) as Record<string, string>;
  let agents: string[] | undefined;
  let version: number | undefined;
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]!;
    const opt = /^--(agents|version)(?:=(.*))?$/.exec(t);
    if (opt) {
      const value = opt[2] ?? rest[++i];
      if (value === undefined || value === "") return `--${opt[1]}에 값이 필요합니다`;
      if (opt[1] === "agents") agents = value.split(",").map((s) => s.trim()).filter(Boolean);
      else {
        version = Number(value);
        if (!Number.isInteger(version) || version < 1) return "--version은 1 이상의 정수입니다";
      }
      continue;
    }
    const eq = t.indexOf("=");
    const kv = eq > 0 ? [t, t.slice(0, eq), t.slice(eq + 1)] : null;
    // 키 규칙은 워크플로우 정의와 같다(^[A-Za-z0-9_.-]{1,40}$, '.'·'..' 제외).
    // 오류에 토큰을 되돌려 줄 때는 자르기(80자) 전에 비밀과 URL을 먼저 가린다(2차 리뷰 막음 1).
    if (!kv || !isKey(kv[1])) return `입력은 key=value 모양이어야 합니다(키는 영문·숫자·_.- 40자 이내): ${esc(cut((ctx.redact ?? makeRedactor())(t), 80))}`;
    if (kv[1]! in inputs) return `입력 ${esc(kv[1]!)}을 두 번 주었습니다`;
    inputs[kv[1]!] = kv[2]!;
  }
  const body2 = extra.replace(/^\s*\n|\n\s*$/g, "");
  if (body2.trim()) {
    // 둘째 줄부터의 본문은 아직 값이 없는 마지막 string 입력에 넣는다(설계 9.2).
    const def = listWorkflowDefs(ctx.runner.db).filter((w) => w.id === workflow && (version === undefined ? w.latest : w.version === version))[0];
    const target = def ? [...def.inputs].reverse().find((i) => i.type === "string" && !(i.name in inputs)) : undefined;
    if (!target) return "둘째 줄의 본문을 넣을 string 입력이 없습니다(모두 key=value로 주었거나 워크플로우가 없습니다)";
    inputs[target.name] = body2;
  }
  const r = submitMission(ctx.runner, {
    workflow,
    inputs: { ...inputs },
    source: "slack",
    slack: { channel: body.channel_id, user: body.user_id, ...(trigger ? { trigger, triggerAt: now } : {}) },
    ...(agents?.length ? { agents } : {}),
    ...(version !== undefined ? { version } : {}),
  });
  if (!r.ok) {
    // 10.4 상한·입력 검증의 거부 사유를 그대로 보여 준다.
    return `${r.kind === "limit" ? "접수 거부(상한)" : "접수 거부(입력)"}\n${r.errors.map((e) => `• ${esc(e)}`).join("\n")}`;
  }
  ctx.wake();
  ctx.submitted(r.missionId);
  return `접수 ${esc(r.missionId)} · ${esc(workflow)}${r.position > 1 ? ` (대기 ${r.position}번째)` : ""}. 이 채널에 진행 스레드를 엽니다`;
}

const SMS_USAGE = "사용법: `/evo sms list` · `/evo sms reply <문자ID> --draft` · `/evo sms reply <문자ID> <본문>` · `/evo sms dismiss <문자ID>`";

/**
 * /evo sms … (mission-8 imsg-bridge). 허용 목록 검사는 handleSlash가 먼저 했고, 승인 함수도 다시 본다.
 * reply만 sms_replies에 큐잉한다(approved_by=명령 친 사용자, approved_channel=채널, 결정적 멱등키). 실제 발송은 imsg-bridge가 한다.
 */
function smsCommand(ctx: CommandContext, body: SlashCommand, args: string): string {
  const db = ctx.runner.db;
  if (!ctx.runner.cfg.sms?.enabled) return "문자 연동이 꺼져 있습니다(config.json sms.enabled)";
  const m = /^(\S+)(?:\s+(\S+))?(?:[ \t]+|\r?\n|$)([\s\S]*)$/.exec(args.trim());
  const sub = (m?.[1] ?? "list").toLowerCase();
  const rawId = m?.[2];
  const restText = m?.[3] ?? "";
  switch (sub) {
    case "list": {
      if (rawId) return "사용법: `/evo sms list`";
      const items = listSms(db, { limit: 15 });
      if (!items.length) return "답장 대기 문자: 없음";
      return [
        "*답장 대기 문자*",
        ...items.map((s) => `• \`${esc(s.id)}\` ${esc(cut(s.sender_label ? `${s.sender_label} (${s.sender})` : s.sender, 60))} · ${esc(cut((s.summary ?? "").replace(/\s+/g, " "), 120)) || "(요약 없음)"} · ${s.has_draft ? "초안 있음" : "초안 없음"}`),
        "_초안으로 답장: `/evo sms reply <문자ID> --draft`_",
      ].join("\n");
    }
    case "reply": {
      const id = rawId ? normalizeSmsId(rawId) : null;
      if (!id) return SMS_USAGE;
      const draft = /^\s*--draft\s*$/.test(restText);
      const text = restText.replace(/^\s+|\s+$/g, "");
      if (!draft && !text) return SMS_USAGE;
      if (!draft && /^--\S/.test(text) && !text.includes(" ")) return `모르는 옵션입니다: ${esc(cut(text, 40))}\n${SMS_USAGE}`;
      const r = approveSmsReply(db, ctx.cfg, { smsId: id, draft, ...(draft ? {} : { body: text }), user: body.user_id, channel: body.channel_id, now: (ctx.now ?? Date.now)(), trigger: slackTrigger(body) });
      if (!r.ok) return r.code === "denied" ? DENIED : `답장을 승인하지 못했습니다: ${esc(r.message)}`;
      // 공존: 열린 sms interactions 카드 버튼을 즉시 제거하도록 SlackBridge를 깨운다.
      ctx.submitted(id);
      const to = esc(r.label ? `${r.label} (${r.recipient})` : r.recipient);
      if (r.redelivered) return `이미 처리한 명령입니다(Slack 재전달, \`${esc(r.replyId)}\` ${esc(r.status)}). 다시 보내려면 명령을 새로 입력하세요`;
      if (!r.created) return `이미 승인한 같은 답장입니다(\`${esc(r.replyId)}\`, ${esc(r.status)}). 다시 보내지 않습니다`;
      return `📤 답장을 승인했습니다(\`${esc(r.replyId)}\` → ${to}). imsg-bridge가 보내면 결과를 알립니다\n> ${esc(cut(r.body.replace(/\s+/g, " "), 300))}`;
    }
    case "dismiss": {
      const id = rawId ? normalizeSmsId(rawId) : null;
      if (!id || restText.trim()) return "사용법: `/evo sms dismiss <문자ID>`";
      const r = dismissSms(db, { smsId: id, user: body.user_id, channel: body.channel_id, now: (ctx.now ?? Date.now)(), trigger: slackTrigger(body) });
      if (!r.ok) return esc(r.message);
      ctx.submitted(id);
      if (r.redelivered) return "이미 처리한 명령입니다(Slack 재전달)";
      return `🙈 \`${esc(id)}\` 답장 안 함으로 표시했습니다${r.canceled ? ` (보내지 않은 승인 답장 ${r.canceled}건 취소)` : ""}`;
    }
    default:
      return SMS_USAGE;
  }
}

/** Slack은 명령 본문의 &, <, >를 엔티티로 보낸다. 되돌린다(&amp;는 마지막에). */
export function decodeSlackText(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** 따옴표: 큰따옴표만(곧은 " 와 둥근 “ ” „). 작은따옴표는 글자 그대로다(don't). 따옴표 안에서 \" 는 따옴표, \\ 는 역슬래시. */
const QUOTES: Record<string, string> = { '"': '"', "\u201c": "\u201d", "\u201e": "\u201d" };

/** 공백으로 나누되 따옴표 안의 공백은 지킨다. key="a b"처럼 토큰 중간에서 열어도 된다. */
export function tokenize(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    const close = QUOTES[ch];
    if (close) {
      has = true;
      let j = i + 1;
      for (; j < line.length; j++) {
        const c = line[j]!;
        if (c === "\\" && (line[j + 1] === '"' || line[j + 1] === "\\" || line[j + 1] === close)) {
          cur += line[++j];
          continue;
        }
        if (c === close || (close === "\u201d" && c === '"')) break;
        cur += c;
      }
      if (j >= line.length) throw new Error("닫는 따옴표가 없습니다");
      i = j;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has) out.push(cur);
      cur = "";
      has = false;
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has) out.push(cur);
  return out;
}
