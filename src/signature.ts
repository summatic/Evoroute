import { createHash } from "node:crypto";
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

/**
 * 실패 시그니처(설계 5.3, 리뷰 R-10·2라운드 D). "같은 원인이면 같은 값, 다른 원인이면 다른 값"이 되도록,
 * 출력 전체를 줄 단위 스트림으로 끝까지 읽어 실패 식별자 집합을 모으고 정렬한 전체 집합을 sha256으로 해시한다.
 *  1) 테스트 리포터 출력(TAP `not ok N - 이름`, node:test `✖ 이름 (12ms)`)이 있으면 실패한 테스트 이름 집합.
 *  2) 없으면 오류처럼 보이는 행을 정규화한 집합(시각·경로·16진수/주소·숫자를 가리고 공백을 하나로).
 *  3) 그것도 없으면 정규화한 모든 행의 집합.
 * 해시 입력은 자르지 않는다. 자르는 것은 사람에게 보여 주는 증거뿐이다.
 */

const TAP_FAIL = /^\s*not ok\b(?:\s+\d+)?\s*(?:-\s*)?(.*?)(?:\s+#\s.*)?$/;
const NODE_FAIL = /^\s*✖\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?\s*$/;
const ERRORISH = /error|fail|exception|assert|panic|fatal|denied|not found|✖|\bnot ok\b|오류|실패/i;
/** 한 줄이 비정상적으로 길 때(줄바꿈 없는 덤프) 메모리를 묶는다. 식별자로 쓰기엔 충분히 길다. */
const MAX_LINE = 4096;

export function normalizeLine(line: string): string {
  return line
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:z|[+-]\d{2}:?\d{2})?/g, "<time>")
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, "<time>")
    .replace(/(?:file:\/\/)?(?:[a-z]:)?(?:\/[^\s"'():]+)+/g, "<path>")
    .replace(/\b0x[0-9a-f]+\b/g, "<addr>")
    .replace(/\b[0-9a-f]{8,}\b/g, "<hex>")
    .replace(/\d+(?:\.\d+)?/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
}

function testName(line: string): string | null {
  const m = TAP_FAIL.exec(line) ?? NODE_FAIL.exec(line);
  const name = m?.[1]?.trim();
  // node:test 요약의 "✖ failing tests:" 머리글은 이름이 아니다
  if (!name || /^failing tests:?$/i.test(name)) return null;
  return name;
}

/**
 * 출력을 조각조각 받아 실패 식별자 집합을 모은다. 메모리는 서로 다른 식별자 수에 비례한다.
 * 한 수집기는 한 스트림만 받는다: stdout과 stderr를 한 수집기에 섞으면 조각 사이에 끼어든 다른 스트림의 행이
 * 한 줄로 이어 붙는다. 스트림마다 수집기를 두고 merge로 합친다(리뷰 3라운드 D).
 */
export class FailureCollector {
  private partial = "";
  private readonly names = new Set<string>();
  private readonly errors = new Set<string>();
  private readonly lines = new Set<string>();

  push(chunk: string): this {
    const text = this.partial + chunk;
    const parts = text.split(/\r?\n/);
    this.partial = parts.pop() ?? "";
    if (this.partial.length > MAX_LINE) {
      this.line(this.partial);
      this.partial = "";
    }
    for (const l of parts) this.line(l);
    return this;
  }

  private line(raw: string): void {
    const l = raw.length > MAX_LINE ? raw.slice(0, MAX_LINE) : raw;
    const name = testName(l);
    if (name) {
      this.names.add(name);
      return;
    }
    const n = normalizeLine(l);
    if (!n) return;
    if (ERRORISH.test(n)) this.errors.add(n);
    else if (this.errors.size === 0 && this.names.size === 0) this.lines.add(n);
  }

  /** 여러 스트림의 수집기를 합친다(각 수집기의 마지막 부분 줄도 완성된 행으로 넣는다). */
  static merge(...cs: FailureCollector[]): FailureCollector {
    const out = new FailureCollector();
    for (const c of cs) {
      c.flush();
      for (const n of c.names) out.names.add(n);
      for (const n of c.errors) out.errors.add(n);
      for (const n of c.lines) out.lines.add(n);
    }
    return out;
  }

  private flush(): void {
    if (this.partial) {
      this.line(this.partial);
      this.partial = "";
    }
  }

  /** 근거 종류와 정렬된 전체 집합 */
  basis(): { kind: "tests" | "errors" | "lines"; items: string[] } {
    this.flush();
    if (this.names.size > 0) return { kind: "tests", items: [...this.names].sort() };
    if (this.errors.size > 0) return { kind: "errors", items: [...this.errors].sort() };
    return { kind: "lines", items: [...this.lines].sort() };
  }

  /** 정렬한 전체 집합의 sha256(자르지 않음) */
  digest(): string {
    const b = this.basis();
    const h = createHash("sha256").update(b.kind);
    for (const item of b.items) h.update("\u0000").update(item);
    return h.digest("hex");
  }

  failedTests(): string[] {
    const b = this.basis();
    return b.kind === "tests" ? b.items : [];
  }
}

export function failedTestNames(text: string): string[] {
  return new FailureCollector().push(text).failedTests();
}

export function digestOf(text: string): string {
  return new FailureCollector().push(text).digest();
}

/** `<접두>:<16hex>`. 접두는 실패 분류(exit_nonzero 등) 또는 verify. extra는 검증 종류·기준 같은 앞쪽 구분자. */
export function signatureFromDigest(prefix: string, digest: string, ...extra: string[]): string {
  const h = createHash("sha256").update([...extra, digest].join("\u0000")).digest("hex").slice(0, 16);
  return `${prefix}:${h}`;
}

export function failureSignature(prefix: string, text: string, ...extra: string[]): string {
  return signatureFromDigest(prefix, digestOf(text), ...extra);
}

/** 파일 전체를 조각으로 읽어 수집한다(크기와 상관없이 메모리는 식별자 수에 비례). 파일이 없으면 빈 수집기. */
export function collectFile(file: string): FailureCollector {
  const c = new FailureCollector();
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return c;
  }
  try {
    const dec = new StringDecoder("utf8");
    const buf = Buffer.alloc(64 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      c.push(dec.write(buf.subarray(0, n)));
    }
    c.push(dec.end());
  } finally {
    fs.closeSync(fd);
  }
  return c;
}
