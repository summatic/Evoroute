import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";
import { reapProcessGroup } from "../src/ops/scheduler.js";
import { groupState, matchStart, type ProcSys, reapGroup, realProcSys, type ToolRun } from "../src/proc.js";
import { waitFor } from "./helpers.js";

/**
 * 프로세스 그룹 조회의 "정상 종료"와 "확인 실패"를 구분하는지(리뷰 종합 F10·B01) 시스템 호출 계약을 주입해 확인한다.
 * 확인 실패(도구 부재·시그널 종료·오류 코드·해석 불가)는 빈 그룹으로 보지 않고, 정리 완료를 돌려주지 않아야 한다.
 */

const START = "Fri Dec 11 10:00:00 2026";
const LEADER_START = `utc:${START}`;

const exit = (status: number, stdout = "", stderr = ""): ToolRun => ({ status, signal: null, stdout, stderr });
const missing = (cmd: string): ToolRun => ({
  error: Object.assign(new Error(`spawnSync ${cmd} ENOENT`), { code: "ENOENT" }),
  status: null,
  signal: null,
  stdout: "",
  stderr: "",
});
const signaled = (): ToolRun => ({ status: null, signal: "SIGKILL", stdout: "", stderr: "" });

const EMPTY = exit(1);
const leaderAlive = (): ToolRun => exit(0, `${START}\n`);
const leaderGone = (): ToolRun => exit(1);
const members = (...pids: number[]): ToolRun => exit(0, pids.map((p) => `${p}\n`).join(""));

function fakeSys(o: { ps?: (pid: number) => ToolRun; pgrep?: (pgid: number, nth: number) => ToolRun; kill?: (pid: number, sig: NodeJS.Signals) => void }) {
  const calls = { ps: 0, pgrep: 0, kill: [] as [number, NodeJS.Signals][] };
  const sys: ProcSys = {
    run(cmd, args) {
      if (cmd === "ps") {
        calls.ps++;
        return (o.ps ?? leaderGone)(Number(args[args.length - 1]));
      }
      calls.pgrep++;
      assert.equal(args[0], "-g");
      return (o.pgrep ?? (() => EMPTY))(Number(args[1]), calls.pgrep);
    },
    kill(pid, sig) {
      calls.kill.push([pid, sig]);
      o.kill?.(pid, sig);
    },
  };
  return { sys, calls };
}

describe("groupState: 빈 목록과 확인 실패를 구분한다", () => {
  it("pgrep이 1로 끝나고 아무것도 쓰지 않으면 빈 그룹(empty)이다", () => {
    const { sys } = fakeSys({ pgrep: () => EMPTY });
    assert.deepEqual(groupState(4242, sys), { kind: "empty" });
  });

  it("구성원이 있으면 pid 목록(present)을 돌려준다", () => {
    const { sys } = fakeSys({ pgrep: () => members(4242, 4243) });
    assert.deepEqual(groupState(4242, sys), { kind: "present", pids: [4242, 4243] });
  });

  it("도구 부재·시그널 종료·오류 코드·오류 출력·해석할 수 없는 출력은 빈 그룹이 아니라 확인 실패(unknown)다", () => {
    const cases: [string, ToolRun][] = [
      ["도구 부재(ENOENT)", missing("pgrep")],
      ["시그널 종료", signaled()],
      ["인자 오류(2)", exit(2, "", "pgrep: illegal option -- g")],
      ["내부 오류(3)", exit(3, "", "pgrep: Cannot get process list")],
      ["종료 코드 1이지만 오류 출력", exit(1, "", "pgrep: permission denied")],
      ["성공이지만 빈 출력", exit(0)],
      ["성공이지만 해석 불가 출력", exit(0, "abc\n")],
      ["성공이지만 오류도 보고", exit(0, "4242\n", "pgrep: permission denied")],
      ["16진 표기", exit(0, "0x1092\n")],
      ["지수 표기", exit(0, "4.242e3\n")],
      ["pid와 해석 불가 토큰 혼합", exit(0, "4242\nabc\n")],
      ["음수", exit(0, "-4242\n")],
    ];
    for (const [name, r] of cases) {
      const { sys } = fakeSys({ pgrep: () => r });
      const s = groupState(4242, sys);
      assert.equal(s.kind, "unknown", name);
      assert.ok(s.kind === "unknown" && s.message.length > 0, `${name}: 실패 이유를 남긴다`);
    }
  });

  it("잘못된 그룹 id는 pgrep을 부르지 않고 확인 실패로 둔다(pgrep -g 0은 자기 그룹을 뜻함)", () => {
    for (const pgid of [0, -5, 1.5, Number.NaN]) {
      const { sys, calls } = fakeSys({ pgrep: () => members(1) });
      assert.equal(groupState(pgid, sys).kind, "unknown", String(pgid));
      assert.equal(calls.pgrep, 0);
    }
  });

  it("실제 pgrep으로 살아 있는 그룹은 present, 죽인 뒤에는 empty다", async (t) => {
    const probe = realProcSys.run("pgrep", ["-g", "1"], null);
    if (probe.error) {
      t.skip(`이 환경에는 pgrep이 없습니다: ${probe.error.message}`);
      return;
    }
    // 셸을 거치지 않고 리더 하나만 띄워, 그룹을 죽인 뒤 이 프로세스가 직접 거두면 그룹이 빈다.
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "ignore" });
    assert.ok(child.pid);
    const pgid = child.pid;
    const exited = new Promise((res) => child.once("exit", res));
    t.after(() => {
      try { process.kill(-pgid, "SIGKILL"); } catch { /* 이미 종료 */ }
    });
    const live = groupState(pgid);
    assert.equal(live.kind, "present");
    assert.ok(live.kind === "present" && live.pids.includes(pgid));
    process.kill(-pgid, "SIGKILL");
    await exited;
    await waitFor(() => groupState(pgid).kind === "empty", 5_000);
  });
});

describe("matchStart: PID 재사용 판정", () => {
  it("같은 시작 시각이면 same, 다르면 other(재사용), 없으면 gone, ps 실패면 unknown", () => {
    assert.equal(matchStart(4242, LEADER_START, fakeSys({ ps: leaderAlive }).sys), "same");
    assert.equal(matchStart(4242, LEADER_START, fakeSys({ ps: () => exit(0, "Sat Dec 12 09:00:00 2026\n") }).sys), "other");
    assert.equal(matchStart(4242, LEADER_START, fakeSys({ ps: leaderGone }).sys), "gone");
    assert.equal(matchStart(4242, LEADER_START, fakeSys({ ps: () => missing("ps") }).sys), "unknown");
    assert.equal(matchStart(4242, LEADER_START, fakeSys({ ps: signaled }).sys), "unknown");
  });

  it("ps가 성공 코드여도 오류를 함께 보고했거나 시각이 아닌 출력이면 재사용(other)이 아니라 unknown이다", () => {
    const cases: [string, ToolRun][] = [
      ["물음표 출력", exit(0, "?\n")],
      ["오류 보고 동반", exit(0, "?\n", "ps: read failed")],
      ["시각 출력과 오류 동반", exit(0, "Sat Dec 12 09:00:00 2026\n", "ps: warning")],
      ["여러 줄", exit(0, "Sat Dec 12 09:00:00 2026\nSat Dec 12 09:00:01 2026\n")],
    ];
    for (const [name, r] of cases) assert.equal(matchStart(4242, LEADER_START, fakeSys({ ps: () => r }).sys), "unknown", name);
  });
});

describe("reapGroup(검증 명령 그룹 정리): 확인 실패 중에는 정리 완료를 돌려주지 않는다", () => {
  it("리더가 끝났고 그룹이 비었음을 확인하면 none, 죽이지 않는다", async () => {
    const { sys, calls } = fakeSys({ ps: leaderGone, pgrep: () => EMPTY });
    assert.equal(await reapGroup(4242, LEADER_START, 200, sys), "none");
    assert.deepEqual(calls.kill, []);
  });

  it("리더가 끝났어도 그룹 조회가 실패하면 none이 아니라 stuck이다", async () => {
    for (const r of [missing("pgrep"), signaled(), exit(3, "", "pgrep: Cannot get process list")]) {
      const { sys, calls } = fakeSys({ ps: leaderGone, pgrep: () => r });
      assert.equal(await reapGroup(4242, LEADER_START, 200, sys), "stuck");
      assert.deepEqual(calls.kill, []);
    }
  });

  it("살아 있는 그룹은 그룹째 SIGKILL하고, 비었음을 확인한 뒤에야 reaped다", async () => {
    let killed = false;
    const { sys, calls } = fakeSys({
      ps: leaderAlive,
      pgrep: () => (killed ? EMPTY : members(4242, 4243)),
      kill: () => { killed = true; },
    });
    assert.equal(await reapGroup(4242, LEADER_START, 1_000, sys), "reaped");
    assert.deepEqual(calls.kill, [[-4242, "SIGKILL"]]);
  });

  it("죽인 뒤 그룹 조회가 계속 실패하면 reaped가 아니라 stuck이다", async () => {
    let killed = false;
    const { sys, calls } = fakeSys({
      ps: leaderAlive,
      pgrep: () => (killed ? missing("pgrep") : members(4242)),
      kill: () => { killed = true; },
    });
    assert.equal(await reapGroup(4242, LEADER_START, 150, sys), "stuck");
    assert.deepEqual(calls.kill, [[-4242, "SIGKILL"]]);
  });

  it("죽이기가 권한 오류로 실패하고 그룹이 남아 있으면 stuck이다", async () => {
    const { sys } = fakeSys({
      ps: leaderAlive,
      pgrep: () => members(4242),
      kill: () => { throw Object.assign(new Error("kill EPERM"), { code: "EPERM" }); },
    });
    assert.equal(await reapGroup(4242, LEADER_START, 150, sys), "stuck");
  });

  it("리더 pid가 다른 프로세스에 재사용됐으면 reused, 그룹을 조회하거나 죽이지 않는다", async () => {
    const { sys, calls } = fakeSys({ ps: () => exit(0, "Sat Dec 12 09:00:00 2026\n"), pgrep: () => members(4242) });
    assert.equal(await reapGroup(4242, LEADER_START, 200, sys), "reused");
    assert.equal(calls.pgrep, 0);
    assert.deepEqual(calls.kill, []);
  });

  it("리더 확인(ps)이 실패하거나 해석할 수 없으면 reused가 아니라 stuck이다", async () => {
    for (const r of [missing("ps"), exit(0, "?\n", "ps: read failed")]) {
      const { sys, calls } = fakeSys({ ps: () => r, pgrep: () => EMPTY });
      assert.equal(await reapGroup(4242, LEADER_START, 200, sys), "stuck");
      assert.deepEqual(calls.kill, []);
    }
  });

  it("리더 시작 시각 기록이 없으면 그 번호의 그룹을 죽이지 않고, 비었음을 확인했을 때만 none이다", async () => {
    const present = fakeSys({ ps: leaderAlive, pgrep: () => members(4242) });
    assert.equal(await reapGroup(4242, null, 200, present.sys), "stuck");
    assert.deepEqual(present.calls.kill, []);
    const unknown = fakeSys({ ps: leaderAlive, pgrep: () => missing("pgrep") });
    assert.equal(await reapGroup(4242, null, 200, unknown.sys), "stuck");
    assert.deepEqual(unknown.calls.kill, []);
    assert.equal(await reapGroup(4242, null, 200, fakeSys({ pgrep: () => EMPTY }).sys), "none");
  });
});

describe("reapProcessGroup(예약 script 그룹 수거): 확인 실패면 수거 완료(true)를 돌려주지 않는다", () => {
  it("빈 그룹·PID 재사용·ESRCH는 수거 완료다", () => {
    assert.equal(reapProcessGroup(4242, LEADER_START, 100, fakeSys({ ps: leaderGone, pgrep: () => EMPTY }).sys), true);
    assert.equal(reapProcessGroup(4242, null, 100, fakeSys({ pgrep: () => EMPTY }).sys), true);
    const reused = fakeSys({ ps: () => exit(0, "Sat Dec 12 09:00:00 2026\n"), pgrep: () => members(4242) });
    assert.equal(reapProcessGroup(4242, LEADER_START, 100, reused.sys), true);
    assert.deepEqual(reused.calls.kill, []);
    const esrch = fakeSys({
      ps: leaderAlive,
      pgrep: () => members(4242),
      kill: () => { throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" }); },
    });
    assert.equal(reapProcessGroup(4242, LEADER_START, 100, esrch.sys), true);
  });

  it("살아 있는 그룹은 죽이고 비었음을 확인한 뒤 true다", () => {
    let killed = false;
    const { sys, calls } = fakeSys({ ps: leaderAlive, pgrep: () => (killed ? EMPTY : members(4242)), kill: () => { killed = true; } });
    assert.equal(reapProcessGroup(4242, LEADER_START, 500, sys), true);
    assert.equal(calls.kill.length, 1);
    assert.equal(Math.abs(calls.kill[0]![0]), 4242);
  });

  it("시작 시각이 없는 행에서 그룹 조회가 실패하면 false다", () => {
    const { sys, calls } = fakeSys({ pgrep: () => missing("pgrep") });
    assert.equal(reapProcessGroup(4242, null, 100, sys), false);
    assert.deepEqual(calls.kill, []);
  });

  it("리더가 끝났거나 살아 있어도 그룹 조회가 실패하면 죽이지 않고 false다", () => {
    for (const ps of [leaderGone, leaderAlive]) {
      const { sys, calls } = fakeSys({ ps, pgrep: () => exit(3, "", "pgrep: Cannot get process list") });
      assert.equal(reapProcessGroup(4242, LEADER_START, 100, sys), false);
      assert.deepEqual(calls.kill, []);
    }
  });

  it("죽인 뒤 그룹 조회가 계속 실패하면 제한 시간 뒤 false다", () => {
    let killed = false;
    const { sys, calls } = fakeSys({ ps: leaderAlive, pgrep: () => (killed ? signaled() : members(4242)), kill: () => { killed = true; } });
    assert.equal(reapProcessGroup(4242, LEADER_START, 60, sys), false);
    assert.equal(calls.kill.length, 1);
  });

  it("리더 확인(ps)이 실패하거나 해석할 수 없으면 false다", () => {
    for (const r of [missing("ps"), exit(0, "?\n", "ps: read failed")]) {
      const { sys, calls } = fakeSys({ ps: () => r, pgrep: () => EMPTY });
      assert.equal(reapProcessGroup(4242, LEADER_START, 100, sys), false);
      assert.deepEqual(calls.kill, []);
    }
  });
});
