import fs from "node:fs";
import type { Db } from "../db/db.js";
import { cleanOpsText, redactOpsText } from "../ops/redact.js";
import { runFile } from "../runner/files.js";
import type { Runner } from "../runner/runner.js";
import { shellQuote } from "../tmux.js";
import { type FileIdent, openLog, utf8Boundary } from "./log-tail.js";
import { type SubmitResult, submitMission } from "./queue.js";
import { listWorkflowDefs, QueryError, type WorkflowInfo } from "./service.js";

/**
 * 대시보드 화면용 조회(설계 8.1·8.2). service.ts처럼 JSON으로 그대로 보낼 수 있는 평범한 객체를 돌려준다.
 * route_decisions는 router 노드가 채우는 표라 SELECT *로 지금 있는 열만 내보낸다(없으면 빈 목록).
 */

const EVENT_DATA_MAX = 4096;
export const LOG_TAIL_MAX_LINES = 2000;
export const LOG_TAIL_MAX_BYTES = 256 * 1024;

function parseJson(v: unknown): unknown {
  if (typeof v !== "string") return v ?? null;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return v;
  }
}

/** *_json 열을 객체로 바꾼다(키 이름에서 _json을 뗀다). */
function expandJson(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (k.endsWith("_json")) out[k.slice(0, -5)] = parseJson(v);
    else out[k] = v;
  }
  return out;
}

function termIdent(db: Db, attemptId: string): FileIdent | null {
  const row = db.prepare("SELECT json_extract(data_json,'$.termLog') AS ident FROM events WHERE attempt_id=? AND type='attempt.launching' ORDER BY seq DESC LIMIT 1").get(attemptId) as
    | { ident: string | null }
    | undefined;
  if (!row?.ident) return null;
  const v = JSON.parse(row.ident) as Partial<FileIdent>;
  return typeof v?.dev === "string" && typeof v.ino === "string" && typeof v.birth === "string" ? { dev: v.dev, ino: v.ino, birth: v.birth } : null;
}

/** 시도 상세: 시도 + 검증 + 라우팅 결정 + 산출물 목록 + 최종 출력(DB의 표시용 사본) + 이 시도의 이벤트. 없으면 null. */
export function getAttempt(db: Db, id: string): Record<string, unknown> | null {
  const a = db.prepare(`SELECT id, mission_id, step_id, seq, agent, model, effort, model_resolved, cli_version, route_decision_id, reason, status, fail_class,
      fail_signature, exit_code, workspace, tmux_target, run_dir, session_ref, provider_usage_json, estimated_usage, collected_at, handoff_md, started_at, finished_at
      FROM attempts WHERE id=?`).get(id) as Record<string, unknown> | undefined;
  if (!a) return null;
  const verifications = db.prepare("SELECT idx, type, verdict, evidence, judge_attempt_id, reruns, created_at FROM verifications WHERE attempt_id=? ORDER BY idx").all(id);
  const route = a.route_decision_id ? (db.prepare("SELECT * FROM route_decisions WHERE id=?").get(String(a.route_decision_id)) as Record<string, unknown> | undefined) : undefined;
  const artifacts = db.prepare("SELECT id, kind, bytes, created_at, inline_text IS NOT NULL AS has_text FROM artifacts WHERE attempt_id=? ORDER BY id").all(id) as Record<string, unknown>[];
  const final = db.prepare("SELECT inline_text, bytes FROM artifacts WHERE attempt_id=? AND kind='final' ORDER BY id DESC LIMIT 1").get(id) as { inline_text: string | null; bytes: number | null } | undefined;
  const diff = db.prepare("SELECT substr(inline_text,1,65536) AS text FROM artifacts WHERE attempt_id=? AND kind='diff' AND inline_text IS NOT NULL ORDER BY id DESC LIMIT 1").get(id) as { text: string } | undefined;
  const events = (db.prepare(`SELECT seq, at, type, source, CASE WHEN length(CAST(data_json AS BLOB)) <= ${EVENT_DATA_MAX} THEN data_json END AS data_json
      FROM events WHERE attempt_id=? ORDER BY seq DESC LIMIT 200`).all(id) as Record<string, unknown>[]).reverse();
  return {
    attempt: expandJson(a),
    verifications,
    route_decision: route ? expandJson(route) : null,
    artifacts: artifacts.map((r) => ({ ...r, has_text: Boolean(r.has_text) })),
    final_output: final ? { text: final.inline_text, bytes: final.bytes, truncated: final.inline_text !== null && Buffer.byteLength(final.inline_text) < Number(final.bytes ?? 0) } : null,
    diff: diff?.text ?? null,
    events: events.map((e) => ({ ...e, data: parseJson(e.data_json), data_json: undefined })),
  };
}

export interface LogTail {
  attempt_id: string;
  /** 읽은 시점의 파일 크기(바이트). SSE log.append는 이 위치부터 이어 붙인다 */
  size: number;
  /** text가 파일에서 시작하는 바이트 위치 */
  start: number;
  text: string;
  /** 로그를 보여 줄 수 없는 이유(파일 없음, 신원 불일치 등) */
  unavailable: string | null;
}

/**
 * 터미널 로그 끝부분. 실행기가 만든 term.log와 신원(dev, inode, 생성 시각)이 같을 때만 읽는다(log-tail.ts와 같은 경계).
 * 끝에서 최대 LOG_TAIL_MAX_BYTES를 읽고 앞쪽의 잘린 UTF-8 글자·줄을 버린 뒤 마지막 lines줄을 준다.
 */
export function attemptLogTail(db: Db, id: string, lines = 500): LogTail | null {
  const a = db.prepare("SELECT run_dir, collected_at FROM attempts WHERE id=?").get(id) as { run_dir: string; collected_at: number | null } | undefined;
  if (!a) return null;
  const n = Math.max(1, Math.min(LOG_TAIL_MAX_LINES, Math.floor(lines)));
  const none = (why: string): LogTail => ({ attempt_id: id, size: 0, start: 0, text: "", unavailable: why });
  const fd = openLog(runFile(a.run_dir, "term"), termIdent(db, id));
  if (fd === null) return none("터미널 로그가 아직 없습니다");
  if (fd === "refused") return none("터미널 로그를 열 수 없습니다(신원 기록 없음 또는 불일치)");
  try {
    const size = fs.fstatSync(fd).size;
    const want = Math.min(size, LOG_TAIL_MAX_BYTES);
    const buf = Buffer.alloc(want);
    const got = want > 0 ? fs.readSync(fd, buf, 0, want, size - want) : 0;
    let from = 0;
    // 앞쪽이 잘렸으면 이어지는 UTF-8 바이트와 첫 (불완전한) 줄을 버린다
    if (size > want) {
      while (from < got && (buf[from]! & 0xc0) === 0x80) from++;
      const nl = buf.indexOf(0x0a, from);
      if (nl >= 0 && nl < got - 1) from = nl + 1;
    }
    const end = a.collected_at === null ? utf8Boundary(buf, got) : got;
    // 줄바꿈으로 끝나는 텍스트의 마지막 빈 항목은 줄 수에서 뺀다.
    let remaining = n;
    for (let i = end - 2; i >= from; i--) {
      if (buf[i] === 0x0a && --remaining === 0) {
        from = i + 1;
        break;
      }
    }
    from = Math.min(from, end);
    return { attempt_id: id, size: size - want + end, start: size - want + from, text: buf.subarray(from, end).toString("utf8"), unavailable: null };
  } finally {
    fs.closeSync(fd);
  }
}

/** 살아 있는 tmux 창(수거 전 attempt): 미션·단계·에이전트·상태·마지막 활동·attach 명령·화면 끝부분. */
export function listSessions(db: Db, tmuxSocket: string): Record<string, unknown>[] {
  const rows = db.prepare(`SELECT a.id, a.mission_id, a.step_id, a.seq, a.agent, a.model, a.status, a.tmux_target, a.started_at, m.title, m.workflow_id,
      (SELECT max(at) FROM events e WHERE e.attempt_id=a.id) AS last_event_at,
      (SELECT type FROM events e WHERE e.attempt_id=a.id ORDER BY seq DESC LIMIT 1) AS last_event
      FROM attempts a JOIN missions m ON m.id=a.mission_id
      WHERE a.collected_at IS NULL AND a.status IN ('launching','running','killing')
      ORDER BY a.started_at DESC`).all() as Record<string, unknown>[];
  return rows.map((r) => {
    const tail = attemptLogTail(db, String(r.id), 30);
    return {
      ...r,
      attach: r.tmux_target ? `tmux -L ${shellQuote(tmuxSocket)} attach -t ${shellQuote(String(r.tmux_target))}` : null,
      last_output_bytes: tail?.size ?? 0,
      preview: tail && !tail.unavailable ? tail.text.slice(-4000) : "",
    };
  });
}

export interface StatsFilter {
  from?: number;
  to?: number;
}

function range(f: StatsFilter, col: string): { sql: string; args: number[] } {
  const parts: string[] = [];
  const args: number[] = [];
  if (f.from !== undefined) {
    parts.push(`${col} >= ?`);
    args.push(f.from);
  }
  if (f.to !== undefined) {
    parts.push(`${col} < ?`);
    args.push(f.to);
  }
  return { sql: parts.length ? ` AND ${parts.join(" AND ")}` : "", args };
}

const AVAIL_FAIL_SQL =
  "(a.status != 'succeeded' AND (a.status = 'lost' OR a.fail_class IN ('limited','auth_expired','lost','launch') OR rd.outcome_class = 'availability'))";

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * 통계(설계 8.1 /stats, R-17 성능·가용성 분리). 끝난 시도(`finished_at IS NOT NULL`) 기준.
 *  - 가용성 실패: 한도(limited)·인증 만료(auth_expired)·런타임 유실(lost)·기동 실패(launch) 또는 route_decisions.outcome_class='availability'
 *  - 성능 실패: 가용성 실패를 제외한 시도 중 실패(실력·품질 실패)
 *  - 의도적 하위 호환 보강: 기존 by_agent의 `started_at IS NOT NULL` 필터를 avg_ms 계산 안으로 옮겨,
 *    시작 전 기동 실패(launch, `started_at IS NULL`, `finished_at IS NOT NULL`)도 runs·avail_failures에
 *    일관되게 집계하고(by_category·failures와 모수 일치), avg_ms는 시작된 시도만으로 계산한다.
 * 범주는 라우터가 정한 category가 있으면 그것, 없으면 단계 kind.
 * 재시도·승격 비율은 attempts.reason(first·retry_same·escalate·transient_reroute)으로 센다.
 */
export function agentStats(db: Db, f: StatsFilter = {}): Record<string, unknown> {
  const r = range(f, "a.finished_at");
  interface RawAgentRow {
    agent: string;
    model: string;
    runs: number;
    ok: number;
    limited: number;
    avail_failures: number;
    avg_ms: number | null;
    first: number;
    retries: number;
    escalations: number;
    reroutes: number;
  }
  const rawAgents = db.prepare(`SELECT a.agent, coalesce(a.model_resolved, a.model, '') AS model, count(*) AS runs,
      coalesce(sum(a.status='succeeded'), 0) AS ok,
      coalesce(sum(a.fail_class='limited'), 0) AS limited,
      coalesce(sum(${AVAIL_FAIL_SQL}), 0) AS avail_failures,
      avg(CASE WHEN a.started_at IS NOT NULL THEN a.finished_at - a.started_at END) AS avg_ms,
      coalesce(sum(a.reason='first'), 0) AS first,
      coalesce(sum(a.reason='retry_same'), 0) AS retries,
      coalesce(sum(a.reason='escalate'), 0) AS escalations,
      coalesce(sum(a.reason='transient_reroute'), 0) AS reroutes
      FROM attempts a LEFT JOIN route_decisions rd ON rd.id=a.route_decision_id
      WHERE a.finished_at IS NOT NULL${r.sql}
      GROUP BY a.agent, coalesce(a.model_resolved, a.model, '') ORDER BY runs DESC`).all(...r.args) as unknown as RawAgentRow[];

  let totalRuns = 0;
  let totalOk = 0;
  let totalAvailFailures = 0;
  const byAgent = rawAgents.map((row) => {
    const runs = Number(row.runs);
    const ok = Number(row.ok);
    const availFailures = Number(row.avail_failures);
    const perfRuns = Math.max(0, runs - availFailures);
    const perfOk = ok;
    totalRuns += runs;
    totalOk += ok;
    totalAvailFailures += availFailures;
    return {
      agent: row.agent,
      model: row.model,
      runs,
      ok,
      success_rate: runs > 0 ? round3(ok / runs) : null,
      limited: Number(row.limited),
      avg_ms: row.avg_ms,
      first: Number(row.first),
      retries: Number(row.retries),
      escalations: Number(row.escalations),
      reroutes: Number(row.reroutes),
      perf_runs: perfRuns,
      perf_ok: perfOk,
      perf_success_rate: perfRuns > 0 ? round3(perfOk / perfRuns) : null,
      avail_failures: availFailures,
      avail_rate: runs > 0 ? round3((runs - availFailures) / runs) : null,
    };
  });

  const totalPerfRuns = Math.max(0, totalRuns - totalAvailFailures);
  const summary = {
    runs: totalRuns,
    ok: totalOk,
    success_rate: totalRuns > 0 ? round3(totalOk / totalRuns) : null,
    perf_runs: totalPerfRuns,
    perf_ok: totalOk,
    perf_success_rate: totalPerfRuns > 0 ? round3(totalOk / totalPerfRuns) : null,
    avail_failures: totalAvailFailures,
    avail_rate: totalRuns > 0 ? round3((totalRuns - totalAvailFailures) / totalRuns) : null,
  };

  const byCategory = db.prepare(`SELECT a.agent, coalesce(rd.category, s.kind, '?') AS category, count(*) AS runs, sum(a.status='succeeded') AS ok,
      round(1.0*sum(a.status='succeeded')/count(*), 3) AS success_rate
      FROM attempts a LEFT JOIN route_decisions rd ON rd.id=a.route_decision_id LEFT JOIN step_runs s ON s.mission_id=a.mission_id AND s.step_id=a.step_id
      WHERE a.finished_at IS NOT NULL${r.sql}
      GROUP BY a.agent, coalesce(rd.category, s.kind, '?') ORDER BY a.agent, category`).all(...r.args);
  const failures = db.prepare(`SELECT a.agent, a.fail_class, count(*) AS n FROM attempts a
      WHERE a.finished_at IS NOT NULL AND a.fail_class IS NOT NULL${r.sql} GROUP BY a.agent, a.fail_class ORDER BY n DESC`).all(...r.args);
  const mr = range(f, "created_at");
  const missions = db.prepare(`SELECT status, count(*) AS n FROM missions WHERE id IS NOT NULL${mr.sql} GROUP BY status`).all(...mr.args);
  const qr = range(f, "at");
  const limitHits = db.prepare(`SELECT agent, count(*) AS n FROM quota_events WHERE kind IN ('limited','limit_hit')${qr.sql} GROUP BY agent`).all(...qr.args);
  return { summary, by_agent: byAgent, by_category: byCategory, failures, missions, limit_hits: limitHits };
}

const VIEW_SENSITIVE_KEY =
  /(?:^|[_.-])(?:api[-_]?key|apikey|key|token|secret|password|passwd|pass|pw|authorization|auth|credential|cookie|session)$/i;
const VIEW_KV_KEY_NAME =
  /(?:^|[_.-])(?:api[-_]?key|apikey|token|secret|password|passwd|pass|pw|authorization|auth|credential|cookie)$/i;
const VIEW_URI_CRED = /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/@"']{0,256}:[^\s@"']{0,256}@[^\s"'<>]+/gi;
const VIEW_AUTH_SCHEME = /\b(Bearer\s+[A-Za-z0-9._~+/=-]{8,}|Basic\s+[A-Za-z0-9+/]{8,}={0,2})\b/gi;
const VIEW_CLI_FLAGS = new Set(["-p", "--pw", "--pass", "--password", "--passwd", "--token", "--secret", "--api-key", "--api_key", "--auth"]);

const isIdentChar = (c: string): boolean => /[A-Za-z0-9_.-]/.test(c);
const isKeyBoundary = (c: string | undefined): boolean => c === undefined || /[\s,;|&{(\["']/.test(c);

/** 따옴표 값 끝 위치(닫는 따옴표 다음 인덱스)를 선형으로 찾는다. 공백·개행(LF/CRLF)·이스케이프 따옴표(\", \')를 모두 포함하며 미닫힘이면 입력 끝까지 마스킹한다. */
function scanQuotedEnd(text: string, start: number, quote: string): { end: number; closed: boolean } {
  let p = start + 1;
  while (p < text.length) {
    const ch = text[p]!;
    if (ch === "\\" && p + 1 < text.length) {
      p += 2;
      continue;
    }
    if (ch === quote) return { end: p + 1, closed: true };
    p++;
  }
  return { end: p, closed: false };
}

/** 비인용 값 끝 위치를 선형으로 찾는다. 이미 치환된 `[redacted]`/`[url]` 토큰과 이스케이프 공백(\ )을 한 단위로 소비한다. */
function scanUnquotedEnd(text: string, start: number): number {
  let p = start;
  while (p < text.length) {
    if (text.startsWith("[redacted]", p)) {
      p += 10;
      continue;
    }
    if (text.startsWith("[url]", p)) {
      p += 5;
      continue;
    }
    const ch = text[p]!;
    if (ch === "\\" && p + 1 < text.length && (text[p + 1] === " " || text[p + 1] === "\t")) {
      p += 2;
      continue;
    }
    if (/[\s"',;)}\]]/.test(ch)) break;
    p++;
  }
  return p;
}

/**
 * 선형 O(N) 스캐너로 `key=value`, `key: value`, `--flag value` 형태의 비밀 값을 마스킹한다.
 *  - 공백·이스케이프 따옴표가 들어간 인용 값(`password="A B"`, `password='A \'B\' C'`) 전체를 단일 `[redacted]`로 치환한다.
 *  - 정규식 역추적(2차 복잡도)이 없어 최대 길이(8000자) 입력에서도 선형 시간으로 끝난다.
 */
function redactLinearSecrets(text: string): string {
  const len = text.length;
  let out = "";
  let copied = 0;
  let i = 0;

  while (i < len) {
    const ch = text[i]!;
    // 1) key=value / key: value (Authorization: Basic/Bearer 포함)
    if (ch === "=" || ch === ":") {
      let keyEnd = i;
      while (keyEnd > copied && (text[keyEnd - 1] === " " || text[keyEnd - 1] === "\t")) keyEnd--;
      const keyQuote = keyEnd > copied && (text[keyEnd - 1] === '"' || text[keyEnd - 1] === "'") ? text[keyEnd - 1]! : null;
      if (keyQuote) keyEnd--;
      let keyStart = keyEnd;
      while (keyStart > copied && keyEnd - keyStart < 64 && isIdentChar(text[keyStart - 1]!)) keyStart--;
      const key = text.slice(keyStart, keyEnd);
      const boundaryIdx = keyQuote ? (keyStart > 0 && text[keyStart - 1] === keyQuote ? keyStart - 2 : -2) : keyStart - 1;
      const boundaryOk = boundaryIdx !== -2 && isKeyBoundary(boundaryIdx >= 0 ? text[boundaryIdx] : undefined);
      if (key.length > 0 && boundaryOk && VIEW_KV_KEY_NAME.test(key)) {
        let valStart = i + 1;
        while (valStart < len && (text[valStart] === " " || text[valStart] === "\t")) valStart++;
        if (valStart < len && text[valStart] !== "\n" && text[valStart] !== "\r") {
          const first = text[valStart]!;
          if (first === '"' || first === "'") {
            const { end, closed } = scanQuotedEnd(text, valStart, first);
            out += text.slice(copied, valStart) + first + "[redacted]" + (closed ? first : "");
            copied = end;
            i = end;
            continue;
          }
          // Authorization: Bearer/Basic/Token <secret>
          let scanFrom = valStart;
          const scheme = /^(?:Bearer|Basic|Token)[ \t]+/i.exec(text.slice(valStart, valStart + 16));
          if (scheme) scanFrom = valStart + scheme[0].length;
          if (scanFrom < len && (text[scanFrom] === '"' || text[scanFrom] === "'")) {
            const q = text[scanFrom]!;
            const { end, closed } = scanQuotedEnd(text, scanFrom, q);
            out += text.slice(copied, valStart) + q + "[redacted]" + (closed ? q : "");
            copied = end;
            i = end;
            continue;
          }
          const end = scanUnquotedEnd(text, scanFrom);
          if (end > scanFrom) {
            out += text.slice(copied, valStart) + "[redacted]";
            copied = end;
            i = end;
            continue;
          }
        }
      }
      i++;
      continue;
    }

    // 2) 공백 구분 CLI 비밀 플래그(--password "A B", --token 'x y', --pw secret 등)
    if (ch === "-" && (i === 0 || /[\s,;|&{(\[]/.test(text[i - 1]!))) {
      let flagEnd = i;
      while (flagEnd < len && flagEnd - i < 20 && /[A-Za-z0-9_-]/.test(text[flagEnd]!)) flagEnd++;
      const flag = text.slice(i, flagEnd).toLowerCase();
      if (VIEW_CLI_FLAGS.has(flag) && flagEnd < len && (text[flagEnd] === " " || text[flagEnd] === "\t")) {
        let valStart = flagEnd;
        while (valStart < len && (text[valStart] === " " || text[valStart] === "\t")) valStart++;
        if (valStart < len && text[valStart] !== "\n" && text[valStart] !== "\r") {
          const first = text[valStart]!;
          if (first === '"' || first === "'") {
            const { end, closed } = scanQuotedEnd(text, valStart, first);
            out += text.slice(copied, valStart) + first + "[redacted]" + (closed ? first : "");
            copied = end;
            i = end;
            continue;
          }
          const end = scanUnquotedEnd(text, valStart);
          if (end > valStart) {
            out += text.slice(copied, valStart) + "[redacted]";
            copied = end;
            i = end;
            continue;
          }
        }
      }
    }

    i++;
  }

  return copied === 0 ? text : out + text.slice(copied);
}

const OPS_DOUBLE_BRACKET =
  /((?:ANTHROPIC|OPENAI|GEMINI|GOOGLE|SLACK|GITHUB|AWS|EVOROUTE)[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)\s*[:=]\s*["']?)\[redacted\]\]/gi;

/** 대시보드 읽기 경로 공통 문자열 마스킹(ops/redact + URI 자격증명 + 선형 O(N) KV/인용/CLI 비밀 + 독립 Bearer/Basic). */
function redactViewText(text: string): string {
  const afterBase = redactOpsText(text)
    .replace(OPS_DOUBLE_BRACKET, "$1[redacted]")
    .replace(VIEW_URI_CRED, "[redacted]");
  return redactLinearSecrets(afterBase).replace(VIEW_AUTH_SCHEME, (m) =>
    m.toLowerCase().startsWith("bearer") ? "Bearer [redacted]" : "Basic [redacted]",
  );
}

/** 대시보드 읽기 경로용 재귀 객체/배열 마스킹(ops_alerts.detail 등). */
function redactViewValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[depth_limit]";
  if (typeof value === "string") return redactViewText(value);
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map((v) => redactViewValue(v, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = VIEW_SENSITIVE_KEY.test(k) ? "[redacted]" : redactViewValue(v, depth + 1);
    }
    return out;
  }
  return redactViewText(String(value));
}

const ALERT_STATUSES = new Set(["open", "resolved", "all"]);

/** 운영 경보 목록(ops_alerts) + 상태·심각도별 요약 카운트. last_seen_at DESC 순. */
export function listAlerts(db: Db, o: { status?: string; limit?: number } = {}): Record<string, unknown> {
  const status = o.status ?? "all";
  if (!ALERT_STATUSES.has(status)) throw new QueryError("bad_status", "status는 open, resolved, all 중 하나입니다");
  const limit = o.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new QueryError("bad_limit", "limit은 1~200 정수입니다");

  const where = status === "all" ? "" : "WHERE status=?";
  const args: (string | number)[] = status === "all" ? [limit] : [status, limit];
  const rows = db.prepare(`SELECT id, kind, severity, fingerprint, status, message, detail_json, first_seen_at, last_seen_at, notified_at, resolved_at
      FROM ops_alerts ${where} ORDER BY last_seen_at DESC, id DESC LIMIT ?`).all(...args) as Record<string, unknown>[];
  const countsRow = db.prepare(`SELECT
      coalesce(sum(status='open'), 0) AS open,
      coalesce(sum(status='resolved'), 0) AS resolved,
      coalesce(sum(status='open' AND severity='critical'), 0) AS critical_open,
      coalesce(sum(status='open' AND severity='warn'), 0) AS warn_open
      FROM ops_alerts`).get() as { open: number; resolved: number; critical_open: number; warn_open: number };

  return {
    alerts: rows.map((row) => {
      const expanded = expandJson(row);
      if (typeof expanded.message === "string") expanded.message = redactViewText(expanded.message);
      if (expanded.detail !== null && expanded.detail !== undefined) {
        expanded.detail = redactViewValue(expanded.detail);
      }
      return expanded;
    }),
    counts: {
      open: Number(countsRow.open),
      resolved: Number(countsRow.resolved),
      critical_open: Number(countsRow.critical_open),
      warn_open: Number(countsRow.warn_open),
    },
  };
}

const SAFE_COMMAND_NAME = /^[A-Za-z0-9._+-]{1,64}$/;
const STRICT_ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\\\r\n]*"|'[^'\\\r\n]*'|[^\\\s'"`$;|&()<>]+)(?=[ \t]+|$)/;

/**
 * 스케줄 script 명령에서 인자·옵션·환경변수 값은 절대 내보내지 않고 실행 파일명(basename)만 안전하게 추출한다.
 * 이스케이프 공백(\ )·미닫힘 따옴표·혼합 인용 등 모호한 셸 구문이 선행하면 fail-closed로 즉시 null을 반환한다.
 */
function extractCommandName(command: string): string | null {
  let rest = command.trimStart();
  while (rest.length > 0) {
    const m = STRICT_ENV_ASSIGN.exec(rest);
    if (m) {
      rest = rest.slice(m[0].length).trimStart();
      continue;
    }
    // 선행 환경변수 할당 모양(NAME=…)인데 엄격한 비모호 패턴에 안 맞으면(예: TOKEN=A\ B, 미닫힘/혼합 따옴표) fail-closed
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rest)) return null;
    break;
  }
  if (!rest) return null;
  let rawToken: string;
  if (rest[0] === '"' || rest[0] === "'") {
    const q = rest[0];
    const close = rest.indexOf(q, 1);
    if (close < 0) return null;
    const after = rest[close + 1];
    if (after !== undefined && after !== " " && after !== "\t") return null;
    rawToken = rest.slice(1, close);
  } else {
    const ws = rest.search(/\s/);
    rawToken = ws < 0 ? rest : rest.slice(0, ws);
  }
  if (!rawToken || /[\\:@=?&;|$`<>(){}'"]/.test(rawToken)) return null;
  const base = rawToken.slice(rawToken.lastIndexOf("/") + 1);
  if (base === "." || base === "..") return null;
  return SAFE_COMMAND_NAME.test(base) ? base : null;
}

/** schedules.spec_json에서 민감하지 않은 요약 정보만 허용 목록으로 꺼낸다. 원문 spec_json·명령 인자·비밀 값은 절대 노출하지 않는다. */
function safeScheduleSpec(specJson: string | null): Record<string, unknown> {
  const parsed = parseJson(specJson);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { workflow: null, agents: [], notify: null, input_keys: [], has_command: false, command_name: null };
  }
  const s = parsed as Record<string, unknown>;
  const workflow = typeof s.workflow === "string" && s.workflow.trim() ? cleanOpsText(s.workflow.trim(), 120) : null;
  const agents = Array.isArray(s.agents) ? s.agents.filter((a): a is string => typeof a === "string" && a.length > 0).slice(0, 10) : [];
  const notify = typeof s.notify === "boolean" ? s.notify : null;
  const inputKeys = s.inputs && typeof s.inputs === "object" && !Array.isArray(s.inputs)
    ? Object.keys(s.inputs as Record<string, unknown>).slice(0, 20)
    : [];
  const rawCmd = typeof s.command === "string" ? s.command.trim() : "";
  return {
    workflow,
    agents,
    notify,
    input_keys: inputKeys,
    has_command: rawCmd.length > 0,
    command_name: rawCmd ? extractCommandName(rawCmd) : null,
  };
}

/** 내장 스케줄 목록(schedules) + 각 스케줄의 최근 schedule_runs(최대 5건). 내부 실행권 토큰(owner_token)과 민감 spec 값은 제외한다. */
export function listSchedules(db: Db): Record<string, unknown> {
  interface RawScheduleRow {
    id: string;
    name: string;
    kind: string;
    cron: string | null;
    every_minutes: number | null;
    run_at: number | null;
    jitter_sec: number;
    enabled: number;
    silent_token: string | null;
    spec_json: string;
    last_run_at: number | null;
    next_run_at: number | null;
    last_status: string | null;
    last_summary: string | null;
    updated_at: number;
    definition: string | null;
  }
  interface RawScheduleRun {
    id: string;
    slot_at: number | null;
    status: string;
    mission_id: string | null;
    mission_status: string | null;
    output_summary: string | null;
    error: string | null;
    started_at: number;
    finished_at: number | null;
  }
  const rows = db.prepare(`SELECT s.id, s.name, s.kind, s.cron, s.every_minutes, s.run_at, s.jitter_sec, s.enabled, s.silent_token, s.spec_json,
      s.last_run_at, s.next_run_at, s.last_status, s.last_summary, s.updated_at, u.spec_json AS definition
      FROM schedules s LEFT JOIN user_schedules u ON u.id = s.id ORDER BY s.enabled DESC, s.name ASC, s.id ASC`).all() as unknown as RawScheduleRow[];
  const recentStmt = db.prepare(`SELECT r.id, r.slot_at, r.status, r.mission_id, m.status AS mission_status, r.output_summary, r.error, r.started_at, r.finished_at
      FROM schedule_runs r LEFT JOIN missions m ON m.id = r.mission_id
      WHERE r.schedule_id=? ORDER BY r.started_at DESC, r.id DESC LIMIT 5`);

  let enabledCount = 0;
  let failedCount = 0;
  const schedules = rows.map((row) => {
    const enabled = Boolean(row.enabled);
    if (enabled) enabledCount++;
    if (row.last_status === "failed") failedCount++;
    const runs = (recentStmt.all(row.id) as unknown as RawScheduleRun[]).map((run) => ({
      id: run.id,
      slot_at: run.slot_at,
      status: run.status,
      mission_id: run.mission_id,
      mission_status: run.mission_status,
      output_summary: run.output_summary ? redactViewText(run.output_summary) : null,
      error: run.error ? redactViewText(run.error) : null,
      started_at: run.started_at,
      finished_at: run.finished_at,
    }));
    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      cron: row.cron,
      every_minutes: row.every_minutes,
      run_at: row.run_at,
      jitter_sec: Number(row.jitter_sec),
      enabled,
      silent_token: row.silent_token,
      spec: safeScheduleSpec(row.spec_json),
      last_run_at: row.last_run_at,
      next_run_at: row.next_run_at,
      last_status: row.last_status,
      last_summary: row.last_summary ? redactViewText(row.last_summary) : null,
      updated_at: row.updated_at,
      // API로 만든 예약만: 만든 쪽이 보낸 본문 그대로(PUT으로 다시 보낼 수 있다)
      definition: row.definition === null ? null : (JSON.parse(row.definition) as unknown),
      recent_runs: runs,
    };
  });

  return {
    schedules,
    counts: {
      total: schedules.length,
      enabled: enabledCount,
      disabled: schedules.length - enabledCount,
      failed: failedCount,
    },
  };
}

const SMS_STATUSES = new Set(["pending", "triaged", "replied", "dismissed", "suppressed", "need_reply", "all"]);

/**
 * 문자 수신함 읽기 전용 조회(sms_messages + 최근 sms_replies 상태).
 *  - body_redacted만 노출하며 otp_blocked=1인 행은 본문·요약·초안을 모두 null로 비워 차단 배지만 표시한다.
 */
export function listSmsMessages(db: Db, o: { status?: string; limit?: number } = {}): Record<string, unknown> {
  const status = o.status ?? "all";
  if (!SMS_STATUSES.has(status)) {
    throw new QueryError("bad_status", "status는 pending, triaged, replied, dismissed, suppressed, need_reply, all 중 하나입니다");
  }
  const limit = o.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new QueryError("bad_limit", "limit은 1~200 정수입니다");

  let where = "";
  const args: (string | number)[] = [];
  if (status === "need_reply") {
    where = "WHERE need_reply = 1 AND triage_status IN ('pending','triaged') AND otp_blocked = 0";
  } else if (status !== "all") {
    where = "WHERE triage_status = ?";
    args.push(status);
  }
  args.push(limit);

  interface RawSmsRow {
    id: string;
    sender: string;
    sender_label: string | null;
    received_at: number;
    body_redacted: string;
    otp_blocked: number;
    category: string;
    triage_status: string;
    need_reply: number;
    urgency: string | null;
    summary: string | null;
    draft_reply: string | null;
    triage_mission_id: string | null;
    notified_at: number | null;
    reminded_at: number | null;
    updated_at: number;
  }
  interface RawReplyRow {
    id: string;
    status: string;
    approved_by: string;
    sent_at: number | null;
    error: string | null;
  }

  const rows = db.prepare(`SELECT id, sender, sender_label, received_at, body_redacted, otp_blocked, category, triage_status,
      need_reply, urgency, summary, draft_reply, triage_mission_id, notified_at, reminded_at, updated_at
      FROM sms_messages ${where} ORDER BY received_at DESC, id DESC LIMIT ?`).all(...args) as unknown as RawSmsRow[];

  const latestReplyStmt = db.prepare(`SELECT id, status, approved_by, sent_at, error
      FROM sms_replies WHERE sms_id=? ORDER BY created_at DESC, updated_at DESC, rowid DESC LIMIT 1`);

  const countsRow = db.prepare(`SELECT
      coalesce(sum(need_reply = 1 AND triage_status IN ('pending','triaged') AND otp_blocked = 0), 0) AS need_reply,
      coalesce(sum(triage_status = 'pending'), 0) AS pending,
      coalesce(sum(triage_status = 'triaged'), 0) AS triaged,
      coalesce(sum(triage_status = 'replied'), 0) AS replied,
      coalesce(sum(triage_status = 'suppressed'), 0) AS suppressed,
      coalesce(sum(triage_status = 'dismissed'), 0) AS dismissed,
      coalesce(sum(otp_blocked = 1), 0) AS otp_blocked,
      count(*) AS total
      FROM sms_messages`).get() as Record<string, number>;

  const messages = rows.map((row) => {
    const otpBlocked = Boolean(row.otp_blocked);
    const reply = latestReplyStmt.get(row.id) as RawReplyRow | undefined;
    return {
      id: row.id,
      sender: row.sender,
      sender_label: row.sender_label,
      received_at: row.received_at,
      body_redacted: otpBlocked ? null : redactViewText(row.body_redacted),
      otp_blocked: otpBlocked,
      category: row.category,
      triage_status: row.triage_status,
      need_reply: Boolean(row.need_reply) && !otpBlocked,
      urgency: row.urgency ?? "normal",
      summary: otpBlocked ? null : row.summary ? redactViewText(row.summary) : null,
      draft_reply: otpBlocked ? null : row.draft_reply ? redactViewText(row.draft_reply) : null,
      triage_mission_id: row.triage_mission_id,
      notified_at: row.notified_at,
      reminded_at: row.reminded_at,
      updated_at: row.updated_at,
      latest_reply: reply
        ? {
            id: reply.id,
            status: reply.status,
            approved_by: reply.approved_by,
            sent_at: reply.sent_at,
            error: reply.error ? redactViewText(reply.error) : null,
          }
        : null,
    };
  });

  return {
    messages,
    counts: {
      need_reply: Number(countsRow.need_reply ?? 0),
      pending: Number(countsRow.pending ?? 0),
      triaged: Number(countsRow.triaged ?? 0),
      replied: Number(countsRow.replied ?? 0),
      suppressed: Number(countsRow.suppressed ?? 0),
      dismissed: Number(countsRow.dismissed ?? 0),
      otp_blocked: Number(countsRow.otp_blocked ?? 0),
      total: Number(countsRow.total ?? 0),
    },
  };
}

/** 라우팅 결정(최근 것부터, 커서는 결정 ID)과 요약. route_decisions에 지금 있는 열을 그대로 보낸다. */
export function listRouteDecisions(db: Db, o: { cursor?: string; limit?: number } = {}): Record<string, unknown> {
  const limit = o.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new QueryError("bad_limit", "limit은 1~200 정수입니다");
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (o.cursor) {
    const c = db.prepare("SELECT created_at, id FROM route_decisions WHERE id=?").get(o.cursor) as { created_at: number; id: string } | undefined;
    if (!c) throw new QueryError("bad_cursor", "cursor가 가리키는 결정이 없습니다");
    where.push("(created_at < ? OR (created_at = ? AND id < ?))");
    args.push(c.created_at, c.created_at, c.id);
  }
  const rows = db.prepare(`SELECT * FROM route_decisions ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...args, limit + 1) as Record<string, unknown>[];
  const page = rows.slice(0, limit).map(expandJson);
  const columns = (db.prepare("SELECT name FROM pragma_table_info('route_decisions')").all() as { name: string }[]).map((c) => c.name);
  const byDecider = db.prepare("SELECT decided_by, count(*) AS n FROM route_decisions GROUP BY decided_by").all() as { decided_by: string; n: number }[];
  const total = byDecider.reduce((s, r) => s + r.n, 0);
  return {
    decisions: page,
    next_cursor: rows.length > limit ? String(page[page.length - 1]!.id) : null,
    columns,
    summary: { total, by_decided_by: byDecider, fallback_rate: total ? (byDecider.find((r) => r.decided_by === "fallback")?.n ?? 0) / total : null },
  };
}

/** 에이전트 가용성·쿨다운과 최근 한도 이벤트 */
export function agentHealth(db: Db): Record<string, unknown> {
  return {
    agents: db.prepare("SELECT * FROM agent_health ORDER BY agent, model").all(),
    quota_events: db.prepare("SELECT id, agent, model, at, kind, attempt_id, detail FROM quota_events ORDER BY id DESC LIMIT 20").all(),
  };
}

/** 워크플로우 한 버전: 목록 항목 + YAML 원문 */
export function getWorkflowDef(db: Db, id: string, version: number): (WorkflowInfo & { yaml: string }) | null {
  const row = db.prepare("SELECT yaml FROM workflow_defs WHERE id=? AND version=?").get(id, version) as { yaml: string } | undefined;
  if (!row) return null;
  const info = listWorkflowDefs(db).find((w) => w.id === id && w.version === version);
  return info ? { ...info, yaml: row.yaml } : null;
}

export type RerunResult = SubmitResult | { ok: false; kind: "not_found" | "not_rerunnable"; errors: string[] };

/**
 * 다시 실행(설계 8.2): 같은 워크플로우 ID·버전·입력으로 새 미션을 접수한다. 사다리는 원래 미션이 고정한 정책 묶음의 사다리를 쓴다.
 * one-shot(adhoc) 미션은 워크플로우 접수 경로가 아니므로 거부한다. 새 미션에는 mission.rerun 이벤트로 원래 미션을 남긴다.
 */
export function rerunMission(
  runner: Runner,
  id: string,
  source: "web" | "slack" = "web",
  slack?: { channel: string; user: string; threadTs?: string },
): RerunResult {
  const db = runner.db;
  const m = db.prepare("SELECT workflow_id, workflow_ver, title, inputs_json, bundle_id FROM missions WHERE id=?").get(id) as
    | { workflow_id: string; workflow_ver: number; title: string | null; inputs_json: string; bundle_id: string | null }
    | undefined;
  if (!m) return { ok: false, kind: "not_found", errors: [`미션 없음: ${id}`] };
  if (m.workflow_id === "adhoc") return { ok: false, kind: "not_rerunnable", errors: ["one-shot 미션은 다시 실행을 지원하지 않습니다"] };
  const raw = JSON.parse(m.inputs_json) as Record<string, unknown>;
  const inputs = Object.create(null) as Record<string, string>;
  for (const [k, v] of Object.entries(raw ?? {})) if (v !== null && v !== undefined) inputs[k] = typeof v === "string" ? v : String(v);
  let agents: string[] | undefined;
  if (m.bundle_id) {
    const b = db.prepare("SELECT manifest_json FROM policy_bundles WHERE id=?").get(m.bundle_id) as { manifest_json: string } | undefined;
    const ladder = b ? (JSON.parse(b.manifest_json) as { router?: { ladder?: unknown } }).router?.ladder : undefined;
    if (Array.isArray(ladder) && ladder.every((a) => typeof a === "string") && ladder.length) agents = ladder as string[];
  }
  return submitMission(runner, {
    workflow: m.workflow_id,
    version: m.workflow_ver,
    inputs,
    source,
    rerunOf: id,
    ...(slack ? { slack } : {}),
    ...(agents ? { agents } : {}),
    ...(m.title ? { title: m.title } : {}),
  });
}
