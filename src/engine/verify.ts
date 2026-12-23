import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import vm from "node:vm";
import { launched } from "../launcher.js";
import { digestOf, FailureCollector, signatureFromDigest } from "../signature.js";
import { evalExpr, getPath, parseJsonOutput } from "../workflow/expr.js";
import { JSON_SCHEMA_TYPES, type JsonSchema, type JsonSchemaTypeName, type VerifySpec } from "../workflow/types.js";
import { checkRegexPattern, JSON_SCHEMA_ALLOWED_KEYS } from "../workflow/validate.js";

/** 검증(설계 5.2 표). exit_code는 Runner가 수거 때 idx 0으로 이미 남겼다. */

export interface CheckResult {
  type: VerifySpec["type"];
  verdict: "pass" | "fail" | "skipped" | "error";
  evidence: string;
  /** 시그니처에 넣는 "실패한 기준 또는 명령" */
  criterion: string;
  reruns: number;
  /** 시그니처 근거: 실패 식별자 전체 집합의 sha256(명령이면 출력 스트림 전체에서 모은 것) */
  sigDigest: string;
}

const COMMAND_RERUN_LIMIT = 1; // 실패 시 1회만 재실행(hide RERUN_LIMIT)
const EVIDENCE_LIMIT = 2000;
const OUTPUT_KEEP = 64 * 1024;

function tail(s: string, n = EVIDENCE_LIMIT): string {
  return s.length > n ? `…${s.slice(-n)}` : s;
}

function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // 이미 모두 끝났다(ESRCH)
  }
}

interface CommandRun {
  code: number | null;
  /** 증거로 보여 줄 출력 끝부분 */
  out: string;
  /** 출력 전체에서 모은 실패 식별자 집합의 해시 */
  digest: string;
  timedOut: boolean;
  /** 프로세스를 시작하지 못한 경우(잘못된 명령 문자열·셸 없음 등) */
  spawnError?: string;
}

export interface CommandHooks {
  /**
   * 프로세스 그룹을 만든 직후, 명령이 실제로 시작하기 전(시작 게이트 앞). 실행기가 죽어도 다음 실행기가 정리할 수
   * 있게 영속 기록한다. 기록이 끝나야 게이트가 열린다. 던지면 그룹을 죽이고 명령은 돌지 않는다.
   */
  onStart?: (pgid: number) => void;
  /**
   * 그룹에 SIGKILL을 보낸 뒤. 던지면 runCommand는 결과 대신 {@link CommandHookError}로 거절하고, runChecks도 같은 검증
   * 안에서 명령을 다시 돌리지 않고 그 오류를 올린다. 닫히지 않은 시작 기록이 다음 실행의 정리 근거로 남는다.
   */
  onFinish?: (pgid: number) => void;
  home?: string;
  /**
   * 명령이 도는 동안 주기적으로 부른다. 던지면 그룹에 SIGKILL을 보내고 자식 close를 기다리지 않고(다른 그룹의 후손이
   * 출력 파이프를 쥐고 있어도) 종료 기록을 시도한 뒤 {@link CommandHookError}로 거절한다.
   */
  stop?: () => boolean;
  deadline?: number;
}

/**
 * 명령이 도는 동안이나 끝난 뒤 부른 훅이 던진 오류. 자식 이벤트 콜백 안에서 던진 예외가 Promise 밖(프로세스)으로
 * 새지 않고 기다리는 호출에 전달되게 감싼다. 그룹에는 SIGKILL을 보냈을 뿐 소멸은 확인하지 않았다. finish 훅 실패면
 * 시작 기록이 닫히지 않은 채 남으므로, 다음 실행기가 그 기록(pgid·시작 시각)으로 그룹을 대조·정리한 뒤 이어 간다.
 */
export class CommandHookError extends Error {
  constructor(readonly hook: "finish" | "stop", readonly pgid: number | undefined, cause: unknown) {
    const reason = describeCause(cause);
    const group = pgid ? `프로세스 그룹 ${pgid}에 SIGKILL 보냄` : "프로세스 그룹 없음";
    super(
      hook === "finish"
        ? `검증 명령 종료 기록 실패(${group}; 시작 기록이 열린 채 남아 다음 실행이 그룹을 대조·정리함): ${reason}`
        : `검증 명령 중단 판정 실패(${group}): ${reason}`,
      { cause },
    );
    this.name = "CommandHookError";
  }
}

/** 던진 값의 설명. 설명을 만들다 다시 던지는 값(Object.create(null)·던지는 getter 등)도 거절을 막지 않게 한다. */
function describeCause(cause: unknown): string {
  try {
    return cause instanceof Error ? cause.message : String(cause);
  } catch {
    return "설명할 수 없는 값을 던짐";
  }
}

/**
 * 시작 게이트: 셸이 stdin에서 한 줄을 받은 뒤에야 명령을 exec한다. 게이트를 열기 전에 부모(실행기)가 죽으면
 * 파이프가 닫혀 read가 EOF로 실패하고 명령은 돌지 않는다(리뷰 3라운드 A: 시작 후 기록 전에 죽는 구간을 없앤다).
 */
const GATED = 'IFS= read -r _ || exit 125; exec /bin/sh -c "$1"';

/** 테스트 전용: 이 파일을 쓰고 기록 전에 멈춰, "자식은 만들었고 기록은 아직" 구간을 고정한다. */
function testHoldBeforeRecord(): void {
  const hold = process.env.EVOROUTE_TEST_HOLD_BEFORE_RECORD;
  if (!hold) return;
  fs.writeFileSync(hold, String(process.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
}

/**
 * 작업 폴더에서 `sh -c`로 실행한다. 자식은 새 프로세스 그룹(detached)이라, 시간이 지나면 그룹째 죽이고
 * 정상 종료 뒤에도 남은 하위 프로세스를 그룹째 정리한다. 시간 초과는 종료 코드와 상관없이 실패다.
 */
export function runCommand(cmd: string, cwd: string, timeoutMs: number, hooks: CommandHooks = {}): Promise<CommandRun> {
  return new Promise((resolve, reject) => {
    if (hooks.stop?.()) {
      resolve({ code: null, out: "", digest: digestOf("mission_limit"), timedOut: true });
      return;
    }
    let out = "";
    let timedOut = false;
    // 스트림마다 decoder·부분 줄·수집기를 따로 둔다(조각 사이에 다른 스트림 행이 끼어도 섞이지 않게)
    const streams = [0, 1].map(() => ({ decoder: new StringDecoder("utf8"), collector: new FailureCollector() }));
    let child: ReturnType<typeof spawn>;
    try {
      const [exe, argv] = launched("/bin/sh", ["-c", GATED, "evoroute-verify", cmd]);
      child = spawn(exe, argv, {
        cwd, stdio: ["pipe", "pipe", "pipe"], detached: true,
        env: hooks.home ? { ...process.env, HOME: hooks.home } : undefined,
      });
    } catch (e) {
      resolve({ code: null, out: "", digest: digestOf("spawn_error"), timedOut: false, spawnError: (e as Error).message });
      return;
    }
    child.on("error", () => {}); // 아래 기록 실패로 일찍 끝내는 경우에도 처리되지 않은 error가 되지 않게
    child.stdin?.on("error", () => {}); // 셸이 먼저 끝나 파이프가 닫힌 경우(EPIPE)
    if (child.pid) {
      try {
        testHoldBeforeRecord();
        hooks.onStart?.(child.pid);
      } catch (e) {
        killGroup(child.pid);
        child.stdin?.destroy();
        resolve({ code: null, out: "", digest: digestOf("record_error"), timedOut: false, spawnError: `시작 기록 실패: ${(e as Error).message}` });
        return;
      }
    }
    // 기록이 커밋됐으니 게이트를 연다. 명령의 stdin은 그대로 닫힌다(EOF).
    child.stdin?.end("\n");
    const onData = (st: (typeof streams)[number]) => (d: Buffer) => {
      const text = st.decoder.write(d);
      st.collector.push(text);
      out = (out + text).slice(-OUTPUT_KEEP);
    };
    child.stdout?.on("data", onData(streams[0]!));
    child.stderr?.on("data", onData(streams[1]!));
    const stop = () => {
      timedOut = true;
      killGroup(child.pid);
    };
    const timer = setTimeout(stop, Math.min(timeoutMs, (hooks.deadline ?? Infinity) - Date.now()));
    // 타이머·자식 이벤트 콜백 안에서 훅이 던지면 Promise 밖으로 새므로, 잡아서 done에서 거절로 전달한다.
    let stopFailure: { error: unknown } | undefined;
    const monitor = hooks.stop && setInterval(() => {
      try {
        if (hooks.stop?.()) stop();
      } catch (e) {
        // 중단 판정을 못 하면 결과도 쓸 수 없다. close를 기다리지 않고 바로 정산한다: 다른 그룹으로 빠진 후손이
        // 출력 파이프를 쥐고 있으면 close가 오지 않아 실행권 정리까지 가지 못한다.
        stopFailure = { error: e };
        timedOut = true;
        done({ code: null, out, digest: "", timedOut });
        for (const s of [child.stdin, child.stdout, child.stderr]) s?.destroy();
      }
    }, 300);
    let settled = false;
    const done = (r: CommandRun) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (monitor) clearInterval(monitor);
      killGroup(child.pid); // 셸이 끝난 뒤 남은 하위 프로세스 정리(신호만 보낸다)
      for (const st of streams) st.collector.push(st.decoder.end());
      let failure = stopFailure && new CommandHookError("stop", child.pid, stopFailure.error);
      if (child.pid) {
        try {
          hooks.onFinish?.(child.pid);
        } catch (e) {
          failure = new CommandHookError("finish", child.pid, e);
        }
      }
      if (failure) {
        reject(failure);
        return;
      }
      resolve({ ...r, digest: FailureCollector.merge(...streams.map((st) => st.collector)).digest() });
    };
    child.once("error", (e) => done({ code: null, out, digest: "", timedOut, spawnError: e.message }));
    child.once("close", (code) => done({ code, out, digest: "", timedOut }));
  });
}

function commandOk(r: CommandRun): boolean {
  return r.code === 0 && !r.timedOut && !r.spawnError;
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function jsonTypeOf(v: unknown): JsonSchemaTypeName {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "string") return "string";
  return "object";
}

function matchesJsonType(v: unknown, expected: JsonSchemaTypeName): boolean {
  switch (expected) {
    case "null": return v === null;
    case "boolean": return typeof v === "boolean";
    case "string": return typeof v === "string";
    case "number": return typeof v === "number" && Number.isFinite(v);
    case "integer": return typeof v === "number" && Number.isInteger(v);
    case "array": return Array.isArray(v);
    case "object": return isPlainObj(v);
  }
}

function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonDeepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a as Record<string, unknown>);
  const bKeys = Object.keys(b as Record<string, unknown>);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.hasOwn(b, k)) return false;
    if (!jsonDeepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}

function childPath(base: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
}

interface SchemaViolation {
  path: string;
  rule: string;
  message: string;
}

const REGEX_TIMEOUT_MS = 100;
const MAX_REGEX_INPUT_LENGTH = 64 * 1024;

class SchemaRuntimeError extends Error {
  constructor(message: string, readonly sigDigest: string = "invalid_schema") {
    super(message);
  }
}

function testRegexWithTimeout(pattern: string, value: string, currentPath: string): boolean {
  if (value.length > MAX_REGEX_INPUT_LENGTH) {
    throw new SchemaRuntimeError(
      `${currentPath}: pattern 검증 대상 문자열 길이가 상한(${MAX_REGEX_INPUT_LENGTH}자)을 초과했습니다`,
      "pattern_timeout",
    );
  }
  const sandbox = Object.assign(Object.create(null), { pattern, value });
  try {
    return Boolean(vm.runInNewContext("new RegExp(pattern).test(value)", sandbox, { timeout: REGEX_TIMEOUT_MS }));
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "ERR_SCRIPT_EXECUTION_TIMEOUT" || /timed out/i.test((e as Error).message)) {
      throw new SchemaRuntimeError(`${currentPath}.pattern: 정규식 검증 시간 초과(${REGEX_TIMEOUT_MS}ms)`, "pattern_timeout");
    }
    throw new SchemaRuntimeError(`${currentPath}.pattern: ${(e as Error).message}`, "invalid_schema");
  }
}

function assertRuntimeSchemaSupported(schema: JsonSchema, currentPath: string): void {
  for (const key of Object.keys(schema)) {
    if (schema[key] === undefined) continue;
    if (!JSON_SCHEMA_ALLOWED_KEYS.has(key)) {
      throw new Error(`${currentPath}: 지원하지 않는 JSON Schema 키워드 '${key}'`);
    }
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (types.length === 0 || types.some((t) => !(JSON_SCHEMA_TYPES as readonly string[]).includes(t))) {
      throw new Error(`${currentPath}.type: 지원하지 않는 타입 정의입니다`);
    }
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") {
    throw new Error(`${currentPath}.additionalProperties: boolean만 지원합니다`);
  }
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some((x) => typeof x !== "string"))) {
    throw new Error(`${currentPath}.required: 문자열 배열이어야 합니다`);
  }
  if (schema.properties !== undefined && !isPlainObj(schema.properties)) {
    throw new Error(`${currentPath}.properties: 객체여야 합니다`);
  }
  if (schema.items !== undefined && !isPlainObj(schema.items)) {
    throw new Error(`${currentPath}.items: JSON Schema 객체여야 합니다`);
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
    throw new Error(`${currentPath}.enum: 비어 있지 않은 배열이어야 합니다`);
  }
  if (schema.pattern !== undefined && typeof schema.pattern !== "string") {
    throw new Error(`${currentPath}.pattern: 문자열 정규식이어야 합니다`);
  }
}

function assertSchemaTreeSupported(schema: JsonSchema, currentPath: string, seen: Set<object>): void {
  if (seen.has(schema)) throw new Error(`${currentPath}: JSON Schema에 순환 참조가 있습니다`);
  seen.add(schema);
  try {
    assertRuntimeSchemaSupported(schema, currentPath);
    if (typeof schema.pattern === "string") {
      const patternErr = checkRegexPattern(schema.pattern);
      if (patternErr) throw new Error(`${currentPath}.pattern: ${patternErr}`);
    }
    if (isPlainObj(schema.properties)) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (!isPlainObj(propSchema)) throw new Error(`${childPath(currentPath, key)}: JSON Schema 객체여야 합니다`);
        assertSchemaTreeSupported(propSchema as JsonSchema, childPath(currentPath, key), seen);
      }
    }
    if (isPlainObj(schema.items)) {
      assertSchemaTreeSupported(schema.items as JsonSchema, `${currentPath}.items`, seen);
    }
  } finally {
    seen.delete(schema);
  }
}

function validateValueAgainstSchema(val: unknown, schema: JsonSchema, currentPath: string, violations: SchemaViolation[]): void {
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => matchesJsonType(val, t))) {
      violations.push({
        path: currentPath,
        rule: "type",
        message: `${currentPath}: 타입은 ${allowed.join(" | ")}이어야 합니다 (실제: ${jsonTypeOf(val)})`,
      });
    }
  }

  if (Object.hasOwn(schema, "const")) {
    if (!jsonDeepEqual(val, schema.const)) {
      violations.push({
        path: currentPath,
        rule: "const",
        message: `${currentPath}: 값이 ${JSON.stringify(schema.const)}와 일치해야 합니다`,
      });
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((item) => jsonDeepEqual(val, item))) {
      violations.push({
        path: currentPath,
        rule: "enum",
        message: `${currentPath}: 허용된 값(${schema.enum.map((x) => JSON.stringify(x)).join(", ")}) 중 하나여야 합니다`,
      });
    }
  }

  if (typeof val === "string") {
    const len = [...val].length;
    if (typeof schema.minLength === "number" && len < schema.minLength) {
      violations.push({
        path: currentPath,
        rule: "minLength",
        message: `${currentPath}: 길이는 최소 ${schema.minLength}자여야 합니다 (실제: ${len})`,
      });
    }
    if (typeof schema.maxLength === "number" && len > schema.maxLength) {
      violations.push({
        path: currentPath,
        rule: "maxLength",
        message: `${currentPath}: 길이는 최대 ${schema.maxLength}자여야 합니다 (실제: ${len})`,
      });
    }
    if (typeof schema.pattern === "string") {
      const patternErr = checkRegexPattern(schema.pattern);
      if (patternErr) throw new SchemaRuntimeError(`${currentPath}.pattern: ${patternErr}`);
      if (!testRegexWithTimeout(schema.pattern, val, currentPath)) {
        violations.push({
          path: currentPath,
          rule: "pattern",
          message: `${currentPath}: 패턴 /${schema.pattern}/에 일치하지 않습니다`,
        });
      }
    }
  }

  if (typeof val === "number" && Number.isFinite(val)) {
    if (typeof schema.minimum === "number" && val < schema.minimum) {
      violations.push({
        path: currentPath,
        rule: "minimum",
        message: `${currentPath}: 값은 ${schema.minimum} 이상이어야 합니다 (실제: ${val})`,
      });
    }
    if (typeof schema.maximum === "number" && val > schema.maximum) {
      violations.push({
        path: currentPath,
        rule: "maximum",
        message: `${currentPath}: 값은 ${schema.maximum} 이하여야 합니다 (실제: ${val})`,
      });
    }
  }

  if (Array.isArray(val)) {
    if (typeof schema.minItems === "number" && val.length < schema.minItems) {
      violations.push({
        path: currentPath,
        rule: "minItems",
        message: `${currentPath}: 항목 수는 최소 ${schema.minItems}개여야 합니다 (실제: ${val.length})`,
      });
    }
    if (typeof schema.maxItems === "number" && val.length > schema.maxItems) {
      violations.push({
        path: currentPath,
        rule: "maxItems",
        message: `${currentPath}: 항목 수는 최대 ${schema.maxItems}개여야 합니다 (실제: ${val.length})`,
      });
    }
    if (isPlainObj(schema.items)) {
      for (let i = 0; i < val.length; i++) {
        validateValueAgainstSchema(val[i], schema.items as JsonSchema, `${currentPath}[${i}]`, violations);
      }
    }
  }

  if (isPlainObj(val)) {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!Object.hasOwn(val, key)) {
          const p = childPath(currentPath, key);
          violations.push({
            path: p,
            rule: "required",
            message: `${p}: 필수 필드가 누락되었습니다`,
          });
        }
      }
    }
    if (isPlainObj(schema.properties)) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (Object.hasOwn(val, key) && isPlainObj(propSchema)) {
          validateValueAgainstSchema(val[key], propSchema as JsonSchema, childPath(currentPath, key), violations);
        }
      }
    }
    if (schema.additionalProperties === false) {
      const props = isPlainObj(schema.properties) ? schema.properties : null;
      for (const key of Object.keys(val)) {
        if (!props || !Object.hasOwn(props, key)) {
          const p = childPath(currentPath, key);
          violations.push({
            path: p,
            rule: "additionalProperties",
            message: `${p}: 허용되지 않은 추가 필드입니다`,
          });
        }
      }
    }
  }
}

function checkOutputSchema(schema: JsonSchema, output: string): CheckResult {
  if (!isPlainObj(schema)) {
    return {
      type: "output_schema",
      verdict: "error",
      evidence: "유효한 JSON Schema 객체가 없습니다",
      criterion: "",
      reruns: 0,
      sigDigest: "invalid_schema",
    };
  }
  try {
    assertSchemaTreeSupported(schema, "$", new Set<object>());
  } catch (e) {
    return {
      type: "output_schema",
      verdict: "error",
      evidence: `스키마 오류: ${(e as Error).message}`,
      criterion: "",
      reruns: 0,
      sigDigest: "invalid_schema",
    };
  }
  const parsed = parseJsonOutput(output);
  if (parsed === undefined) {
    return {
      type: "output_schema",
      verdict: "fail",
      evidence: "출력이 유효한 JSON이 아닙니다",
      criterion: "",
      reruns: 0,
      sigDigest: sha256Hex("$:not_json"),
    };
  }
  const violations: SchemaViolation[] = [];
  try {
    validateValueAgainstSchema(parsed, schema, "$", violations);
  } catch (e) {
    const sigDigest = e instanceof SchemaRuntimeError ? e.sigDigest : "invalid_schema";
    return {
      type: "output_schema",
      verdict: "error",
      evidence: `스키마 오류: ${(e as Error).message}`,
      criterion: "",
      reruns: 0,
      sigDigest,
    };
  }
  if (violations.length === 0) {
    return {
      type: "output_schema",
      verdict: "pass",
      evidence: "JSON Schema 검증 통과",
      criterion: "",
      reruns: 0,
      sigDigest: "",
    };
  }
  const sigKeys = [...new Set(violations.map((x) => `${x.path}:${x.rule}`))].sort();
  return {
    type: "output_schema",
    verdict: "fail",
    evidence: tail(violations.map((x) => x.message).join("\n")),
    criterion: "",
    reruns: 0,
    sigDigest: sha256Hex(sigKeys.join("\u0000")),
  };
}

const GIT_SAFE_ENV_KEYS = ["PATH", "HOME", "USER", "TMPDIR", "LANG", "LC_ALL", "TZ"] as const;

export function buildGitEnv(ceilingDir?: string, configPairs: readonly (readonly [string, string])[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
  };
  for (const key of GIT_SAFE_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  if (ceilingDir) env.GIT_CEILING_DIRECTORIES = ceilingDir;
  if (configPairs.length > 0) {
    env.GIT_CONFIG_COUNT = String(configPairs.length);
    configPairs.forEach(([k, v], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = k;
      env[`GIT_CONFIG_VALUE_${i}`] = v;
    });
  }
  return env;
}

export const BASE_GIT_CONFIG_OVERRIDES: readonly (readonly [string, string])[] = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["core.attributesFile", "/dev/null"],
  ["core.pager", "cat"],
  ["core.sshCommand", "/usr/bin/false"],
  ["core.askPass", "/usr/bin/false"],
  ["core.gitProxy", ""],
  ["core.alternateRefsCommand", ""],
  ["diff.external", ""],
  ["status.submoduleSummary", "false"],
];

const ALLOWED_GIT_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "core.repositoryformatversion",
  "core.filemode",
  "core.bare",
  "core.logallrefupdates",
  "core.ignorecase",
  "core.precomposeunicode",
  "core.symlinks",
  "core.autocrlf",
  "core.eol",
  "core.safecrlf",
  "core.quotepath",
  "core.hidedotfiles",
  "extensions.objectformat",
  "user.name",
  "user.email",
  "init.defaultbranch",
]);

function isAllowedGitConfigKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (ALLOWED_GIT_CONFIG_KEYS.has(lower)) return true;
  if (/^branch\..+\.(remote|merge|rebase)$/i.test(key)) return true;
  if (/^remote\..+\.(url|fetch)$/i.test(key)) return true;
  return false;
}

function isUnsafeRemoteUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("-")) return true;
  // ext::, fd:: 등 Git remote helper 외부 명령 프로토콜 차단
  if (/^[a-z0-9+.-]+::/i.test(trimmed)) return true;
  return false;
}

function runGitSafe(cwd: string, env: NodeJS.ProcessEnv, args: string[]): { ok: true; stdout: string } | { ok: false; stderr: string } {
  try {
    const [cmd, argv] = launched("git", args);
    const stdout = execFileSync(cmd, argv, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, stdout };
  } catch (e) {
    const err = e as { stderr?: string | Buffer; message?: string };
    const stderr = typeof err.stderr === "string"
      ? err.stderr.trim()
      : Buffer.isBuffer(err.stderr)
        ? err.stderr.toString("utf8").trim()
        : err.message ?? "git 실행 실패";
    return { ok: false, stderr };
  }
}

/**
 * 저장소 로컬 .git/config를 엄격한 허용 목록(fail-closed)으로 검사한다.
 * git config --local --no-includes -z --list는 INI 파싱만 수행하므로 filter·hook·promisor·diff 드라이버를 실행하지 않는다.
 * 비허용 키(filter.*, diff.*, extensions.partialClone, remote.*.promisor/uploadpack/vcs, core.sshCommand/fsmonitor/hooksPath/worktree, include.* 등)
 * 또는 위험한 remote.*.url(ext::/fd::/'-' 시작)이 있으면 즉시 unsafe_git_config 오류로 차단한다.
 * 동시에 .gitattributes의 text/eol/ident/working-tree-encoding 속성은 유지돼 클린 CRLF 저장소를 오탐하지 않는다.
 */
/** `git config --local --no-includes -z --list` 출력을 허용 목록(fail-closed)으로 검사한다. */
export function validateLocalGitConfigList(stdout: string): { ok: true } | { ok: false; error: string; sigDigest: "unsafe_git_config" } {
  const disallowed: string[] = [];
  for (const entry of stdout.split("\0")) {
    if (!entry) continue;
    const nl = entry.indexOf("\n");
    const key = nl >= 0 ? entry.slice(0, nl) : entry;
    const value = nl >= 0 ? entry.slice(nl + 1) : "";
    if (!key || key.includes("\r")) {
      return { ok: false, error: "git config 키 형식이 올바르지 않습니다", sigDigest: "unsafe_git_config" };
    }
    if (!isAllowedGitConfigKey(key)) {
      disallowed.push(key);
      continue;
    }
    if (/^remote\..+\.url$/i.test(key) && isUnsafeRemoteUrl(value)) {
      disallowed.push(`${key}(위험한 URL)`);
    }
  }
  if (disallowed.length > 0) {
    const unique = [...new Set(disallowed)].sort();
    return {
      ok: false,
      error: `허용되지 않은 로컬 git config 키가 감지되었습니다: ${unique.join(", ")}`,
      sigDigest: "unsafe_git_config",
    };
  }
  return { ok: true };
}

function inspectLocalGitConfig(cwd: string, ceilingDir?: string): { ok: true; env: NodeJS.ProcessEnv } | { ok: false; error: string; sigDigest: "unsafe_git_config" | "git_error" } {
  const safeEnv = buildGitEnv(ceilingDir, BASE_GIT_CONFIG_OVERRIDES);
  const listed = runGitSafe(cwd, safeEnv, ["config", "--local", "--no-includes", "-z", "--list"]);
  if (!listed.ok) {
    return { ok: false, error: `git config 검사 실패: ${listed.stderr}`, sigDigest: "git_error" };
  }
  const checked = validateLocalGitConfigList(listed.stdout);
  if (!checked.ok) return checked;
  return { ok: true, env: safeEnv };
}

function checkDiffNonempty(workspace: string): CheckResult {
  let realWorkspace: string;
  try {
    realWorkspace = fs.realpathSync(workspace);
    if (!fs.statSync(realWorkspace).isDirectory()) {
      return {
        type: "diff_nonempty",
        verdict: "error",
        evidence: `작업 경로가 폴더가 아닙니다: ${workspace}`,
        criterion: "",
        reruns: 0,
        sigDigest: "not_git_repo",
      };
    }
  } catch {
    return {
      type: "diff_nonempty",
      verdict: "error",
      evidence: `작업 폴더를 찾을 수 없습니다: ${workspace}`,
      criterion: "",
      reruns: 0,
      sigDigest: "not_git_repo",
    };
  }

  const parentDir = path.dirname(realWorkspace);
  const ceilingDir = parentDir !== realWorkspace ? parentDir : undefined;
  const probeEnv = buildGitEnv(ceilingDir, BASE_GIT_CONFIG_OVERRIDES);

  const inside = runGitSafe(realWorkspace, probeEnv, ["rev-parse", "--is-inside-work-tree"]);
  const top = inside.ok ? runGitSafe(realWorkspace, probeEnv, ["rev-parse", "--show-toplevel"]) : inside;
  if (!inside.ok || inside.stdout.trim() !== "true" || !top.ok) {
    return {
      type: "diff_nonempty",
      verdict: "error",
      evidence: `Git 저장소가 아닙니다: ${workspace}`,
      criterion: "",
      reruns: 0,
      sigDigest: "not_git_repo",
    };
  }
  let realTop: string;
  try {
    realTop = fs.realpathSync(top.stdout.trim());
  } catch {
    realTop = "";
  }
  if (realTop !== realWorkspace) {
    return {
      type: "diff_nonempty",
      verdict: "error",
      evidence: `작업 폴더가 Git 저장소 루트가 아닙니다: ${workspace}`,
      criterion: "",
      reruns: 0,
      sigDigest: "not_git_repo",
    };
  }

  const inspected = inspectLocalGitConfig(realWorkspace, ceilingDir);
  if (!inspected.ok) {
    return {
      type: "diff_nonempty",
      verdict: "error",
      evidence: inspected.error,
      criterion: "",
      reruns: 0,
      sigDigest: inspected.sigDigest,
    };
  }
  const env = inspected.env;

  // .gitignore로 무시된 파일은 의도적으로 제외한다(git status --porcelain 기본 동작).
  const status = runGitSafe(realWorkspace, env, ["status", "--porcelain", "--ignore-submodules=dirty"]);
  if (!status.ok) {
    return {
      type: "diff_nonempty",
      verdict: "error",
      evidence: `git status 실패: ${status.stderr}`,
      criterion: "",
      reruns: 0,
      sigDigest: "git_error",
    };
  }
  const statusLines = status.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  if (statusLines.length > 0) {
    return {
      type: "diff_nonempty",
      verdict: "pass",
      evidence: tail(`작업 트리 변경 ${statusLines.length}건:\n${statusLines.join("\n")}`),
      criterion: "",
      reruns: 0,
      sigDigest: "",
    };
  }

  const head = runGitSafe(realWorkspace, env, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (!head.ok) {
    return {
      type: "diff_nonempty",
      verdict: "fail",
      evidence: "변경된 파일이나 커밋된 diff가 없습니다",
      criterion: "",
      reruns: 0,
      sigDigest: "empty_diff",
    };
  }
  const headSha = head.stdout.trim();

  const isAncestor = (ancestorRef: string, descendantRef: string): boolean =>
    runGitSafe(realWorkspace, env, ["merge-base", "--is-ancestor", ancestorRef, descendantRef]).ok;

  const checkCommittedDiff = (baseSha: string, label: string): CheckResult => {
    if (baseSha === headSha) {
      return {
        type: "diff_nonempty",
        verdict: "fail",
        evidence: "변경된 파일이나 커밋된 diff가 없습니다",
        criterion: "",
        reruns: 0,
        sigDigest: "empty_diff",
      };
    }
    const diff = runGitSafe(realWorkspace, env, [
      "diff-tree", "-r", "--no-renames", "--name-status", "--no-ext-diff", "--no-textconv", baseSha, "HEAD", "--",
    ]);
    if (!diff.ok) {
      return {
        type: "diff_nonempty",
        verdict: "error",
        evidence: `git diff-tree 실패: ${diff.stderr}`,
        criterion: "",
        reruns: 0,
        sigDigest: "git_error",
      };
    }
    const diffLines = diff.stdout.split(/\r?\n/).filter((line) => line.length > 0);
    if (diffLines.length > 0) {
      return {
        type: "diff_nonempty",
        verdict: "pass",
        evidence: tail(`커밋 diff ${diffLines.length}건 (${label}..HEAD):\n${diffLines.join("\n")}`),
        criterion: "",
        reruns: 0,
        sigDigest: "",
      };
    }
    return {
      type: "diff_nonempty",
      verdict: "fail",
      evidence: "변경된 파일이나 커밋된 diff가 없습니다",
      criterion: "",
      reruns: 0,
      sigDigest: "empty_diff",
    };
  };

  // 1순위: @{upstream} (HEAD의 조상일 때만 기준선으로 사용; upstream이 HEAD보다 앞서면 변경 없음으로 fail)
  const upstream = runGitSafe(realWorkspace, env, ["rev-parse", "--verify", "--quiet", "@{upstream}"]);
  if (upstream.ok && upstream.stdout.trim()) {
    const upstreamSha = upstream.stdout.trim();
    if (isAncestor(upstreamSha, "HEAD")) {
      return checkCommittedDiff(upstreamSha, "@{upstream}");
    }
    if (isAncestor("HEAD", upstreamSha)) {
      return {
        type: "diff_nonempty",
        verdict: "fail",
        evidence: "변경된 파일이나 커밋된 diff가 없습니다 (@{upstream}이 HEAD보다 앞서 있음)",
        criterion: "",
        reruns: 0,
        sigDigest: "empty_diff",
      };
    }
    const mb = runGitSafe(realWorkspace, env, ["merge-base", upstreamSha, "HEAD"]);
    if (mb.ok && mb.stdout.trim() && isAncestor(mb.stdout.trim(), "HEAD")) {
      return checkCommittedDiff(mb.stdout.trim(), "merge-base(@{upstream},HEAD)");
    }
  }

  // 2순위: HEAD의 조상인 다른 로컬 브랜치 중 가장 가까운 기준선 (일반 clone의 기본 브랜치 등)
  const currentRef = runGitSafe(realWorkspace, env, ["symbolic-ref", "--quiet", "HEAD"]);
  const currentBranch = currentRef.ok ? currentRef.stdout.trim() : "";
  const branches = runGitSafe(realWorkspace, env, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/"]);
  if (branches.ok) {
    const others = branches.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const sp = line.lastIndexOf(" ");
        return sp > 0 ? { ref: line.slice(0, sp), sha: line.slice(sp + 1) } : null;
      })
      .filter((entry): entry is { ref: string; sha: string } => entry !== null && entry.ref !== currentBranch);

    let closest: { ref: string; sha: string; distance: number } | null = null;
    for (const other of others) {
      if (other.sha === headSha) {
        closest = { ...other, distance: 0 };
        break;
      }
      if (!isAncestor(other.sha, "HEAD")) continue;
      const distRes = runGitSafe(realWorkspace, env, ["rev-list", "--count", `${other.sha}..HEAD`]);
      if (!distRes.ok) continue;
      const distance = Number(distRes.stdout.trim());
      if (Number.isFinite(distance) && (!closest || distance < closest.distance)) {
        closest = { ...other, distance };
      }
    }
    if (closest) {
      return checkCommittedDiff(closest.sha, closest.ref);
    }
  }

  // 3순위: detached 소스 clone 등에서 생성된 현재 브랜치의 reflog 생성 지점 ("branch: Created from ...")
  if (currentBranch) {
    const reflog = runGitSafe(realWorkspace, env, ["reflog", "show", "--format=%H %gs", currentBranch]);
    if (reflog.ok) {
      const lines = reflog.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const oldest = lines[lines.length - 1];
      if (oldest) {
        const sp = oldest.indexOf(" ");
        const createdSha = sp > 0 ? oldest.slice(0, sp) : "";
        const subject = sp > 0 ? oldest.slice(sp + 1) : "";
        if (/^[0-9a-f]{40,64}$/i.test(createdSha) && subject.startsWith("branch: Created from ") && isAncestor(createdSha, "HEAD")) {
          return checkCommittedDiff(createdSha, `${currentBranch}@created`);
        }
      }
    }
  }

  // 최초 단일 커밋만 있는 클린 저장소(부모 커밋 없음)는 커밋 diff가 존재할 수 없으므로 empty_diff
  const hasParent = runGitSafe(realWorkspace, env, ["rev-parse", "--verify", "--quiet", "HEAD^"]);
  if (!hasParent.ok) {
    return {
      type: "diff_nonempty",
      verdict: "fail",
      evidence: "변경된 파일이나 커밋된 diff가 없습니다",
      criterion: "",
      reruns: 0,
      sigDigest: "empty_diff",
    };
  }

  // HEAD~1 폴백은 과거 이력으로 오탐 pass를 유발하므로 사용하지 않고 기준선 부재 오류를 반환한다.
  return {
    type: "diff_nonempty",
    verdict: "error",
    evidence: "작업 트리 변경이 없고 커밋 diff를 비교할 기준(upstream·기준 브랜치·브랜치 생성 이력)을 찾을 수 없습니다",
    criterion: "",
    reruns: 0,
    sigDigest: "no_baseline",
  };
}

export async function runChecks(specs: readonly VerifySpec[], ctx: { output: string; workspace: string }, hooks: CommandHooks = {}): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const v of specs) {
    if (hooks.stop?.()) break;
    switch (v.type) {
      case "exit_code":
        results.push({ type: v.type, verdict: "pass", evidence: "수거 때 확인(idx 0)", criterion: "", reruns: 0, sigDigest: "" });
        break;
      case "output_nonempty": {
        const n = ctx.output.trim().length;
        const evidence = `${ctx.output.length} chars`;
        results.push({ type: v.type, verdict: n > 0 ? "pass" : "fail", evidence, criterion: "", reruns: 0, sigDigest: n > 0 ? "" : "empty" });
        break;
      }
      case "expr": {
        const obj = parseJsonOutput(ctx.output);
        const seen = v.expr.clauses.map((c) => `output.${c.ref.path.join(".")}=${JSON.stringify(getPath(obj, c.ref.path) ?? null)}`);
        const ok = obj !== undefined && evalExpr(v.expr, (r) => getPath(obj, r.path));
        const evidence = obj === undefined ? `출력이 JSON이 아님: ${v.check}` : `${v.check} ← ${seen.join(", ")}`;
        results.push({ type: v.type, verdict: ok ? "pass" : "fail", evidence, criterion: v.check, reruns: 0, sigDigest: digestOf(evidence) });
        break;
      }
      case "command": {
        const ms = v.timeout_minutes * 60_000;
        let reruns = 0;
        // 훅 실패(CommandHookError)는 명령 실패가 아니다. 재실행하지 않고 그대로 올려 이 검증을 끝낸다.
        let r = await runCommand(v.run, ctx.workspace, ms, hooks);
        while (!commandOk(r) && !r.spawnError && reruns < COMMAND_RERUN_LIMIT && !hooks.stop?.()) {
          reruns++;
          r = await runCommand(v.run, ctx.workspace, ms, hooks);
        }
        const head = r.spawnError ? `시작 실패: ${r.spawnError}` : `exit=${r.code}${r.timedOut ? " (시간 초과)" : ""}`;
        results.push({
          type: v.type,
          verdict: r.spawnError ? "error" : commandOk(r) ? "pass" : "fail",
          evidence: tail(`${head}\n${r.out}`),
          criterion: v.run,
          reruns,
          // 종료 방식은 별도 구분자로, 출력은 스트림 전체에서 모은 식별자 집합으로
          sigDigest: `${r.spawnError ? "spawn_error" : r.timedOut ? "timeout" : `exit_${r.code}`}:${r.digest}`,
        });
        break;
      }
      case "file_exists": {
        const p = path.resolve(ctx.workspace, v.path);
        const ok = fs.existsSync(p);
        results.push({ type: v.type, verdict: ok ? "pass" : "fail", evidence: `${ok ? "있음" : "없음"}: ${p}`, criterion: v.path, reruns: 0, sigDigest: ok ? "" : "missing" });
        break;
      }
      case "output_schema":
        results.push(checkOutputSchema(v.schema, ctx.output));
        break;
      case "diff_nonempty":
        results.push(checkDiffNonempty(ctx.workspace));
        break;
      case "llm_judge":
        results.push({ type: v.type, verdict: "skipped", evidence: "2차 지원 예정: 정의만 받아 두고 실행하지 않음", criterion: "", reruns: 0, sigDigest: "" });
        break;
    }
  }
  return results;
}

/** 검증 실패 시그니처: (검증 종류, 실패한 기준 또는 명령, 출력의 안정적인 근거) 해시(설계 5.3, 리뷰 R-10). */
export function verifySignature(c: CheckResult): string {
  return signatureFromDigest("verify", c.sigDigest, c.type, c.criterion);
}
