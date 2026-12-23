import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentLauncher } from "./launcher.js";
import { LIMIT_KEYS, type Limits, loadLimits } from "./limits.js";
import { parseCron } from "./ops/cron.js";
import { SLACK_CHANNEL_ID, SLACK_USER_ID } from "./slack/policy.js";
import type { MemoryConfig } from "./memory/store.js";

/** 데몬·CLI가 공유하는 경로와 이름. 모두 환경변수로 덮어쓸 수 있다(테스트 격리용). */
export interface Config {
  /** 런타임 데이터 루트. 기본 ~/evoroute */
  home: string;
  dbPath: string;
  /** attempt별 로그·스트림 파일 루트: runs/<미션>/<단계>/<attempt>/ */
  runsDir: string;
  /** 미션별 작업 폴더 루트: work/<미션>/<단계>/ */
  workDir: string;
  /** tmux -L 소켓 이름. 사용자의 일반 tmux와 섞이지 않게 전용 소켓을 쓴다(설계 3.4). */
  tmuxSocket: string;
  /** tmux 서버를 처음 띄울 때 -f 로 주는 설정 파일 */
  tmuxConf: string;
  /** tmux 창 안에서 실행할 이 CLI의 절대 경로 */
  cliPath: string;
  /** 에스컬레이션 사다리(설계 5.3). EVOROUTE_LADDER="agy,codex,claude"로 바꾼다. */
  ladder: string[];
  /** Mention router's swappable planner. Workflow ladder remains independent. */
  orchestrator: { adapter: "cli" | "rules"; ladder: string[] };
  /** Slack attachment intake; absent config keeps it disabled. Secrets remain in vault. */
  ingress: IngressConfig;
  /** 명시적으로 켠 경우에만 Google readonly 수집과 승인된 쓰기를 실행한다. */
  googleEnabled?: boolean;
  /** 5시간 이동창에서 실행을 승인할 최대 횟수. 키는 agent 또는 agent/model. */
  agentBudgets: Record<string, number>;
  allowFull: boolean;
  /** allowFull을 어디서 읽었나. "file"이면 full을 띄우기 직전에 파일을 다시 읽는다(allowFullNow). */
  allowFullSource?: "env" | "file" | "default";
  /** loadConfig 당시의 EVOROUTE_SLACK_ENABLED override(allowFullNow의 config.json 재읽기에 일관되게 전달). */
  slackEnabledOverride?: string;
  /** 에이전트 CLI의 계정 폴더. 비어 있으면 각 CLI의 기본 폴더(~/.claude, ~/.codex)를 쓴다. */
  accounts: AgentAccounts;
  /** 이 인스턴스의 키체인 서비스 이름 앞부분. 기본 evoroute → evoroute-slack, evoroute-google, evoroute-groq */
  keychainPrefix: string;
  /** 바깥에서 이미 샌드박스로 감싼 채 실행 중이다(EVOROUTE_EXTERNAL_SANDBOX=1). Codex 자체 샌드박스를 끈다. */
  externalSandbox: boolean;
  userHome: string;
  protectedPaths: string[];
  limits: Limits;
  /** 데몬 설정(포트·동시 실행). 설정 파일 또는 환경변수 */
  daemon?: { port: number; concurrency: number };
  /** Slack 연동(설계 9장). 토큰은 여기 두지 않는다: 데몬이 시작할 때 macOS 키체인에서만 읽는다(src/slack/tokens.ts). */
  slack?: SlackConfig;
  /** 운영 경보·주기 probe(mission-8). config.json에 ops 블록이 없으면 enabled=false(기존 동작 그대로). */
  ops: OpsConfig;
  /** 내장 스케줄러가 돌릴 일. 없으면 빈 배열 */
  schedules: ScheduleConfig[];
  /** 문자(iMessage/SMS) 연동 설정 계약. 이 노드는 검증·노출만 하고 후속 imsg-bridge가 읽는다 */
  sms: SmsConfig;
  memory: MemoryConfig;
}

export interface AgentAccounts {
  /** CLAUDE_CONFIG_DIR로 넘길 절대 경로 */
  claudeConfigDir?: string;
  /** CODEX_HOME으로 넘길 절대 경로 */
  codexHome?: string;
}

export interface OpsConfig {
  enabled: boolean;
  /** 디스크 여유가 이보다 적으면 disk_low (GB, 기본 2) */
  diskMinGb: number;
  /** 열린 경보를 다시 알리기까지 기다리는 시간(분, 기본 60) */
  alertCooldownMinutes: number;
  /** 0-토큰 헬스체크 간격(초, 기본 60) */
  checkIntervalSeconds: number;
  /** unavailable 에이전트가 있을 때 복구 probe 간격(분, 기본 15) */
  probeRecoveryMinutes: number;
  /** 모두 정상일 때 하루 한 번 정기 probe를 도는 지역 시각(시, 기본 4) */
  probeDailyHour: number;
  checkTailscale: boolean;
  /** 운영 알림을 보낼 Slack 채널. slack.allowed_channels에도 있어야 보낸다. 없으면 DB에만 남긴다 */
  alertChannel: string | null;
}

export type ScheduleKind = "script" | "workflow" | "briefing";

export interface ScheduleConfig {
  id: string;
  name: string;
  kind: ScheduleKind;
  cron: string | null;
  everyMinutes: number | null;
  /** 한 번만 도는 시각(epoch ms) */
  runAt: number | null;
  jitterSec: number;
  enabled: boolean;
  /** 출력이 이 글만이면 조용히 끝낸다(기본 NO_REPLY). 빈 문자열이면 null(침묵 규칙 끔) */
  silentToken: string | null;
  command: string | null;
  workflow: string | null;
  inputs: Record<string, string>;
  agents: string[];
  /** false면 결과 보고를 Slack에 보내지 않는다(실패 경보는 ops_alerts로 남는다) */
  notify: boolean;
}

export interface SmsConfig {
  enabled: boolean;
  contactsFile: string | null;
  remindAfterMinutes: number;
  triageWorkflow: string | null;
  notifyChannel: string | null;
  bridgePollSeconds: number;
}

export interface SlackConfig {
  enabled: boolean;
  /** 명령을 받을 Slack 사용자 ID. 사용자와 채널이 둘 다 목록에 있어야 받는다. 비어 있으면 아무도 못 쓴다. */
  allowedUsers: string[];
  allowedChannels: string[];
}

export interface IngressConfig {
  enabled: boolean;
  stt: { provider: "groq"; model: string; language: string; timeoutMs: number };
}

export const DEFAULT_INGRESS: IngressConfig = {
  enabled: false,
  stt: { provider: "groq", model: "whisper-large-v3-turbo", language: "ko", timeoutMs: 30_000 },
};

export function parseIngressConfig(value: unknown, where = "ingress"): IngressConfig {
  if (value === undefined) return { enabled: false, stt: { ...DEFAULT_INGRESS.stt } };
  const o = plainObject(value, where);
  onlyKeys(o, ["enabled", "stt"], where);
  const s = o.stt === undefined ? {} : plainObject(o.stt, `${where}.stt`);
  onlyKeys(s, ["provider", "model", "language", "timeout_ms"], `${where}.stt`);
  if (s.provider !== undefined && s.provider !== "groq") throw new Error(`${where}.stt.provider는 groq입니다`);
  const model = s.model === undefined ? DEFAULT_INGRESS.stt.model : s.model;
  const language = s.language === undefined ? DEFAULT_INGRESS.stt.language : s.language;
  if (typeof model !== "string" || !/^[A-Za-z0-9][\w.-]{0,99}$/.test(model)) throw new Error(`${where}.stt.model 형식이 올바르지 않습니다`);
  if (typeof language !== "string" || !/^[a-z]{2,8}$/.test(language)) throw new Error(`${where}.stt.language 형식이 올바르지 않습니다`);
  return { enabled: optBool(o, "enabled", where, false), stt: { provider: "groq", model, language,
    timeoutMs: optInt(s, "timeout_ms", `${where}.stt`, 1_000, 120_000, DEFAULT_INGRESS.stt.timeoutMs) } };
}

/**
 * 운영 설정 파일 <EVOROUTE_HOME>/config.json(리뷰 daemon 1라운드 막음 2·권함 3).
 * 접수(CLI·API·Slack)와 실행(데몬, LaunchAgent)이 같은 운영 정책을 읽게 한다. LaunchAgent는 환경변수를 거의 넘기지 않으므로
 * 이 파일이 평소 설정 경로다. 환경변수가 있으면 그쪽이 우선한다(테스트·일회성 덮어쓰기).
 *
 *   { "allow_full": false, "ladder": ["agy","codex","claude"], "limits": { "max_missions_per_hour": 6, … },
 *     "port": 7788, "daemon_concurrency": 1, "tmux_socket": "evoroute",
 *     "slack": { "enabled": true, "allowed_users": ["U…"], "allowed_channels": ["C…"] } }
 *
 * 에이전트가 이 파일을 고쳐 full을 켜지 못하게 설정 보호 대상(config-guard)에 들어 있고, 다른 사용자가 쓸 수 있거나 다른
 * 사용자 소유이거나 일반 파일이 아니면 읽지 않고 오류로 멈춘다.
 */
export const CONFIG_FILE = "config.json";
const CONFIG_KEYS = ["allow_full", "accounts", "keychain_prefix", "ladder", "orchestrator", "ingress", "google", "memory", "limits", "port", "daemon_concurrency", "tmux_socket", "agent_budgets", "slack", "ops", "schedules", "sms"];
/** config.json의 accounts 키와 같은 뜻의 환경변수 */
const ACCOUNT_KEYS = [["claude_config_dir", "EVOROUTE_CLAUDE_CONFIG_DIR"], ["codex_home", "EVOROUTE_CODEX_HOME"]] as const;
const SLACK_KEYS = ["enabled", "allowed_users", "allowed_channels"];
const OPS_KEYS = ["enabled", "disk_min_gb", "alert_cooldown_minutes", "check_interval_seconds", "probe_recovery_minutes", "probe_daily_hour", "check_tailscale", "alert_channel"];
const SCHEDULE_KEYS = ["id", "name", "kind", "cron", "every_minutes", "run_at", "jitter_sec", "enabled", "silent_token", "command", "workflow", "inputs", "agents", "notify"];
const SMS_KEYS = ["enabled", "contacts_file", "remind_after_minutes", "triage_workflow", "notify_channel", "bridge_poll_seconds"];
export const MAX_SCHEDULES = 50;
const SCHEDULE_ID = /^[A-Za-z0-9][\w-]{0,63}$/;
const WORKFLOW_ID = /^[\w.-]{1,128}$/;
const AGENT_NAME = /^[\w-]{1,32}$/;
const MODEL_NAME = /^[A-Za-z0-9_][\w./:-]{0,127}$/;

/** 사다리 항목 정규화 결과. "agent"는 model=null, "agent/model"은 해당 모델로 분리한다. */
export interface CandidateSpec {
  agent: string;
  model: string | null;
}

/** 사다리 항목("agent" 또는 "agent/model")을 파싱한다. 형식이 틀리거나 model='*'이면 null. */
export function tryParseCandidateSpec(raw: string): CandidateSpec | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf("/");
  if (slash < 0) {
    return AGENT_NAME.test(trimmed) ? { agent: trimmed, model: null } : null;
  }
  const agent = trimmed.slice(0, slash);
  const model = trimmed.slice(slash + 1);
  if (!AGENT_NAME.test(agent) || !model || model === "*" || !MODEL_NAME.test(model)) return null;
  return { agent, model };
}

/** 사다리 항목("agent" 또는 "agent/model")을 정규화한다. 잘못된 형식이면 예외를 던진다. */
export function parseCandidateSpec(raw: string): CandidateSpec {
  const parsed = tryParseCandidateSpec(raw);
  if (!parsed) throw new Error(`사다리 항목 형식이 올바르지 않습니다: ${JSON.stringify(raw)} ("agent" 또는 "agent/model" 필요)`);
  return parsed;
}

export function formatCandidateSpec(spec: CandidateSpec): string {
  return spec.model ? `${spec.agent}/${spec.model}` : spec.agent;
}

export function sameCandidate(a: CandidateSpec, b: CandidateSpec): boolean {
  return a.agent === b.agent && (a.model ?? null) === (b.model ?? null);
}

/** 사다리 문자열 배열을 CandidateSpec 배열로 정규화하고 중복을 제거한다. */
export function normalizeLadder(entries: readonly string[]): CandidateSpec[] {
  const seen = new Set<string>();
  const out: CandidateSpec[] = [];
  for (const raw of entries) {
    const spec = parseCandidateSpec(raw);
    const key = formatCandidateSpec(spec);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(spec);
  }
  return out;
}

function plainObject(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${where}는 객체입니다`);
  return value as Record<string, unknown>;
}

function onlyKeys(o: Record<string, unknown>, keys: string[], where: string): void {
  const bad = Object.keys(o).filter((k) => !keys.includes(k));
  if (bad.length) throw new Error(`${where}: 모르는 키 ${bad.join(", ")} (쓸 수 있는 키: ${keys.join(", ")})`);
}

function optBool(o: Record<string, unknown>, k: string, where: string, dflt: boolean): boolean {
  if (o[k] === undefined) return dflt;
  if (typeof o[k] !== "boolean") throw new Error(`${where}.${k}는 true/false입니다`);
  return o[k] as boolean;
}

function optInt(o: Record<string, unknown>, k: string, where: string, min: number, max: number, dflt: number): number {
  const v = o[k];
  if (v === undefined) return dflt;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new Error(`${where}.${k}는 ${min}~${max} 정수입니다`);
  return v;
}

function optChannel(o: Record<string, unknown>, k: string, where: string): string | null {
  const v = o[k];
  if (v === undefined) return null;
  if (typeof v !== "string" || !SLACK_CHANNEL_ID.test(v)) throw new Error(`${where}.${k}는 C·G로 시작하는 Slack 채널 ID입니다(DM 제외)`);
  return v;
}

function optText(o: Record<string, unknown>, k: string, where: string, max: number, re?: RegExp): string | null {
  const v = o[k];
  if (v === undefined) return null;
  if (typeof v !== "string" || !v.trim() || v.length > max || /[\u0000-\u001f\u007f]/.test(v) || (re && !re.test(v))) {
    throw new Error(`${where}.${k}는 ${max}자 이하의 한 줄 문자열입니다${re ? "(허용 모양 밖)" : ""}`);
  }
  return v;
}

export const DEFAULT_OPS: OpsConfig = {
  enabled: false, diskMinGb: 2, alertCooldownMinutes: 60, checkIntervalSeconds: 60, probeRecoveryMinutes: 15, probeDailyHour: 4, checkTailscale: false, alertChannel: null,
};

/** config.json의 ops 블록. 블록이 있으면 enabled 기본값은 true, 없으면(undefined) 꺼진 기본값. */
export function parseOpsConfig(value: unknown, where = "ops"): OpsConfig {
  if (value === undefined) return { ...DEFAULT_OPS };
  const o = plainObject(value, where);
  onlyKeys(o, OPS_KEYS, where);
  const disk = o.disk_min_gb;
  if (disk !== undefined && (typeof disk !== "number" || !Number.isFinite(disk) || disk < 0 || disk > 100_000)) throw new Error(`${where}.disk_min_gb는 0~100000 사이의 GB 숫자입니다`);
  return {
    enabled: optBool(o, "enabled", where, true),
    diskMinGb: (disk as number | undefined) ?? DEFAULT_OPS.diskMinGb,
    alertCooldownMinutes: optInt(o, "alert_cooldown_minutes", where, 1, 10_080, DEFAULT_OPS.alertCooldownMinutes),
    checkIntervalSeconds: optInt(o, "check_interval_seconds", where, 10, 3_600, DEFAULT_OPS.checkIntervalSeconds),
    probeRecoveryMinutes: optInt(o, "probe_recovery_minutes", where, 1, 1_440, DEFAULT_OPS.probeRecoveryMinutes),
    probeDailyHour: optInt(o, "probe_daily_hour", where, 0, 23, DEFAULT_OPS.probeDailyHour),
    checkTailscale: optBool(o, "check_tailscale", where, false),
    alertChannel: optChannel(o, "alert_channel", where),
  };
}

/** config.json의 schedules 배열. 항목마다 모르는 키·타입·범위를 거부하고, 종류에 맞지 않는 키도 거부한다. */
export function parseSchedulesConfig(value: unknown, where = "schedules"): ScheduleConfig[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${where}는 배열입니다`);
  if (value.length > MAX_SCHEDULES) throw new Error(`${where}는 최대 ${MAX_SCHEDULES}개입니다`);
  const seen = new Set<string>();
  return value.map((item, i) => {
    const w = `${where}[${i}]`;
    const o = plainObject(item, w);
    onlyKeys(o, SCHEDULE_KEYS, w);
    if (typeof o.id !== "string" || !SCHEDULE_ID.test(o.id)) throw new Error(`${w}.id는 영문·숫자·_·-로 된 64자 이하 문자열입니다`);
    if (seen.has(o.id)) throw new Error(`${w}.id가 겹칩니다: ${o.id}`);
    seen.add(o.id);
    const kind = o.kind;
    if (kind !== "script" && kind !== "workflow" && kind !== "briefing") throw new Error(`${w}.kind는 script, workflow, briefing 중 하나입니다`);
    if ([o.cron, o.every_minutes, o.run_at].filter((v) => v !== undefined).length !== 1) throw new Error(`${w}: cron, every_minutes, run_at 중 하나만 적습니다`);
    let cron: string | null = null;
    if (o.cron !== undefined) {
      if (typeof o.cron !== "string") throw new Error(`${w}.cron은 문자열입니다`);
      try {
        cron = parseCron(o.cron).source;
      } catch (e) {
        throw new Error(`${w}.cron: ${(e as Error).message}`);
      }
    }
    const everyMinutes = o.every_minutes === undefined ? null : optInt(o, "every_minutes", w, 1, 10_080, 0);
    const runAt = o.run_at === undefined ? null : optInt(o, "run_at", w, 1, 8_640_000_000_000_000, 0);
    const forKind: Record<ScheduleKind, string[]> = { script: ["command"], workflow: ["workflow", "inputs", "agents"], briefing: [] };
    const misplaced = ["command", "workflow", "inputs", "agents"].filter((k) => o[k] !== undefined && !forKind[kind].includes(k));
    if (misplaced.length) throw new Error(`${w}: ${misplaced.join(", ")}는 kind=${kind}에 쓰지 않습니다`);
    let command: string | null = null;
    if (kind === "script") {
      if (typeof o.command !== "string" || !o.command.trim() || o.command.length > 4_096 || o.command.includes("\u0000")) throw new Error(`${w}.command는 4096자 이하의 비지 않은 명령입니다`);
      command = o.command;
    }
    let workflow: string | null = null;
    const inputs = Object.create(null) as Record<string, string>;
    let agents: string[] = [];
    if (kind === "workflow") {
      workflow = optText(o, "workflow", w, 128, WORKFLOW_ID);
      if (!workflow) throw new Error(`${w}.workflow가 필요합니다`);
      if (o.inputs !== undefined) {
        for (const [k, v] of Object.entries(plainObject(o.inputs, `${w}.inputs`))) {
          if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") throw new Error(`${w}.inputs.${k}는 문자열·숫자·true/false입니다`);
          inputs[k] = String(v);
        }
      }
      if (o.agents !== undefined) {
        if (!Array.isArray(o.agents) || !o.agents.length || !o.agents.every((a) => typeof a === "string" && tryParseCandidateSpec(a) !== null)) {
          throw new Error(`${w}.agents는 에이전트 또는 에이전트/모델 이름 배열입니다`);
        }
        agents = [...new Set((o.agents as string[]).map((a) => formatCandidateSpec(parseCandidateSpec(a))))];
      }
    }
    let silentToken: string | null = "NO_REPLY";
    if (o.silent_token !== undefined) {
      if (typeof o.silent_token !== "string" || o.silent_token.length > 64 || (o.silent_token !== "" && !/^\S+$/.test(o.silent_token))) {
        throw new Error(`${w}.silent_token은 공백 없는 64자 이하 문자열입니다(빈 문자열은 침묵 규칙 끔)`);
      }
      silentToken = o.silent_token || null;
    }
    return {
      id: o.id,
      name: optText(o, "name", w, 120) ?? o.id,
      kind,
      cron,
      everyMinutes,
      runAt,
      jitterSec: optInt(o, "jitter_sec", w, 0, 3_600, 60),
      enabled: optBool(o, "enabled", w, true),
      silentToken,
      command,
      workflow,
      inputs,
      agents,
      notify: optBool(o, "notify", w, true),
    };
  });
}

export const DEFAULT_SMS: SmsConfig = { enabled: false, contactsFile: null, remindAfterMinutes: 60, triageWorkflow: null, notifyChannel: null, bridgePollSeconds: 30 };

/** config.json의 sms 블록(후속 imsg-bridge 계약). 여기서는 검증만 한다. */
export function parseSmsConfig(value: unknown, where = "sms"): SmsConfig {
  if (value === undefined) return { ...DEFAULT_SMS };
  const o = plainObject(value, where);
  onlyKeys(o, SMS_KEYS, where);
  return {
    enabled: optBool(o, "enabled", where, false),
    contactsFile: optText(o, "contacts_file", where, 1_024),
    remindAfterMinutes: optInt(o, "remind_after_minutes", where, 1, 10_080, DEFAULT_SMS.remindAfterMinutes),
    triageWorkflow: optText(o, "triage_workflow", where, 128, WORKFLOW_ID),
    notifyChannel: optChannel(o, "notify_channel", where),
    bridgePollSeconds: optInt(o, "bridge_poll_seconds", where, 5, 3_600, DEFAULT_SMS.bridgePollSeconds),
  };
}

/** 환경변수 모양으로 옮긴 JSON 설정(EVOROUTE_OPS_JSON 등)을 읽는다. 없으면 undefined. */
function jsonEnv(env: NodeJS.ProcessEnv, key: string): unknown {
  const raw = env[key];
  if (raw === undefined || raw === "") return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch (e) {
    throw new Error(`${key}: JSON이 아닙니다 (${(e as Error).message})`);
  }
}

function parseAgentBudgets(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("agent_budgets: 에이전트별 예산 객체가 필요합니다");
  const budgets: [string, number][] = [];
  for (const [key, cap] of Object.entries(value)) {
    if (!/^(?:claude|codex|agy|fake|fake-arg)(?:\/[\w./:-]{1,128})?$/.test(key) || !Number.isSafeInteger(cap) || cap < 1) {
      throw new Error(`agent_budgets.${key}: 지원하는 에이전트 또는 에이전트/모델 이름과 양의 정수가 필요합니다`);
    }
    budgets.push([key, cap]);
  }
  return Object.fromEntries(budgets);
}

export function configFilePath(home: string): string {
  return path.join(home, CONFIG_FILE);
}

/** 설정 파일을 환경변수 모양(EVOROUTE_*)으로 읽는다. 없으면 빈 객체. */
export function readConfigFile(home: string, slackEnabledOverride?: string): Record<string, string> {
  const file = configFilePath(home);
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return {};
    if (code === "ELOOP") throw new Error(`${file}: 심볼릭 링크는 설정 파일로 읽지 않습니다`);
    throw e;
  }
  let raw: string;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`${file}: 일반 파일이 아닙니다`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${file}: 이 사용자 소유가 아닙니다`);
    if (st.mode & 0o022) throw new Error(`${file}: 그룹·다른 사용자가 쓸 수 있습니다(chmod 600 또는 644)`);
    if (st.size > 64 * 1024) throw new Error(`${file}: 너무 큽니다`);
    raw = fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${file}: JSON이 아닙니다 (${(e as Error).message})`);
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error(`${file}: 객체여야 합니다`);
  const o = obj as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !CONFIG_KEYS.includes(k));
  if (unknown.length) throw new Error(`${file}: 모르는 키 ${unknown.join(", ")} (쓸 수 있는 키: ${CONFIG_KEYS.join(", ")})`);
  const env: Record<string, string> = {};
  if (o.allow_full !== undefined) {
    if (typeof o.allow_full !== "boolean") throw new Error(`${file}: allow_full은 true/false입니다`);
    env.EVOROUTE_ALLOW_FULL = o.allow_full ? "1" : "0";
  }
  if (o.ladder !== undefined) {
    const list = Array.isArray(o.ladder) ? o.ladder : typeof o.ladder === "string" ? o.ladder.split(",") : null;
    if (!list || !list.every((x) => typeof x === "string")) throw new Error(`${file}: ladder는 에이전트 또는 에이전트/모델 이름 배열입니다`);
    let parsed: string[];
    try {
      parsed = parseLadder(list.join(","));
    } catch (e) {
      throw new Error(`${file}: ladder: ${(e as Error).message}`);
    }
    if (!parsed.length) throw new Error(`${file}: ladder는 에이전트 또는 에이전트/모델 이름 배열입니다`);
    env.EVOROUTE_LADDER = parsed.join(",");
  }
  if (o.orchestrator !== undefined) {
    const raw = o.orchestrator;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file}: orchestrator는 객체입니다`);
    const orch = raw as Record<string, unknown>;
    if (Object.keys(orch).some((k) => !["adapter", "ladder"].includes(k))) throw new Error(`${file}: orchestrator에 모르는 키가 있습니다`);
    if (orch.adapter !== undefined && orch.adapter !== "cli" && orch.adapter !== "rules") throw new Error(`${file}: orchestrator.adapter는 cli 또는 rules입니다`);
    if (orch.ladder !== undefined) {
      if (!Array.isArray(orch.ladder) || !orch.ladder.every((x) => typeof x === "string")) throw new Error(`${file}: orchestrator.ladder는 배열입니다`);
      env.EVOROUTE_ORCHESTRATOR_LADDER = parseLadder((orch.ladder as string[]).join(",")).join(",");
    }
    if (orch.adapter) env.EVOROUTE_ORCHESTRATOR_ADAPTER = orch.adapter;
  }
  if (o.google !== undefined) {
    if (!o.google || typeof o.google !== "object" || Array.isArray(o.google) ||
        Object.keys(o.google).some((k) => k !== "enabled") || typeof (o.google as { enabled?: unknown }).enabled !== "boolean")
      throw new Error(`${file}: google.enabled는 true/false입니다`);
    env.EVOROUTE_GOOGLE_ENABLED = (o.google as { enabled: boolean }).enabled ? "1" : "0";
  }
  if (o.memory !== undefined) {
    if (!o.memory || typeof o.memory !== "object" || Array.isArray(o.memory)) throw new Error(`${file}: memory는 객체입니다`);
    env.EVOROUTE_MEMORY_JSON = JSON.stringify(o.memory);
  }
  if (o.agent_budgets !== undefined) env.EVOROUTE_AGENT_BUDGETS = JSON.stringify(parseAgentBudgets(o.agent_budgets));
  if (o.limits !== undefined) {
    if (!o.limits || typeof o.limits !== "object" || Array.isArray(o.limits)) throw new Error(`${file}: limits는 객체입니다`);
    for (const [k, v] of Object.entries(o.limits as Record<string, unknown>)) {
      if (!(LIMIT_KEYS as string[]).includes(k)) throw new Error(`${file}: limits.${k}는 모르는 상한입니다`);
      if (typeof v !== "number") throw new Error(`${file}: limits.${k}는 숫자입니다`);
      env[`EVOROUTE_${k.toUpperCase()}`] = String(v);
    }
  }
  for (const [k, envKey] of [["port", "EVOROUTE_PORT"], ["daemon_concurrency", "EVOROUTE_DAEMON_CONCURRENCY"]] as const) {
    if (o[k] === undefined) continue;
    if (typeof o[k] !== "number" || !Number.isInteger(o[k])) throw new Error(`${file}: ${k}는 정수입니다`);
    env[envKey] = String(o[k]);
  }
  if (o.accounts !== undefined) {
    const accounts = plainObject(o.accounts, `${file}: accounts`);
    onlyKeys(accounts, ACCOUNT_KEYS.map(([k]) => k), `${file}: accounts`);
    for (const [k, envKey] of ACCOUNT_KEYS) {
      if (accounts[k] === undefined) continue;
      if (typeof accounts[k] !== "string") throw new Error(`${file}: accounts.${k}는 절대 경로 문자열입니다`);
      env[envKey] = accountDir(accounts[k], `${file}: accounts.${k}`);
    }
  }
  if (o.keychain_prefix !== undefined) {
    if (typeof o.keychain_prefix !== "string") throw new Error(`${file}: keychain_prefix는 문자열입니다`);
    env.EVOROUTE_KEYCHAIN_PREFIX = parseKeychainPrefix(o.keychain_prefix, `${file}: keychain_prefix`);
  }
  if (o.tmux_socket !== undefined) {
    if (typeof o.tmux_socket !== "string" || !/^[\w.-]{1,64}$/.test(o.tmux_socket)) throw new Error(`${file}: tmux_socket은 짧은 이름입니다`);
    env.EVOROUTE_TMUX_SOCKET = o.tmux_socket;
  }
  // 운영 경보·스케줄·문자 설정은 여기서 엄격히 검사하고(파일 이름을 붙인 오류), 정규화한 원본을 JSON으로 넘긴다.
  for (const [k, envKey, parse] of [
    ["ops", "EVOROUTE_OPS_JSON", parseOpsConfig],
    ["schedules", "EVOROUTE_SCHEDULES_JSON", parseSchedulesConfig],
    ["sms", "EVOROUTE_SMS_JSON", parseSmsConfig],
    ["ingress", "EVOROUTE_INGRESS_JSON", parseIngressConfig],
  ] as const) {
    if (o[k] === undefined) continue;
    try {
      parse(o[k], k);
    } catch (e) {
      throw new Error(`${file}: ${(e as Error).message}`);
    }
    env[envKey] = JSON.stringify(o[k]);
  }
  if (o.slack !== undefined) {
    // 실효 enabled(환경변수 우선, 없으면 파일 값) 기준으로 검사한다(2차 리뷰 권함 4):
    //  - 실효 비활성이면 Slack 설정 오류로 일반 CLI·데몬이 멈추지 않도록 잘못된 키·배열·ID를 무시한다.
    //  - 실효 활성이면 모르는 키(토큰 등)·배열 형식·항목 단위 ID 모양(항목 안 쉼표 포함)을 엄격히 거부한다.
    const sl = o.slack && typeof o.slack === "object" && !Array.isArray(o.slack) ? (o.slack as Record<string, unknown>) : null;
    const fileOn = sl && typeof sl.enabled === "boolean" ? sl.enabled : false;
    const on = slackEnabledOverride !== undefined ? slackEnabledOverride === "1" : fileOn;
    if (!sl) {
      if (on) throw new Error(`${file}: slack은 객체입니다`);
    } else {
      if (on) {
        const bad = Object.keys(sl).filter((k) => !SLACK_KEYS.includes(k));
        if (bad.length) throw new Error(`${file}: slack.${bad.join(", slack.")}는 모르는 키입니다 (쓸 수 있는 키: ${SLACK_KEYS.join(", ")}). Slack 토큰은 키체인에만 둡니다`);
      }
      if (typeof sl.enabled === "boolean") env.EVOROUTE_SLACK_ENABLED = sl.enabled ? "1" : "0";
      else if (sl.enabled !== undefined && on) throw new Error(`${file}: slack.enabled는 true/false입니다`);
      for (const [k, envKey, re] of [
        ["allowed_users", "EVOROUTE_SLACK_ALLOWED_USERS", SLACK_USER_ID],
        ["allowed_channels", "EVOROUTE_SLACK_ALLOWED_CHANNELS", SLACK_CHANNEL_ID],
      ] as const) {
        const list = sl[k];
        if (list === undefined) continue;
        if (!Array.isArray(list) || !list.every((x) => typeof x === "string")) {
          if (on) throw new Error(`${file}: slack.${k}는 ID 문자열 배열입니다`);
          continue;
        }
        // 파일 배열은 항목 단위로 검사한다(항목 안의 쉼표로 여러 ID를 몰래 넣지 못하게).
        const bad = list.filter((x) => !re.test(x));
        if (bad.length && on) {
          throw new Error(`${file}: slack.${k}: Slack ID 모양이 아닙니다 (${bad.join(", ")}). 채널은 C·G로 시작하는 채널 ID만 받습니다(DM 제외)`);
        }
        env[envKey] = [...new Set(list.filter((x) => re.test(x)))].join(",");
      }
    }
  }
  return env;
}

function accountDir(value: string, where: string): string {
  if (!path.isAbsolute(value) || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`${where}: 절대 경로가 필요합니다`);
  return path.resolve(value);
}

function parseAccounts(env: NodeJS.ProcessEnv): AgentAccounts {
  const dir = (key: string) => (env[key] ? accountDir(env[key], key) : undefined);
  const claudeConfigDir = dir("EVOROUTE_CLAUDE_CONFIG_DIR");
  const codexHome = dir("EVOROUTE_CODEX_HOME");
  return { ...(claudeConfigDir ? { claudeConfigDir } : {}), ...(codexHome ? { codexHome } : {}) };
}

function parseKeychainPrefix(value: string, where: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) throw new Error(`${where}: 영문·숫자로 시작하는 64자 이하 이름(영문·숫자·.·_·-)입니다`);
  return value;
}

/** 이 인스턴스가 쓰는 키체인 서비스 이름 */
export function keychainService(cfg: Pick<Config, "keychainPrefix">, name: "slack" | "google" | "groq"): string {
  return `${cfg.keychainPrefix}-${name}`;
}

function parseSlack(env: NodeJS.ProcessEnv): SlackConfig {
  const enabled = env.EVOROUTE_SLACK_ENABLED === "1";
  // 켜져 있으면 모양이 틀린 ID를 오류로 멈추고, 꺼져 있으면 틀린 것만 버린다(맞을 수 없는 값이라 허용 범위가 넓어지지 않는다).
  const ids = (raw: string | undefined, re: RegExp, name: string): string[] => {
    const list = [...new Set((raw ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
    const bad = list.filter((x) => !re.test(x));
    if (bad.length && enabled) throw new Error(`${name}: Slack ID 모양이 아닙니다 (${bad.join(", ")}). 채널은 C·G로 시작하는 채널 ID만 받습니다(DM 제외)`);
    return list.filter((x) => re.test(x));
  };
  return {
    enabled,
    allowedUsers: ids(env.EVOROUTE_SLACK_ALLOWED_USERS, SLACK_USER_ID, "EVOROUTE_SLACK_ALLOWED_USERS/slack.allowed_users"),
    allowedChannels: ids(env.EVOROUTE_SLACK_ALLOWED_CHANNELS, SLACK_CHANNEL_ID, "EVOROUTE_SLACK_ALLOWED_CHANNELS/slack.allowed_channels"),
  };
}

/** 데몬 동시 실행 수. 실행 슬롯(attempt 하나·검증 하나)이 데이터 폴더마다 하나라 지금은 1만 받는다(리뷰 daemon 1라운드 막음 3). */
export const MAX_DAEMON_CONCURRENCY = 1;

function parseDaemon(env: NodeJS.ProcessEnv): { port: number; concurrency: number } {
  const port = Number(env.EVOROUTE_PORT ?? 7788);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`EVOROUTE_PORT/port: 0~65535 정수가 필요합니다 (${env.EVOROUTE_PORT})`);
  const concurrency = Number(env.EVOROUTE_DAEMON_CONCURRENCY ?? 1);
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error(`EVOROUTE_DAEMON_CONCURRENCY/daemon_concurrency: 1 이상의 정수가 필요합니다`);
  return { port, concurrency };
}

export const DEFAULT_LADDER = ["agy", "codex", "claude"];

export function parseLadder(text: string): string[] {
  const parts = text.split(",").map((s) => s.trim()).filter(Boolean);
  return normalizeLadder(parts).map(formatCandidateSpec);
}

export function loadConfig(processEnv: NodeJS.ProcessEnv = process.env): Config {
  const userHome = path.resolve(processEnv.HOME ?? os.homedir());
  const home = path.resolve(processEnv.EVOROUTE_HOME ?? path.join(userHome, "evoroute"));
  const slackEnabledOverride = processEnv.EVOROUTE_SLACK_ENABLED;
  agentLauncher(processEnv); // 잘못된 값이면 에이전트를 띄울 때가 아니라 지금 멈춘다.
  // 설정 파일 위에 환경변수를 덮는다. Slack 실효 enabled(환경변수 우선)를 넘겨 비활성 시 파일 오류로 CLI가 멈추지 않게 한다.
  const env: NodeJS.ProcessEnv = { ...readConfigFile(home, slackEnabledOverride), ...processEnv };
  return {
    daemon: parseDaemon(env),
    slack: parseSlack(env),
    home,
    limits: loadLimits(env),
    accounts: parseAccounts(env),
    keychainPrefix: parseKeychainPrefix(env.EVOROUTE_KEYCHAIN_PREFIX ?? "evoroute", "EVOROUTE_KEYCHAIN_PREFIX"),
    // 설정 파일로는 받지 않는다: 바깥 샌드박스가 실제로 있는지는 감싸서 실행한 쪽만 안다.
    externalSandbox: processEnv.EVOROUTE_EXTERNAL_SANDBOX === "1",
    userHome,
    protectedPaths: (env.EVOROUTE_PROTECTED_PATHS ?? "").split(path.delimiter).filter(Boolean).map((file) => path.resolve(file)),
    dbPath: path.join(home, "evoroute.db"),
    runsDir: path.join(home, "runs"),
    workDir: path.join(home, "work"),
    tmuxSocket: env.EVOROUTE_TMUX_SOCKET ?? "evoroute",
    tmuxConf: path.join(home, "tmux.conf"),
    cliPath: fileURLToPath(new URL("./cli.js", import.meta.url)),
    allowFull: env.EVOROUTE_ALLOW_FULL === "1",
    allowFullSource: processEnv.EVOROUTE_ALLOW_FULL !== undefined ? "env" : env.EVOROUTE_ALLOW_FULL !== undefined ? "file" : "default",
    ...(slackEnabledOverride !== undefined ? { slackEnabledOverride } : {}),
    ladder: env.EVOROUTE_LADDER ? parseLadder(env.EVOROUTE_LADDER) : DEFAULT_LADDER,
    orchestrator: {
      adapter: env.EVOROUTE_ORCHESTRATOR_ADAPTER === "rules" ? "rules" : "cli",
      ladder: env.EVOROUTE_ORCHESTRATOR_LADDER ? parseLadder(env.EVOROUTE_ORCHESTRATOR_LADDER) : (env.EVOROUTE_LADDER ? parseLadder(env.EVOROUTE_LADDER) : DEFAULT_LADDER),
    },
    ingress: parseIngressConfig(jsonEnv(env, "EVOROUTE_INGRESS_JSON"), "ingress"),
    googleEnabled: env.EVOROUTE_GOOGLE_ENABLED === "1",
    agentBudgets: parseAgentBudgets(JSON.parse(env.EVOROUTE_AGENT_BUDGETS ?? "{}")),
    ops: parseOpsConfig(jsonEnv(env, "EVOROUTE_OPS_JSON"), "ops"),
    schedules: parseSchedulesConfig(jsonEnv(env, "EVOROUTE_SCHEDULES_JSON"), "schedules"),
    sms: parseSmsConfig(jsonEnv(env, "EVOROUTE_SMS_JSON"), "sms"),
    memory: parseMemoryConfig(jsonEnv(env, "EVOROUTE_MEMORY_JSON"), home),
  };
}

function parseMemoryConfig(raw: unknown, home: string): MemoryConfig {
  const disabled = { enabled: false, dir: path.join(home, "memory"), scopes: [], contextBytes: 0, localUsers: [] };
  if (raw === undefined) return disabled;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("memory 설정 오류");
  const m = raw as Record<string, unknown>;
  if (Object.keys(m).some((k) => !["enabled", "dir", "memory_scopes", "context_bytes", "local_users"].includes(k)) ||
    (m.enabled !== undefined && typeof m.enabled !== "boolean") ||
    (m.dir !== undefined && (typeof m.dir !== "string" || !path.isAbsolute(m.dir))) ||
    (m.memory_scopes !== undefined && (!Array.isArray(m.memory_scopes) || m.memory_scopes.length > 50 || !m.memory_scopes.every((x) => typeof x === "string" && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,127}\.md$/u.test(x.normalize("NFC")) && !x.normalize("NFC").includes("..")))) ||
    (m.local_users !== undefined && (!Array.isArray(m.local_users) || m.local_users.length > 20 || !m.local_users.every((x) => typeof x === "string" && x.length > 0 && x.length <= 100))) ||
    (m.context_bytes !== undefined && (!Number.isInteger(m.context_bytes) || Number(m.context_bytes) < 0 || Number(m.context_bytes) > 8192)))
    throw new Error("memory 설정 오류");
  return { enabled: m.enabled === true, dir: typeof m.dir === "string" ? m.dir : disabled.dir,
    scopes: ((m.memory_scopes ?? []) as string[]).map((s) => s.normalize("NFC")), contextBytes: Number(m.context_bytes ?? 0),
    localUsers: (m.local_users ?? []) as string[] };
}

/**
 * full 권한을 지금 허용하는가. 설정 파일에서 읽은 값이면 프로세스 시작 때의 값을 믿지 않고 지금 다시 읽는다.
 * 에이전트가 attempt 도중 config.json을 고치면 수거 때 설정 변조 검사가 원복하지만, 그 사이에 시작한 프로세스는 고친 값을
 * 읽었을 수 있다. full attempt를 만들고 띄우는 시점에는 실행 슬롯이 비어 있어(앞 attempt는 수거·원복됨) 다시 읽은 값이 원본이다.
 * 읽지 못하면 허용하지 않는다.
 */
export function allowFullNow(cfg: Config): boolean {
  if (cfg.allowFullSource !== "file") return cfg.allowFull;
  try {
    return cfg.allowFull && readConfigFile(cfg.home, cfg.slackEnabledOverride).EVOROUTE_ALLOW_FULL === "1";
  } catch {
    return false;
  }
}
