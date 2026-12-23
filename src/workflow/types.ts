import type { PermissionProfile, StepGuard } from "../adapters/types.js";
import type { Limits } from "../limits.js";
import type { Expr } from "./expr.js";

/** 워크플로우·단계·입력 이름 규칙(설계 5.2, hide dag.rs의 키 규칙과 같은 수준). */
export const KEY_RE = /^[A-Za-z0-9_.-]{1,40}$/;

/** 키 규칙 + '.'·'..' 금지(경로 조각으로 쓰일 때 현재·상위 폴더가 되지 않게, 리뷰 1라운드 5번). */
export function isKey(v: unknown): v is string {
  return typeof v === "string" && KEY_RE.test(v) && v !== "." && v !== "..";
}

/** 단계당 일시적 재라우팅 상한의 최댓값(다단계 (agent, model) 사다리 완주 허용, 리뷰 R-8 확장). */
export const MAX_TRANSIENT_REROUTES = 8;

/** setTimeout에 넘길 수 있는 최대 지연(2^31-1 ms) */
export const MAX_TIMER_MS = 2 ** 31 - 1;

export const STEP_KINDS = ["research", "change", "verify", "general"] as const;
export type StepKind = (typeof STEP_KINDS)[number];
export type Tier = "low" | "mid" | "high";

export const CAPABILITIES: readonly string[] = ["read_code", "edit_code", "run_tests"];

export function missingCapabilities(required: readonly string[], profile: PermissionProfile): string[] {
  const supported = profile === "read-only" ? ["read_code"] : CAPABILITIES;
  return required.filter((name) => !supported.includes(name));
}

export const INPUT_TYPES = ["string", "path", "number", "boolean"] as const;
export type InputType = (typeof INPUT_TYPES)[number];

export interface InputSpec {
  type: InputType;
  required: boolean;
  default?: string | number | boolean;
  description?: string;
}

export interface RetrySpec {
  /** 단계당 시도 상한. 일시적 실패(limited·lost·launch)로 다시 돈 시도는 세지 않는다(설계 10.5). */
  max_attempts: number;
  /** 처음 보는 실패 시그니처일 때 같은 에이전트로 다시 시도하는 횟수 */
  same_agent_retries: number;
  /** 일시적 실패로 다른 에이전트에 넘기는 횟수 상한(리뷰 R-8) */
  max_transient_reroutes: number;
}

export const JSON_SCHEMA_TYPES = ["object", "array", "string", "number", "integer", "boolean", "null"] as const;
export type JsonSchemaTypeName = (typeof JSON_SCHEMA_TYPES)[number];

export interface JsonSchema {
  type?: JsonSchemaTypeName | JsonSchemaTypeName[];
  required?: string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean;
  enum?: unknown[];
  const?: unknown;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  [key: string]: unknown;
}

export type VerifySpec =
  | { type: "exit_code" }
  | { type: "output_nonempty" }
  | { type: "expr"; check: string; expr: Expr }
  | { type: "command"; run: string; timeout_minutes: number }
  | { type: "file_exists"; path: string }
  | { type: "output_schema"; schema: JsonSchema }
  /** 아래 항목은 스키마에서 받아 두기만 한다. 실행하면 verdict=skipped로 남긴다. */
  | { type: "llm_judge"; by?: unknown; criteria?: string[] }
  | { type: "diff_nonempty" };

export const WORKSPACES = ["clone", "copy", "shared_readonly", "scratch"] as const;
export type WorkspaceMode = (typeof WORKSPACES)[number];

export interface StepDef {
  id: string;
  /** 정의 순서(0부터). 같은 깊이에서는 이 순서로 고른다. */
  index: number;
  kind: StepKind;
  depends_on: string[];
  /** 의존 없음 = 0, 그 밖은 1 + 의존 단계 깊이의 최댓값 */
  depth: number;
  when?: Expr;
  optional_inputs: string[];
  /** prompt 또는 prompt_file 내용. 치환 전 원문 */
  promptTemplate: string;
  prompt_file?: string;
  prefer: string[];
  agent?: string;
  model?: string;
  /** 에이전트에 그대로 넘기는 추론 강도(claude --effort, codex model_reasoning_effort) */
  effort?: string;
  tier?: Tier;
  capability: string[];
  retry: RetrySpec;
  timeout_minutes: number;
  stall_minutes: number;
  permission_profile: PermissionProfile;
  workspace: WorkspaceMode;
  guard?: StepGuard;
  full_reason?: string;
  verify: VerifySpec[];
}

export interface WorkflowDef {
  id: string;
  version: number;
  description?: string;
  inputs: Record<string, InputSpec>;
  limits: Partial<Limits>;
  steps: StepDef[];
}

/** 등록할 원문: YAML 텍스트와, 그 YAML이 가리키는 prompt_file 내용(경로 → 텍스트). */
export interface WorkflowSource {
  yaml: string;
  files: Record<string, string>;
  sourcePath?: string;
}
