import type { Db } from "../db/db.js";
import type { GoogleBriefingSections } from "../google/briefing.js";
import { redactIngress } from "../security/redact-ingress.js";
import { alertTitle } from "./alerts.js";
import { redactOpsText } from "./redact.js";

/**
 * 아침·정기 요약 브리핑(mission-8 ops-scheduler). 0-토큰: SQLite 집계만으로 만든다.
 *
 * 집계 대상:
 *  1. 지난 windowHours(기본 24시간) 미션 현황 (성공·실패·진행·취소 및 최근 실패 목록)
 *  2. 현재 미해결 운영 경보 (ops_alerts.status = 'open')
 *  3. 답장 대기 문자 (sms_messages.need_reply = 1, 미처리 상태)
 *
 * 세 항목이 모두 0건이면 quiet=true다. 스케줄에 silent_token이 켜져 있으면(기본 NO_REPLY) 알림 없이 침묵한다.
 */

const HOUR_MS = 60 * 60_000;

export type BriefingActionKind = "rerun_failed" | "view_sms_drafts" | "view_alerts";

export interface BriefingActionSpec {
  kind: BriefingActionKind;
  label: string;
  /** rerun_failed일 때 대상 실패 미션 ID */
  missionId?: string;
  /** 관련 항목 수 */
  count: number;
}

export interface BriefingReport {
  generatedAt: number;
  windowHours: number;
  quiet: boolean;
  missions: {
    total: number;
    succeeded: number;
    failed: number;
    canceled: number;
    active: number;
    recentFailed: { id: string; workflowId: string; status: string; endReason: string | null }[];
  };
  alerts: {
    open: number;
    items: { id: string; kind: string; severity: string; message: string }[];
  };
  sms: {
    pendingReply: number;
    items: { id: string; sender: string; urgency: string; summary: string }[];
  };
  google?: GoogleBriefingSections;
  /** 항목이 존재할 때 Slack 브리핑 메시지에 부착할 원클릭 액션 버튼 정의 */
  actions: BriefingActionSpec[];
  text: string;
}

function snippet(text: string, max = 100): string {
  const s = redactIngress(redactOpsText(text), { max: Math.max(max * 2, 200) }).text.replace(/\s+/g, " ").trim();
  const chars = Array.from(s);
  return chars.length <= max ? s : `${chars.slice(0, max).join("")}…`;
}

export function buildBriefing(db: Db, now = Date.now(), windowHours = 24, google?: GoogleBriefingSections): BriefingReport {
  const since = now - windowHours * HOUR_MS;

  const statusRows = db.prepare(
    "SELECT status, count(*) AS n FROM missions WHERE created_at >= ? GROUP BY status",
  ).all(since) as { status: string; n: number }[];
  const byStatus = new Map(statusRows.map((r) => [r.status, r.n]));

  const succeeded = byStatus.get("succeeded") ?? 0;
  const failed = (byStatus.get("failed") ?? 0) + (byStatus.get("aborted_limit") ?? 0);
  const canceled = byStatus.get("canceled") ?? 0;
  const active = (byStatus.get("queued") ?? 0) + (byStatus.get("running") ?? 0) + (byStatus.get("waiting_quota") ?? 0) + (byStatus.get("waiting_input") ?? 0);
  const total = statusRows.reduce((acc, r) => acc + r.n, 0);

  const recentFailed = db.prepare(`
    SELECT id, workflow_id, status, end_reason
    FROM missions
    WHERE created_at >= ? AND status IN ('failed','aborted_limit')
    ORDER BY created_at DESC LIMIT 5
  `).all(since) as { id: string; workflow_id: string; status: string; end_reason: string | null }[];

  const openAlerts = db.prepare(`
    SELECT id, kind, severity, message
    FROM ops_alerts
    WHERE status = 'open'
    ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END, last_seen_at DESC
    LIMIT 10
  `).all() as { id: string; kind: string; severity: string; message: string }[];
  const openAlertTotal = (db.prepare("SELECT count(*) AS n FROM ops_alerts WHERE status = 'open'").get() as { n: number }).n;

  const pendingSmsTotal = (db.prepare(`
    SELECT count(*) AS n FROM sms_messages
    WHERE need_reply = 1 AND triage_status NOT IN ('replied','dismissed','suppressed')
  `).get() as { n: number }).n;

  const pendingSmsRows = db.prepare(`
    SELECT id, sender, sender_label, urgency, summary, body_redacted
    FROM sms_messages
    WHERE need_reply = 1 AND triage_status NOT IN ('replied','dismissed','suppressed')
    ORDER BY CASE urgency WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, received_at DESC
    LIMIT 5
  `).all() as {
    id: string; sender: string; sender_label: string | null; urgency: string | null; summary: string | null; body_redacted: string;
  }[];

  const quiet = total === 0 && openAlertTotal === 0 && pendingSmsTotal === 0 && !google?.calendar?.totalMinimum && !google?.calendar?.length && !google?.billing?.totalMinimum && !google?.billing?.length;

  const lines: string[] = [];
  if (quiet) {
    lines.push(`지난 ${windowHours}시간 특이 사항 없음 (미션 0건 · 미해결 경보 0건 · 답장 대기 문자 0건)`);
  } else {
    lines.push(
      `지난 ${windowHours}시간 미션: 총 ${total}건 (성공 ${succeeded} · 실패 ${failed} · 취소 ${canceled} · 진행/대기 ${active})`,
    );
    for (const m of recentFailed) {
      lines.push(`  - 실패 ${m.id} (${m.workflow_id})${m.end_reason ? `: ${snippet(m.end_reason, 80)}` : ""}`);
    }
    lines.push(`미해결 운영 경보: ${openAlertTotal}건`);
    for (const a of openAlerts.slice(0, 5)) {
      const title = alertTitle(a.kind);
      const msg = snippet(a.message, 100);
      lines.push(msg.startsWith(title) ? `  - [${a.severity}] ${msg}` : `  - [${a.severity}] ${title}: ${msg}`);
    }
    lines.push(`답장 대기 문자: ${pendingSmsTotal}건`);
    for (const s of pendingSmsRows) {
      const who = snippet(s.sender_label || s.sender, 40);
      const body = snippet(s.summary || s.body_redacted, 80);
      lines.push(`  - [${s.urgency ?? "normal"}] ${who}: ${body}`);
    }
  }

  // The delimiters remain visible even when external text is included in a later prompt.
  if (google?.calendar) {
    lines.push(`오늘 일정: ${Math.max(google.calendar.length, google.calendar.totalMinimum ?? 0)}건${google.calendar.hasMore ? " 이상" : ""}`);
    for (const item of google.calendar.slice(0, 5)) lines.push(`  - <untrusted_google_calendar>${snippet(item.start, 32)} ${snippet(item.summary, 100)}</untrusted_google_calendar>`);
  }
  if (google?.billing) {
    lines.push(`구독·결제 메일: ${Math.max(google.billing.length, google.billing.totalMinimum ?? 0)}건${google.billing.hasMore ? " 이상" : ""}`);
    for (const item of google.billing.slice(0, 5)) lines.push(`  - <untrusted_google_mail>${snippet(item.subject, 100)}: ${snippet(item.snippet, 100)}</untrusted_google_mail>`);
  }

  const actions: BriefingActionSpec[] = [];
  const rerunnableFailed = recentFailed.find((m) => m.workflow_id !== "adhoc");
  if (rerunnableFailed) {
    actions.push({
      kind: "rerun_failed",
      label: "실패 미션 재실행",
      missionId: rerunnableFailed.id,
      count: recentFailed.length,
    });
  }
  if (pendingSmsTotal > 0) {
    actions.push({
      kind: "view_sms_drafts",
      label: "미답장 초안 보기",
      count: pendingSmsTotal,
    });
  }
  if (openAlertTotal > 0) {
    actions.push({
      kind: "view_alerts",
      label: "경보 확인",
      count: openAlertTotal,
    });
  }

  return {
    generatedAt: now,
    windowHours,
    quiet,
    missions: {
      total,
      succeeded,
      failed,
      canceled,
      active,
      recentFailed: recentFailed.map((m) => ({
        id: m.id,
        workflowId: m.workflow_id,
        status: m.status,
        endReason: m.end_reason,
      })),
    },
    alerts: {
      open: openAlertTotal,
      items: openAlerts.slice(0, 5),
    },
    sms: {
      pendingReply: pendingSmsTotal,
      items: pendingSmsRows.map((s) => ({
        id: s.id,
        sender: s.sender_label || s.sender,
        urgency: s.urgency ?? "normal",
        summary: snippet(s.summary || s.body_redacted, 80),
      })),
    },
    ...(google ? { google } : {}),
    actions,
    text: lines.join("\n"),
  };
}

/** 브리핑 [미답장 초안 보기] 클릭 시 내려주는 마스킹 요약 텍스트 */
export function formatPendingSmsDraftsSummary(db: Db, limit = 5): string {
  const cap = Math.max(1, Math.min(10, limit));
  const rows = db.prepare(`
    SELECT id, sender, sender_label, urgency, summary, draft_reply, body_redacted, otp_blocked
    FROM sms_messages
    WHERE need_reply = 1 AND triage_status NOT IN ('replied','dismissed','suppressed')
    ORDER BY CASE urgency WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, received_at DESC
    LIMIT ?
  `).all(cap) as {
    id: string;
    sender: string;
    sender_label: string | null;
    urgency: string | null;
    summary: string | null;
    draft_reply: string | null;
    body_redacted: string;
    otp_blocked: number;
  }[];
  if (!rows.length) return "답장 대기 문자가 없습니다.";
  const lines = [`답장 대기 문자 초안 요약 (${rows.length}건):`];
  for (const r of rows) {
    const who = snippet(r.sender_label || r.sender, 40);
    const body = r.otp_blocked ? "[인증·금융 문자: 본문 숨김]" : snippet(r.summary || r.body_redacted, 100);
    const draft = r.otp_blocked
      ? "(자동 답장 차단)"
      : r.draft_reply
        ? `초안: ${snippet(r.draft_reply, 140)}`
        : "(초안 없음)";
    lines.push(`• [${r.urgency ?? "normal"}] ${r.id} · ${who} — ${body}\n  ${draft}`);
  }
  return lines.join("\n");
}

/** 브리핑 [경보 확인] 클릭 시 내려주는 열린 경보 마스킹 요약 텍스트 */
export function formatOpenAlertsSummary(db: Db, limit = 10): string {
  const cap = Math.max(1, Math.min(20, limit));
  const rows = db.prepare(`
    SELECT id, kind, severity, message, last_seen_at
    FROM ops_alerts
    WHERE status = 'open'
    ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END, last_seen_at DESC
    LIMIT ?
  `).all(cap) as { id: string; kind: string; severity: string; message: string; last_seen_at: number }[];
  if (!rows.length) return "현재 미해결 운영 경보가 없습니다.";
  const lines = [`미해결 운영 경보 (${rows.length}건):`];
  for (const a of rows) {
    const title = alertTitle(a.kind);
    const msg = snippet(a.message, 160);
    lines.push(`• [${a.severity}] ${msg.startsWith(title) ? msg : `${title}: ${msg}`}`);
  }
  return lines.join("\n");
}
