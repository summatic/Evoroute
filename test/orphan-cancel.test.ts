import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { requestCancel } from "../src/daemon/queue.js";
import { Engine } from "../src/engine/engine.js";
import { processStart } from "../src/proc.js";
import { registerWorkflow } from "../src/workflow/registry.js";
import { makeRunner, sleep, waitFor } from "./helpers.js";

/**
 * F03: 수거 뒤 검증 중에 취소 요청을 받은 채 실행기가 죽은 미션(고아)을 같은 SQLite의 다른 미션이 회수할 때,
 * 열린 검증 명령 그룹을 먼저 확인한 뒤 취소를 종결해 슬롯을 넘기고 취소된 검증은 다시 돌리지 않는다.
 */

const WF = `id: orphan
version: 1
steps:
  - id: first
    prompt: SAY first
    verify: [{type: command, run: "echo checked >> verified"}]
  - {id: next, depends_on: [first], prompt: SAY next}
`;

/** 고치기 전에는 뒤 미션이 슬롯을 영영 기다리므로 기다림에 상한을 둔다. */
const BOUNDED = { timeout: 60_000 };

function setup(t: TestContext, tag: string) {
  const fixture = makeRunner(tag);
  const { runner } = fixture;
  const groups: number[] = [];
  t.after(() => {
    for (const pgid of groups) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        // 이미 정리됨
      }
    }
    fixture.cleanup();
  });
  const db = runner.db;
  const reg = registerWorkflow(db, { yaml: WF, files: {} });
  assert.ok(reg.ok, reg.ok ? "" : reg.errors.join("\n"));
  const engine = new Engine(runner, { ladder: ["fake"] });
  const start = () => {
    const r = engine.startMission("orphan", {});
    assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
    return r.missionId;
  };

  /** 첫 단계를 수거까지 돌려 verifying에 둔 뒤 실행기가 죽은 것처럼 만든다(실행권 행은 남는다). */
  async function orphanAtVerifying(): Promise<{ missionId: string; attemptId: string }> {
    const missionId = start();
    assert.ok(engine.acquireLease(missionId));
    engine.advance(missionId);
    const launched = engine.launchNext(missionId)!;
    assert.equal((await runner.waitAndCollect(launched.attemptId, { timeoutMs: 10_000 })).kind, "collected");
    assert.equal(engine.summary(missionId).steps[0]?.status, "verifying");
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    db.prepare("UPDATE missions SET runner_pid=? WHERE id=?").run(deadPid, missionId);
    return { missionId, attemptId: launched.attemptId };
  }

  /** 죽은 실행기가 시작해 둔 검증 명령: 자기 프로세스 그룹을 가진 오래 도는 프로세스와 그 시작 기록. */
  function openGroup(missionId: string, attemptId: string, o: { recordStart: boolean }): number {
    const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    child.unref();
    const pgid = child.pid!;
    groups.push(pgid);
    const data = { pgid, start: o.recordStart ? processStart(pgid) : null };
    if (o.recordStart) assert.ok(data.start, "그룹 리더의 시작 시각을 읽었다");
    db.prepare(`INSERT INTO events (at, mission_id, step_id, attempt_id, type, source, data_json) VALUES (?,?,?,?,?,?,?)`)
      .run(Date.now(), missionId, "first", attemptId, "verify.command_started", "engine", JSON.stringify(data));
    return pgid;
  }

  const seq = (missionId: string, type: string) =>
    (db.prepare("SELECT seq FROM events WHERE mission_id=? AND type=? ORDER BY seq").all(missionId, type) as { seq: number }[]).map((r) => r.seq);
  const mission = (missionId: string) =>
    ({ ...(db.prepare("SELECT status, end_reason, runner_token FROM missions WHERE id=?").get(missionId) as Record<string, unknown>) });
  const attempt = (attemptId: string) =>
    ({ ...(db.prepare("SELECT status, fail_class FROM attempts WHERE id=?").get(attemptId) as Record<string, unknown>) });
  const verifiedFile = (missionId: string) => path.join(runner.workspaceFor(missionId, 0), "verified");

  return { runner, db, engine, start, orphanAtVerifying, openGroup, seq, mission, attempt, verifiedFile };
}

function groupGone(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** 뒤 미션을 돌리되 상한 안에 끝나지 않으면 실패한다(고치기 전에는 슬롯 대기에서 돌아오지 않는다). */
async function runBounded(engine: Engine, missionId: string, ms = 40_000) {
  const run = engine.runMission(missionId);
  run.catch(() => undefined);
  const timer = sleep(ms).then(() => "timeout" as const);
  const result = await Promise.race([run, timer]);
  if (result === "timeout") assert.fail(`뒤 미션 ${missionId}이(가) ${ms}ms 안에 슬롯을 얻지 못했다`);
  return result;
}

describe("취소된 고아 미션의 회수 정산(F03)", () => {
  it("열린 그룹을 정리·기록한 뒤 취소를 종결하고, 뒤 미션이 슬롯을 얻으며 취소된 검증은 다시 돌지 않는다", BOUNDED, async (t) => {
    const s = setup(t, "orphan-cancel");
    const orphan = await s.orphanAtVerifying();
    const pgid = s.openGroup(orphan.missionId, orphan.attemptId, { recordStart: true });
    assert.deepEqual(requestCancel(s.db, orphan.missionId, "cli"), { ok: true, missionId: orphan.missionId, status: "cancel_requested" });

    const next = s.start();
    const summary = await runBounded(new Engine(s.runner, { ladder: ["fake"] }), next);
    assert.equal(summary.status, "succeeded");

    // 열린 그룹을 먼저 확인(정리)한 뒤에 취소를 종결했다
    assert.ok(groupGone(pgid) || (await waitFor(() => groupGone(pgid), 5_000).then(() => true)), "옛 검증 명령 그룹을 정리했다");
    const reaped = s.seq(orphan.missionId, "verify.command_reaped");
    const canceled = s.seq(orphan.missionId, "mission.canceled");
    assert.equal(reaped.length, 1);
    assert.equal(canceled.length, 1);
    assert.ok(reaped[0]! < canceled[0]!, "verify.command_reaped가 mission.canceled보다 앞선다");
    assert.deepEqual(s.mission(orphan.missionId), { status: "canceled", end_reason: "canceled", runner_token: null });
    assert.deepEqual(s.attempt(orphan.attemptId), { status: "failed", fail_class: "canceled" });
    assert.deepEqual(s.engine.summary(orphan.missionId).steps.map((st) => st.status), ["failed", "upstream_failed"]);

    // 취소된 검증의 재실행 0회: 새 검증 명령을 시작하지 않았고 결과도 적지 않았다
    assert.equal(s.seq(orphan.missionId, "verify.command_started").length, 1, "죽은 실행기가 남긴 시작 기록 하나뿐");
    assert.equal(s.seq(orphan.missionId, "verify.result").length, 0);
    assert.equal(fs.existsSync(s.verifiedFile(orphan.missionId)), false, "검증 명령을 다시 돌리지 않았다");
    assert.equal(s.db.prepare("SELECT count(*) AS n FROM attempts WHERE mission_id=?").get(orphan.missionId)?.n, 1);
  });

  it("그룹 상태를 확인하지 못하면 취소를 종결하지 않고 슬롯을 지키며, 확인된 뒤에 종결하고 뒤 미션이 진행한다", BOUNDED, async (t) => {
    const s = setup(t, "orphan-cancel-unknown");
    const orphan = await s.orphanAtVerifying();
    // 시작 시각 기록이 없는 그룹: 같은 그룹인지 확정할 수 없어 죽이지 않고, 비워진 것을 확인할 때까지 stuck이다
    const pgid = s.openGroup(orphan.missionId, orphan.attemptId, { recordStart: false });
    assert.equal(requestCancel(s.db, orphan.missionId, "cli").ok, true);

    const next = s.start();
    const run = new Engine(s.runner, { ladder: ["fake"] }).runMission(next);
    run.catch(() => undefined);
    const waiting = () => s.db.prepare("SELECT data_json FROM events WHERE mission_id=? AND type='mission.waiting_slot' ORDER BY seq DESC LIMIT 1").get(next) as
      { data_json: string } | undefined;
    await waitFor(() => waiting() !== undefined, 20_000);
    const data = JSON.parse(waiting()!.data_json) as { missionId: string; recoveryError?: string };
    assert.equal(data.missionId, orphan.missionId);
    assert.match(data.recoveryError ?? "", new RegExp(`프로세스 그룹 ${pgid}`));
    // 확인 불가 동안: 회수 완료도, 취소 종결도 기록하지 않고 슬롯은 고아가 쥔다
    assert.equal(s.mission(orphan.missionId).status, "running");
    assert.equal(s.seq(orphan.missionId, "verify.command_reaped").length, 0);
    assert.equal(s.seq(orphan.missionId, "mission.canceled").length, 0);
    assert.equal(s.attempt(orphan.attemptId).status, "running");
    assert.equal(s.db.prepare("SELECT count(*) AS n FROM attempts WHERE mission_id=?").get(next)?.n, 0, "뒤 미션은 시작하지 않았다");

    // 그룹이 끝나 비었음을 확인할 수 있게 되면 회수를 기록하고 취소를 종결한 뒤 뒤 미션이 진행한다
    process.kill(-pgid, "SIGKILL");
    await waitFor(() => groupGone(pgid), 5_000);
    const timer = sleep(40_000).then(() => "timeout" as const);
    const summary = await Promise.race([run, timer]);
    if (summary === "timeout") assert.fail("그룹이 비워진 뒤에도 슬롯을 얻지 못했다");
    assert.equal(summary.status, "succeeded");
    const reaped = s.seq(orphan.missionId, "verify.command_reaped");
    const canceled = s.seq(orphan.missionId, "mission.canceled");
    assert.equal(reaped.length, 1);
    assert.ok(reaped[0]! < canceled[0]!, "verify.command_reaped가 mission.canceled보다 앞선다");
    assert.equal(s.mission(orphan.missionId).status, "canceled");
    assert.equal(s.seq(orphan.missionId, "verify.command_started").length, 1);
    assert.equal(fs.existsSync(s.verifiedFile(orphan.missionId)), false, "검증 명령을 다시 돌리지 않았다");
  });

  it("취소 요청과 마감 초과가 함께면 회수는 취소로 종결한다(실행 루프와 같은 우선순위)", BOUNDED, async (t) => {
    const s = setup(t, "orphan-cancel-wall");
    const orphan = await s.orphanAtVerifying();
    s.openGroup(orphan.missionId, orphan.attemptId, { recordStart: true });
    assert.equal(requestCancel(s.db, orphan.missionId, "cli").ok, true);
    s.db.prepare("UPDATE missions SET started_at=started_at-? WHERE id=?").run(30 * 24 * 60 * 60 * 1000, orphan.missionId);

    const next = s.start();
    assert.equal((await runBounded(new Engine(s.runner, { ladder: ["fake"] }), next)).status, "succeeded");
    assert.deepEqual(s.mission(orphan.missionId), { status: "canceled", end_reason: "canceled", runner_token: null });
    assert.deepEqual(s.attempt(orphan.attemptId), { status: "failed", fail_class: "canceled" });
    assert.equal(s.seq(orphan.missionId, "mission.aborted_limit").length, 0);
    assert.equal(fs.existsSync(s.verifiedFile(orphan.missionId)), false);
  });

  it("검증은 끝나고 그룹만 남은 취소 미션도 그룹을 정리한 뒤 취소로 종결한다", BOUNDED, async (t) => {
    const s = setup(t, "orphan-cancel-group-only");
    const orphan = await s.orphanAtVerifying();
    // 검증 결과까지 적은 뒤(attempt succeeded) 그룹 종료 기록만 남기지 못하고 죽은 실행기
    s.db.prepare("UPDATE attempts SET status='succeeded' WHERE id=?").run(orphan.attemptId);
    s.db.prepare("UPDATE step_runs SET status='succeeded', final_attempt_id=? WHERE mission_id=? AND step_id='first'").run(orphan.attemptId, orphan.missionId);
    s.openGroup(orphan.missionId, orphan.attemptId, { recordStart: true });
    assert.equal(requestCancel(s.db, orphan.missionId, "cli").ok, true);

    const next = s.start();
    assert.equal((await runBounded(new Engine(s.runner, { ladder: ["fake"] }), next)).status, "succeeded");
    const reaped = s.seq(orphan.missionId, "verify.command_reaped");
    const canceled = s.seq(orphan.missionId, "mission.canceled");
    assert.equal(reaped.length, 1);
    assert.equal(canceled.length, 1);
    assert.ok(reaped[0]! < canceled[0]!);
    assert.deepEqual(s.mission(orphan.missionId), { status: "canceled", end_reason: "canceled", runner_token: null });
    assert.deepEqual(s.engine.summary(orphan.missionId).steps.map((st) => st.status), ["succeeded", "upstream_failed"]);
  });
});
