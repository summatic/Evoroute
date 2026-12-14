import { getPath, parseJsonOutput, splitStepRef } from "./expr.js";

/**
 * 프롬프트 템플릿(설계 5.2).
 *   {{inputs.x}}                  미션 입력
 *   {{steps.<id>.output}}         단계 최종 출력 원문
 *   {{steps.<id>.output.<필드>}}  출력이 JSON일 때 그 필드(객체·배열이면 JSON 문자열)
 *   {{steps.<id>.skipped}}        when이 거짓이라 생략됐으면 true, 아니면 false
 * 생략된 단계의 출력은 빈 문자열이다.
 */

export type TemplateRef =
  | { kind: "input"; name: string }
  | { kind: "output"; stepId: string; path: string[] }
  | { kind: "skipped"; stepId: string };

const TAG_RE = /\{\{\s*([^{}]*?)\s*\}\}/g;

export function parseTemplateRef(raw: string, inputNames: readonly string[], stepIds: readonly string[]): TemplateRef {
  if (raw.startsWith("inputs.")) {
    const name = raw.slice("inputs.".length);
    if (!inputNames.includes(name)) throw new Error(`{{${raw}}}: 선언하지 않은 입력 '${name}'`);
    return { kind: "input", name };
  }
  if (raw.startsWith("steps.")) {
    const hit = splitStepRef(raw.slice("steps.".length), stepIds);
    if (!hit) throw new Error(`{{${raw}}}: 없는 단계를 가리킵니다`);
    if (hit.tail === "skipped") return { kind: "skipped", stepId: hit.stepId };
    if (hit.tail === "output") return { kind: "output", stepId: hit.stepId, path: [] };
    if (hit.tail.startsWith("output.")) {
      const path = hit.tail.slice("output.".length).split(".");
      if (path.every((f) => /^[A-Za-z0-9_-]+$/.test(f))) return { kind: "output", stepId: hit.stepId, path };
    }
    throw new Error(`{{${raw}}}: steps.<id>.output, steps.<id>.output.<필드>, steps.<id>.skipped 중 하나여야 합니다`);
  }
  throw new Error(`{{${raw}}}: inputs.<이름> 또는 steps.<id>.… 만 쓸 수 있습니다`);
}

/** 템플릿 안의 참조를 모두 해석한다. 틀린 참조마다 오류 한 줄. */
export function scanTemplate(
  text: string,
  inputNames: readonly string[],
  stepIds: readonly string[],
): { refs: TemplateRef[]; errors: string[] } {
  const refs: TemplateRef[] = [];
  const errors: string[] = [];
  for (const m of text.matchAll(TAG_RE)) {
    try {
      refs.push(parseTemplateRef(m[1]!, inputNames, stepIds));
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  return { refs, errors };
}

export interface StepView {
  skipped: boolean;
  output: string;
}

export interface TemplateContext {
  inputs: Record<string, string>;
  steps: Record<string, StepView>;
}

function stringify(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

export function renderTemplate(text: string, ctx: TemplateContext, inputNames: readonly string[], stepIds: readonly string[]): string {
  return text.replace(TAG_RE, (_all, raw: string) => {
    const ref = parseTemplateRef(raw, inputNames, stepIds);
    // 소유 키만 본다: 'constructor' 같은 이름이 Object.prototype 값을 끌어오지 않게(리뷰 1라운드 9번).
    if (ref.kind === "input") return Object.hasOwn(ctx.inputs, ref.name) ? (ctx.inputs[ref.name] ?? "") : "";
    const view = Object.hasOwn(ctx.steps, ref.stepId) ? ctx.steps[ref.stepId]! : { skipped: false, output: "" };
    if (ref.kind === "skipped") return String(view.skipped);
    if (view.skipped) return "";
    if (ref.path.length === 0) return view.output;
    return stringify(getPath(parseJsonOutput(view.output), ref.path));
  });
}
