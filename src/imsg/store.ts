import { createHash } from "node:crypto";
import type { SlackConfig } from "../config.js";
import { getMission } from "../daemon/service.js";
import { submitMission } from "../daemon/queue.js";
import { appendEvent, type Db, tx } from "../db/db.js";
import { closeOpenInteractionsForTargetIn, createInteractionIn } from "../interactions/store.js";
import { type InteractionOption, TARGET_SMS } from "../interactions/types.js";
import { cleanOpsText } from "../ops/redact.js";
import type { Runner } from "../runner/runner.js";
import { finalOutputOf, type MissionView, TERMINAL_MISSION } from "../slack/format.js";
import { targetAllowed } from "../slack/policy.js";
import { ContactBook, contactsPath, normalizeAddress } from "./contacts.js";
import { classifyByRules, isSensitive, looksLikeRequest, maskCodes, redactBody, sanitizeForPrompt } from "./filter.js";
import { appendSmsNotice, type SmsRowForNotice, suggestionText, who } from "./notify.js";
import { replyBodyError, serviceOf, validRecipient } from "./sender.js";

/**
 * 데몬 쪽 문자 저장·분류·승인·발송 큐(mission-8 imsg-bridge). HTTP API(api.ts)·Slack 명령(commands.ts)·sms 애드온이 부른다.
 * 데몬은 chat.db를 열지 않고 발송 수단도 없다: 브리지가 넘긴 문자를 저장하고, 허용 운영자가 승인한 답장만 큐에 넣어 브리지에 내준다.
 *
 * 불변식
 *  - is_from_me=1, 브리지가 보낸 guid(sms_replies.sent_guid)와 같은 문자는 저장하지 않는다(자기 루프).
 *  - OTP·2FA·금융 민감 문자는 저장 전에 숫자·코드를 가리고 otp_blocked=1·category='otp'·triage_status='suppressed'로 접는다.
 *    트리아지 워크플로우(LLM)·Slack 알림 어디에도 넘기지 않는다.
 *  - 트리아지 결과는 sms_messages의 summary·draft_reply(제안 표시용)에만 쓴다. sms_replies에는 쓰지 않는다.
 *  - sms_replies 행은 approveSmsReply만 만든다: 허용 목록(slack.allowed_users·allowed_channels) 안의 사용자·채널, 결정적 멱등키.
 *  - 브리지가 꺼내 갈 때(claim)도 승인자·채널을 지금의 허용 목록으로 다시 본다.
 */

export interface IngestItem {
  chat_rowid: number;
  guid: string;
  chat_guid: string | null;
  sender: string;
  is_from_me: boolean;
  received_at: number;
  text: string | null;
  otp: boolean;
}

export class SmsInputError extends Error {}

const ITEM_KEYS = new Set(["chat_rowid", "guid", "chat_guid", "sender", "is_from_me", "received_at", "text", "otp"]);
export const INGEST_MAX_ITEMS = 50;
const CTRL = /[\u0000-\u001f\u007f]/;

/** POST /api/sms/ingest 본문 {messages:[…]} 검사 */
export function parseIngestBody(body: unknown): IngestItem[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new SmsInputError("본문은 {messages:[…]} 객체입니다");
  const b = body as Record<string, unknown>;
  const extra = Object.keys(b).filter((k) => k !== "messages");
  if (extra.length) throw new SmsInputError(`모르는 필드: ${extra.join(", ")}`);
  if (!Array.isArray(b.messages) || b.messages.length > INGEST_MAX_ITEMS) throw new SmsInputError(`messages는 ${INGEST_MAX_ITEMS}개 이하 배열입니다`);
  return b.messages.map((raw, i) => {
    const w = `messages[${i}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new SmsInputError(`${w}는 객체입니다`);
    const m = raw as Record<string, unknown>;
    const bad = Object.keys(m).filter((k) => !ITEM_KEYS.has(k));
    if (bad.length) throw new SmsInputError(`${w}: 모르는 필드 ${bad.join(", ")}`);
    if (!Number.isSafeInteger(m.chat_rowid) || Number(m.chat_rowid) < 0) throw new SmsInputError(`${w}.chat_rowid는 0 이상의 정수입니다`);
    if (typeof m.guid !== "string" || !m.guid || m.guid.length > 200 || CTRL.test(m.guid)) throw new SmsInputError(`${w}.guid는 200자 이하 문자열입니다`);
    if (m.chat_guid !== null && m.chat_guid !== undefined && (typeof m.chat_guid !== "string" || m.chat_guid.length > 300 || CTRL.test(m.chat_guid))) {
      throw new SmsInputError(`${w}.chat_guid는 300자 이하 문자열 또는 null입니다`);
    }
    if (typeof m.sender !== "string" || !m.sender.trim() || m.sender.length > 200 || CTRL.test(m.sender)) throw new SmsInputError(`${w}.sender는 200자 이하 한 줄 문자열입니다`);
    const fromMe = m.is_from_me === true || m.is_from_me === 1;
    if (!fromMe && m.is_from_me !== false && m.is_from_me !== 0 && m.is_from_me !== undefined) throw new SmsInputError(`${w}.is_from_me는 true/false입니다`);
    if (!Number.isSafeInteger(m.received_at) || Number(m.received_at) < 0) throw new SmsInputError(`${w}.received_at은 unix ms 정수입니다`);
    if (m.text !== null && m.text !== undefined && (typeof m.text !== "string" || m.text.length > 8_000)) throw new SmsInputError(`${w}.text는 8000자 이하 문자열 또는 null입니다`);
    if (m.otp !== undefined && typeof m.otp !== "boolean") throw new SmsInputError(`${w}.otp는 true/false입니다`);
    return {
      chat_rowid: Number(m.chat_rowid),
      guid: m.guid,
      chat_guid: (m.chat_guid as string | null | undefined) ?? null,
      sender: m.sender.trim(),
      is_from_me: fromMe,
      received_at: Number(m.received_at),
      text: (m.text as string | null | undefined) ?? null,
      otp: m.otp === true,
    };
  });
}

const books = new Map<string, ContactBook>();

/** 설정의 연락처 파일 책(경로마다 하나, 바뀌면 다시 읽는다) */
export function contactBookFor(cfg: Runner["cfg"], log: (line: string) => void = () => {}): ContactBook {
  const file = contactsPath(cfg);
  let b = books.get(file);
  if (!b) {
    b = new ContactBook(file, log);
    books.set(file, b);
  }
  return b;
}

/** 일련 ID(sms_000001). 쓰기 트랜잭션 안에서 부른다 */
function nextId(db: Db, table: "sms_messages" | "sms_replies", prefix: string): string {
  const row = db.prepare(`SELECT id FROM ${table} WHERE id GLOB ? ORDER BY id DESC LIMIT 1`).get(`${prefix}_[0-9][0-9][0-9][0-9][0-9][0-9]*`) as { id: string } | undefined;
  const n = row ? Number(row.id.slice(prefix.length + 1)) + 1 : 1;
  return `${prefix}_${String(n).padStart(6, "0")}`;
}

/** Slack에서 친 ID: sms_000012 또는 12 */
export function normalizeSmsId(raw: string): string | null {
  const s = raw.trim();
  if (/^sms_\d{1,12}$/.test(s)) return s;
  if (/^\d{1,12}$/.test(s)) return `sms_${s.padStart(6, "0")}`;
  return null;
}

export interface IngestOutcome {
  guid: string;
  id: string | null;
  status: "new" | "duplicate" | "skipped";
  reason?: string;
}

export interface IngestOptions {
  now?: number;
  log?: (line: string) => void;
  /** 트리아지 미션을 넣은 뒤 데몬 루프를 깨운다 */
  wake?: () => void;
}

interface SmsRow extends SmsRowForNotice {
  chat_guid: string | null;
  is_from_me: number;
  received_at: number;
  body_redacted: string;
  otp_blocked: number;
  triage_status: string;
  need_reply: number;
  triage_mission_id: string | null;
  created_at: number;
}

/** 브리지가 넘긴 문자들을 저장하고 분류한다. 같은 ROWID·guid는 duplicate로 무시한다(브리지 재전송 안전). */
export function ingestSms(runner: Runner, items: IngestItem[], o: IngestOptions = {}): IngestOutcome[] {
  const db = runner.db;
  const now = o.now ?? Date.now();
  const log = o.log ?? (() => {});
  const book = contactBookFor(runner.cfg, log);
  const out: IngestOutcome[] = [];
  for (const it of items) {
    if (it.is_from_me) {
      out.push({ guid: it.guid, id: null, status: "skipped", reason: "from_me" });
      continue;
    }
    const label = book.label(it.sender);
    // 데몬도 규칙 필터를 한 번 더 돈다(브리지가 가렸다고 표시했으면 그대로 OTP로 접는다)
    const text = it.text ?? "";
    const rule = it.otp ? { category: "otp" as const, body: redactBody(maskCodes(text)), reason: "otp_bridge" } : classifyByRules(text, { known: !!label });
    const r = tx(db, () => {
      // 브리지가 보낸 답장(guid)·이미 받은 문자는 다시 저장하지 않는다
      if (db.prepare("SELECT 1 FROM sms_replies WHERE sent_guid = ?").get(it.guid)) return { status: "skipped" as const, id: null, reason: "self_sent" };
      const dup = db.prepare("SELECT id FROM sms_messages WHERE guid = ? OR chat_rowid = ?").get(it.guid, it.chat_rowid) as { id: string } | undefined;
      if (dup) return { status: "duplicate" as const, id: dup.id };
      const id = nextId(db, "sms_messages", "sms");
      const receivedAt = it.received_at > 0 ? it.received_at : now;
      let category: string = rule.category ?? "other";
      let status = rule.category ? "suppressed" : "pending";
      let body = rule.body;
      if (it.text === null || !text.trim()) {
        body = "[텍스트 없음: 첨부 등]";
        status = "suppressed";
      } else if (!rule.category && isEcho(db, it.sender, text, now)) {
        // 자기 번호로 보낸 답장이 수신 사본으로 돌아온 경우
        status = "suppressed";
        category = "other";
      }
      db.prepare(`INSERT INTO sms_messages (id, chat_rowid, guid, chat_guid, sender, sender_label, is_from_me, received_at, body_redacted, otp_blocked,
          category, triage_status, need_reply, urgency, created_at, updated_at)
        VALUES (?,?,?,?,?,?,0,?,?,?,?,?,0,'normal',?,?)`)
        .run(id, it.chat_rowid, it.guid, it.chat_guid, it.sender, label, receivedAt, body, rule.category === "otp" ? 1 : 0, category, status, now, now);
      // 감사 기록에는 본문을 남기지 않는다
      appendEvent(db, { type: "sms.received", source: "daemon", data: { id, category, status, reason: rule.reason }, at: now });
      return { status: "new" as const, id, pending: status === "pending" };
    });
    out.push({ guid: it.guid, id: r.id, status: r.status, ...("reason" in r && r.reason ? { reason: r.reason } : {}) });
    if (r.status === "new" && "pending" in r && r.pending) startTriage(runner, r.id!, { now, log, ...(o.wake ? { wake: o.wake } : {}) });
  }
  return out;
}

function isEcho(db: Db, sender: string, text: string, now: number): boolean {
  const key = normalizeAddress(sender);
  if (!key) return false;
  const rows = db.prepare("SELECT recipient, body FROM sms_replies WHERE status IN ('sending','sent') AND updated_at >= ?").all(now - 10 * 60_000) as { recipient: string; body: string }[];
  return rows.some((r) => normalizeAddress(r.recipient) === key && r.body.trim() === text.trim());
}

/** 최근 같은 발신자 문자 몇 건(OTP 제외)을 트리아지 문맥으로 */
function recentContext(db: Db, row: SmsRow): string {
  const rows = db.prepare(`SELECT received_at, body_redacted FROM sms_messages WHERE sender = ? AND id <> ? AND otp_blocked = 0 AND received_at <= ?
    ORDER BY received_at DESC LIMIT 3`).all(row.sender, row.id, row.received_at) as { received_at: number; body_redacted: string }[];
  return rows.reverse().map((r) => `[${new Date(r.received_at).toISOString().slice(0, 16)}] ${sanitizeForPrompt(r.body_redacted, 300)}`).join("\n");
}

function loadSms(db: Db, id: string): SmsRow | undefined {
  return db.prepare("SELECT * FROM sms_messages WHERE id = ?").get(id) as SmsRow | undefined;
}

/**
 * 트리아지 시작: sms.triage_workflow가 설정돼 있고 등록돼 있으면 비동기 미션으로 넣고(triage_mission_id), 아니면 규칙 폴백으로 바로 분류한다.
 * 워크플로우 입력은 가린 본문을 다시 sanitizeForPrompt로 정리한 것이다(구분자 무력화 문자열 제거).
 */
export function startTriage(runner: Runner, smsId: string, o: { now: number; log: (line: string) => void; wake?: () => void }): void {
  const db = runner.db;
  const row = loadSms(db, smsId);
  if (!row || row.triage_status !== "pending" || row.otp_blocked) return;
  const wf = runner.cfg.sms.triageWorkflow;
  if (wf) {
    const r = submitMission(runner, {
      workflow: wf,
      inputs: {
        sender_label: sanitizeForPrompt(row.sender_label ?? "알 수 없는 발신자", 80),
        message_text: sanitizeForPrompt(row.body_redacted),
        recent_context: recentContext(db, row),
      },
      source: "cli",
      title: `sms-triage ${smsId}`,
    });
    if (r.ok) {
      db.prepare("UPDATE sms_messages SET triage_mission_id = ?, updated_at = ? WHERE id = ? AND triage_status = 'pending'").run(r.missionId, o.now, smsId);
      o.wake?.();
      return;
    }
    o.log(`sms: ${smsId} 트리아지 워크플로우(${wf})를 넣지 못해 규칙으로 분류합니다: ${r.errors.join("; ").slice(0, 300)}`);
  }
  ruleTriage(db, smsId, o.now, wf ? "워크플로우 접수 실패, 규칙 분류" : "규칙 분류");
}

/** 문자 답장 제안 카드 기본 만료 시간(7일). 무기한 open 잔존을 막는다. */
export const SMS_INTERACTION_TTL_MS = 7 * 24 * 60 * 60_000;

/** 답장 제안용 interactions 선택지 카드 옵션 생성 */
function smsInteractionOptions(draftReply: string | null): InteractionOption[] {
  const options: InteractionOption[] = [];
  if (draftReply && draftReply.trim()) {
    options.push({ id: "send_draft", label: "초안 발송", style: "primary" });
  }
  options.push({
    id: "edit",
    label: "수정",
    ...(draftReply && draftReply.trim() ? {} : { style: "primary" as const }),
    modal: {
      title: draftReply && draftReply.trim() ? "답장 수정" : "답장 작성",
      inputLabel: "보낼 답장 내용",
      placeholder: "답장 내용을 입력하세요",
      ...(draftReply && draftReply.trim() ? { initialValue: draftReply.trim() } : {}),
      submitLabel: "발송 승인",
      multiline: true,
      maxLength: 1_000,
    },
  });
  options.push({ id: "dismiss", label: "무시", style: "danger" });
  return options;
}

/** 규칙 기반 폴백 트리아지: 연락처에 있거나 요청·질문 말투면 답장 필요로 본다. 초안은 만들지 않는다 */
export function ruleTriage(db: Db, smsId: string, now: number, note: string): void {
  tx(db, () => {
    const row = loadSms(db, smsId);
    if (!row || row.triage_status !== "pending" || row.otp_blocked) return;
    const need = !!row.sender_label || looksLikeRequest(row.body_redacted);
    const summary = cutText(row.body_redacted.replace(/\s+/g, " ").trim(), 120);
    const category = row.sender_label ? "personal" : "other";
    const ch = db.prepare(`UPDATE sms_messages SET triage_status='triaged', need_reply=?, category=?, urgency='normal', summary=?, draft_reply=NULL,
        notified_at=CASE WHEN ? THEN ? ELSE notified_at END, updated_at=? WHERE id=? AND triage_status='pending'`)
      .run(need ? 1 : 0, category, summary, need ? 1 : 0, now, now, smsId);
    if (Number(ch.changes) === 1 && need) {
      const title = cleanOpsText(`답장이 필요해 보이는 문자 · ${who(row)}`, 200);
      const text = cleanOpsText(suggestionText({ ...row, category, summary, draft_reply: null, urgency: "normal" }, note), 3_000);
      const ix = createInteractionIn(db, {
        kind: "choice",
        targetKind: TARGET_SMS,
        targetId: smsId,
        payload: {
          title,
          text,
          options: smsInteractionOptions(null),
          meta: { smsId, sender: row.sender, senderLabel: row.sender_label, hasDraft: false },
        },
        expiresAt: now + SMS_INTERACTION_TTL_MS,
        dedupeOpen: true,
        source: "daemon",
        managedByNotice: true,
      }, now);
      appendSmsNotice(db, { smsId, state: "suggest", title, text, ...(ix.created ? { interactionId: ix.id } : {}) }, now);
    }
  });
}

function cutText(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length <= max ? s : `${chars.slice(0, max).join("")}…`;
}

export interface TriageOutput {
  need_reply: boolean;
  category: "personal" | "work" | "ad" | "notice" | "other";
  urgency: "high" | "normal" | "low";
  summary: string;
  draft_reply: string;
}

/** 워크플로우 출력에서 JSON 하나를 꺼내 스키마를 엄격히 본다. 아니면 null */
export function parseTriageOutput(text: string): TriageOutput | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let o: unknown;
  try {
    o = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const v = o as Record<string, unknown>;
  const keys = Object.keys(v).sort().join(",");
  if (keys !== "category,draft_reply,need_reply,summary,urgency") return null;
  if (typeof v.need_reply !== "boolean" || typeof v.summary !== "string" || typeof v.draft_reply !== "string") return null;
  if (!["personal", "work", "ad", "notice", "other"].includes(String(v.category))) return null;
  if (!["high", "normal", "low"].includes(String(v.urgency))) return null;
  return v as unknown as TriageOutput;
}

/** LLM이 만든 글을 표시용으로 정리: 비밀·URL·코드 가림, 길이 제한 */
function cleanSuggestion(s: string, max: number): string {
  let t = redactBody(s, max);
  if (isSensitive(t)) t = maskCodes(t);
  return t.trim();
}

/**
 * 끝난 트리아지 미션을 문자에 반영한다(sms 애드온이 주기적으로 부른다). 성공이면 출력 JSON을 summary·draft_reply에 쓰고,
 * 실패·취소·출력 이상이면 규칙 폴백. need_reply면 답장 제안 알림. 미션 없이 오래 pending인 행(접수 직후 데몬 중단)도 규칙으로 닫는다.
 */
export function syncSmsTriage(runner: Runner, o: { now?: number; log?: (line: string) => void } = {}): string[] {
  const db = runner.db;
  const now = o.now ?? Date.now();
  const done: string[] = [];
  const rows = db.prepare(`SELECT s.id, s.triage_mission_id, s.created_at, m.status AS mission_status FROM sms_messages s
    LEFT JOIN missions m ON m.id = s.triage_mission_id WHERE s.triage_status = 'pending' ORDER BY s.received_at LIMIT 50`).all() as {
    id: string; triage_mission_id: string | null; created_at: number; mission_status: string | null;
  }[];
  for (const r of rows) {
    if (!r.triage_mission_id) {
      if (r.created_at < now - 60_000) {
        ruleTriage(db, r.id, now, "트리아지 미션 없음, 규칙 분류");
        done.push(r.id);
      }
      continue;
    }
    if (!r.mission_status || !TERMINAL_MISSION.includes(r.mission_status)) continue;
    let out: TriageOutput | null = null;
    if (r.mission_status === "succeeded") {
      const view = getMission(db, r.triage_mission_id) as MissionView | null;
      const final = view ? finalOutputOf(db, view) : null;
      out = final ? parseTriageOutput(final.text) : null;
    }
    if (!out) {
      ruleTriage(db, r.id, now, r.mission_status === "succeeded" ? "트리아지 출력 형식 오류, 규칙 분류" : `트리아지 ${r.mission_status}, 규칙 분류`);
      done.push(r.id);
      continue;
    }
    applyTriage(db, r.id, out, now);
    done.push(r.id);
  }
  return done;
}

function applyTriage(db: Db, smsId: string, out: TriageOutput, now: number): void {
  tx(db, () => {
    const row = loadSms(db, smsId);
    if (!row || row.triage_status !== "pending" || row.otp_blocked) return;
    const summary = cleanSuggestion(out.summary, 500) || cutText(row.body_redacted.replace(/\s+/g, " "), 120);
    let draft = out.need_reply ? cleanSuggestion(out.draft_reply, 1_000) : "";
    if (draft && replyBodyError(draft)) draft = "";
    const ch = db.prepare(`UPDATE sms_messages SET triage_status='triaged', need_reply=?, category=?, urgency=?, summary=?, draft_reply=?,
        notified_at=CASE WHEN ? THEN ? ELSE notified_at END, updated_at=? WHERE id=? AND triage_status='pending'`)
      .run(out.need_reply ? 1 : 0, out.category, out.urgency, summary, draft || null, out.need_reply ? 1 : 0, now, now, smsId);
    if (Number(ch.changes) === 1 && out.need_reply) {
      const title = cleanOpsText(`답장 제안 · ${who(row)}`, 200);
      const text = cleanOpsText(suggestionText({ ...row, category: out.category, urgency: out.urgency, summary, draft_reply: draft || null }), 3_000);
      const ix = createInteractionIn(db, {
        kind: "choice",
        targetKind: TARGET_SMS,
        targetId: smsId,
        payload: {
          title,
          text,
          options: smsInteractionOptions(draft || null),
          meta: { smsId, sender: row.sender, senderLabel: row.sender_label, hasDraft: !!draft },
        },
        expiresAt: now + SMS_INTERACTION_TTL_MS,
        dedupeOpen: true,
        source: "daemon",
        managedByNotice: true,
      }, now);
      appendSmsNotice(db, { smsId, state: "suggest", title, text, ...(ix.created ? { interactionId: ix.id } : {}) }, now);
    }
  });
}

export interface SmsListItem {
  id: string;
  sender: string;
  sender_label: string | null;
  received_at: number;
  category: string;
  triage_status: string;
  need_reply: number;
  urgency: string | null;
  summary: string | null;
  has_draft: boolean;
  otp_blocked: number;
}

/** 답장 대기(need_reply=1, pending|triaged) 최근순. all이면 모든 문자(본문은 내보내지 않는다) */
export function listSms(db: Db, o: { all?: boolean; limit?: number } = {}): SmsListItem[] {
  const limit = Math.max(1, Math.min(200, Math.trunc(o.limit ?? 15)));
  const where = o.all ? "" : "WHERE need_reply = 1 AND triage_status IN ('pending','triaged')";
  const rows = db.prepare(`SELECT id, sender, sender_label, received_at, category, triage_status, need_reply, urgency, summary,
      draft_reply IS NOT NULL AND draft_reply <> '' AS has_draft, otp_blocked FROM sms_messages ${where} ORDER BY received_at DESC, id DESC LIMIT ?`)
    .all(limit) as (Omit<SmsListItem, "has_draft"> & { has_draft: number })[];
  return rows.map((r) => ({ ...r, has_draft: !!r.has_draft }));
}

export type ApproveResult =
  | { ok: true; replyId: string; created: boolean; status: string; recipient: string; label: string | null; body: string; redelivered?: boolean }
  | { ok: false; code: "denied" | "not_found" | "otp_blocked" | "no_draft" | "bad_body" | "bad_recipient"; message: string };

/** 결정적 멱등키: 같은 문자에 같은 본문은 몇 번 승인(재전달·같은 명령 반복)해도 한 행이다 */
export function replyKey(smsId: string, body: string): string {
  return `sms:${createHash("sha256").update(`${smsId}\n${body.normalize("NFC")}`).digest("hex").slice(0, 48)}`;
}

/** Slack 재전달 확인 창(같은 trigger_id/envelope_id의 명령은 한 번만 처리한다) */
export const SMS_REDELIVERY_WINDOW_MS = 60 * 60_000;
const SMS_COMMAND_EVENTS = "('sms.reply_approved','sms.reply_noop','sms.dismissed')";

/** 같은 trigger로 이미 처리한 문자 명령의 기록(재전달이면 그 결과를 되풀이하지 않는다) */
function handledTrigger(db: Db, trigger: string | null | undefined, now: number): Record<string, unknown> | null {
  if (!trigger) return null;
  const row = db.prepare(`SELECT data_json FROM events WHERE type IN ${SMS_COMMAND_EVENTS} AND at >= ? AND json_extract(data_json,'$.trigger') = ? ORDER BY seq LIMIT 1`)
    .get(now - SMS_REDELIVERY_WINDOW_MS, trigger) as { data_json: string } | undefined;
  return row ? (JSON.parse(row.data_json) as Record<string, unknown>) : null;
}

/** 로컬 인증 운영자(대시보드 세션+CSRF 또는 데몬 토큰 API)의 승인 표식인지 확인한다. */
export function isLocalOperatorApproval(user: string, channel: string): boolean {
  return (user === "web" || user === "api") && channel === "local";
}

export interface ApproveSmsRequest {
  smsId: string;
  draft: boolean;
  body?: string;
  user: string;
  channel: string;
  now?: number;
  trigger?: string | null;
  /** 기본 true: /evo sms reply 경로로 먼저 처리될 때 같은 tx() 안에서 열린 sms interactions도 함께 닫는다. */
  closeOpenInteractions?: boolean;
  /** true이면 인증된 로컬 API/대시보드 운영자(user='web'|'api', channel='local') 승인으로 인정한다. */
  trustedLocal?: boolean;
}

/** approveSmsReply의 본체. 반드시 활성 쓰기 트랜잭션 안에서 호출한다. */
export function approveSmsReplyIn(
  db: Db,
  slack: SlackConfig | undefined,
  req: ApproveSmsRequest,
): ApproveResult {
  const localOk = req.trustedLocal === true && isLocalOperatorApproval(req.user, req.channel);
  if (!localOk && !targetAllowed(slack, { user: req.user, channel: req.channel })) return { ok: false, code: "denied", message: "권한 없음" };
  const eventSource = localOk ? "web" : "slack";
  const now = req.now ?? Date.now();
  const trigger = req.trigger ?? null;
  const seen = handledTrigger(db, trigger, now);
  if (seen) {
    const prevId = typeof seen.replyId === "string" ? seen.replyId : null;
    const r = prevId ? (db.prepare("SELECT r.id, r.status, r.recipient, r.body, m.sender_label FROM sms_replies r JOIN sms_messages m ON m.id = r.sms_id WHERE r.id = ?").get(prevId) as
      | { id: string; status: string; recipient: string; body: string; sender_label: string | null } | undefined) : undefined;
    if (r) return { ok: true, replyId: r.id, created: false, status: r.status, recipient: r.recipient, label: r.sender_label, body: r.body, redelivered: true };
    return { ok: false, code: "not_found", message: "이미 처리한 명령입니다(Slack 재전달)" };
  }
  const row = loadSms(db, req.smsId);
  if (!row) return { ok: false, code: "not_found", message: `문자 없음: ${req.smsId}` };
  if (row.otp_blocked || row.category === "otp" || row.is_from_me) return { ok: false, code: "otp_blocked", message: "인증번호·금융 민감 문자로 접힌 문자에는 답장을 보내지 않습니다" };
  if (!validRecipient(row.sender)) return { ok: false, code: "bad_recipient", message: "발신자가 전화번호·이메일 모양이 아니라 답장할 수 없습니다" };
  const body = req.draft ? (row.draft_reply ?? "") : (req.body ?? "");
  if (req.draft && !body.trim()) return { ok: false, code: "no_draft", message: "이 문자에는 답장 초안이 없습니다. `/evo sms reply <id> <내용>`으로 직접 쓰세요" };
  const err = replyBodyError(body);
  if (err) return { ok: false, code: "bad_body", message: err };
  const closeCards = (replyId: string) => {
    if (req.closeOpenInteractions === false) return;
    closeOpenInteractionsForTargetIn(db, TARGET_SMS, row.id, {
      status: "answered",
      answer: {
        action: req.draft ? "send_draft" : "edit",
        ...(req.draft ? {} : { value: body }),
        note: `/evo sms reply로 승인됨 (${replyId})`,
      },
      decidedBy: req.user,
      source: eventSource,
      now,
    });
  };
  const key = replyKey(row.id, body);
  const prev = db.prepare("SELECT id, status FROM sms_replies WHERE idempotency_key = ?").get(key) as { id: string; status: string } | undefined;
  if (prev) {
    if (prev.status !== "failed") {
      appendEvent(db, { type: "sms.reply_noop", source: eventSource, data: { smsId: row.id, replyId: prev.id, user: req.user, channel: req.channel, status: prev.status, ...(trigger ? { trigger } : {}) }, at: now });
      closeCards(prev.id);
      return { ok: true, replyId: prev.id, created: false, status: prev.status, recipient: row.sender, label: row.sender_label, body };
    }
    db.prepare("UPDATE sms_replies SET status='queued', approved_by=?, approved_channel=?, error=NULL, updated_at=max(?, updated_at + 1) WHERE id=? AND status='failed'")
      .run(req.user, req.channel, now, prev.id);
    appendEvent(db, { type: "sms.reply_approved", source: eventSource, data: { smsId: row.id, replyId: prev.id, user: req.user, channel: req.channel, requeued: true, ...(trigger ? { trigger } : {}) }, at: now });
    closeCards(prev.id);
    return { ok: true, replyId: prev.id, created: true, status: "queued", recipient: row.sender, label: row.sender_label, body };
  }
  const id = nextId(db, "sms_replies", "smr");
  db.prepare(`INSERT INTO sms_replies (id, sms_id, idempotency_key, recipient, body, approved_by, approved_channel, status, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,'queued',?,?)`).run(id, row.id, key, row.sender, body, req.user, req.channel, now, now);
  // 감사 기록: 누가 어느 채널에서 승인했는지(본문은 sms_replies에만)
  appendEvent(db, { type: "sms.reply_approved", source: eventSource, data: { smsId: row.id, replyId: id, user: req.user, channel: req.channel, draft: req.draft, ...(trigger ? { trigger } : {}) }, at: now });
  closeCards(id);
  return { ok: true, replyId: id, created: true, status: "queued", recipient: row.sender, label: row.sender_label, body };
}

/**
 * 운영자 답장 승인(/evo sms reply). 허용 목록 안의 사용자·채널만. 승인된 행은 status='queued', approved_by·approved_channel을 남긴다.
 * 같은 멱등키 행이 이미 있으면 새로 만들지 않는다(failed였으면 운영자의 새 명령으로 보고 다시 queued).
 * trigger(Slack trigger_id/envelope_id)를 처리 기록에 남겨, Slack이 같은 명령을 다시 보내면(재전달) 아무것도 바꾸지 않는다:
 * 실패·취소된 답장이 새 운영자 지시 없이 재전달만으로 다시 큐에 들어가지 않는다.
 */
export function approveSmsReply(
  db: Db,
  slack: SlackConfig | undefined,
  req: ApproveSmsRequest,
): ApproveResult {
  const localOk = req.trustedLocal === true && isLocalOperatorApproval(req.user, req.channel);
  if (!localOk && !targetAllowed(slack, { user: req.user, channel: req.channel })) return { ok: false, code: "denied", message: "권한 없음" };
  return tx(db, () => approveSmsReplyIn(db, slack, req));
}

export interface DismissSmsRequest {
  smsId: string;
  user: string;
  channel: string;
  now?: number;
  trigger?: string | null;
  /** 기본 true: /evo sms dismiss 경로로 먼저 처리될 때 같은 tx() 안에서 열린 sms interactions도 함께 닫는다. */
  closeOpenInteractions?: boolean;
  /** 감사 이벤트 출처(기본 slack) */
  source?: "slack" | "web" | "cli";
}

/** dismissSms의 본체. 반드시 활성 쓰기 트랜잭션 안에서 호출한다. */
export function dismissSmsIn(db: Db, req: DismissSmsRequest): { ok: boolean; message: string; canceled: number; redelivered?: boolean } {
  const now = req.now ?? Date.now();
  const trigger = req.trigger ?? null;
  const eventSource = req.source ?? "slack";
  if (handledTrigger(db, trigger, now)) return { ok: true, message: "ok", canceled: 0, redelivered: true };
  const row = loadSms(db, req.smsId);
  if (!row) return { ok: false, message: `문자 없음: ${req.smsId}`, canceled: 0 };
  db.prepare("UPDATE sms_messages SET triage_status='dismissed', need_reply=0, updated_at=? WHERE id=?").run(now, row.id);
  const c = db.prepare("UPDATE sms_replies SET status='failed', error='dismissed', updated_at=max(?, updated_at + 1) WHERE sms_id=? AND status='queued'").run(now, row.id);
  appendEvent(db, { type: "sms.dismissed", source: eventSource, data: { smsId: row.id, user: req.user, channel: req.channel, canceled: Number(c.changes), ...(trigger ? { trigger } : {}) }, at: now });
  if (req.closeOpenInteractions !== false) {
    closeOpenInteractionsForTargetIn(db, TARGET_SMS, row.id, {
      status: "answered",
      answer: { action: "dismiss", note: "/evo sms dismiss로 무시됨" },
      decidedBy: req.user,
      source: eventSource,
      now,
    });
  }
  return { ok: true, message: "ok", canceled: Number(c.changes) };
}

/** 답장 불필요 처리(/evo sms dismiss). 아직 보내지 않은 승인 답장(queued)도 함께 취소한다 */
export function dismissSms(db: Db, req: DismissSmsRequest): { ok: boolean; message: string; canceled: number; redelivered?: boolean } {
  return tx(db, () => dismissSmsIn(db, req));
}

export interface OutboxItem {
  id: string;
  sms_id: string;
  idempotency_key: string;
  recipient: string;
  body: string;
  service: "iMessage" | "SMS";
  reclaimed: boolean;
  /**
   * 이 claim의 세대 표(fencing token). sms_replies.updated_at을 그대로 쓴다: claim·발송 시작·재승인 때마다 이전 값보다 크게 바뀌므로
   * 오래된 claim(만료돼 다른 브리지가 다시 가져간 것, 재승인 전의 시도)으로는 발송 시작도 결과 보고도 할 수 없다.
   */
  claim: number;
}

/** 결과 보고 없이 이만큼 지난 sending 행은 다시 내준다(브리지가 멱등키로 재발송을 막는다) */
export const OUTBOX_LEASE_MS = 5 * 60_000;

/** 발송 시작(start)을 확인받은 sending 행의 표식(sms_replies.error). 이 행은 임대가 만료돼도 다시 내주지 않는다 */
const SENDING_STARTED = "sending_started";
/** 발송을 시작했는데 결과가 오지 않은 채 임대가 끝난 행의 실패 사유(같은 세대의 늦은 sent 보고는 받아 준다) */
const UNCERTAIN_AFTER_START = "uncertain_after_start: 발송을 시작했지만 결과 보고 없이 임대가 끝났습니다. 다시 보내지 않았습니다. 메시지 앱에서 확인한 뒤 필요하면 다시 승인하세요";

/** 새 세대 표: 지금 시각과 이전 표+1 중 큰 값(같은 ms에 두 번 바뀌어도 겹치지 않게) */
function nextClaim(now: number, prev: number): number {
  return Math.max(now, prev + 1);
}

/**
 * 발송을 시작한(start) 뒤 결과 없이 임대가 끝난 행을 failed(uncertain_after_start)로 닫는다. 다시 내주지 않는다: 시작한 브리지가 멈췄다
 * 깨어나 보낼 수도 있어서, 다른 브리지에 넘기면 두 번 나갈 수 있다. 세대 표(updated_at)는 그대로 두어 원래 시도의 늦은 보고를 받는다.
 */
export function expireStartedSms(db: Db, o: { now?: number; leaseMs?: number } = {}): string[] {
  const now = o.now ?? Date.now();
  return tx(db, () => expireStartedIn(db, now, o.leaseMs ?? OUTBOX_LEASE_MS));
}

/** expireStartedSms의 본체(트랜잭션 안에서 부른다). 세대 표(updated_at)는 바꾸지 않는다 */
function expireStartedIn(db: Db, now: number, lease: number): string[] {
  const rows = db.prepare(`SELECT r.id, r.sms_id, m.sender, m.sender_label FROM sms_replies r JOIN sms_messages m ON m.id = r.sms_id
    WHERE r.status = 'sending' AND r.error = ? AND r.updated_at < ?`).all(SENDING_STARTED, now - lease) as { id: string; sms_id: string; sender: string; sender_label: string | null }[];
  for (const r of rows) {
    db.prepare("UPDATE sms_replies SET status='failed', error=? WHERE id=? AND status='sending'").run(UNCERTAIN_AFTER_START, r.id);
    appendSmsNotice(db, { smsId: r.sms_id, state: "failed", title: `답장 발송 결과를 모릅니다 · ${who(r)}`, text: `\`${r.sms_id}\` · 답장 \`${r.id}\` · 발송을 시작했지만 결과 보고가 없어 다시 보내지 않았습니다. 메시지 앱에서 확인한 뒤 필요하면 다시 승인하세요` }, now);
  }
  return rows.map((r) => r.id);
}

/**
 * 브리지가 보낼 답장을 원자적으로 꺼낸다(queued → sending). 지금의 허용 목록으로 승인자·채널을 다시 보고, 밖이면 failed(approval_revoked).
 * 문자 쪽 조건(OTP 아님, 수신자 = 원래 발신자)도 다시 본다. 임대가 끝난 sending 행은 발송 시작 전(start 안 함)일 때만 다시 내준다.
 */
export function claimSmsOutbox(db: Db, slack: SlackConfig | undefined, o: { now?: number; limit?: number; leaseMs?: number } = {}): OutboxItem[] {
  const now = o.now ?? Date.now();
  const lease = o.leaseMs ?? OUTBOX_LEASE_MS;
  const limit = Math.max(1, Math.min(20, Math.trunc(o.limit ?? 10)));
  return tx(db, () => {
    // 같은 트랜잭션에서 먼저 정산한다: 결과 불명 행이 LIMIT를 차지해 뒤의 정상 queued 건을 막지 않게
    expireStartedIn(db, now, lease);
    const rows = db.prepare(`SELECT r.id, r.sms_id, r.idempotency_key, r.recipient, r.body, r.approved_by, r.approved_channel, r.status, r.updated_at,
        m.chat_guid, m.sender, m.otp_blocked, m.is_from_me, m.category FROM sms_replies r JOIN sms_messages m ON m.id = r.sms_id
      WHERE r.status = 'queued' OR (r.status = 'sending' AND r.updated_at < ? AND (r.error IS NULL OR r.error <> ?)) ORDER BY r.created_at, r.id LIMIT ?`).all(now - lease, SENDING_STARTED, limit) as {
      id: string; sms_id: string; idempotency_key: string; recipient: string; body: string; approved_by: string; approved_channel: string; status: string;
      updated_at: number; chat_guid: string | null; sender: string; otp_blocked: number; is_from_me: number; category: string;
    }[];
    const out: OutboxItem[] = [];
    for (const r of rows) {
      let why: string | null = null;
      if (!isLocalOperatorApproval(r.approved_by, r.approved_channel) && !targetAllowed(slack, { user: r.approved_by, channel: r.approved_channel })) why = "approval_revoked";
      else if (r.otp_blocked || r.category === "otp" || r.is_from_me) why = "otp_blocked";
      else if (r.recipient !== r.sender || !validRecipient(r.recipient)) why = "bad_recipient";
      else if (replyBodyError(r.body)) why = "bad_body";
      if (why) {
        db.prepare("UPDATE sms_replies SET status='failed', error=?, updated_at=? WHERE id=?").run(why, nextClaim(now, r.updated_at), r.id);
        continue;
      }
      const claim = nextClaim(now, r.updated_at);
      db.prepare("UPDATE sms_replies SET status='sending', error=NULL, updated_at=? WHERE id=?").run(claim, r.id);
      out.push({ id: r.id, sms_id: r.sms_id, idempotency_key: r.idempotency_key, recipient: r.recipient, body: r.body, service: serviceOf(r.chat_guid), reclaimed: r.status === "sending", claim });
    }
    if (out.length) appendEvent(db, { type: "sms.outbox_claimed", source: "daemon", data: { ids: out.map((x) => x.id) }, at: now });
    return out;
  });
}

export type StartResult = { ok: true; claim: number } | { ok: false; code: "not_found" | "conflict" | "bad_request" | "revoked"; message: string };

/**
 * 발송 직전 확인(브리지 → POST /api/sms/outbox/:id/start). 이 claim이 아직 지금 세대인지(만료돼 다른 브리지가 다시 가져가지 않았는지),
 * 승인자·채널이 아직 허용 목록 안인지 보고, 맞으면 발송 시작 표식을 남기고 새 세대 표를 돌려준다. 아니면 브리지는 보내지 않는다.
 * 표식이 남은 행은 다시 내주지 않는다(expireStartedSms): start 응답을 잃은 브리지는 보내지 않으므로 그 답장은 결과 불명으로 닫히고,
 * 운영자가 다시 승인해야 나간다(중복보다 누락).
 */
export function startSmsSend(db: Db, slack: SlackConfig | undefined, id: string, r: { idempotency_key: unknown; claim: unknown }, o: { now?: number } = {}): StartResult {
  const now = o.now ?? Date.now();
  if (typeof r.idempotency_key !== "string") return { ok: false, code: "bad_request", message: "idempotency_key가 필요합니다" };
  if (typeof r.claim !== "number" || !Number.isSafeInteger(r.claim)) return { ok: false, code: "bad_request", message: "claim이 필요합니다" };
  return tx(db, () => {
    const row = db.prepare("SELECT idempotency_key, status, updated_at, approved_by, approved_channel FROM sms_replies WHERE id = ?").get(id) as
      | { idempotency_key: string; status: string; updated_at: number; approved_by: string; approved_channel: string }
      | undefined;
    if (!row) return { ok: false, code: "not_found", message: `답장 없음: ${id}` };
    if (row.idempotency_key !== r.idempotency_key) return { ok: false, code: "conflict", message: "멱등키가 맞지 않습니다" };
    if (row.status !== "sending" || row.updated_at !== r.claim) return { ok: false, code: "conflict", message: "stale_claim: 이 claim은 더 이상 유효하지 않습니다(다른 시도가 가져갔거나 끝났습니다)" };
    if (!isLocalOperatorApproval(row.approved_by, row.approved_channel) && !targetAllowed(slack, { user: row.approved_by, channel: row.approved_channel })) {
      db.prepare("UPDATE sms_replies SET status='failed', error='approval_revoked', updated_at=? WHERE id=?").run(nextClaim(now, row.updated_at), id);
      return { ok: false, code: "revoked", message: "approval_revoked: 승인자·채널이 허용 목록 밖입니다" };
    }
    const claim = nextClaim(now, row.updated_at);
    db.prepare("UPDATE sms_replies SET error=?, updated_at=? WHERE id=?").run(SENDING_STARTED, claim, id);
    return { ok: true, claim };
  });
}

export type AckResult = { ok: true; status: string; changed: boolean } | { ok: false; code: "not_found" | "conflict" | "bad_request"; message: string };

/**
 * 브리지의 발송 결과. 지금 세대(claim)의 sending 행만 바꾸고, 끝난 행의 세대 표는 그대로 둔다(완료 세대 보존).
 *  - 같은 세대로 같은 최종 상태를 다시 보고하면 ok(멱등). 세대가 다르면 상태가 같아도 conflict.
 *  - 결과 없이 임대가 끝나 uncertain_after_start로 닫힌 행에는 같은 세대의 늦은 sent 보고만 받아 sent로 바꾼다(실제로 나갔으니).
 *  - 오래된 세대의 결과(재승인 전 시도의 늦은 failed 등)는 conflict: 지금 진행 중인 시도를 덮지 않는다. 보냈으면 문자를 replied로.
 */
export function ackSmsOutbox(db: Db, id: string, r: { idempotency_key: unknown; status: unknown; claim: unknown; sent_guid?: unknown; error?: unknown }, o: { now?: number } = {}): AckResult {
  const now = o.now ?? Date.now();
  if (r.status !== "sent" && r.status !== "failed") return { ok: false, code: "bad_request", message: "status는 sent 또는 failed입니다" };
  if (typeof r.idempotency_key !== "string") return { ok: false, code: "bad_request", message: "idempotency_key가 필요합니다" };
  if (typeof r.claim !== "number" || !Number.isSafeInteger(r.claim)) return { ok: false, code: "bad_request", message: "claim이 필요합니다" };
  const guid = typeof r.sent_guid === "string" && r.sent_guid.length <= 200 && !CTRL.test(r.sent_guid) ? r.sent_guid : null;
  const error = typeof r.error === "string" ? redactBody(r.error, 500) : null;
  return tx(db, () => {
    const row = db.prepare("SELECT r.*, m.sender_label, m.sender AS sms_sender FROM sms_replies r JOIN sms_messages m ON m.id = r.sms_id WHERE r.id = ?").get(id) as
      | { id: string; sms_id: string; idempotency_key: string; status: string; updated_at: number; error: string | null; sender_label: string | null; sms_sender: string }
      | undefined;
    if (!row) return { ok: false, code: "not_found", message: `답장 없음: ${id}` };
    if (row.idempotency_key !== r.idempotency_key) return { ok: false, code: "conflict", message: "멱등키가 맞지 않습니다" };
    if (row.updated_at !== r.claim) return { ok: false, code: "conflict", message: "stale_claim: 이 답장의 지금 세대 결과가 아닙니다" };
    const lateSent = row.status === "failed" && row.error === UNCERTAIN_AFTER_START && r.status === "sent";
    if (row.status === r.status) return { ok: true, status: row.status, changed: false };
    if (row.status !== "sending" && !lateSent) return { ok: false, code: "conflict", message: `지금 상태(${row.status})에서는 결과를 받지 않습니다` };
    const target = who({ sender: row.sms_sender, sender_label: row.sender_label });
    if (r.status === "sent") {
      db.prepare("UPDATE sms_replies SET status='sent', sent_guid=?, error=NULL, sent_at=? WHERE id=?").run(guid, now, id);
      db.prepare("UPDATE sms_messages SET triage_status='replied', updated_at=? WHERE id=?").run(now, row.sms_id);
      appendSmsNotice(db, { smsId: row.sms_id, state: "sent", title: `답장을 보냈습니다 · ${target}`, text: `\`${row.sms_id}\` · 답장 \`${id}\`` }, now);
    } else {
      db.prepare("UPDATE sms_replies SET status='failed', error=? WHERE id=?").run(error ?? "unknown", id);
      appendSmsNotice(db, { smsId: row.sms_id, state: "failed", title: `답장을 보내지 못했습니다 · ${target}`, text: `\`${row.sms_id}\` · 답장 \`${id}\` · ${error ?? "알 수 없는 오류"}\n다시 보내려면 같은 명령을 다시 입력하세요` }, now);
    }
    return { ok: true, status: String(r.status), changed: true };
  });
}
