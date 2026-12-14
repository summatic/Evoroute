import { appendEvent, type Db } from "../db/db.js";
import { cleanOpsText, combineOpsRedactor } from "../ops/redact.js";
import { cut, esc, slackTime } from "../slack/format.js";
import type { Redactor } from "../slack/redact.js";

/**
 * 문자 알림(mission-8 imsg-bridge). 데몬은 events에 `sms.notify`만 남기고, Slack 전송은 SlackBridge가 sms.notify_channel
 * (없으면 ops.alert_channel)이 slack.allowed_channels 안일 때만 옮겨 보낸다(src/slack/bridge.ts). ops.notify와 같은 보관함·재시도 경로다.
 *
 * 알림 글은 남길 때 비밀·토큰·URL을 가리고(cleanOpsText), 보낼 때 한 번 더 가린 뒤 Slack 제어 문자(&<>)를 이스케이프한다.
 * OTP로 접힌 문자·광고·통지는 알림을 만들지 않는다(호출부가 걸러 부른다).
 */

export type SmsNoticeState = "suggest" | "remind" | "sent" | "failed";

export interface SmsNotice {
  smsId: string;
  state: SmsNoticeState;
  title: string;
  text: string;
  /** 답장 제안 카드용 interaction ID (있으면 SlackBridge가 Block Kit 버튼 카드로 게시) */
  interactionId?: string;
}

export const SMS_NOTIFY = "sms.notify";

/** 반드시 상태 변경과 같은 쓰기 트랜잭션 안에서 부른다 */
export function appendSmsNotice(db: Db, n: SmsNotice, at: number): number {
  const data: SmsNotice = {
    smsId: n.smsId,
    state: n.state,
    title: cleanOpsText(n.title, 200),
    text: cleanOpsText(n.text, 3_000),
    ...(n.interactionId ? { interactionId: n.interactionId } : {}),
  };
  return appendEvent(db, { type: SMS_NOTIFY, source: "daemon", data, at });
}

const ICON: Record<SmsNoticeState, string> = { suggest: "💬", remind: "⏰", sent: "📤", failed: "⚠️" };
const LABEL: Record<SmsNoticeState, string> = { suggest: "답장 제안", remind: "미답장 리마인드", sent: "답장 보냄", failed: "답장 실패" };

export function renderSmsNotice(n: SmsNotice, at: number, redact?: Redactor): string {
  const mask = combineOpsRedactor(redact);
  const state: SmsNoticeState = n.state in ICON ? n.state : "suggest";
  return `${ICON[state]} *[${LABEL[state]}] ${esc(cut(mask(String(n.title ?? "")), 200))}* · ${slackTime(at)}\n${esc(cut(mask(String(n.text ?? "")), 3_000))}`;
}

export interface SmsRowForNotice {
  id: string;
  sender: string;
  sender_label: string | null;
  category: string;
  urgency: string | null;
  summary: string | null;
  draft_reply: string | null;
}

const URGENCY: Record<string, string> = { high: "긴급", normal: "보통", low: "낮음" };
const CATEGORY: Record<string, string> = { personal: "개인", work: "업무", ad: "광고", notice: "통지", otp: "인증", other: "기타" };

export function who(r: Pick<SmsRowForNotice, "sender" | "sender_label">): string {
  return r.sender_label ? `${r.sender_label} (${r.sender})` : r.sender;
}

/** 답장 제안·리마인드 본문 */
export function suggestionText(r: SmsRowForNotice, extra?: string): string {
  const lines = [
    `\`${r.id}\` · ${URGENCY[r.urgency ?? "normal"] ?? "보통"} · ${CATEGORY[r.category] ?? r.category}${extra ? ` · ${extra}` : ""}`,
    `요약: ${(r.summary ?? "").replace(/\s+/g, " ").trim() || "(요약 없음)"}`,
  ];
  if (r.draft_reply) {
    lines.push(`초안: ${r.draft_reply.replace(/\s+/g, " ").trim()}`);
    lines.push(`초안으로 보내기: \`/evo sms reply ${r.id} --draft\``);
  }
  lines.push(`직접 쓰기: \`/evo sms reply ${r.id} <내용>\` · 답장 안 함: \`/evo sms dismiss ${r.id}\``);
  return lines.join("\n");
}
