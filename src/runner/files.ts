import fs from "node:fs";
import path from "node:path";

/** attempt 실행 폴더 안의 파일 이름. 래퍼(창 안)와 수거기(데몬)가 이 약속만 공유한다. */
export const RUN_FILES = {
  spec: "spec.json",
  prompt: "prompt.md",
  stdout: "stream.jsonl",
  stderr: "stderr.log",
  term: "term.log",
  exit: "exit.json",
  /** 수거한 최종 출력 전문. DB의 inline_text는 표시용으로 자르지만 엔진은 이 파일을 읽는다. */
  final: "final.md",
  startGate: "start",
} as const;

export interface WrapperSpec {
  attemptId: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  promptVia: "stdin" | "arg";
  runDir: string;
  /** 시작 게이트를 기다리는 시간(기본 15초). 테스트만 줄인다. */
  gateTimeoutMs?: number;
}

export interface ExitRecord {
  code: number | null;
  signal: string | null;
  /** 실행 파일을 못 찾는 등 시작 자체가 실패한 경우 */
  spawnError?: string;
  finishedAt: number;
}

export function runFile(runDir: string, name: keyof typeof RUN_FILES): string {
  return path.join(runDir, RUN_FILES[name]);
}

/** 임시 파일에 쓰고 rename해서, 읽는 쪽이 반쯤 쓴 파일을 보지 않게 한다. */
export function writeAtomic(file: string, content: string, mode?: number): void {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, file);
}

export function readExit(runDir: string): ExitRecord | null {
  try {
    return JSON.parse(fs.readFileSync(runFile(runDir, "exit"), "utf8")) as ExitRecord;
  } catch {
    return null;
  }
}

export function readText(file: string, maxBytes = 8 * 1024 * 1024): string {
  try {
    const st = fs.statSync(file);
    if (st.size <= maxBytes) return fs.readFileSync(file, "utf8");
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(maxBytes);
      fs.readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

/** 프롬프트 정규화: 탭은 공백 4칸(설계 3.5, hide 규칙), 줄 끝은 LF. */
export function normalizePrompt(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ");
}
