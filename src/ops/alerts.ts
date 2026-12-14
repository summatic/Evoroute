import { randomUUID } from "node:crypto";
import { appendEvent, type Db, tx } from "../db/db.js";
import type { BriefingActionSpec } from "./briefing.js";
import { cleanOpsText, redactOpsJson } from "./redact.js";

/**
 * 조용한 운영 경보(mission-8 ops-scheduler). 상태 표 ops_alerts와 알림 이벤트 ops.notify를 같은 쓰기 트랜잭션에서 남긴다.
 *
 * 침묵 원칙
 *  - 정상인 항목은 아무것도 쓰지 않는다(알림 0건).
 *  - ok → open(처음 발견): 행을 만들고 알린다.
 *  - open 유지: last_seen_at만 고친다. 마지막 알림에서 쿨다운(alert_cooldown_minutes)이 지났을 때만 다시 알린다.
 *  - open → resolved(복구): 행을 닫고 복구를 한 번 알린다.
 *
 * 알림은 events의 ops.notify로만 남긴다. Slack 전송은 데몬의 SlackBridge가 ops.alert_channel(허용 채널 검사 통과)로 옮겨 보낸다
 * (src/slack/bridge.ts). 알림 글은 남기기 전에 토큰·URL 모양을 가린다(보낼 때 SlackBridge가 한 번 더 가린다).
 */

export type AlertSeverity = "info" | "warn" | "critical";

export type AlertKind = "disk_low" | "signin_expiring" | "daemon_restart" | "agent_unavailable" | "tailscale_down" | "schedule_failed" | "google_auth";

export interface AlertObservation {
  kind: AlertKind;
  /** 같은 문제를 가리키는 키(예: agent_unavailable:codex/*) */
  fingerprint: string;
  severity: AlertSeverity;
  message: string;
  detail?: unknown;
}

export interface AlertRow {
  id: string;
  kind: string;
  severity: AlertSeverity;
  fingerprint: string;
  status: "open" | "resolved";
  message: string;
  detail_json: string | null;
  first_seen_at: number;
  last_seen_at: number;
  notified_at: number | null;
  resolved_at: number | null;
}

export type NotifyCategory = "ops.alert" | "ops.briefing" | "ops.schedule";

export interface OpsNotice {
  category: NotifyCategory;
  /** 경보: open(처음)·reminder(쿨다운 뒤 재알림)·resolved(복구). 그 밖: report */
  state: "open" | "reminder" | "resolved" | "report";
  title: string;
  text: string;
  kind?: string;
  severity?: AlertSeverity;
  alertId?: string;
  scheduleId?: string;
  /** ops.briefing일 때 Slack 원클릭 액션 버튼 메타데이터 */
  briefingActions?: BriefingActionSpec[];
}

/** 알림 본문 상한(Slack 한 메시지 안에 들어가게) */
export const NOTICE_TEXT_MAX = 3_000;

/** ops.notify 이벤트를 남긴다. 반드시 트랜잭션 안에서 상태 변경과 함께 부른다. */
export function appendNotice(db: Db, n: OpsNotice, at: number): number {
  const data: OpsNotice = { ...n, title: cleanOpsText(n.title, 200), text: cleanOpsText(n.text, NOTICE_TEXT_MAX) };
  return appendEvent(db, { type: "ops.notify", source: "ops", data, at });
}

export function openAlert(db: Db, fingerprint: string): AlertRow | undefined {
  return db.prepare("SELECT * FROM ops_alerts WHERE fingerprint=? AND status='open' ORDER BY first_seen_at DESC LIMIT 1").get(fingerprint) as AlertRow | undefined;
}

export type RaiseResult = "opened" | "reminded" | "suppressed";

/** 문제를 보았다. 새로 열었으면 opened, 쿨다운이 지나 다시 알렸으면 reminded, 그 밖에는 suppressed(기록만). */
export function raiseAlert(db: Db, obs: AlertObservation, now: number, cooldownMs: number): RaiseResult {
  return tx(db, () => {
    const message = cleanOpsText(obs.message, 500);
    const detail = obs.detail === undefined ? null : redactOpsJson(obs.detail, 4_000);
    const cur = openAlert(db, obs.fingerprint);
    if (!cur) {
      const id = `oa_${randomUUID()}`;
      db.prepare(`INSERT INTO ops_alerts (id, kind, severity, fingerprint, status, message, detail_json, first_seen_at, last_seen_at, notified_at)
        VALUES (?,?,?,?,'open',?,?,?,?,?)`).run(id, obs.kind, obs.severity, obs.fingerprint, message, detail, now, now, now);
      appendNotice(db, { category: "ops.alert", state: "open", kind: obs.kind, severity: obs.severity, alertId: id, title: alertTitle(obs.kind), text: message }, now);
      return "opened";
    }
    const due = cur.notified_at === null || now - cur.notified_at >= cooldownMs;
    db.prepare("UPDATE ops_alerts SET last_seen_at=?, message=?, detail_json=?, severity=?, notified_at=? WHERE id=?")
      .run(now, message, detail, obs.severity, due ? now : cur.notified_at, cur.id);
    if (!due) return "suppressed";
    appendNotice(db, { category: "ops.alert", state: "reminder", kind: obs.kind, severity: obs.severity, alertId: cur.id, title: alertTitle(obs.kind), text: message }, now);
    return "reminded";
  });
}

/** 열린 경보를 닫고 복구를 알린다. 열린 것이 없으면 false(아무것도 쓰지 않음). */
export function resolveAlert(db: Db, fingerprint: string, now: number, note?: string): boolean {
  return tx(db, () => {
    const cur = openAlert(db, fingerprint);
    if (!cur) return false;
    db.prepare("UPDATE ops_alerts SET status='resolved', resolved_at=?, last_seen_at=? WHERE id=?").run(now, now, cur.id);
    appendNotice(db, {
      category: "ops.alert", state: "resolved", kind: cur.kind, severity: "info", alertId: cur.id, title: `${alertTitle(cur.kind)} 복구`,
      text: note ?? `복구됨: ${cur.message}`,
    }, now);
    return true;
  });
}

export interface ReconcileResult {
  opened: string[];
  reminded: string[];
  resolved: string[];
  suppressed: string[];
}

/**
 * 한 번의 점검 결과를 반영한다. kinds는 이번에 실제로 점검한 종류다: 그 종류의 열린 경보 중 이번에 보이지 않은 것만 닫는다
 * (점검하지 않은 종류, 예: 끈 tailscale은 건드리지 않는다).
 */
export function reconcileAlerts(db: Db, observed: AlertObservation[], kinds: readonly string[], now: number, cooldownMs: number): ReconcileResult {
  const out: ReconcileResult = { opened: [], reminded: [], resolved: [], suppressed: [] };
  const seen = new Set<string>();
  for (const obs of observed) {
    if (seen.has(obs.fingerprint)) continue;
    seen.add(obs.fingerprint);
    const r = raiseAlert(db, obs, now, cooldownMs);
    out[r].push(obs.fingerprint);
  }
  if (kinds.length) {
    const open = db.prepare(`SELECT fingerprint FROM ops_alerts WHERE status='open' AND kind IN (${kinds.map(() => "?").join(",")})`).all(...kinds) as { fingerprint: string }[];
    for (const { fingerprint } of open) {
      if (!seen.has(fingerprint) && resolveAlert(db, fingerprint, now)) out.resolved.push(fingerprint);
    }
  }
  return out;
}

const TITLES: Record<string, string> = {
  disk_low: "디스크 여유 부족",
  signin_expiring: "에이전트 로그인 만료 임박",
  daemon_restart: "데몬 비정상 재시작",
  agent_unavailable: "에이전트 사용 불가",
  tailscale_down: "Tailscale 연결 끊김",
  schedule_failed: "예약 작업 실패",
  google_auth: "Google 재인증 필요",
};

export function alertTitle(kind: string): string {
  return TITLES[kind] ?? kind;
}

export function listAlerts(db: Db, o: { all?: boolean; limit?: number } = {}): AlertRow[] {
  const limit = Math.max(1, Math.min(1_000, o.limit ?? 100));
  return (o.all
    ? db.prepare("SELECT * FROM ops_alerts ORDER BY last_seen_at DESC LIMIT ?").all(limit)
    : db.prepare("SELECT * FROM ops_alerts WHERE status='open' ORDER BY last_seen_at DESC LIMIT ?").all(limit)) as unknown as AlertRow[];
}
