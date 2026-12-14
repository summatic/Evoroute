import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { opsAddon } from "../src/ops/addon.js";
import {
  listScheduleRuns,
  listSchedules,
  runDueSchedules,
  ScheduleBatchError,
  type ScheduleStage,
  type SchedulerRunOptions,
  settleScheduleRuns,
  syncSchedules,
  workflowRunPrefix,
} from "../src/ops/scheduler.js";
import { registerWorkflow } from "../src/workflow/registry.js";
import type { Runner } from "../src/runner/runner.js";
import { makeRunner, sleep, waitFor } from "./helpers.js";

/**
 * 살아 있는 데몬에서 예약 실행 정산(리뷰 종합 F02·B05).
 * 선점 뒤 실행 주체가 예외로 빠져나가도 같은 프로세스의 다음 틱이 그 실행을 실행 단위로 정산해, 같은 예약의 다음 슬롯과
 * 다른 예약이 계속 진행되는지 본다. 접수된 미션은 영속 run ID로 연결하고, 그룹 상태를 모르면 정산을 유보한다.
 */

const ECHO_WF = `
id: settle-echo
version: 1
description: 정산 테스트 워크플로우
inputs:
  msg: { type: string, required: true }
steps:
  - id: say
    prompt: "SAY {{inputs.msg}}"
    verify: [output_nonempty]
`;

const T0 = 1_770_000_000_000;
const FIVE_MIN = 5 * 60_000;
const DEAD_START = "utc:Mon Jan  1 00:00:00 2020";

const okScript = async () => ({ exitCode: 0, stdout: "NO_REPLY", stderr: "", error: null });

function missionsFor(runner: Runner, scheduleId: string, runId: string): string[] {
  const prefix = workflowRunPrefix(scheduleId, runId);
  return (runner.db.prepare("SELECT id FROM missions WHERE substr(title, 1, length(?)) = ?").all(prefix, prefix) as { id: string }[]).map((r) => r.id);
}

function nextRunAt(runner: Runner, id: string): number {
  return listSchedules(runner.db).find((s) => s.id === id)!.next_run_at!;
}

function runsBySlot(runner: Runner, scheduleId: string): Map<number, number> {
  const m = new Map<number, number>();
  for (const r of listScheduleRuns(runner.db, scheduleId, 200)) m.set(r.slot_at!, (m.get(r.slot_at!) ?? 0) + 1);
  return m;
}

describe("예약 실행 정산 단위 판정 (F02·B05)", () => {
  it("예외로 남은 이 프로세스의 실행만 분류·시각·실행 ID대로 정산하고, 실행 중인 행과 다른 소유자의 행은 요청할 때만 기동 복구 판정으로 본다", async (t) => {
    const { runner, cleanup } = makeRunner("b05-settle-unit", {
      EVOROUTE_SCHEDULES_JSON: JSON.stringify([
        { id: "a-wf", name: "정산 워크플로우", kind: "workflow", every_minutes: 5, jitter_sec: 0, workflow: "settle-echo", inputs: { msg: "hi" } },
        { id: "b-sc", name: "정산 스크립트", kind: "script", every_minutes: 5, jitter_sec: 0, command: "echo hi" },
      ]),
    });
    t.after(cleanup);
    assert.ok(registerWorkflow(runner.db, { yaml: ECHO_WF, files: {} }).ok);
    syncSchedules(runner.db, runner.cfg.schedules, T0);
    const due = nextRunAt(runner, "a-wf");

    // 1) a-wf가 선점 직후 예외를 내도 같은 배치의 b-sc는 실행되고, 예외는 예약별로 모아 던진다
    let scripts = 0;
    const err = await runDueSchedules(runner, {
      now: due,
      onStage: (stage, info) => {
        if (info.scheduleId === "a-wf" && stage === "after_claim") throw new Error("boom_after_claim");
      },
      runScript: async () => {
        scripts++;
        return okScript();
      },
    }).then(() => null, (e: unknown) => e);
    assert.ok(err instanceof ScheduleBatchError);
    assert.match(String(err), /a-wf: boom_after_claim/);
    assert.equal(err.outcomes.length, 1);
    assert.equal(err.outcomes[0]!.scheduleId, "b-sc");
    assert.equal(scripts, 1);
    const stranded = listScheduleRuns(runner.db, "a-wf")[0]!;
    assert.equal(stranded.status, "running");

    // 2) 다른 소유자(죽은 프로세스)의 행: includeForeign 없이는 건드리지 않는다
    runner.db.prepare(
      "INSERT INTO schedule_runs (id, schedule_id, slot_at, status, owner_pid, owner_start, started_at) VALUES ('sr_foreign','b-sc',?,'running',?,?,?)",
    ).run(due - 1, process.pid, DEAD_START, due - 1);

    const settleAt = due + 1_234;
    const first = settleScheduleRuns(runner.db, { now: settleAt });
    assert.deepEqual(first, { outcomes: [{ runId: stranded.id, scheduleId: "a-wf", action: "marked_failed" }], errors: [] });
    const settled = listScheduleRuns(runner.db, "a-wf")[0]!;
    assert.equal(settled.id, stranded.id);
    assert.equal(settled.status, "failed");
    assert.equal(settled.error, "executor_exception: boom_after_claim");
    assert.equal(settled.finished_at, settleAt);
    assert.equal(listSchedules(runner.db).find((s) => s.id === "a-wf")!.last_status, "failed");
    assert.deepEqual(missionsFor(runner, "a-wf", stranded.id), []);
    assert.equal((runner.db.prepare("SELECT status FROM schedule_runs WHERE id='sr_foreign'").get() as { status: string }).status, "running");

    // 3) 다른 소유자의 행은 includeForeign일 때 기동 복구와 같은 판정: 그룹 불명이면 유보, 확인되면 재시작 실패로 정산
    runner.db.prepare("UPDATE schedule_runs SET child_pgid=987654, child_start='utc:Fri Dec 11 10:00:00 2026' WHERE id='sr_foreign'").run();
    let groupKnown = false;
    const reapGroup = () => groupKnown;
    assert.deepEqual(settleScheduleRuns(runner.db, { now: settleAt, includeForeign: true, reapGroup }).outcomes, [
      { runId: "sr_foreign", scheduleId: "b-sc", action: "skipped_live_group" },
    ]);
    groupKnown = true;
    assert.deepEqual(settleScheduleRuns(runner.db, { now: settleAt + 1, includeForeign: true, reapGroup }).outcomes, [
      { runId: "sr_foreign", scheduleId: "b-sc", action: "marked_failed" },
    ]);
    assert.equal((runner.db.prepare("SELECT error FROM schedule_runs WHERE id='sr_foreign'").get() as { error: string }).error, "daemon_restarted_mid_run");

    // 4) 실행 주체가 아직 돌고 있는 행(같은 프로세스·실행 중)은 정산하지 않는다
    const due2 = nextRunAt(runner, "b-sc");
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    let started!: () => void;
    const startedP = new Promise<void>((res) => { started = res; });
    const running = runDueSchedules(runner, {
      now: due2,
      onStage: (stage, info) => {
        if (info.scheduleId === "a-wf" && stage === "after_claim") throw new Error("skip_wf");
      },
      runScript: async () => {
        started();
        await gate;
        return okScript();
      },
    }).catch(() => {});
    await startedP;
    const live = listScheduleRuns(runner.db, "b-sc")[0]!;
    assert.equal(live.status, "running");
    const during = settleScheduleRuns(runner.db, { now: due2 });
    assert.ok(!during.outcomes.some((o) => o.runId === live.id));
    assert.equal(listScheduleRuns(runner.db, "b-sc")[0]!.status, "running");
    release();
    await running;
    assert.equal(listScheduleRuns(runner.db, "b-sc").find((r) => r.id === live.id)!.status, "suppressed");
  });
});

describe("살아 있는 데몬의 틱 정산 (F02·B05)", () => {
  async function withAddon(tag: string, opts: { failOnce?: { stage: ScheduleStage }; groupKnown?: () => boolean; runScript?: SchedulerRunOptions["runScript"] }, t: { after: (fn: () => unknown) => void }) {
    const { runner, cleanup } = makeRunner(tag, {
      EVOROUTE_SCHEDULES_JSON: JSON.stringify([
        { id: "a-wf", name: "정산 워크플로우", kind: "workflow", every_minutes: 5, jitter_sec: 0, workflow: "settle-echo", inputs: { msg: "hi" } },
        { id: "b-sc", name: "다른 예약", kind: "script", every_minutes: 5, jitter_sec: 0, command: "echo hi" },
      ]),
    });
    assert.ok(registerWorkflow(runner.db, { yaml: ECHO_WF, files: {} }).ok);
    const state = { clock: T0, fail: opts.failOnce ?? null, scripts: 0, logs: [] as string[] };
    const addon = opsAddon(runner, (line) => state.logs.push(line), {
      tickMs: 20,
      now: () => state.clock,
      scheduler: {
        onStage: (stage, info) => {
          if (state.fail && info.scheduleId === "a-wf" && stage === state.fail.stage) {
            state.fail = null;
            throw new Error(`injected_${stage}`);
          }
        },
        runScript: opts.runScript ?? (async () => {
          state.scripts++;
          return okScript();
        }),
      },
      ...(opts.groupKnown ? { settle: { reapGroup: () => opts.groupKnown!() } } : {}),
    });
    addon.start({ port: 0, wake: () => {} });
    t.after(async () => {
      await addon.stop();
      cleanup();
    });
    return { runner, addon, state };
  }

  for (const stage of ["after_claim", "after_submit", "before_finalize"] as const) {
    it(`${stage} 오류: 같은 프로세스의 다음 틱이 그 실행을 정산하고, 접수된 미션은 중복 없이 연결하며, 다른 예약과 같은 예약의 다음 슬롯이 진행된다`, async (t) => {
      const { runner, state } = await withAddon(`b05-tick-${stage}`, { failOnce: { stage } }, t);
      const due = nextRunAt(runner, "a-wf");
      state.clock = due;

      await waitFor(() => {
        const r = listScheduleRuns(runner.db, "a-wf")[0];
        return r !== undefined && r.status !== "running";
      }, 10_000);
      const first = listScheduleRuns(runner.db, "a-wf")[0]!;
      const missions = missionsFor(runner, "a-wf", first.id);
      if (stage === "after_claim") {
        assert.equal(first.status, "failed");
        assert.equal(first.error, `executor_exception: injected_${stage}`);
        assert.deepEqual(missions, []);
      } else {
        assert.equal(first.status, "succeeded");
        assert.equal(missions.length, 1, "접수된 미션은 정확히 1건이어야 한다");
        assert.equal(first.mission_id, missions[0]);
      }
      // 같은 틱 배치의 다른 예약은 예외와 무관하게 실행됐다
      assert.equal(state.scripts, 1);
      assert.ok(state.logs.some((l) => l.includes(`a-wf 실행 예외(다음 틱에 정산): injected_${stage}`)));
      assert.ok(state.logs.some((l) => l.includes("정산") && l.includes("a-wf:")));

      // 같은 슬롯은 다시 실행하지 않는다(몇 틱 더 지나도 실행 행·미션이 늘지 않음)
      await sleep(150);
      assert.equal(listScheduleRuns(runner.db, "a-wf").length, 1);
      assert.equal((runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n, stage === "after_claim" ? 0 : 1);

      // 다음 슬롯은 정상 진행한다
      state.clock = nextRunAt(runner, "a-wf");
      await waitFor(() => listScheduleRuns(runner.db, "a-wf").length === 2 && listScheduleRuns(runner.db, "a-wf")[0]!.status !== "running", 10_000);
      const second = listScheduleRuns(runner.db, "a-wf")[0]!;
      assert.equal(second.status, "succeeded");
      assert.equal(missionsFor(runner, "a-wf", second.id).length, 1);
      await waitFor(() => state.scripts === 2, 10_000);
      for (const id of ["a-wf", "b-sc"]) {
        for (const [slot, n] of runsBySlot(runner, id)) assert.equal(n, 1, `${id} 슬롯 ${slot}의 실행 기록은 1건이어야 한다`);
      }
    });
  }

  it("확정 저장이 실패하고 정산 저장도 실패하는 동안 running을 유지하며 틱마다 다시 확인하고, 저장이 돌아오면 접수된 미션을 한 번만 연결한다", async (t) => {
    const { runner, state } = await withAddon("b05-tick-save-fail", {}, t);
    // 이 연결에서 a-wf 실행 행의 종결 쓰기만 막는다(확정·정산 모두)
    runner.db.exec(`
      CREATE TEMP TRIGGER b05_fail_settle BEFORE UPDATE OF status ON schedule_runs
      WHEN NEW.schedule_id = 'a-wf' AND NEW.status <> 'running'
      BEGIN SELECT RAISE(ABORT, 'injected_settle_failure'); END
    `);
    state.clock = nextRunAt(runner, "a-wf");
    await waitFor(() => state.logs.filter((l) => l.includes("정산 오류 a-wf")).length >= 3, 10_000);
    const run = listScheduleRuns(runner.db, "a-wf")[0]!;
    assert.equal(run.status, "running");
    assert.equal(listScheduleRuns(runner.db, "a-wf").length, 1);
    assert.equal(missionsFor(runner, "a-wf", run.id).length, 1);
    assert.equal(state.scripts, 1, "다른 예약은 진행된다");

    runner.db.exec("DROP TRIGGER b05_fail_settle");
    await waitFor(() => listScheduleRuns(runner.db, "a-wf")[0]!.status !== "running", 10_000);
    const settled = listScheduleRuns(runner.db, "a-wf")[0]!;
    assert.equal(settled.status, "succeeded");
    assert.equal(settled.mission_id, missionsFor(runner, "a-wf", run.id)[0]);
    assert.equal((runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n, 1);

    state.clock = nextRunAt(runner, "a-wf");
    await waitFor(() => listScheduleRuns(runner.db, "a-wf").length === 2 && listScheduleRuns(runner.db, "a-wf")[0]!.status === "succeeded", 10_000);
  });

  it("script 실행기가 그룹을 기록한 뒤 예외를 내면 그룹 상태를 확인할 때까지 정산을 유보해 다음 슬롯을 실행하지 않고, 확인되면 정산 후 진행한다", async (t) => {
    let groupKnown = false;
    let calls = 0;
    const { runner, state } = await withAddon("b05-tick-group", {
      groupKnown: () => groupKnown,
      runScript: async (_cmd, o) => {
        calls++;
        if (calls === 1) {
          o.onSpawn?.(987_654, "utc:Fri Dec 11 10:00:00 2026");
          throw new Error("executor_crashed");
        }
        return okScript();
      },
    }, t);
    // a-wf도 같은 시각에 돌지만 이 시험은 b-sc만 본다
    state.clock = nextRunAt(runner, "b-sc");
    await waitFor(() => state.logs.some((l) => l.includes("b-sc 실행 예외(다음 틱에 정산): executor_crashed")), 10_000);
    const stuck = listScheduleRuns(runner.db, "b-sc")[0]!;
    assert.equal(stuck.status, "running");
    assert.equal(stuck.child_pgid, 987_654);

    // 다음 슬롯이 도래해도 그룹을 모르는 동안에는 새 실행이 없다
    state.clock = nextRunAt(runner, "b-sc");
    assert.ok(state.clock >= stuck.slot_at! + FIVE_MIN);
    await sleep(200);
    assert.equal(calls, 1);
    assert.equal(listScheduleRuns(runner.db, "b-sc").length, 1);
    assert.equal(listScheduleRuns(runner.db, "b-sc")[0]!.status, "running");

    groupKnown = true;
    await waitFor(() => calls === 2, 10_000);
    const runs = listScheduleRuns(runner.db, "b-sc");
    const settled = runs.find((r) => r.id === stuck.id)!;
    assert.equal(settled.status, "failed");
    assert.equal(settled.error, "executor_exception: executor_crashed");
    await waitFor(() => listScheduleRuns(runner.db, "b-sc").filter((r) => r.status === "running").length === 0, 10_000);
    assert.equal(listScheduleRuns(runner.db, "b-sc").length, 2);
  });
});
