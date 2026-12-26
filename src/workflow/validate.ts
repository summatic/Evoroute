import path from "node:path";
import { isDocument, parseDocument } from "yaml";
import { KNOWN_AGENTS } from "../adapters/index.js";
import { GUARDED_AGENTS, HOOK_EVENTS, PERMISSION_PROFILES, type PermissionProfile, type StepGuard, type StepHook, type StepMcp } from "../adapters/types.js";
import { formatCandidateSpec, tryParseCandidateSpec } from "../config.js";
import { DEFAULT_LIMITS, LIMIT_KEYS, type Limits } from "../limits.js";
import { type Expr, parseExpr } from "./expr.js";
import { scanTemplate } from "./template.js";
import {
  CAPABILITIES,
  INPUT_TYPES,
  type InputSpec,
  isKey,
  JSON_SCHEMA_TYPES,
  type JsonSchema,
  type JsonSchemaTypeName,
  MAX_TIMER_MS,
  MAX_TRANSIENT_REROUTES,
  missingCapabilities,
  type RetrySpec,
  STEP_KINDS,
  type StepDef,
  type StepKind,
  type VerifySpec,
  type WorkflowDef,
  type WorkflowSource,
  WORKSPACES,
  type WorkspaceMode,
} from "./types.js";

/**
 * 워크플로우 검사기(설계 5.1·5.2·5.3). 등록 전에 정적으로 모두 검사하고, 틀린 곳마다 "위치: 이유" 한 줄을 돌려준다.
 * 거부: 모르는 필드, 키 규칙 위반, 중복 id, 없는 의존 단계, DAG 순환, 조건부 단계 출력을 쓰면서 optional_inputs 없음,
 *       MVP 밖의 when·expr 문법, 선언하지 않은 입력·조상이 아닌 단계를 가리키는 템플릿.
 */

const TOP_KEYS = ["id", "version", "description", "inputs", "limits", "defaults", "steps"];
const INPUT_KEYS = ["type", "required", "default", "description"];

const DEFAULT_KEYS = ["timeout_minutes", "stall_minutes", "retry", "permission_profile", "full_reason"];
const RETRY_KEYS = ["max_attempts", "same_agent_retries", "max_transient_reroutes"];
const STEP_KEYS = [
  "id", "kind", "depends_on", "when", "optional_inputs", "prompt", "prompt_file", "route", "retry",
  "timeout_minutes", "stall_minutes", "verify", "permission_profile", "full_reason",
  // output 스키마 강제는 후속 단계에서 한다.
  "output", "workspace", "guard",
];
const GUARD_KEYS = ["deny_tools", "max_turns", "hooks", "mcp"];
const MCP_KEYS = ["config", "servers"];
const MCP_SERVER_KEYS = ["name", "tools"];
/** Claude Code가 도구 이름(`mcp__<서버>__<도구>`)에서 다른 글자로 바꾸지 않는 글자 */
const MCP_NAME = /^[A-Za-z0-9_-]+$/;
const HOOK_KEYS = ["on", "tools", "run"];
const MAX_HOOKS = 20;
const ROUTE_KEYS = ["agent", "model", "effort", "prefer", "capability", "tier"];
const OUTPUT_KEYS = ["format", "schema"];
const VERIFY_KEYS: Record<string, string[]> = {
  exit_code: ["type"],
  output_nonempty: ["type"],
  expr: ["type", "check"],
  command: ["type", "run", "timeout_minutes"],
  file_exists: ["type", "path"],
  output_schema: ["type", "schema"],
  llm_judge: ["type", "by", "criteria"],
  diff_nonempty: ["type"],
};


/**
 * 기본 재시도 정책. `max_transient_reroutes` 기본값은 하위 호환(최대 4후보 사다리)을 위해 3을 유지하며,
 * 더 긴 `(agent, model)` 사다리는 워크플로우 정의에서 `MAX_TRANSIENT_REROUTES`(8)까지 올릴 수 있다.
 */
export const DEFAULT_RETRY: RetrySpec = { max_attempts: 3, same_agent_retries: 1, max_transient_reroutes: 3 };
export const DEFAULT_TIMEOUT_MINUTES = DEFAULT_LIMITS.timeout_minutes;
const DEFAULT_COMMAND_TIMEOUT_MINUTES = 10;

export type ValidateResult = { ok: true; def: WorkflowDef } | { ok: false; errors: string[] };

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length]![b.length]!;
}

function commonPrefix(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

class Checker {
  readonly errors: string[] = [];

  err(where: string, msg: string): void {
    this.errors.push(`${where}: ${msg}`);
  }

  keys(where: string, obj: Obj, allowed: string[]): void {
    for (const k of Object.keys(obj)) {
      if (allowed.includes(k)) continue;
      const near = allowed.find((a) => editDistance(a, k) <= 2) ?? allowed.find((a) => commonPrefix(a, k) >= 4);
      this.err(where, `모르는 필드 '${k}'${near ? ` (혹시 '${near}'?)` : ""}`);
    }
  }

  obj(where: string, v: unknown): Obj | undefined {
    if (v === undefined || v === null) return undefined;
    if (!isObj(v)) {
      this.err(where, "객체(키: 값)여야 합니다");
      return undefined;
    }
    return v;
  }

  key(where: string, v: unknown, what: string): string | undefined {
    if (!isKey(v)) {
      this.err(where, `${what} ${JSON.stringify(v ?? null)}이(가) 키 규칙 ^[A-Za-z0-9_.-]{1,40}$('.'·'..' 제외)에 맞지 않습니다`);
      return undefined;
    }
    return v;
  }

  int(where: string, v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
      const range = max === Number.MAX_SAFE_INTEGER ? `${min} 이상의 정수` : `${min}~${max} 사이의 정수`;
      this.err(where, `${range}여야 합니다 (받은 값 ${JSON.stringify(v)})`);
      return undefined;
    }
    return v;
  }

  minutes(where: string, v: unknown): number | undefined {
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isFinite(v) || !(v > 0) || v * 60_000 > MAX_TIMER_MS) {
      this.err(where, `0보다 크고 ${Math.floor(MAX_TIMER_MS / 60_000)} 이하인 분 단위 숫자여야 합니다 (받은 값 ${String(v)})`);
      return undefined;
    }
    return v;
  }

  str(where: string, v: unknown): string | undefined {
    if (v === undefined) return undefined;
    if (typeof v === "string") return v;
    this.err(where, "문자열이어야 합니다");
    return undefined;
  }

  strList(where: string, v: unknown): string[] {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
      this.err(where, "문자열 목록이어야 합니다");
      return [];
    }
    return v as string[];
  }

  profile(where: string, v: unknown): PermissionProfile | undefined {
    if (v === undefined) return undefined;
    if (!PERMISSION_PROFILES.includes(v as PermissionProfile)) {
      this.err(where, `${PERMISSION_PROFILES.join(" | ")} 중 하나여야 합니다`);
      return undefined;
    }
    return v as PermissionProfile;
  }

  /** 지킬 수 없는 제한은 조용히 무시하지 않고 거부한다. */
  guard(where: string, v: unknown, agent: string | undefined): StepGuard | undefined {
    const o = this.obj(where, v);
    if (!o) return undefined;
    this.keys(where, o, GUARD_KEYS);
    if (!agent || !GUARDED_AGENTS.includes(agent)) this.err(where, `route.agent가 ${GUARDED_AGENTS.join(" | ")}일 때만 쓸 수 있습니다`);
    const deny = this.strList(`${where}.deny_tools`, o.deny_tools);
    if (deny.some((rule) => !rule.trim())) this.err(`${where}.deny_tools`, "빈 규칙은 쓸 수 없습니다");
    const turns = this.int(`${where}.max_turns`, o.max_turns, 1, 1000);
    if (o.hooks !== undefined && (!Array.isArray(o.hooks) || o.hooks.length > MAX_HOOKS)) this.err(`${where}.hooks`, `${MAX_HOOKS}개까지의 목록이어야 합니다`);
    const hooks: StepHook[] = [];
    (Array.isArray(o.hooks) ? o.hooks : []).forEach((h: unknown, i) => {
      const at = `${where}.hooks[${i}]`;
      const ho = isObj(h) ? h : {};
      this.keys(at, ho, HOOK_KEYS);
      const on = HOOK_EVENTS.find((event) => event === ho.on);
      if (!on) this.err(`${at}.on`, `${HOOK_EVENTS.join(" | ")} 중 하나여야 합니다`);
      const run = this.str(`${at}.run`, ho.run) ?? "";
      if (!run.trim() || run.includes("\u0000")) this.err(`${at}.run`, "NUL 문자가 없는 명령이 필요합니다");
      const tools = this.str(`${at}.tools`, ho.tools);
      if (tools !== undefined) {
        if (on === "stop") this.err(`${at}.tools`, "stop에는 쓸 수 없습니다");
        try {
          new RegExp(tools);
        } catch {
          this.err(`${at}.tools`, "올바른 정규식이 아닙니다");
        }
      }
      if (on) hooks.push({ on, run, ...(tools ? { tools } : {}) });
    });
    const mcp = this.mcp(`${where}.mcp`, o.mcp);
    return { deny_tools: deny, hooks, ...(turns ? { max_turns: turns } : {}), ...(mcp ? { mcp } : {}) };
  }

  private mcp(where: string, v: unknown): StepMcp | undefined {
    const o = this.obj(where, v);
    if (!o) return undefined;
    this.keys(where, o, MCP_KEYS);
    const config = this.str(`${where}.config`, o.config) ?? "";
    if (!path.isAbsolute(config) || config.includes("\u0000")) this.err(`${where}.config`, "절대 경로가 필요합니다");
    if (!Array.isArray(o.servers) || !o.servers.length) this.err(`${where}.servers`, "서버가 하나 이상 필요합니다");
    const servers = (Array.isArray(o.servers) ? o.servers : []).map((s: unknown, i) => {
      const at = `${where}.servers[${i}]`;
      const so = isObj(s) ? s : {};
      this.keys(at, so, MCP_SERVER_KEYS);
      const name = this.str(`${at}.name`, so.name) ?? "";
      const tools = this.strList(`${at}.tools`, so.tools);
      if (!MCP_NAME.test(name)) this.err(`${at}.name`, "영문, 숫자, _, -로 된 이름이 필요합니다");
      if (tools.some((tool) => !MCP_NAME.test(tool))) this.err(`${at}.tools`, "영문, 숫자, _, -로 된 이름이 필요합니다");
      return { name, tools };
    });
    return { config, servers };
  }

  retry(where: string, v: unknown): Partial<RetrySpec> {
    const o = this.obj(where, v);
    if (!o) return {};
    this.keys(where, o, RETRY_KEYS);
    const out: Partial<RetrySpec> = {};
    const ma = this.int(`${where}.max_attempts`, o.max_attempts, 1);
    const sa = this.int(`${where}.same_agent_retries`, o.same_agent_retries, 0);
    const tr = this.int(`${where}.max_transient_reroutes`, o.max_transient_reroutes, 0, MAX_TRANSIENT_REROUTES);
    if (ma !== undefined) out.max_attempts = ma;
    if (sa !== undefined) out.same_agent_retries = sa;
    if (tr !== undefined) out.max_transient_reroutes = tr;
    return out;
  }
}

export const MAX_SCHEMA_PATTERN_LENGTH = 256;
const MAX_SCHEMA_DEPTH = 32;

export const JSON_SCHEMA_VALIDATION_KEYS = [
  "type",
  "required",
  "properties",
  "additionalProperties",
  "enum",
  "const",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "items",
  "minItems",
  "maxItems",
] as const;

export const JSON_SCHEMA_ANNOTATION_KEYS = [
  "$schema",
  "title",
  "description",
  "default",
  "examples",
  "$comment",
] as const;

export const JSON_SCHEMA_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  ...JSON_SCHEMA_VALIDATION_KEYS,
  ...JSON_SCHEMA_ANNOTATION_KEYS,
]);

interface QuantifierInfo {
  endIndex: number;
  isRepeat: boolean;
  isVariable: boolean;
}

function readQuantifier(pattern: string, start: number): QuantifierInfo | null {
  const ch = pattern[start];
  if (ch === undefined) return null;
  let end = start;
  let isRepeat = false;
  let isVariable = false;
  if (ch === "*" || ch === "+") {
    isRepeat = true;
    isVariable = true;
  } else if (ch === "?") {
    isRepeat = false;
    isVariable = true;
  } else if (ch === "{") {
    const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(start));
    if (!m) return null;
    end = start + m[0].length - 1;
    const min = Number(m[1]);
    const hasComma = m[2] !== undefined;
    const max = m[3] ? Number(m[3]) : undefined;
    isRepeat = hasComma ? max === undefined || max > 1 : min > 1;
    isVariable = hasComma ? max === undefined || max !== min : false;
  } else {
    return null;
  }
  if (pattern[end + 1] === "?") end++;
  return { endIndex: end, isRepeat, isVariable };
}

function analyzeRegexSafety(pattern: string): string | null {
  interface Frame {
    hasInnerQuantifier: boolean;
    hasAlternation: boolean;
    entryPrevWasVarQuant: boolean;
    prevAtomWasVarQuant: boolean;
    anyBranchEndedVarQuant: boolean;
  }
  const stack: Frame[] = [{
    hasInnerQuantifier: false,
    hasAlternation: false,
    entryPrevWasVarQuant: false,
    prevAtomWasVarQuant: false,
    anyBranchEndedVarQuant: false,
  }];
  const top = () => stack[stack.length - 1]!;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    let isZeroWidthAnchor = false;
    let closedGroup: Frame | null = null;

    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) break;
      if ((next >= "1" && next <= "9") || next === "k") {
        return "ReDoS 위험이 있는 역참조(\\1, \\k<...>) 패턴은 허용하지 않습니다";
      }
      if (next === "b" || next === "B") isZeroWidthAnchor = true;
      i++;
    } else if (ch === "[") {
      let closed = false;
      for (i++; i < pattern.length; i++) {
        if (pattern[i] === "\\") {
          i++;
          continue;
        }
        if (pattern[i] === "]") {
          closed = true;
          break;
        }
      }
      if (!closed) return "닫히지 않은 문자 클래스입니다";
    } else if (ch === "(") {
      if (pattern[i + 1] === "?") {
        const g2 = pattern[i + 2];
        const g3 = pattern[i + 3];
        if (g2 === "=" || g2 === "!" || (g2 === "<" && (g3 === "=" || g3 === "!"))) {
          return "ReDoS 위험이 있는 전후방 탐색((?=...), (?<=...)) 패턴은 허용하지 않습니다";
        }
        if (g2 === ":") {
          i += 2;
        } else if (g2 === "<") {
          const endName = pattern.indexOf(">", i + 3);
          if (endName > i + 3) i = endName;
          else i++;
        } else {
          i++;
        }
      }
      const inherited = top().prevAtomWasVarQuant;
      stack.push({
        hasInnerQuantifier: false,
        hasAlternation: false,
        entryPrevWasVarQuant: inherited,
        prevAtomWasVarQuant: inherited,
        anyBranchEndedVarQuant: false,
      });
      continue;
    } else if (ch === ")") {
      if (stack.length > 1) {
        closedGroup = stack.pop()!;
        if (closedGroup.hasInnerQuantifier) top().hasInnerQuantifier = true;
        if (closedGroup.hasAlternation) top().hasAlternation = true;
      }
    } else if (ch === "|") {
      const cur = top();
      cur.hasAlternation = true;
      cur.anyBranchEndedVarQuant = cur.anyBranchEndedVarQuant || cur.prevAtomWasVarQuant;
      cur.prevAtomWasVarQuant = cur.entryPrevWasVarQuant;
      continue;
    } else if (ch === "^" || ch === "$") {
      isZeroWidthAnchor = true;
    }

    const q = readQuantifier(pattern, i + 1);
    if (q) {
      i = q.endIndex;
      if (closedGroup && q.isRepeat) {
        if (closedGroup.hasInnerQuantifier) {
          return "ReDoS 위험이 있는 중첩 수량자 패턴은 허용하지 않습니다";
        }
        if (closedGroup.hasAlternation) {
          return "ReDoS 위험이 있는 반복 선택(alternation) 패턴은 허용하지 않습니다";
        }
      }
      if (q.isVariable) {
        if (top().prevAtomWasVarQuant) {
          return "ReDoS 위험이 있는 연속 가변 수량자 패턴은 허용하지 않습니다";
        }
        top().prevAtomWasVarQuant = true;
      } else if (!isZeroWidthAnchor) {
        top().prevAtomWasVarQuant = false;
      }
      top().hasInnerQuantifier = true;
    } else if (closedGroup) {
      top().prevAtomWasVarQuant = closedGroup.anyBranchEndedVarQuant || closedGroup.prevAtomWasVarQuant;
    } else if (!isZeroWidthAnchor) {
      top().prevAtomWasVarQuant = false;
    }
  }
  return null;
}

/**
 * JSON Schema `pattern`의 길이·정규식 컴파일 여부·ReDoS 위험 구문을 검사한다.
 * 문제가 없으면 null, 문제가 있으면 오류 사유 문자열을 반환한다.
 */
export function checkRegexPattern(pattern: string): string | null {
  if (pattern.length > MAX_SCHEMA_PATTERN_LENGTH) {
    return `pattern 길이는 ${MAX_SCHEMA_PATTERN_LENGTH}자를 초과할 수 없습니다 (받은 길이 ${pattern.length})`;
  }
  try {
    new RegExp(pattern);
  } catch (e) {
    return `유효한 정규식이 아닙니다: ${(e as Error).message}`;
  }
  return analyzeRegexSafety(pattern);
}

function isJsonSchemaTypeName(v: unknown): v is JsonSchemaTypeName {
  return typeof v === "string" && (JSON_SCHEMA_TYPES as readonly string[]).includes(v);
}

function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function validateJsonSchemaNode(where: string, raw: unknown, c: Checker, depth: number, seen: Set<object>): JsonSchema | undefined {
  if (!isObj(raw)) {
    c.err(where, "JSON Schema는 객체여야 합니다");
    return undefined;
  }
  if (depth > MAX_SCHEMA_DEPTH) {
    c.err(where, `JSON Schema 중첩 깊이는 최대 ${MAX_SCHEMA_DEPTH}단계입니다`);
    return undefined;
  }
  if (seen.has(raw)) {
    c.err(where, "JSON Schema에 순환 참조가 있습니다");
    return undefined;
  }
  seen.add(raw);
  try {
    const out: JsonSchema = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v === undefined) continue;
      if (!JSON_SCHEMA_ALLOWED_KEYS.has(k)) {
        c.err(where, `지원하지 않는 JSON Schema 키워드 '${k}' (지원: ${JSON_SCHEMA_VALIDATION_KEYS.join(", ")})`);
        continue;
      }
      setOwn(out, k, v);
    }

    if (Object.hasOwn(raw, "type") && raw.type !== undefined) {
      if (isJsonSchemaTypeName(raw.type)) {
        out.type = raw.type;
      } else if (Array.isArray(raw.type) && raw.type.length > 0 && raw.type.every(isJsonSchemaTypeName)) {
        out.type = [...new Set(raw.type)];
      } else {
        c.err(`${where}.type`, `${JSON_SCHEMA_TYPES.join(" | ")} 또는 그 비어 있지 않은 배열이어야 합니다`);
      }
    }

    if (Object.hasOwn(raw, "required") && raw.required !== undefined) {
      if (!Array.isArray(raw.required) || raw.required.some((x) => typeof x !== "string")) {
        c.err(`${where}.required`, "문자열 배열이어야 합니다");
      } else {
        out.required = [...raw.required];
      }
    }

    if (Object.hasOwn(raw, "properties") && raw.properties !== undefined) {
      if (!isObj(raw.properties)) {
        c.err(`${where}.properties`, "객체여야 합니다");
      } else {
        const props: Record<string, JsonSchema> = {};
        for (const [k, propRaw] of Object.entries(raw.properties)) {
          const parsedProp = validateJsonSchemaNode(`${where}.properties.${k}`, propRaw, c, depth + 1, seen);
          if (parsedProp) setOwn(props, k, parsedProp);
        }
        out.properties = props;
      }
    }

    if (Object.hasOwn(raw, "additionalProperties") && raw.additionalProperties !== undefined) {
      if (typeof raw.additionalProperties !== "boolean") {
        c.err(`${where}.additionalProperties`, "boolean(true 또는 false)이어야 합니다");
      }
    }

    if (Object.hasOwn(raw, "enum") && raw.enum !== undefined) {
      if (!Array.isArray(raw.enum) || raw.enum.length === 0) {
        c.err(`${where}.enum`, "비어 있지 않은 배열이어야 합니다");
      }
    }

    let minLen: number | undefined;
    let maxLen: number | undefined;
    if (Object.hasOwn(raw, "minLength") && raw.minLength !== undefined) {
      minLen = c.int(`${where}.minLength`, raw.minLength, 0);
    }
    if (Object.hasOwn(raw, "maxLength") && raw.maxLength !== undefined) {
      maxLen = c.int(`${where}.maxLength`, raw.maxLength, 0);
    }
    if (minLen !== undefined && maxLen !== undefined && minLen > maxLen) {
      c.err(`${where}.minLength`, `maxLength(${maxLen})보다 클 수 없습니다`);
    }

    if (Object.hasOwn(raw, "pattern") && raw.pattern !== undefined) {
      if (typeof raw.pattern !== "string") {
        c.err(`${where}.pattern`, "문자열 정규식이어야 합니다");
      } else {
        const reason = checkRegexPattern(raw.pattern);
        if (reason) c.err(`${where}.pattern`, reason);
      }
    }

    let minimum: number | undefined;
    let maximum: number | undefined;
    if (Object.hasOwn(raw, "minimum") && raw.minimum !== undefined) {
      if (typeof raw.minimum !== "number" || !Number.isFinite(raw.minimum)) {
        c.err(`${where}.minimum`, "유한한 숫자여야 합니다");
      } else {
        minimum = raw.minimum;
      }
    }
    if (Object.hasOwn(raw, "maximum") && raw.maximum !== undefined) {
      if (typeof raw.maximum !== "number" || !Number.isFinite(raw.maximum)) {
        c.err(`${where}.maximum`, "유한한 숫자여야 합니다");
      } else {
        maximum = raw.maximum;
      }
    }
    if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
      c.err(`${where}.minimum`, `maximum(${maximum})보다 클 수 없습니다`);
    }

    if (Object.hasOwn(raw, "items") && raw.items !== undefined) {
      const itemsSchema = validateJsonSchemaNode(`${where}.items`, raw.items, c, depth + 1, seen);
      if (itemsSchema) out.items = itemsSchema;
    }

    let minItems: number | undefined;
    let maxItems: number | undefined;
    if (Object.hasOwn(raw, "minItems") && raw.minItems !== undefined) {
      minItems = c.int(`${where}.minItems`, raw.minItems, 0);
    }
    if (Object.hasOwn(raw, "maxItems") && raw.maxItems !== undefined) {
      maxItems = c.int(`${where}.maxItems`, raw.maxItems, 0);
    }
    if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) {
      c.err(`${where}.minItems`, `maxItems(${maxItems})보다 클 수 없습니다`);
    }

    return out;
  } finally {
    seen.delete(raw);
  }
}

function parseOutputSchema(where: string, raw: unknown, c: Checker): JsonSchema | undefined {
  if (raw === undefined || raw === null) {
    c.err(where, "schema가 필요합니다 (JSON Schema 객체 또는 JSON 문자열)");
    return undefined;
  }
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) {
      c.err(where, "비어 있지 않은 JSON Schema 문자열이어야 합니다");
      return undefined;
    }
    try {
      candidate = JSON.parse(raw) as unknown;
    } catch (e) {
      c.err(where, `유효한 JSON이 아닙니다: ${(e as Error).message}`);
      return undefined;
    }
  } else if (!isObj(raw)) {
    c.err(where, "JSON Schema 객체 또는 JSON 문자열이어야 합니다");
    return undefined;
  }
  return validateJsonSchemaNode(where, candidate, c, 0, new Set<object>());
}

/** YAML 원문과 prompt_file 내용으로 정의를 검사하고, 통과하면 실행용 정의를 돌려준다. */
export function validateWorkflow(src: WorkflowSource, settings: Limits = DEFAULT_LIMITS, workspacePolicy: "register" | "stored" | "legacy" = "register"): ValidateResult {
  const c = new Checker();
  const doc = parseDocument(src.yaml, { uniqueKeys: true, prettyErrors: false });
  if (!isDocument(doc) || doc.errors.length > 0) {
    return { ok: false, errors: doc.errors.map((e) => `YAML: ${e.message.split("\n")[0]}`) };
  }
  const root = doc.toJS() as unknown;
  if (!isObj(root)) return { ok: false, errors: ["YAML: 최상위는 객체(id, version, steps …)여야 합니다"] };
  c.keys("(최상위)", root, TOP_KEYS);

  const id = c.key("id", root.id, "워크플로우 id");
  if (id === "adhoc") c.err("id", "'adhoc'은 one-shot 실행용으로 예약된 id입니다");
  const version = c.int("version", root.version, 1);
  if (root.version === undefined) c.err("version", "필요합니다 (1 이상의 정수)");
  if (root.description !== undefined && typeof root.description !== "string") c.err("description", "문자열이어야 합니다");

  // inputs
  // 사용자 키 맵은 프로토타입 없는 객체로 만들고 소유 키만 본다(__proto__·constructor 같은 이름, 리뷰 1라운드 9번).
  const inputs: Record<string, InputSpec> = Object.create(null) as Record<string, InputSpec>;
  const inObj = c.obj("inputs", root.inputs);
  for (const [name, spec] of Object.entries(inObj ?? {})) {
    const where = `inputs.${name}`;
    if (!c.key(where, name, "입력 이름")) continue;
    const s = c.obj(where, spec ?? {}) ?? {};
    c.keys(where, s, INPUT_KEYS);
    const type = (s.type ?? "string") as InputSpec["type"];
    if (!INPUT_TYPES.includes(type)) c.err(`${where}.type`, `${INPUT_TYPES.join(" | ")} 중 하나여야 합니다`);
    if (s.required !== undefined && typeof s.required !== "boolean") c.err(`${where}.required`, "true 또는 false여야 합니다");
    const def = s.default;
    if (def !== undefined && !["string", "number", "boolean"].includes(typeof def)) c.err(`${where}.default`, "문자열·숫자·참거짓이어야 합니다");
    inputs[name] = {
      type,
      required: s.required === true,
      ...(def !== undefined ? { default: def as string | number | boolean } : {}),
      ...(typeof s.description === "string" ? { description: s.description } : {}),
    };
  }

  const limits: WorkflowDef["limits"] = {};
  const limObj = c.obj("limits", root.limits);
  if (limObj) {
    c.keys("limits", limObj, LIMIT_KEYS);
    for (const k of LIMIT_KEYS) {
      const v = k.endsWith("_minutes") ? c.minutes(`limits.${k}`, limObj[k]) : c.int(`limits.${k}`, limObj[k], k === "min_free_bytes" ? 0 : 1);
      if (v !== undefined) limits[k] = v;
    }
  }

  // defaults
  const defObj = c.obj("defaults", root.defaults) ?? {};
  c.keys("defaults", defObj, DEFAULT_KEYS);
  const defTimeout = c.minutes("defaults.timeout_minutes", defObj.timeout_minutes) ?? limits.timeout_minutes ?? settings.timeout_minutes;
  const defStall = c.minutes("defaults.stall_minutes", defObj.stall_minutes) ?? limits.stall_minutes ?? settings.stall_minutes;
  const defRetry = { ...DEFAULT_RETRY, ...c.retry("defaults.retry", defObj.retry) };
  const defProfile = c.profile("defaults.permission_profile", defObj.permission_profile);
  const defReason = c.str("defaults.full_reason", defObj.full_reason);

  // steps: 1차(모양·이름)
  if (!Array.isArray(root.steps) || root.steps.length === 0) {
    c.err("steps", "단계가 하나 이상 있어야 합니다");
    return { ok: false, errors: c.errors };
  }
  const rawSteps = root.steps as unknown[];
  const ids: string[] = [];
  const seen = new Set<string>();
  rawSteps.forEach((s, i) => {
    const sid = isObj(s) && typeof s.id === "string" ? s.id : undefined;
    if (sid !== undefined) {
      if (seen.has(sid)) c.err(`steps[${i}]`, `중복 id '${sid}'`);
      seen.add(sid);
      ids.push(sid);
    }
  });
  const inputNames = Object.keys(inputs);

  interface Pending {
    where: string;
    step: StepDef;
    whenSource?: string;
    promptRefs: ReturnType<typeof scanTemplate>["refs"];
  }
  const pend: Pending[] = [];

  rawSteps.forEach((raw, i) => {
    const so = isObj(raw) ? raw : undefined;
    const label = so && typeof so.id === "string" ? `steps[${i}] ${so.id}` : `steps[${i}]`;
    if (!so) {
      c.err(label, "단계는 객체여야 합니다");
      return;
    }
    c.keys(label, so, STEP_KEYS);
    const sid = c.key(`${label}.id`, so.id, "단계 id") ?? `#${i}`;

    const kind = (so.kind ?? "general") as StepKind;
    if (!STEP_KINDS.includes(kind)) c.err(`${label}.kind`, `${STEP_KINDS.join(" | ")} 중 하나여야 합니다`);

    const deps = c.strList(`${label}.depends_on`, so.depends_on);
    for (const d of deps) {
      if (!ids.includes(d)) c.err(`${label}.depends_on`, `없는 단계 '${d}'에 의존합니다`);
      if (d === sid) c.err(`${label}.depends_on`, "자기 자신에 의존할 수 없습니다");
    }
    if (new Set(deps).size !== deps.length) c.err(`${label}.depends_on`, "같은 단계가 두 번 있습니다");

    const optional = c.strList(`${label}.optional_inputs`, so.optional_inputs);
    for (const o of optional) if (!ids.includes(o)) c.err(`${label}.optional_inputs`, `없는 단계 '${o}'`);

    // 프롬프트
    let promptTemplate = "";
    let promptFile: string | undefined;
    if ((so.prompt === undefined) === (so.prompt_file === undefined)) {
      c.err(label, "prompt와 prompt_file 중 정확히 하나가 있어야 합니다");
    } else if (so.prompt !== undefined) {
      if (typeof so.prompt !== "string" || !so.prompt.trim()) c.err(`${label}.prompt`, "비어 있지 않은 문자열이어야 합니다");
      else promptTemplate = so.prompt;
    } else if (typeof so.prompt_file !== "string") {
      c.err(`${label}.prompt_file`, "경로 문자열이어야 합니다");
    } else {
      promptFile = so.prompt_file;
      const text = Object.hasOwn(src.files, so.prompt_file) ? src.files[so.prompt_file] : undefined;
      if (text === undefined) c.err(`${label}.prompt_file`, `'${so.prompt_file}'을(를) 읽을 수 없습니다`);
      else if (!text.trim()) c.err(`${label}.prompt_file`, `'${so.prompt_file}'이(가) 비어 있습니다`);
      else promptTemplate = text;
    }
    const scan = scanTemplate(promptTemplate, inputNames, ids);
    for (const e of scan.errors) c.err(`${label}.${promptFile ? "prompt_file" : "prompt"}`, e);

    // route
    const route = c.obj(`${label}.route`, so.route) ?? {};
    c.keys(`${label}.route`, route, ROUTE_KEYS);
    const preferRaw = c.strList(`${label}.route.prefer`, route.prefer);
    const prefer: string[] = [];
    for (const entry of preferRaw) {
      const spec = tryParseCandidateSpec(entry);
      if (!spec || !(KNOWN_AGENTS as readonly string[]).includes(spec.agent)) {
        c.err(`${label}.route.prefer`, `모르는 에이전트 '${entry}' (가능: ${KNOWN_AGENTS.join(", ")})`);
      } else {
        prefer.push(formatCandidateSpec(spec));
      }
    }
    const agent = typeof route.agent === "string" && KNOWN_AGENTS.some((a) => a === route.agent) ? route.agent : undefined;
    if (route.agent !== undefined && !agent) c.err(`${label}.route.agent`, `에이전트 이름이 필요합니다 (가능: ${KNOWN_AGENTS.join(", ")})`);
    const model = typeof route.model === "string" && /^[\w./:-]{1,128}$/.test(route.model) ? route.model : undefined;
    if (route.model !== undefined && (!model || !agent)) c.err(`${label}.route.model`, "route.agent와 함께 모델 이름을 지정해야 합니다");
    const effort = typeof route.effort === "string" && /^[a-z]{1,16}$/.test(route.effort) ? route.effort : undefined;
    if (route.effort !== undefined && (!effort || !agent)) c.err(`${label}.route.effort`, "route.agent와 함께 영문 소문자 강도(예: low, medium, high)를 지정해야 합니다");
    const capability = c.strList(`${label}.route.capability`, route.capability);
    const tier = route.tier === "low" || route.tier === "mid" || route.tier === "high" ? route.tier : undefined;
    if (route.tier !== undefined && !tier) c.err(`${label}.route.tier`, "low | mid | high 중 하나여야 합니다");

    const guard = c.guard(`${label}.guard`, so.guard, agent);

    const out = c.obj(`${label}.output`, so.output);
    if (out) {
      c.keys(`${label}.output`, out, OUTPUT_KEYS);
      if (out.format !== undefined && !["text", "json"].includes(out.format as string)) c.err(`${label}.output.format`, "text | json 중 하나여야 합니다");
    }
    const declared = so.workspace === "worktree" && workspacePolicy !== "register" ? "clone" : so.workspace;
    const workspace = (workspacePolicy === "legacy" ? "scratch" : declared ?? "scratch") as WorkspaceMode;
    if (!WORKSPACES.includes(workspace)) c.err(`${label}.workspace`, `${WORKSPACES.join(" | ")} 중 하나여야 합니다`);
    c.minutes(`${label}.stall_minutes`, so.stall_minutes);

    // when
    let when: Expr | undefined;
    let whenSource: string | undefined;
    if (so.when !== undefined) {
      if (typeof so.when !== "string") c.err(`${label}.when`, "문자열 식이어야 합니다");
      else {
        whenSource = so.when;
        try {
          when = parseExpr(so.when, "steps", ids);
        } catch (e) {
          c.err(`${label}.when`, (e as Error).message);
        }
      }
    }

    // verify
    const verify: VerifySpec[] = [];
    if (so.verify !== undefined && !Array.isArray(so.verify)) c.err(`${label}.verify`, "목록이어야 합니다");
    (Array.isArray(so.verify) ? so.verify : []).forEach((v: unknown, j: number) => {
      const vw = `${label}.verify[${j}]`;
      const vo: Obj | undefined = typeof v === "string" ? { type: v } : isObj(v) ? v : undefined;
      if (!vo || typeof vo.type !== "string" || !Object.hasOwn(VERIFY_KEYS, vo.type)) {
        c.err(vw, `type은 ${Object.keys(VERIFY_KEYS).join(" | ")} 중 하나여야 합니다`);
        return;
      }
      c.keys(vw, vo, VERIFY_KEYS[vo.type]!);
      switch (vo.type) {
        case "expr":
          if (typeof vo.check !== "string") c.err(`${vw}.check`, "식 문자열이 필요합니다");
          else {
            try {
              verify.push({ type: "expr", check: vo.check, expr: parseExpr(vo.check, "output") });
            } catch (e) {
              c.err(`${vw}.check`, (e as Error).message);
            }
          }
          break;
        case "command":
          if (typeof vo.run !== "string" || !vo.run.trim()) c.err(`${vw}.run`, "실행할 명령이 필요합니다");
          else if (vo.run.includes("\u0000")) c.err(`${vw}.run`, "명령에 NUL 문자를 쓸 수 없습니다");
          else verify.push({ type: "command", run: vo.run, timeout_minutes: c.minutes(`${vw}.timeout_minutes`, vo.timeout_minutes) ?? DEFAULT_COMMAND_TIMEOUT_MINUTES });
          break;
        case "file_exists":
          if (typeof vo.path !== "string" || !vo.path.trim()) c.err(`${vw}.path`, "확인할 파일 경로가 필요합니다");
          else verify.push({ type: "file_exists", path: vo.path });
          break;
        case "output_schema": {
          const schema = parseOutputSchema(`${vw}.schema`, vo.schema, c);
          if (schema) verify.push({ type: "output_schema", schema });
          break;
        }
        case "llm_judge":
          verify.push({ type: "llm_judge", by: vo.by, ...(Array.isArray(vo.criteria) ? { criteria: vo.criteria.map(String) } : {}) });
          break;
        default:
          verify.push({ type: vo.type as "exit_code" | "output_nonempty" | "diff_nonempty" });
      }
    });

    const profile = c.profile(`${label}.permission_profile`, so.permission_profile) ?? defProfile;
    const effectiveProfile = profile ?? (workspace === "shared_readonly" || workspacePolicy === "legacy" ? "read-only" : "workspace-write");
    if (workspacePolicy === "register") {
      for (const name of missingCapabilities(capability, effectiveProfile)) {
        const message = CAPABILITIES.includes(name)
          ? `권한 프로필 ${effectiveProfile}에서 '${name}'을 충족할 수 없습니다`
          : `모르는 capability '${name}' (가능: ${CAPABILITIES.join(", ")})`;
        c.err(`${label}.route.capability`, message);
      }
    }
    const fullReason = c.str(`${label}.full_reason`, so.full_reason) ?? defReason;
    if (workspace === "shared_readonly") {
      if (profile && profile !== "read-only") c.err(`${label}.permission_profile`, "shared_readonly에는 read-only만 허용합니다");
      if (verify.some((check) => check.type === "command")) c.err(`${label}.verify`, "shared_readonly에는 command 검증을 허용하지 않습니다");
    }

    pend.push({
      where: label,
      whenSource,
      promptRefs: scan.refs,
      step: {
        id: sid,
        index: i,
        kind,
        depends_on: deps,
        depth: 0,
        ...(when ? { when } : {}),
        optional_inputs: optional,
        promptTemplate,
        ...(promptFile ? { prompt_file: promptFile } : {}),
        prefer,
        ...(agent ? { agent } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(tier ? { tier } : {}),
        capability,
        retry: { ...defRetry, ...c.retry(`${label}.retry`, so.retry) },
        timeout_minutes: c.minutes(`${label}.timeout_minutes`, so.timeout_minutes) ?? defTimeout,
        stall_minutes: c.minutes(`${label}.stall_minutes`, so.stall_minutes) ?? defStall,
        permission_profile: effectiveProfile,
        ...(fullReason ? { full_reason: fullReason } : {}),
        workspace,
        ...(guard ? { guard } : {}),
        verify,
      },
    });
  });

  // DAG: 순환 검사와 깊이
  const byId = new Map(pend.map((p) => [p.step.id, p.step]));
  const cycle = findCycle(pend.map((p) => p.step));
  if (cycle) c.err("steps", `DAG 순환: ${cycle.join(" → ")}`);
  else {
    const depth = new Map<string, number>();
    const visit = (s: StepDef): number => {
      const known = depth.get(s.id);
      if (known !== undefined) return known;
      const d = s.depends_on.reduce((m, dep) => {
        const t = byId.get(dep);
        return t ? Math.max(m, visit(t) + 1) : m;
      }, 0);
      depth.set(s.id, d);
      return d;
    };
    for (const p of pend) p.step.depth = visit(p.step);

    // 참조 규칙: 다른 단계 출력은 조상만 쓸 수 있고, 조건부 단계 출력을 쓰면 optional_inputs가 필요하다.
    for (const p of pend) {
      const anc = ancestors(p.step, byId);
      const used = new Map<string, "output" | "skipped">();
      for (const r of p.promptRefs) {
        if (r.kind === "input") continue;
        if (used.get(r.stepId) !== "output") used.set(r.stepId, r.kind === "output" ? "output" : "skipped");
      }
      for (const cl of p.step.when?.clauses ?? []) if (cl.ref.root === "step") used.set(cl.ref.stepId, "output");
      for (const [ref, how] of used) {
        if (!anc.has(ref)) {
          c.err(p.where, `단계 '${ref}'을(를) 참조하지만 depends_on으로 이어진 앞 단계가 아닙니다`);
          continue;
        }
        if (how === "output" && byId.get(ref)?.when && !p.step.optional_inputs.includes(ref)) {
          c.err(p.where, `조건부 단계 '${ref}'(when 있음)의 출력을 쓰므로 optional_inputs: [${ref}] 선언이 필요합니다`);
        }
      }
    }
  }

  if (c.errors.length > 0 || id === undefined || version === undefined) return { ok: false, errors: c.errors };
  return {
    ok: true,
    def: {
      id,
      version,
      ...(typeof root.description === "string" ? { description: root.description } : {}),
      inputs,
      limits,
      steps: pend.map((p) => p.step),
    },
  };
}

function ancestors(step: StepDef, byId: Map<string, StepDef>): Set<string> {
  const out = new Set<string>();
  const stack = [...step.depends_on];
  while (stack.length) {
    const id = stack.pop()!;
    if (out.has(id)) continue;
    out.add(id);
    stack.push(...(byId.get(id)?.depends_on ?? []));
  }
  return out;
}

function findCycle(steps: StepDef[]): string[] | null {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const dfs = (id: string): string[] | null => {
    color.set(id, 1);
    stack.push(id);
    for (const d of byId.get(id)?.depends_on ?? []) {
      if (!byId.has(d)) continue;
      const cd = color.get(d) ?? 0;
      if (cd === 1) {
        const from = stack.indexOf(d);
        // 의존 방향(뒤 단계 → 앞 단계)을 실행 방향으로 뒤집어 보여 준다.
        return [...stack.slice(from), d].reverse();
      }
      if (cd === 0) {
        const r = dfs(d);
        if (r) return r;
      }
    }
    stack.pop();
    color.set(id, 2);
    return null;
  };
  for (const s of steps) {
    if ((color.get(s.id) ?? 0) === 0) {
      const r = dfs(s.id);
      if (r) return r;
    }
  }
  return null;
}

/** 실행 시 입력 검사: 필수 입력 누락·모르는 입력·타입. 통과하면 기본값을 채운 문자열 맵을 돌려준다. */
export function resolveInputs(def: WorkflowDef, given: Record<string, string>): { ok: true; inputs: Record<string, string> } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const k of Object.keys(given)) {
    if (!Object.hasOwn(def.inputs, k)) errors.push(`inputs.${k}: 워크플로우 '${def.id}'에 없는 입력입니다 (가능: ${Object.keys(def.inputs).join(", ") || "없음"})`);
  }
  for (const [name, spec] of Object.entries(def.inputs)) {
    const v = Object.hasOwn(given, name) ? given[name] : spec.default !== undefined ? String(spec.default) : undefined;
    if (v === undefined) {
      if (spec.required) errors.push(`inputs.${name}: 필수 입력이 없습니다 (${name}=<값>)`);
      continue;
    }
    if (spec.type === "number" && !Number.isFinite(Number(v))) errors.push(`inputs.${name}: 숫자여야 합니다 (받은 값 '${v}')`);
    if (spec.type === "boolean" && v !== "true" && v !== "false") errors.push(`inputs.${name}: true 또는 false여야 합니다 (받은 값 '${v}')`);
    out[name] = v;
  }
  return errors.length ? { ok: false, errors } : { ok: true, inputs: out };
}
