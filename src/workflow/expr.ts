/**
 * MVP 조건식(설계 5.1·5.3): `<참조> <비교> <리터럴>`을 `&&`로만 잇는다.
 *   when:        steps.<id>.output.<field> == 'x' && steps.<id>.output.n >= 2
 *   verify expr: output.<field> >= 0.5
 * 그 밖의 문법(||, 괄호, !, 함수, 양변 참조)은 등록할 때 거부한다.
 */

export type Op = "==" | "!=" | ">=" | "<=" | ">" | "<";
export type Literal = string | number | boolean | null;

export type Ref =
  | { root: "step"; stepId: string; path: string[] }
  | { root: "output"; path: string[] };

export interface Clause {
  ref: Ref;
  op: Op;
  value: Literal;
}

export interface Expr {
  source: string;
  clauses: Clause[];
}

type Token =
  | { t: "path"; v: string }
  | { t: "op"; v: Op }
  | { t: "and" }
  | { t: "lit"; v: Literal };

const FIELD_RE = /^[A-Za-z0-9_-]+$/;

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "&") {
      if (src[i + 1] !== "&") throw new Error(`'&' 하나는 쓸 수 없습니다 (&&만 지원)`);
      out.push({ t: "and" });
      i += 2;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === ">=" || two === "<=") {
      out.push({ t: "op", v: two });
      i += 2;
      continue;
    }
    if (c === ">" || c === "<") {
      out.push({ t: "op", v: c });
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      let s = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\" && j + 1 < src.length) {
          s += src[j + 1];
          j += 2;
        } else {
          s += src[j];
          j++;
        }
      }
      if (j >= src.length) throw new Error("닫히지 않은 문자열 리터럴");
      out.push({ t: "lit", v: s });
      i = j + 1;
      continue;
    }
    const num = /^-?\d+(?:\.\d+)?/.exec(src.slice(i));
    if (num && (c === "-" || /\d/.test(c))) {
      out.push({ t: "lit", v: Number(num[0]) });
      i += num[0].length;
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_.-]*/.exec(src.slice(i));
    if (word) {
      const w = word[0];
      if (w === "true" || w === "false") out.push({ t: "lit", v: w === "true" });
      else if (w === "null") out.push({ t: "lit", v: null });
      else out.push({ t: "path", v: w });
      i += w.length;
      continue;
    }
    const rest = src.slice(i, i + 2);
    if (rest === "||") throw new Error("'||'는 지원하지 않습니다 (MVP는 비교식과 &&만)");
    throw new Error(`지원하지 않는 문법 '${c}' (MVP는 비교식과 &&만)`);
  }
  return out;
}

/** steps.<id>.output.<field...> 에서 단계 ID를 찾는다. ID에 '.'이 들어갈 수 있어 알려진 ID 중 가장 긴 것을 고른다. */
export function splitStepRef(rest: string, stepIds: readonly string[]): { stepId: string; tail: string } | null {
  let best: { stepId: string; tail: string } | null = null;
  for (const id of stepIds) {
    if (rest.startsWith(`${id}.`) && (!best || id.length > best.stepId.length)) {
      best = { stepId: id, tail: rest.slice(id.length + 1) };
    }
  }
  return best;
}

function parseRef(p: string, root: "steps" | "output", stepIds: readonly string[]): Ref {
  if (root === "output") {
    if (!p.startsWith("output.")) throw new Error(`'${p}': verify expr의 왼쪽은 output.<필드>여야 합니다`);
    const path = p.slice("output.".length).split(".");
    if (path.some((f) => !FIELD_RE.test(f))) throw new Error(`'${p}': 필드 이름이 올바르지 않습니다`);
    return { root: "output", path };
  }
  if (!p.startsWith("steps.")) throw new Error(`'${p}': when의 왼쪽은 steps.<id>.output.<필드>여야 합니다`);
  const hit = splitStepRef(p.slice("steps.".length), stepIds);
  if (!hit) throw new Error(`'${p}': 없는 단계를 가리킵니다`);
  if (!hit.tail.startsWith("output.")) throw new Error(`'${p}': when은 steps.<id>.output.<필드>만 비교할 수 있습니다`);
  const path = hit.tail.slice("output.".length).split(".");
  if (path.some((f) => !FIELD_RE.test(f))) throw new Error(`'${p}': 필드 이름이 올바르지 않습니다`);
  return { root: "step", stepId: hit.stepId, path };
}

/** 식을 해석한다. 틀리면 한 줄짜리 이유를 담은 Error를 던진다. */
export function parseExpr(source: string, root: "steps" | "output", stepIds: readonly string[] = []): Expr {
  const toks = tokenize(source);
  if (toks.length === 0) throw new Error("빈 식");
  const clauses: Clause[] = [];
  let i = 0;
  for (;;) {
    const a = toks[i];
    const b = toks[i + 1];
    const c = toks[i + 2];
    if (!a || a.t !== "path") throw new Error(`비교식은 '${root === "steps" ? "steps.<id>.output.<필드>" : "output.<필드>"} <비교> <리터럴>' 꼴이어야 합니다`);
    if (!b || b.t !== "op") throw new Error(`'${a.v}' 다음에 비교 연산자(== != >= <= > <)가 와야 합니다`);
    if (!c || c.t !== "lit") throw new Error(`'${a.v} ${b.v}' 다음에는 리터럴(숫자·'문자열'·true·false·null)이 와야 합니다`);
    clauses.push({ ref: parseRef(a.v, root, stepIds), op: b.v, value: c.v });
    i += 3;
    if (i === toks.length) break;
    if (toks[i]?.t !== "and") throw new Error("비교식 사이는 &&로만 이을 수 있습니다");
    i++;
  }
  return { source, clauses };
}

function asNumber(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** 비교 규칙: 값이 없으면 null로 본다. 숫자 리터럴과는 숫자로, 그 밖은 같은 타입끼리만 같다. */
export function compare(actual: unknown, op: Op, lit: Literal): boolean {
  const v = actual === undefined ? null : actual;
  if (typeof lit === "number") {
    const n = asNumber(v);
    if (n === null) return op === "!=";
    switch (op) {
      case "==": return n === lit;
      case "!=": return n !== lit;
      case ">=": return n >= lit;
      case "<=": return n <= lit;
      case ">": return n > lit;
      case "<": return n < lit;
    }
  }
  if (op === "==" || op === "!=") {
    const eq = v === lit;
    return op === "==" ? eq : !eq;
  }
  if (typeof v === "string" && typeof lit === "string") {
    switch (op) {
      case ">=": return v >= lit;
      case "<=": return v <= lit;
      case ">": return v > lit;
      case "<": return v < lit;
    }
  }
  return false;
}

export function getPath(obj: unknown, path: readonly string[]): unknown {
  let cur: unknown = obj;
  for (const k of path) {
    if (cur === null || typeof cur !== "object" || !Object.hasOwn(cur, k)) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

export function evalExpr(expr: Expr, lookup: (ref: Ref) => unknown): boolean {
  return expr.clauses.every((c) => compare(lookup(c.ref), c.op, c.value));
}

/**
 * 에이전트 출력에서 JSON 객체를 꺼낸다. 전체가 JSON이 아니면 ```json 울타리, 그다음 마지막 {...} 덩어리 순으로 본다.
 * 못 찾으면 undefined.
 */
export function parseJsonOutput(text: string): unknown {
  const t = text.trim();
  if (!t) return undefined;
  const tryParse = (s: string): unknown => {
    try {
      return JSON.parse(s) as unknown;
    } catch {
      return undefined;
    }
  };
  const whole = tryParse(t);
  if (whole !== undefined) return whole;
  const fences = [...t.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)];
  for (const f of fences.reverse()) {
    const v = tryParse(f[1]!.trim());
    if (v !== undefined) return v;
  }
  const first = t.indexOf("{");
  const last = t.lastIndexOf("}");
  if (first >= 0 && last > first) {
    // 마지막 줄의 JSON이 흔하므로 뒤쪽 { 부터 차례로 시도한다.
    for (let s = t.lastIndexOf("{", last); s >= 0; s = t.lastIndexOf("{", s - 1)) {
      const v = tryParse(t.slice(s, last + 1));
      if (v !== undefined) return v;
      if (s === 0) break;
    }
  }
  return undefined;
}
