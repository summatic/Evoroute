import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Engine } from "../src/engine/engine.js";
import { CommandHookError, runChecks } from "../src/engine/verify.js";
import { registerWorkflow } from "../src/workflow/registry.js";
import { makeRunner, waitFor } from "./helpers.js";

/** 그룹에 남은 프로세스가 없는가(POSIX 프로세스 그룹: 신호 0을 그룹에 보내 확인). */
function groupGone(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** SIGKILL 뒤 커널이 그룹을 거둘 때까지는 잠깐 걸린다(스케줄링). 상한 안에 비워지는지 본다. */
async function assertGroupGone(pgid: number, message: string): Promise<void> {
  await waitFor(() => groupGone(pgid), 5_000).catch(() => assert.fail(`${message}: 프로세스 그룹 ${pgid}가 남았다`));
}

function lines(file: string): string[] {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

/** 고치기 전에는 Promise가 끝나지 않으므로 기다림에 상한을 둔다(상한을 넘기면 실패). */
const BOUNDED = { timeout: 20_000 };

describe("검증 명령 훅 실패는 기다리는 호출에 전달된다(F09)", () => {
  it("종료 기록(onFinish)이 던지면 runChecks가 그 오류로 끝나고, 실패한 명령도 같은 검증 안에서 다시 돌리지 않는다", BOUNDED, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-finrec-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const starts: number[] = [];
    const finishes: number[] = [];
    // 실패(exit 1)하는 명령: 종료 기록이 성공했다면 1회 재실행됐을 것이다
    const specs = [
      { type: "command" as const, run: "echo run >> log.txt; exit 1", timeout_minutes: 1 },
      { type: "file_exists" as const, path: "never-checked" },
    ];
    const err = await runChecks(specs, { output: "", workspace: dir }, {
      onStart: (pgid) => starts.push(pgid),
      onFinish: (pgid) => {
        finishes.push(pgid);
        throw new Error("database is locked");
      },
    }).then(
      () => assert.fail("종료 기록 실패가 결과로 덮였다"),
      (e: unknown) => e,
    );
    assert.ok(err instanceof CommandHookError, String(err));
    assert.equal(err.hook, "finish");
    assert.equal(err.pgid, starts[0]);
    assert.match(err.message, /종료 기록 실패.*database is locked/);
    assert.equal((err.cause as Error).message, "database is locked");
    assert.deepEqual(lines(path.join(dir, "log.txt")), ["run"], "명령은 한 번만 돌았다");
    assert.equal(starts.length, 1, "시작 기록도 한 번뿐이다");
    assert.deepEqual(finishes, starts);
    await assertGroupGone(starts[0]!, "그룹에 SIGKILL을 보냈다");
  });

  it("종료 기록이 성공하면 기존처럼 결과로 끝나고 실패한 명령은 1회 다시 돈다", BOUNDED, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-finrec-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const finishes: number[] = [];
    const [r] = await runChecks([{ type: "command", run: "echo run >> log.txt; exit 1", timeout_minutes: 1 }], { output: "", workspace: dir }, {
      onFinish: (pgid) => finishes.push(pgid),
    });
    assert.equal(r?.verdict, "fail");
    assert.equal(r?.reruns, 1);
    assert.equal(finishes.length, 2);
    assert.deepEqual(lines(path.join(dir, "log.txt")), ["run", "run"]);
  });

  it("명령이 도는 동안 중단 판정(stop)이 던지면 그룹을 죽이고 종료 기록을 남긴 뒤 그 오류로 끝난다", BOUNDED, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-stoprec-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const marker = path.join(dir, "started");
    const starts: number[] = [];
    const finishes: number[] = [];
    const t0 = Date.now();
    const err = await runChecks([{ type: "command", run: "echo run >> log.txt; : > started; sleep 30", timeout_minutes: 1 }], { output: "", workspace: dir }, {
      onStart: (pgid) => starts.push(pgid),
      onFinish: (pgid) => finishes.push(pgid),
      stop: () => {
        if (fs.existsSync(marker)) throw new Error("SQLITE_BUSY");
        return false;
      },
    }).then(
      () => assert.fail("중단 판정 실패가 결과로 덮였다"),
      (e: unknown) => e,
    );
    assert.ok(err instanceof CommandHookError, String(err));
    assert.equal(err.hook, "stop");
    assert.match(err.message, /중단 판정 실패.*SQLITE_BUSY/);
    assert.ok(Date.now() - t0 < 10_000, "명령이 끝나기를 기다리지 않고 멈췄다");
    assert.deepEqual(finishes, starts, "정리한 그룹의 종료 기록은 남겼다");
    assert.deepEqual(lines(path.join(dir, "log.txt")), ["run"], "명령은 한 번만 돌았다");
    await assertGroupGone(starts[0]!, "그룹을 죽였다");
  });

  it("stop이 던지면 다른 그룹으로 빠진 후손이 출력 파이프를 쥐고 있어도 close를 기다리지 않고 거절한다", BOUNDED, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-stophold-"));
    const holderPid = path.join(dir, "holder.pid");
    t.after(() => {
      if (fs.existsSync(holderPid)) {
        try {
          process.kill(Number(fs.readFileSync(holderPid, "utf8")), "SIGKILL");
        } catch {
          // 이미 끝났다
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    });
    // 새 세션(다른 프로세스 그룹)에서 8초 동안 stdout·stderr를 상속해 쥐는 후손: 그룹 SIGKILL이 닿지 않는다
    fs.writeFileSync(path.join(dir, "holder.js"), [
      'const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });',
      'require("node:fs").writeFileSync("holder.pid", String(c.pid));',
      "c.unref();",
    ].join("\n"));
    const marker = path.join(dir, "started");
    const finishes: number[] = [];
    const t0 = Date.now();
    const err = await runChecks([{ type: "command", run: `${JSON.stringify(process.execPath)} holder.js; : > started; sleep 30`, timeout_minutes: 1 }], { output: "", workspace: dir }, {
      onFinish: (pgid) => finishes.push(pgid),
      stop: () => {
        if (fs.existsSync(marker)) throw new Error("SQLITE_BUSY");
        return false;
      },
    }).then(
      () => assert.fail("중단 판정 실패가 결과로 덮였다"),
      (e: unknown) => e,
    );
    assert.ok(err instanceof CommandHookError, String(err));
    assert.equal(err.hook, "stop");
    assert.ok(fs.existsSync(holderPid), "후손이 파이프를 쥐고 떠 있었다");
    assert.ok(Date.now() - t0 < 5_000, `후손이 파이프를 놓을 때(8초)까지 기다리지 않았다: ${Date.now() - t0}ms`);
    assert.equal(finishes.length, 1, "종료 기록은 한 번 시도했다");
  });

  it("훅이 설명을 만들 수 없는 값을 던져도 그 값을 cause로 보존한 채 거절한다", BOUNDED, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-oddthrow-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const odd = Object.create(null) as object; // String(odd)는 TypeError를 던진다
    const err = await runChecks([{ type: "command", run: "true", timeout_minutes: 1 }], { output: "", workspace: dir }, {
      onFinish: () => {
        throw odd;
      },
    }).then(
      () => assert.fail("종료 기록 실패가 결과로 덮였다"),
      (e: unknown) => e,
    );
    assert.ok(err instanceof CommandHookError, String(err));
    assert.equal(err.hook, "finish");
    assert.equal(err.cause, odd);
    assert.match(err.message, /종료 기록 실패.*설명할 수 없는 값/);
  });
});

const WF = `
id: finrec
version: 1
steps:
  - id: a
    prompt: SAY ok
    verify:
      - type: command
        run: "if [ -e log.txt ]; then echo run >> log.txt; else echo run >> log.txt; exit 1; fi"
`;

describe("SQLite 종료 기록 실패 뒤 실행권과 열린 그룹의 복구(F09)", () => {
  it("runMission이 그 오류로 끝나며 실행권을 놓고, 다음 실행이 열린 그룹을 정리한 뒤 미션을 마친다", BOUNDED, async (t) => {
    const ctx = makeRunner("finrec", { EVOROUTE_LADDER: "fake" });
    t.after(() => ctx.cleanup());
    const { db } = ctx.runner;
    const reg = registerWorkflow(db, { yaml: WF, files: {} });
    assert.ok(reg.ok, reg.ok ? "" : reg.errors.join("\n"));
    const started = new Engine(ctx.runner).startMission("finrec", {});
    assert.ok(started.ok);
    const id = started.missionId;
    const count = (type: string) =>
      (db.prepare("SELECT count(*) AS n FROM events WHERE mission_id=? AND type=?").get(id, type) as { n: number }).n;

    // 종료 기록만 SQLite에서 실패시킨다(같은 DB의 다른 쓰기는 그대로).
    db.exec(`CREATE TRIGGER fail_finish BEFORE INSERT ON events WHEN NEW.type='verify.command_finished'
             BEGIN SELECT RAISE(ABORT, 'disk I/O error (주입)'); END`);
    await assert.rejects(new Engine(ctx.runner).runMission(id), (e: unknown) => {
      assert.ok(e instanceof CommandHookError, String(e));
      assert.equal(e.hook, "finish");
      assert.match(e.message, /disk I\/O error \(주입\)/);
      return true;
    });

    // 실행권을 놓았다
    const lease = db.prepare("SELECT status, runner_token, runner_pid FROM missions WHERE id=?").get(id) as Record<string, unknown>;
    assert.deepEqual({ ...lease }, { status: "running", runner_token: null, runner_pid: null });
    assert.equal(count("mission.lease_released"), 1);
    // 복구 근거: 시작 기록은 열린 채 남았고, 그룹은 이미 정리됐다
    assert.equal(count("verify.command_started"), 1);
    assert.equal(count("verify.command_finished"), 0);
    const open = JSON.parse((db.prepare("SELECT data_json FROM events WHERE mission_id=? AND type='verify.command_started'").get(id) as { data_json: string }).data_json) as { pgid: number };
    await assertGroupGone(open.pgid, "검증 명령 그룹에 SIGKILL을 보냈다");
    const step = db.prepare("SELECT status FROM step_runs WHERE mission_id=? AND step_id='a'").get(id) as { status: string };
    assert.equal(step.status, "verifying", "검증 결과를 기록하지 않았다");
    const attempt = db.prepare("SELECT workspace FROM attempts WHERE mission_id=?").get(id) as { workspace: string };
    const log = path.join(attempt.workspace, "log.txt");
    assert.deepEqual(lines(log), ["run"], "실패한 명령을 같은 검증 안에서 다시 돌리지 않았다");

    // 기록이 다시 되면 다음 실행이 열린 그룹을 대조·정리하고 검증부터 이어 간다
    db.exec("DROP TRIGGER fail_finish");
    const summary = await new Engine(ctx.runner).runMission(id);
    assert.equal(summary.status, "succeeded");
    const reaped = db.prepare("SELECT seq, data_json FROM events WHERE mission_id=? AND type='verify.command_reaped'").all(id) as { seq: number; data_json: string }[];
    assert.deepEqual(reaped.map((r) => JSON.parse(r.data_json) as unknown), [{ pgid: open.pgid, result: "none" }]);
    // 회수 순서: 열린 그룹을 먼저 대조·정리한 뒤에야 새 검증 명령을 시작한다
    const starts = db.prepare("SELECT seq FROM events WHERE mission_id=? AND type='verify.command_started' ORDER BY seq").all(id) as { seq: number }[];
    assert.equal(starts.length, 2);
    assert.ok(reaped[0]!.seq < starts[1]!.seq, "옛 그룹의 reaped가 새 verify.command_started보다 앞선다");
    assert.deepEqual(lines(log), ["run", "run"]);
    assert.equal((db.prepare("SELECT count(*) AS n FROM attempts WHERE mission_id=?").get(id) as { n: number }).n, 1, "에이전트 attempt는 다시 돌지 않았다");
  });
});
