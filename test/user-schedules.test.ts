import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { ensureToken } from "../src/daemon/auth.js";
import { Daemon } from "../src/daemon/daemon.js";
import { opsAddon } from "../src/ops/addon.js";
import { listScheduleRuns, syncSchedules } from "../src/ops/scheduler.js";
import { allSchedules } from "../src/ops/user-schedules.js";
import { registerWorkflow } from "../src/workflow/registry.js";
import { makeRunner, waitFor } from "./helpers.js";

const wf = (version: number) => `
id: say
version: ${version}
inputs:
  msg: { type: string, required: true }
steps:
  - id: say
    prompt: "SAY v${version} {{inputs.msg}}"
    verify: [output_nonempty]
`;
const HOUR = 3_600_000;

interface Listed {
  id: string;
  enabled: boolean;
  cron: string | null;
  run_at: number | null;
  next_run_at: number | null;
  definition: Record<string, unknown> | null;
  recent_runs: { mission_id: string | null; mission_status: string | null }[];
}

async function start(t: TestContext, tag: string, env: NodeJS.ProcessEnv = {}) {
  const { runner, home, cleanup } = makeRunner(tag, { EVOROUTE_LADDER: "fake", ...env });
  assert.ok(registerWorkflow(runner.db, { yaml: wf(1), files: {} }).ok);
  const clock = { now: Date.now() };
  const launch = async () => {
    const daemon = new Daemon(runner, {
      port: 0, concurrency: 1, tickMs: 50, staticHandler: null, log: () => {},
      addons: [opsAddon(runner, () => {}, { tickMs: 20, now: () => clock.now })],
    });
    const started = await daemon.start();
    assert.ok(started.ok);
    return { daemon, port: started.port, token: ensureToken(home).token };
  };
  let live = await launch();
  const stop = async () => {
    await live.daemon.stop("test");
    await live.daemon.drain();
  };
  t.after(async () => {
    await stop();
    cleanup();
  });
  const call = async (method: string, path: string, body?: unknown, token = live.token) => {
    const res = await fetch(`http://127.0.0.1:${live.port}/api/schedules${path}`, {
      method,
      headers: { "x-evoroute-token": token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  const listed = async () => (await call("GET", "")).json.schedules as Listed[];
  return { runner, clock, call, listed, stop, restart: async () => { live = await launch(); } };
}

describe("API로 만든 예약", () => {
  it("재시작 없이 만들고, 최신 워크플로우로 실행하고, 고치고, 지운다", async (t) => {
    const { runner, clock, call, listed } = await start(t, "us-run");
    const body = { name: "매시", workflow: "say", inputs: { msg: "안녕" }, cron: "0 * * * *" };
    const made = await call("POST", "", body);
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const id = made.json.id as string;

    const [first] = await listed();
    assert.deepEqual(first!.definition, body);
    assert.ok(first!.next_run_at! > Date.now() && first!.next_run_at! % HOUR === 0, "지터 없이 정각");

    assert.ok(registerWorkflow(runner.db, { yaml: wf(2), files: {} }).ok);
    clock.now = first!.next_run_at! + 1_000;
    await waitFor(() => listScheduleRuns(runner.db, id)[0]?.mission_id != null);
    const mission = () => runner.db.prepare("SELECT workflow_ver, status FROM missions").all() as { workflow_ver: number; status: string }[];
    await waitFor(() => mission()[0]?.status === "succeeded");
    assert.deepEqual(mission().map((m) => m.workflow_ver), [2]);
    const [ran] = await listed();
    assert.equal(ran!.next_run_at, first!.next_run_at! + HOUR);
    assert.equal(ran!.recent_runs[0]!.mission_status, "succeeded");

    assert.equal((await call("PUT", `/${id}`, { ...body, enabled: false })).status, 200);
    const [off] = await listed();
    assert.deepEqual([off!.enabled, off!.next_run_at], [false, null]);
    clock.now += 3 * HOUR;
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(listScheduleRuns(runner.db, id).length, 1, "끈 예약은 돌지 않는다");

    assert.equal((await call("DELETE", `/${id}`)).status, 200);
    assert.deepEqual(await listed(), []);
    assert.equal(mission().length, 1, "접수된 미션은 남는다");
    assert.equal((await call("DELETE", `/${id}`)).status, 404);
  });

  it("한 번만 도는 예약은 데몬이 꺼진 사이 지났으면 다시 켤 때 한 번만 돈다", async (t) => {
    const { runner, clock, call, listed, stop, restart } = await start(t, "us-once");
    const runAt = clock.now + HOUR;
    const { json } = await call("POST", "", { workflow: "say", inputs: { msg: "한 번" }, run_at: runAt });
    assert.equal((await listed())[0]!.next_run_at, runAt);
    await stop();
    clock.now = runAt + 5 * HOUR;
    await restart();
    await waitFor(() => listScheduleRuns(runner.db, json.id).length === 1);
    await stop();
    await restart();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(listScheduleRuns(runner.db, json.id).length, 1);
    assert.equal((await listed())[0]!.next_run_at, null);
  });

  it("틀린 정의, 셸 명령, config.json 예약의 변경, 틀린 토큰을 거부한다", async (t) => {
    const { runner, call, listed } = await start(t, "us-bad", {
      EVOROUTE_SCHEDULES_JSON: JSON.stringify([{ id: "mine", kind: "briefing", cron: "0 8 * * *" }]),
    });
    const ok = { workflow: "say", inputs: { msg: "x" }, cron: "0 9 * * 1-5" };
    const bad: [unknown, RegExp][] = [
      [{ ...ok, command: "echo hi" }, /모르는 필드: command/],
      [{ ...ok, kind: "script" }, /모르는 필드: kind/],
      [{ ...ok, workflow: "none" }, /none/],
      [{ ...ok, inputs: {} }, /msg/],
      [{ ...ok, agents: ["nobody"] }, /nobody/],
      [{ ...ok, cron: "61 * * * *" }, /cron/],
      [{ ...ok, run_at: Date.now() + HOUR }, /하나만/],
      [{ workflow: "say", inputs: { msg: "x" }, run_at: 1 }, /지난 시각/],
      [[], /JSON 객체/],
    ];
    for (const [body, why] of bad) {
      const r = await call("POST", "", body);
      assert.equal(r.status, 422, JSON.stringify(body));
      assert.match(r.json.message, why);
    }
    assert.equal((await call("PUT", "/mine", ok)).status, 404);
    assert.equal((await call("DELETE", "/mine")).status, 404);
    assert.equal((await call("POST", "", ok, "0".repeat(64))).status, 401);
    assert.deepEqual((await listed()).map((s) => [s.id, s.enabled, s.definition]), [["mine", true, null]]);

    // 손으로 망가뜨린 정의는 그 예약만 끈다.
    const { json } = await call("POST", "", ok);
    runner.db.prepare("UPDATE user_schedules SET spec_json='{}' WHERE id=?").run(json.id);
    syncSchedules(runner.db, allSchedules(runner));
    assert.deepEqual((await listed()).map((s) => [s.id, s.enabled]), [["mine", true], [json.id, false]]);
  });
});
