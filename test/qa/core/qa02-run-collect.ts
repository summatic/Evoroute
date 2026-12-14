import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runFile } from "../../../src/runner/files.js";
import { attemptsOf, countEvents, firstSeq, missionIds, missionStatus } from "../support/queries.js";
import { waitUntil, type QaSandbox } from "../support/sandbox.js";

/**
 * QA02 · 실행 → 수거(종합 §5).
 * 합성 YAML을 등록하고 fake 워크플로우와 one-shot `run`을 실제 CLI로 실행한다. show·이벤트·파일을 읽고 수거를 한 번 더 요청해도
 * 종료 기록·수거·투영이 1회뿐임을 확인한다. 시작 승인 직후 실행기가 죽어 래퍼가 게이트 시간 초과로 끝난 경우에는
 * 안정된 실패 증거(exit.json 125·fail_class launch)를 남기고 한 번만 수거한다.
 *
 * 문서가 말하는 "래퍼 파일 오류"(B12)는 소스에 아직 없어 이 시나리오는 시작 게이트 시간 초과로 대신한다(소스가 우선).
 * B12가 들어오면 깨진 exit.json 경로의 단언을 여기에 더한다.
 */

const WF = `id: qa-echo
version: 1
inputs:
  msg: { type: string, required: true }
steps:
  - id: say
    prompt: "SAY {{inputs.msg}}"
    verify: [output_nonempty]
`;

export async function qa02(sb: QaSandbox): Promise<void> {
  const file = path.join(sb.root, "qa-echo.yaml");
  fs.writeFileSync(file, WF);
  const added = sb.cli(["workflow", "add", file]);
  assert.equal(added.code, 0, added.err);
  assert.match(added.out, /^등록 qa-echo v1 · 단계 1개/);
  assert.match(sb.cli(["workflow", "add", file]).out, /^이미 등록됨 qa-echo v1/, "같은 정의를 다시 등록해도 한 번만 등록된다");
  assert.match(sb.cli(["workflow", "list"]).out, /^qa-echo\tv1\t단계 1\t/m);

  // 1) 워크플로우 실행: 시작 승인 → 실행 → 종료 기록 → 수거 → 검증 → 미션 종료가 이 순서로 1회씩.
  const run = sb.cli(["run", "qa-echo", "msg=hello"]);
  assert.equal(run.code, 0, run.out + run.err);
  const mission = /접수 (m_\d+_\d+) · qa-echo/.exec(run.out)?.[1];
  assert.ok(mission, run.out);
  const db = sb.db();
  assert.equal(missionStatus(db, mission), "succeeded");
  const [attempt] = attemptsOf(db, mission, "say");
  assert.ok(attempt && attemptsOf(db, mission).length === 1);
  assert.deepEqual([attempt.status, attempt.fail_class, attempt.exit_code], ["succeeded", null, 0]);
  const exit = JSON.parse(fs.readFileSync(runFile(attempt.run_dir, "exit"), "utf8")) as { code: number; signal: string | null };
  assert.deepEqual([exit.code, exit.signal], [0, null], "종료 기록(exit.json)과 attempt의 종료 코드가 일치한다");
  assert.equal(fs.readFileSync(runFile(attempt.run_dir, "final"), "utf8").trim(), "hello", "최종 출력 파일이 입력과 일치한다");
  const count = (type: string) => countEvents(db, { mission }, type);
  for (const type of ["attempt.launching", "attempt.running", "attempt.collected", "attempt.verified", "verify.result", "mission.succeeded"]) {
    assert.equal(count(type), 1, `${type}은(는) 1회여야 한다`);
  }
  const order = ["attempt.launching", "attempt.running", "attempt.collected", "attempt.verified", "mission.succeeded"].map((type) => firstSeq(db, mission, type)!);
  assert.deepEqual([...order].sort((a, b) => a - b), order, "이벤트 순서: 시작 승인 → 수거 → 검증 → 종료");
  const shown = sb.cli(["show", mission]);
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.out, /succeeded/);
  assert.match(shown.out, /결과: hello/);

  // 2) 수거를 한 번 더 요청해도 아무것도 늘지 않는다(recover는 수거되지 않은 attempt만 본다).
  const again = sb.cli(["recover"]);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /수거할 attempt 없음/);
  assert.equal(count("attempt.collected"), 1);
  assert.equal(count("mission.succeeded"), 1);
  assert.equal(attemptsOf(db, mission)[0]!.collected_at, attempt.collected_at, "수거 시각이 바뀌지 않았다");
  sb.note("워크플로우 run·수거 재요청", `${mission}: 이벤트 1회씩, 재수거 0회`);

  // 3) one-shot run(--agent fake): 종료 기록·출력이 일치하고 adhoc 미션이 닫힌다.
  const oneShot = sb.cli(["run", "--agent", "fake", "--prompt", "SAY one-shot-ok"]);
  assert.equal(oneShot.code, 0, oneShot.out + oneShot.err);
  const adhoc = /접수 (m_\d+_\d+) · attempt (a_\d+) · fake/.exec(oneShot.out);
  assert.ok(adhoc, oneShot.out);
  assert.equal(missionStatus(db, adhoc[1]!), "succeeded");
  assert.match(oneShot.out, /결과: one-shot-ok/);
  assert.equal(countEvents(db, { attempt: adhoc[2]! }, "attempt.collected"), 1);
  assert.match(sb.cli(["recover"]).out, /수거할 attempt 없음/);
  assert.equal(countEvents(db, { attempt: adhoc[2]! }, "attempt.collected"), 1);
  sb.note("one-shot run", `${adhoc[1]}: 종료 기록·출력 일치, 수거 1회`);

  // 4) 래퍼 실패: 시작 승인 커밋 직후 실행기가 죽고(SIGKILL) 래퍼는 게이트 시간 초과로 끝난다. 안정된 실패 증거를 남기고 한 번만 수거한다.
  const crashed = sb.cli(["run", "qa-echo", "msg=wrapper"], { env: { EVOROUTE_TEST_CRASH_AFTER_APPROVAL: "1", EVOROUTE_TEST_GATE_TIMEOUT_MS: "1500" } });
  assert.equal(crashed.code, null, "실행기가 시작 승인 직후 죽었다(신호 종료)");
  const crashedMission = missionIds(db, "qa-echo").find((id) => id !== mission)!;
  assert.ok(crashedMission, "죽은 실행기가 남긴 미션");
  const [stranded] = attemptsOf(db, crashedMission, "say");
  assert.equal(stranded!.status, "running", "승인은 커밋됐고 수거는 아직이다");
  const exitFile = runFile(stranded!.run_dir, "exit");
  await waitUntil("래퍼의 종료 기록(exit.json)", () => fs.existsSync(exitFile), { timeoutMs: 30_000 });
  const first = sb.cli(["recover"]);
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, new RegExp(`^${stranded!.id}\\tcollected$`, "m"));
  const [collected] = attemptsOf(db, crashedMission, "say");
  assert.deepEqual([collected!.status, collected!.fail_class, collected!.exit_code], ["failed", "launch", 125]);
  const wrapperExit = JSON.parse(fs.readFileSync(exitFile, "utf8")) as { code: number; spawnError?: string };
  assert.deepEqual([wrapperExit.code, wrapperExit.spawnError], [125, "start gate timeout"]);
  assert.equal(fs.existsSync(runFile(stranded!.run_dir, "stdout")), false, "에이전트는 시작하지 않았다");
  const secondRecover = sb.cli(["recover"]);
  assert.match(secondRecover.out, /수거할 attempt 없음/);
  assert.equal(countEvents(db, { attempt: stranded!.id }, "attempt.collected"), 1, "실패 증거는 한 번만 수거된다");
  assert.equal(countEvents(db, { attempt: stranded!.id }, "attempt.launching"), 1, "같은 attempt의 창을 다시 열지 않았다");
  sb.note("래퍼 실패 증거", `${stranded!.id}: exit 125 start gate timeout · fail_class launch · 수거 1회`);
}
