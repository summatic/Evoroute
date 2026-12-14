import { makeRedactor, type Redactor } from "../slack/redact.js";

/**
 * 운영 경로 공통 비밀·URL 마스킹(mission-8 ops-scheduler).
 *
 *  - Slack 토큰(xox?-…, xapp-…), URL(http/https/ws/wss)뿐 아니라 주요 AI·클라우드·GitHub API 키,
 *    Bearer 토큰, KEY=VALUE 형태, 그리고 마스킹 시점 process.env의 민감 키 실제 값(8자 이상)을 가린다.
 *  - 환경변수 값은 모듈 로드 시점이 아니라 호출 시점에 읽어, 실행 중 주입된 비밀도 놓치지 않는다.
 *  - 모든 저장·로그·전송 문자열은 길이를 자르기 전에 이 함수를 거친다.
 */

const SENSITIVE_ENV_KEY = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL|AUTH)$/i;

const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /sk-(?:proj-)?[A-Za-z0-9_-]{16,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /gh[pousr]_[A-Za-z0-9_]{16,}/g,
  /github_pat_[A-Za-z0-9_]{16,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
];

const ENV_ASSIGN_SECRET = /((?:ANTHROPIC|OPENAI|GEMINI|GOOGLE|SLACK|GITHUB|AWS|EVOROUTE)[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)\s*[:=]\s*["']?)[^\s"',;)}\]]+/gi;

const BASE_REDACT = makeRedactor();

function collectRuntimeEnvSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== "string" || v.length < 8) continue;
    if (SENSITIVE_ENV_KEY.test(k)) out.push(v);
  }
  // 긴 값부터 치환해 부분 문자열 충돌을 피한다.
  out.sort((a, b) => b.length - a.length);
  return out;
}

/** 비밀·토큰·URL을 가린다. extraSecrets와 현재 process.env의 민감 값을 호출 시점에 반영한다. */
export function redactOpsText(text: string, extraSecrets: readonly string[] = []): string {
  let out = BASE_REDACT(text);
  for (const s of extraSecrets) {
    if (s.length >= 8) out = out.split(s).join("[redacted]");
  }
  for (const s of collectRuntimeEnvSecrets()) {
    out = out.split(s).join("[redacted]");
  }
  out = out.replace(ENV_ASSIGN_SECRET, "$1[redacted]");
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (m) => (m.toLowerCase().startsWith("bearer") ? "Bearer [redacted]" : "[redacted]"));
  }
  return out;
}

/** 마스킹 → 제어문자 제거 → 글자 수 절단 순서로 정리한다(절단 전 마스킹 불변식). */
export function cleanOpsText(text: string, max: number, extraSecrets: readonly string[] = []): string {
  const cleaned = redactOpsText(text, extraSecrets).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  const chars = Array.from(cleaned);
  return chars.length <= max ? cleaned : `${chars.slice(0, max).join("")}…`;
}

function redactValue(value: unknown, extraSecrets: readonly string[], depth = 0): unknown {
  if (depth > 8) return "[depth_limit]";
  if (typeof value === "string") return redactOpsText(value, extraSecrets);
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Error) return { name: value.name, message: redactOpsText(value.message, extraSecrets) };
  if (Array.isArray(value)) return value.map((v) => redactValue(v, extraSecrets, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_ENV_KEY.test(k) && typeof v === "string" ? "[redacted]" : redactValue(v, extraSecrets, depth + 1);
    }
    return out;
  }
  return redactOpsText(String(value), extraSecrets);
}

/**
 * 객체/배열의 필드 값을 먼저 마스킹한 뒤 직렬화한다.
 * 길이 상한을 넘겨도 깨진 JSON 문자열 대신 유효한 JSON 요약 객체로 저장한다.
 */
export function redactOpsJson(value: unknown, maxChars = 4_000, extraSecrets: readonly string[] = []): string {
  const safe = redactValue(value, extraSecrets);
  const raw = JSON.stringify(safe);
  const chars = Array.from(raw);
  if (chars.length <= maxChars) return raw;
  const previewBudget = Math.max(32, maxChars - 64);
  return JSON.stringify({ truncated: true, preview: `${chars.slice(0, previewBudget).join("")}…` });
}

/** 기존 Redactor(예: SlackBridge 키체인 토큰 redactor)와 운영 redactor를 합성한다. */
export function combineOpsRedactor(base?: Redactor): Redactor {
  return (text: string) => redactOpsText(base ? base(text) : text);
}
