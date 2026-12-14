import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { ALLOWED_ENV, QaSandbox, type TeardownEvidence } from "./sandbox.js";

/**
 * 시나리오 실행기: 샌드박스를 만들고 본문을 돌린 뒤, 성공이든 실패든 시간 초과든 회수 증거와 함께 보고를 남긴다.
 *
 * 보고(QA-REPORT)는 두 곳에 남는다.
 *  - node:test 진단 줄(`# QA-REPORT {…}`): `npm test` 출력에서 바로 보인다.
 *  - EVOROUTE_QA_REPORT_DIR가 정해져 있으면 그 폴더의 qa-core-report.jsonl에 한 줄씩 덧붙인다.
 * 토큰·1회용 URL 원문은 보고와 다시 던지는 오류(메시지·스택·actual/expected)에 넣지 않는다(sandbox.redact).
 */

export interface QaReport {
  id: string;
  title: string;
  round: number;
  ok: boolean;
  /** 본문이 끝나기 전에 시험이 중단됐다(시간 초과 등). 이때도 회수 증거는 남는다. */
  interrupted?: boolean;
  ms: number;
  steps: { at: number; step: string; detail?: string }[];
  failure?: string;
  childTails?: Record<string, string>;
  teardown: TeardownEvidence;
}

/** 샌드박스가 자식에게 줄 환경이 허용 키만 담고 모든 경로가 샌드박스 안인지 확인한다. */
export function assertIsolated(sb: QaSandbox, env: NodeJS.ProcessEnv = sb.env()): void {
  for (const key of Object.keys(env)) assert.match(key, ALLOWED_ENV, `샌드박스 환경에 허용하지 않은 키: ${key}`);
  const inside = (p: string | undefined) => p !== undefined && (p === sb.root || p.startsWith(sb.root + path.sep));
  assert.ok(inside(env.EVOROUTE_HOME), "EVOROUTE_HOME이 샌드박스 안이어야 한다");
  assert.ok(inside(env.HOME), "HOME이 샌드박스 안이어야 한다");
  assert.ok(inside(env.TMPDIR), "TMPDIR이 샌드박스 안이어야 한다");
  assert.notEqual(env.EVOROUTE_HOME, process.env.EVOROUTE_HOME ?? "", "운영 홈을 쓰지 않는다");
  assert.match(env.EVOROUTE_TMUX_SOCKET ?? "", /^evoroute-qa-\d+-/, "tmux 소켓 이름이 QA 전용이어야 한다");
  assert.equal((fs.statSync(sb.root).mode & 0o077), 0, "샌드박스 폴더는 소유자 전용이어야 한다");
  assert.equal(fs.statSync(sb.root).uid, process.getuid?.() ?? fs.statSync(sb.root).uid, "샌드박스 폴더의 소유자는 이 사용자여야 한다");
}

export function repeatCount(): number {
  const n = Number(process.env.EVOROUTE_QA_REPEAT ?? 1);
  return Number.isInteger(n) && n >= 1 && n <= 50 ? n : 1;
}

function emit(t: TestContext, sb: QaSandbox, report: QaReport): void {
  const line = sb.redact(JSON.stringify(report));
  t.diagnostic(`QA-REPORT ${line}`);
  const dir = process.env.EVOROUTE_QA_REPORT_DIR;
  if (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, "qa-core-report.jsonl"), `${line}\n`);
    } catch {
      // 보고 파일을 못 써도 시험 결과를 바꾸지 않는다(진단 줄은 이미 남았다).
    }
  }
}

/** 다시 던지는 오류에서 토큰·링크 코드·세션 값을 가린다(메시지·스택·assert의 actual/expected 모두). */
function redactError(sb: QaSandbox, e: unknown): unknown {
  if (!(e instanceof Error)) return e;
  const err = e as Error & { actual?: unknown; expected?: unknown };
  const clean = (v: unknown) => (typeof v === "string" ? sb.redact(v) : v);
  try {
    err.message = sb.redact(err.message);
    if (err.stack) err.stack = sb.redact(err.stack);
    if ("actual" in err) err.actual = clean(err.actual);
    if ("expected" in err) err.expected = clean(err.expected);
  } catch {
    // 읽기 전용 속성이면 가리지 못한다: 보고 쪽은 이미 가려졌다.
  }
  return err;
}

export async function runQa(
  t: TestContext,
  id: string,
  title: string,
  body: (sb: QaSandbox) => Promise<void>,
  round = 1,
): Promise<QaReport> {
  const sb = QaSandbox.create(id.toLowerCase());
  const started = Date.now();
  let reported = false;

  const build = async (failure: unknown, interrupted: boolean): Promise<QaReport> => {
    const failureText = failure ? sb.redact(failure instanceof Error ? failure.message : String(failure)).slice(0, 4_000) : undefined;
    const tails = failure || interrupted ? sb.childTails() : undefined;
    const teardown = await sb.teardown();
    return {
      id, title, round, ok: failure === null && !interrupted && teardown.problems.length === 0, ...(interrupted ? { interrupted } : {}),
      ms: Date.now() - started, steps: sb.steps,
      ...(failureText ? { failure: failureText } : {}), ...(tails ? { childTails: tails } : {}), teardown,
    };
  };

  // 본문이 끝나기 전에 시험이 취소되면(시간 초과 등) 이 훅이 회수하고, 그 증거와 함께 실패 보고를 남긴다.
  t.after(async () => {
    if (reported) return;
    reported = true;
    emit(t, sb, await build(new Error("시나리오가 끝나기 전에 시험이 중단됐다(시간 초과 등)"), true));
  });

  let failure: unknown = null;
  try {
    assertIsolated(sb);
    sb.note("격리 확인", `홈·HOME·TMPDIR 샌드박스 안, 소켓 ${sb.socket}`);
    await body(sb);
  } catch (e) {
    failure = e;
  }
  const report = await build(failure, false);
  reported = true;
  emit(t, sb, report);
  if (failure) throw redactError(sb, failure);
  assert.deepEqual(report.teardown.problems, [], `${id} 회수 증거에 문제가 있습니다`);
  assert.equal(report.teardown.root.removed, true);
  assert.equal(report.teardown.tmux.serverGone, true);
  assert.equal(report.teardown.tmux.socketFileRemoved, true);
  assert.deepEqual(report.teardown.leftovers, [], "샌드박스가 시작한 프로세스가 남지 않았다");
  return report;
}
