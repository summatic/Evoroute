import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { launched } from "../launcher.js";
import { readText, runFile } from "../runner/files.js";
import { isSensitive, maskCodes, redactBody, sanitizeForPrompt } from "../security/redact-ingress.js";
import { BASE_GIT_CONFIG_OVERRIDES, buildGitEnv, validateLocalGitConfigList } from "./verify.js";

/**
 * 재시도·승격·이어달리기 프롬프트에 붙이는 글(설계 5.3, v1.3 Stage 0). LLM 호출 없이 템플릿으로 만든다.
 *  - 같은 에이전트 재시도: "직전 실패: <요약>"
 *  - 승격: 인계 메모(한 것, 실패 이유, 하지 말 것, 직전 term.log 끝 40줄)
 *  - 한도 도달 이어달리기: 이어달리기 메모(하드닝 비동기 git status/diff --stat, 직전 부분 출력, term.log 끝부분)
 *
 * 보안 경계:
 *  - 작업 폴더의 git 실행은 verify.ts의 하드닝 환경·허용 목록(.git/config fail-closed) + --no-optional-locks·
 *    --no-ext-diff·--no-textconv로 보호해 악성 core.fsmonitor/filter/textconv 실행을 차단한다.
 *  - git 파일 경로·요약은 비밀·토큰·URL 마스킹(redactBody)만 적용해 파일명(예: src/code/stage0.ts)을 보존하고,
 *    부분 출력·term.log·오류 요약은 줄 단위 OTP/금융 마스킹 + 비밀 마스킹 + 코드펜스/헤더/구분자 중화를 적용한다.
 */

export interface PastAttempt {
  id: string;
  agent: string;
  reason: string;
  failClass: string | null;
  /** 실패 요약(검증 결과나 오류 문구) */
  failure: string;
  /** 최종 출력(없으면 빈 문자열) */
  output: string;
  runDir: string;
}

export interface ResumeAttempt extends PastAttempt {
  model?: string | null;
  workspace?: string;
}

export const RESUME_HANDOFF_HEADER = "## 이어달리기 메모";

const OUTPUT_LIMIT = 400;
const RESUME_OUTPUT_LIMIT = 1_500;
const RESUME_GIT_LIMIT = 2_000;
const RESUME_TERM_LIMIT = 4_000;
const TERM_TAIL_LINES = 40;
const GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER = 256 * 1024;

/** tmux pipe-pane 로그의 제어 문자를 지운다. */
export function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/\r(?!\n)/g, "\n")
    .replace(/\r/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

export function termTail(runDir: string, lines = TERM_TAIL_LINES): string {
  const text = stripAnsi(readText(runFile(runDir, "term"), 256 * 1024));
  const all = text.split("\n");
  while (all.length && !all[all.length - 1]!.trim()) all.pop();
  return all.slice(-lines).join("\n");
}

/** 줄 단위로 OTP·2FA·금융 민감 줄만 코드를 가려 일반 코드·빌드 로그의 영숫자 식별자 오탐을 막는다. */
function maskSensitiveLines(text: string): string {
  return text
    .split("\n")
    .map((line) => (isSensitive(line) ? maskCodes(line) : line))
    .join("\n");
}

/**
 * 프롬프트에 삽입되는 비신뢰 동적 텍스트의 코드펜스 탈출·섹션 헤더 스푸핑·구분자 주입을 중화한다.
 *  - `<untrusted...>`·`<`/`>`·`{{`/`}}` 중화(sanitizeForPrompt)
 *  - 3개 이상 연속 백틱/틸드(``` / ~~~)를 '''로 치환해 코드펜스 조기 종료 차단
 *  - 줄 첫 마크다운 헤더(#…)·구분선(---/===) 앞에 `| `를 붙여 지시·이어달리기 마커 스푸핑 차단
 */
function neutralizeEmbeddedText(text: string, max: number): string {
  const safe = sanitizeForPrompt(text, max)
    .replace(/`{3,}/g, "'''")
    .replace(/~{3,}/g, "'''")
    .split("\n")
    .map((line) => line.replace(/^([ \t]*)(#{1,6}(?:\s|$)|-{3,}|={3,})/, "$1| $2"))
    .join("\n");
  return safe.trim();
}

/** git 경로·diff --stat 구간: 파일명 보존을 위해 비밀·토큰·URL 마스킹(redactBody)과 인젝션 중화만 적용한다. */
function sanitizeGitSection(text: string, max: number): string {
  return neutralizeEmbeddedText(redactBody(text, max), max);
}

/** 출력·term.log·오류 요약 구간: 줄 단위 OTP/금융 마스킹 → 비밀·토큰·URL 마스킹 → 인젝션 중화. */
function sanitizeLogSection(text: string, max: number): string {
  return neutralizeEmbeddedText(redactBody(maskSensitiveLines(text), max), max);
}

export function retryNote(last: PastAttempt): string {
  const failure = sanitizeLogSection(last.failure || "(요약 없음)", 600);
  return `---\n직전 실패: [${last.failClass ?? "?"}] ${failure}\n같은 방식으로 실패하지 않도록 고쳐서 다시 하라.`;
}

export function handoffMemo(stepId: string, past: readonly PastAttempt[], nextAgent: string): string {
  const last = past[past.length - 1]!;
  const done = past.map((p) => {
    const out = p.output.trim() ? sanitizeLogSection(p.output, OUTPUT_LIMIT).replace(/\n/g, "\n    ") : "(출력 없음)";
    return `- ${p.id} ${p.agent} (${p.reason}): 실패 [${p.failClass ?? "?"}]\n    출력: ${out}`;
  });
  const dont = new Map<string, number>();
  for (const p of past) {
    const k = `[${p.failClass ?? "?"}] ${sanitizeLogSection(p.failure || "(요약 없음)", 200)}`;
    dont.set(k, (dont.get(k) ?? 0) + 1);
  }
  const tailText = sanitizeLogSection(termTail(last.runDir), RESUME_TERM_LIMIT);
  const lastFailure = sanitizeLogSection(last.failure || "(요약 없음)", 800);
  return [
    "---",
    `## 인계 메모 (단계 ${stepId}: 이전 시도 ${past.length}회 실패, 이제 ${nextAgent}가 맡는다)`,
    "### 지금까지 한 것",
    ...done,
    "### 실패 이유",
    `[${last.failClass ?? "?"}] ${lastFailure}`,
    "### 하지 말 것",
    ...[...dont].map(([k, n]) => `- 이 실패를 되풀이하지 말 것${n > 1 ? ` (${n}회 반복)` : ""}: ${k}`),
    `### 직전 term.log 끝 ${TERM_TAIL_LINES}줄`,
    "```",
    tailText || "(비어 있음)",
    "```",
  ].join("\n");
}

type GitRunResult =
  | { ok: true; stdout: string }
  | { ok: false; kind: "not_repo" | "timeout" | "max_buffer" | "error"; stderr: string };

function runHardenedGitAsync(
  cwd: string,
  env: NodeJS.ProcessEnv,
  args: string[],
  opts: { timeoutMs?: number; maxBuffer?: number } = {},
): Promise<GitRunResult> {
  const timeout = opts.timeoutMs ?? GIT_TIMEOUT_MS;
  const maxBuffer = opts.maxBuffer ?? GIT_MAX_BUFFER;
  return new Promise((resolve) => {
    const [cmd, argv] = launched("git", ["--no-optional-locks", ...args]);
    execFile(
      cmd,
      argv,
      { cwd, env, encoding: "utf8", timeout, maxBuffer },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, stdout });
          return;
        }
        const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
        const msg = (stderr || err.message || "").trim();
        if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || /maxBuffer/i.test(msg)) {
          resolve({ ok: false, kind: "max_buffer", stderr: msg });
        } else if (e.killed || e.code === "ETIMEDOUT" || e.signal === "SIGTERM") {
          resolve({ ok: false, kind: "timeout", stderr: msg });
        } else if (/not a git repository/i.test(msg)) {
          resolve({ ok: false, kind: "not_repo", stderr: msg });
        } else {
          resolve({ ok: false, kind: "error", stderr: msg });
        }
      },
    );
  });
}

function formatGitFailure(kind: "not_repo" | "timeout" | "max_buffer" | "error"): string {
  switch (kind) {
    case "timeout":
      return "(Git 조회 시간 초과)";
    case "max_buffer":
      return "(Git 출력 상한 초과)";
    default:
      return "(Git 조회 실패)";
  }
}

function listWorkspaceFiles(workspace: string): { status: string; diffStat: string } {
  try {
    const entries = fs.readdirSync(workspace).filter((name) => !name.startsWith(".")).sort();
    const preview = entries.slice(0, 30);
    const suffix = entries.length > 30 ? `\n… 외 ${entries.length - 30}개` : "";
    return {
      status: preview.length ? `(Git 저장소 아님 · 작업 폴더 파일)\n${preview.join("\n")}${suffix}` : "(Git 저장소 아님 · 파일 없음)",
      diffStat: "(Git 저장소 아님)",
    };
  } catch {
    return { status: "(작업 폴더를 읽지 못함)", diffStat: "(변경 요약 없음)" };
  }
}

export interface ResumeMemoOptions {
  workspace?: string;
  termLines?: number;
  gitTimeoutMs?: number;
  gitMaxBuffer?: number;
}

async function collectWorkspaceSummary(workspace?: string, opts: ResumeMemoOptions = {}): Promise<{ status: string; diffStat: string }> {
  if (!workspace || !fs.existsSync(workspace)) {
    return { status: "(작업 폴더 없음)", diffStat: "(변경 요약 없음)" };
  }
  let realWorkspace: string;
  try {
    realWorkspace = fs.realpathSync(workspace);
    if (!fs.statSync(realWorkspace).isDirectory()) {
      return { status: "(작업 경로가 폴더가 아님)", diffStat: "(변경 요약 없음)" };
    }
  } catch {
    return { status: "(작업 폴더를 읽지 못함)", diffStat: "(변경 요약 없음)" };
  }

  const parentDir = path.dirname(realWorkspace);
  const ceilingDir = parentDir !== realWorkspace ? parentDir : undefined;
  const safeEnv = buildGitEnv(ceilingDir, BASE_GIT_CONFIG_OVERRIDES);
  const gitOpts = { timeoutMs: opts.gitTimeoutMs ?? GIT_TIMEOUT_MS, maxBuffer: opts.gitMaxBuffer ?? GIT_MAX_BUFFER };

  const inside = await runHardenedGitAsync(realWorkspace, safeEnv, ["rev-parse", "--is-inside-work-tree"], gitOpts);
  if (!inside.ok) {
    if (inside.kind === "not_repo") return listWorkspaceFiles(realWorkspace);
    const reason = formatGitFailure(inside.kind);
    return { status: reason, diffStat: reason };
  }
  if (inside.stdout.trim() !== "true") {
    return listWorkspaceFiles(realWorkspace);
  }

  // .git/config를 fail-closed 허용 목록으로 먼저 검사해 악성 core.fsmonitor·filter·diff.external·textconv·include 실행을 차단한다.
  const cfgList = await runHardenedGitAsync(realWorkspace, safeEnv, ["config", "--local", "--no-includes", "-z", "--list"], gitOpts);
  if (!cfgList.ok) {
    const reason = formatGitFailure(cfgList.kind);
    return { status: reason, diffStat: reason };
  }
  const checked = validateLocalGitConfigList(cfgList.stdout);
  if (!checked.ok) {
    const blocked = "(안전하지 않은 로컬 .git/config 감지 — Git 조회 생략)";
    return { status: blocked, diffStat: blocked };
  }

  const [statusRes, unstagedRes, stagedRes] = await Promise.all([
    runHardenedGitAsync(realWorkspace, safeEnv, ["status", "--short", "--untracked-files=normal"], gitOpts),
    runHardenedGitAsync(realWorkspace, safeEnv, ["diff", "--no-ext-diff", "--no-textconv", "--stat"], gitOpts),
    runHardenedGitAsync(realWorkspace, safeEnv, ["diff", "--no-ext-diff", "--no-textconv", "--cached", "--stat"], gitOpts),
  ]);

  const statusText = statusRes.ok ? (statusRes.stdout.trim() || "(변경 없음)") : formatGitFailure(statusRes.kind);
  const diffParts: string[] = [];
  if (unstagedRes.ok) {
    if (unstagedRes.stdout.trim()) diffParts.push(unstagedRes.stdout.trim());
  } else {
    diffParts.push(formatGitFailure(unstagedRes.kind));
  }
  if (stagedRes.ok) {
    if (stagedRes.stdout.trim()) diffParts.push(`[staged]\n${stagedRes.stdout.trim()}`);
  } else {
    diffParts.push(`[staged] ${formatGitFailure(stagedRes.kind)}`);
  }

  return {
    status: statusText,
    diffStat: diffParts.join("\n") || "(변경 요약 없음)",
  };
}

/**
 * 한도 도달(limited) 중단 시 다음 모델/에이전트에게 작업을 이어 넘기는 메모.
 * 하드닝 비동기 git status/diff --stat, 부분 출력, term.log 끝부분을 요약하며
 * 비밀·토큰·URL 마스킹, 줄 단위 OTP 마스킹, 프롬프트 인젝션 중화를 적용한다.
 */
export async function resumeHandoffMemo(
  stepId: string,
  last: ResumeAttempt,
  nextCandidate: string,
  opts: ResumeMemoOptions = {},
): Promise<string> {
  const fromLabel = last.model ? `${last.agent}/${last.model}` : last.agent;
  const termLines = opts.termLines ?? TERM_TAIL_LINES;
  const ws = await collectWorkspaceSummary(opts.workspace ?? last.workspace, opts);
  const failure = sanitizeLogSection(last.failure || "(요약 없음)", 600);
  const gitStatus = sanitizeGitSection(ws.status, RESUME_GIT_LIMIT);
  const gitDiffStat = sanitizeGitSection(ws.diffStat, RESUME_GIT_LIMIT);
  const partialOutput = last.output.trim() ? sanitizeLogSection(last.output, RESUME_OUTPUT_LIMIT) : "(부분 출력 없음)";
  const tailText = sanitizeLogSection(termTail(last.runDir, termLines), RESUME_TERM_LIMIT);

  return [
    "---",
    `${RESUME_HANDOFF_HEADER} (단계 ${stepId}: ${fromLabel} 한도 도달로 중단, 이제 ${nextCandidate}가 이어받는다)`,
    "직전 모델이 작업 도중 사용량 한도(limited)에 도달해 중단되었다. 같은 작업 폴더를 그대로 이어받았으므로 이미 완료된 변경을 되돌리거나 중복 작업하지 말고 남은 작업부터 이어서 완료하라.",
    "### 중단 사유",
    `[${last.failClass ?? "limited"}] ${failure}`,
    "### 작업 폴더 변경 상태 (git status --short)",
    "```",
    gitStatus || "(변경 없음)",
    "```",
    "### 작업 폴더 변경 요약 (git diff --stat)",
    "```",
    gitDiffStat || "(변경 요약 없음)",
    "```",
    "### 직전 부분 출력",
    "```",
    partialOutput,
    "```",
    `### 직전 term.log 끝 ${termLines}줄`,
    "```",
    tailText || "(비어 있음)",
    "```",
  ].join("\n");
}

/**
 * 연속 limited 전환 시 이전 이어달리기 메모는 최신 것으로 교체해 중첩 폭증을 막고,
 * 앞선 일반 실패 메모(retryNote·handoffMemo)가 있었다면 그 맥락은 유지한다.
 */
export function mergeResumeHandoff(previousHandoff: string | null | undefined, resumeMemo: string): string {
  if (!previousHandoff?.trim()) return resumeMemo;
  const marker = `---\n${RESUME_HANDOFF_HEADER}`;
  const idx = previousHandoff.indexOf(marker);
  const base = (idx >= 0 ? previousHandoff.slice(0, idx) : previousHandoff).trimEnd();
  return base ? `${base}\n\n${resumeMemo}` : resumeMemo;
}

/**
 * 이미 생성된 이어달리기 메모의 인수 대상 모델/에이전트 이름만 메모리에서 갱신한다.
 * prepareNext()의 SQLite 쓰기 트랜잭션 안에서 git 프로세스를 다시 띄우지 않기 위해 사용한다.
 */
export function retargetResumeHandoff(handoff: string | null, nextCandidate: string): string | null {
  if (!handoff || !handoff.includes(RESUME_HANDOFF_HEADER)) return handoff;
  return handoff.replace(
    /(## 이어달리기 메모 \(단계 [^)]+, 이제 )[^)]+(가 이어받는다\))/,
    (_match, prefix: string, suffix: string) => `${prefix}${nextCandidate}${suffix}`,
  );
}
