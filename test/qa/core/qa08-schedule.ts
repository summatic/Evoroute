import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { workflowRunPrefix } from "../../../src/ops/scheduler.js";
import { healthStatus } from "../support/http.js";
import { waitUntil, within, type QaSandbox } from "../support/sandbox.js";

/**
 * QA08 · 예약 예외 후 재개(종합 §5).
 * 시험 전용 데몬 자식(support/daemon-child)은 프로덕션과 같은 Daemon·opsAddon에 OpsAddonOptions.scheduler 주입 지점만 연결한 것이다.
 * 합성 workflow 예약(a-wf)과 script 예약(b-sc, 실제 명령은 실행하지 않는 fixture)을 5분 간격으로 걸고, 시계 오프셋으로 슬롯을 도래시키며
 * a-wf에 선점 직후·접수 직후·정산 직전 오류를 슬롯마다 한 번씩 주입한다. 같은 PID의 후속 틱이 그 실행을 정산하고
 * 다음 슬롯과 다른 예약이 계속 진행되는지, 접수된 미션이 한 번만 연결되는지, 슬롯별 실행 기록·알림이 겹치지 않는지 본다.
 * 마지막으로 접수 직후 데몬 프로세스가 죽는(SIGKILL) 재기동 경로를 실행한다.
 */

const CHILD = path.resolve(import.meta.dirname, "..", "support", "daemon-child.js");

const ECHO = `id: qa-echo
version: 1
inputs:
  msg: { type: string, required: true }
steps:
  - id: say
    prompt: "SAY {{inputs.msg}}"
    verify: [output_nonempty]
`;

const SCHEDULES = [
  { id: "a-wf", name: "QA 워크플로우 예약", kind: "workflow", every_minutes: 5, jitter_sec: 0, workflow: "qa-echo", inputs: { msg: "scheduled" } },
  { id: "b-sc", name: "QA 스크립트 예약", kind: "script", every_minutes: 5, jitter_sec: 0, command: "echo qa" },
];

interface RunRow {
  id: string;
  schedule_id: string;
  slot_at: number;
  status: string;
  mission_id: string | null;
  error: string | null;
}

export async function qa08(sb: QaSandbox): Promise<void> {
  const wf = path.join(sb.root, "qa-echo.yaml");
  fs.writeFileSync(wf, ECHO);
  assert.equal(sb.cli(["workflow", "add", wf]).code, 0);

  const control = path.join(sb.root, "control.json");
  const faults = [
    { id: "f1", schedule: "a-wf", stage: "after_claim", action: "throw" },
    { id: "f2", schedule: "a-wf", stage: "after_submit", action: "throw" },
    { id: "f3", schedule: "a-wf", stage: "before_finalize", action: "throw" },
  ];
  const writeControl = (c: Record<string, unknown>) => {
    fs.writeFileSync(`${control}.tmp`, JSON.stringify(c));
    fs.renameSync(`${control}.tmp`, control); // 자식이 쓰다 만 파일을 읽지 않게
  };
  let allFaults: { id: string; schedule: string; stage: string; action: string }[] = faults;
  let offset = 0;
  const extra: Record<string, unknown> = {};
  const setControl = () => writeControl({ faults: allFaults, clockOffsetMs: offset, ...extra });
  setControl();
  const fired = () => (fs.existsSync(`${control}.fired`) ? fs.readFileSync(`${control}.fired`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { id: string; pid: number }) : []);
  const scriptCalls = () => (fs.existsSync(`${control}.scripts`) ? fs.readFileSync(`${control}.scripts`, "utf8").split("\n").filter(Boolean).length : 0);

  const env = { EVOROUTE_SCHEDULES_JSON: JSON.stringify(SCHEDULES), QA_CHILD_CONTROL: control };
  const db = sb.db();
  const why = (d: { output(): string }) => () => sb.redact(d.output());
  const runs = (schedule: string): RunRow[] =>
    db.prepare("SELECT id, schedule_id, slot_at, status, mission_id, error FROM schedule_runs WHERE schedule_id=? ORDER BY slot_at").all(schedule) as unknown as RunRow[];
  const nextRun = (schedule: string) => (db.prepare("SELECT next_run_at FROM schedules WHERE id=?").get(schedule) as { next_run_at: number }).next_run_at;
  const missionsOf = (run: RunRow) => {
    const prefix = workflowRunPrefix(run.schedule_id, run.id);
    return (db.prepare("SELECT id FROM missions WHERE substr(title, 1, length(?)) = ?").all(prefix, prefix) as { id: string }[]).map((m) => m.id);
  };
  const notices = (schedule: string, category?: string) =>
    (db.prepare("SELECT data_json FROM events WHERE type='ops.notify'").all() as { data_json: string }[])
      .map((r) => JSON.parse(r.data_json) as { scheduleId?: string; category?: string; kind?: string; state?: string })
      .filter((n) => (n.scheduleId === schedule || (n.kind === "schedule_failed" && JSON.stringify(n).includes(schedule))) && (!category || n.category === category));

  /** 두 예약이 모두 도래하게 시계를 앞당기고, 각 예약이 선점할 슬롯 시각을 돌려준다. */
  function dueNow(): { a: number; b: number } {
    const slots = { a: nextRun("a-wf"), b: nextRun("b-sc") };
    offset = Math.max(slots.a, slots.b) - Date.now() + 500;
    setControl();
    return slots;
  }
  /** 그 슬롯의 두 예약 실행 기록이 모두 running을 벗어날 때까지 기다린다. */
  async function slotSettled(slots: { a: number; b: number }, why_: () => string): Promise<{ a: RunRow; b: RunRow }> {
    let a: RunRow | undefined;
    let b: RunRow | undefined;
    await waitUntil("슬롯의 두 예약이 정산됨", () => {
      a = runs("a-wf").find((r) => r.slot_at === slots.a);
      b = runs("b-sc").find((r) => r.slot_at === slots.b);
      return a !== undefined && b !== undefined && a.status !== "running" && b.status !== "running";
    }, { timeoutMs: 40_000, why: why_ });
    return { a: a!, b: b! };
  }

  const child = await sb.startDaemon("daemon-child", { script: CHILD, env });
  const pid = child.pid;
  await waitUntil("예약 동기화", () => db.prepare("SELECT count(*) AS n FROM schedules WHERE next_run_at IS NOT NULL").get()!.n === 2, { why: why(child) });
  const summary: string[] = [];

  // 슬롯 1~3: 단계마다 한 번씩 오류를 주입한다. 같은 PID의 후속 틱이 정산하고 다음 슬롯이 진행된다.
  for (const [i, stage] of (["after_claim", "after_submit", "before_finalize"] as const).entries()) {
    const slots = dueNow();
    const { a, b } = await slotSettled(slots, why(child));
    assert.ok(fired().some((f) => f.id === `f${i + 1}` && f.pid === pid), `${stage} 오류가 이 데몬 PID에서 한 번 발동했다`);
    const missions = missionsOf(a);
    if (stage === "after_claim") {
      assert.equal(a.status, "failed");
      assert.equal(a.error, "executor_exception: qa_injected_after_claim");
      assert.deepEqual(missions, [], "접수 전 오류는 미션을 만들지 않는다");
    } else {
      assert.equal(a.status, "succeeded", `${stage}: 접수된 미션이 있으면 실패가 아니라 연결해 정산한다`);
      assert.equal(missions.length, 1, "접수된 미션은 정확히 1건");
      assert.equal(a.mission_id, missions[0], "실행 기록이 접수된 미션과 연결됐다");
    }
    assert.equal(b.status, "succeeded", `${stage}: 같은 슬롯의 다른 예약(b-sc)도 진행했다`);
    assert.ok(child.alive() && (await healthStatus(child.port)) === 200, "같은 데몬 프로세스가 계속 돈다");
    summary.push(`${stage}:${a.status}`);
  }
  // 접수된 미션 2건은 같은 데몬 프로세스가 실행해 끝낸다.
  const missionIdsOf = () => runs("a-wf").flatMap((r) => missionsOf(r));
  await waitUntil("접수된 미션 성공", () => missionIdsOf().length === 2 && missionIdsOf().every((m) => db.prepare("SELECT status FROM missions WHERE id=?").get(m)?.status === "succeeded"), { timeoutMs: 60_000, why: why(child) });
  await expectNoDuplicates(3, 0);
  sb.note("QA08 슬롯 1~3", summary.join(" · "));

  // 재기동 경로: 접수 직후 데몬 프로세스가 죽는다(SIGKILL). 새 프로세스의 기동 복구가 접수된 미션을 연결하고 슬롯이 겹치지 않는다.
  allFaults = [...faults, { id: "f4", schedule: "a-wf", stage: "after_submit", action: "crash" }];
  setControl();
  const slots4 = dueNow();
  const died = await within(child.exited, 30_000);
  assert.ok(died, `데몬이 접수 직후 죽어야 한다\n${sb.redact(child.output())}`);
  assert.equal(died.signal, "SIGKILL");
  const crashed = runs("a-wf").find((r) => r.slot_at === slots4.a)!;
  assert.equal(crashed.status, "running", "죽은 소유자의 실행 기록이 running으로 남았다");
  assert.equal(missionsOf(crashed).length, 1, "접수된 미션은 이미 1건");
  const second = await sb.startDaemon("daemon-child-2", { script: CHILD, env });
  assert.notEqual(second.pid, pid, "재기동은 새 프로세스다");
  await waitUntil("기동 복구가 접수된 미션을 연결", () => runs("a-wf").find((r) => r.slot_at === slots4.a)?.status === "succeeded", { timeoutMs: 40_000, why: why(second) });
  const linked = runs("a-wf").find((r) => r.slot_at === slots4.a)!;
  assert.equal(linked.mission_id, missionsOf(linked)[0]);
  assert.equal(missionsOf(linked).length, 1, "재기동이 같은 슬롯의 미션을 다시 접수하지 않았다");
  assert.match(second.output(), /recover schedule a-wf \(\S+\) linked_mission/, sb.redact(second.output()));
  await waitUntil("b-sc 슬롯 4 진행", () => runs("b-sc").some((r) => r.slot_at === slots4.b && r.status === "succeeded"), { timeoutMs: 40_000, why: why(second) });
  await waitUntil("복구된 미션 성공", () => db.prepare("SELECT status FROM missions WHERE id=?").get(linked.mission_id!)?.status === "succeeded", { timeoutMs: 60_000, why: why(second) });
  assert.ok(fired().some((f) => f.id === "f4" && f.pid === pid));
  assert.equal(fired().filter((f) => f.id === "f1" || f.id === "f2" || f.id === "f3").length, 3, "이미 발동한 오류는 재기동 뒤 다시 발동하지 않는다");
  await expectNoDuplicates(4, 0);
  sb.note("QA08 재기동", `접수 직후 SIGKILL → 새 PID ${second.pid}가 미션 ${linked.mission_id} 연결, 슬롯 4 중복 없음`);

  // 그룹 상태를 모르는 동안 정산 유보: script 실행기가 그룹을 기록한 뒤 예외로 끝나면, 그룹을 확인할 때까지 그 예약의 다음 슬롯은 실행하지 않고
  // 다른 예약(a-wf)은 계속 진행한다. 확인되면 정산 뒤 진행한다.
  extra.groupKnown = false;
  extra.scriptGroupFault = { id: "g1", schedule: "b-sc" };
  setControl();
  const slots5 = dueNow();
  await waitUntil("b-sc 슬롯 5가 그룹 불명으로 유보", () => runs("b-sc").some((r) => r.slot_at === slots5.b && r.status === "running") && runs("a-wf").some((r) => r.slot_at === slots5.a && r.status === "succeeded"), { timeoutMs: 40_000, why: why(second) });
  const held = runs("b-sc").find((r) => r.slot_at === slots5.b)!;
  assert.equal(db.prepare("SELECT child_pgid FROM schedule_runs WHERE id=?").get(held.id)?.child_pgid !== null, true, "실행 기록에 그룹이 남았다");
  const callsHeld = scriptCalls();
  const slots6 = dueNow(); // 다음 슬롯 도래
  await waitUntil("a-wf 슬롯 6 진행", () => runs("a-wf").some((r) => r.slot_at === slots6.a && r.status === "succeeded"), { timeoutMs: 40_000, why: why(second) });
  assert.equal(runs("b-sc").some((r) => r.slot_at === slots6.b), false, "그룹을 모르는 동안 b-sc의 다음 슬롯을 실행하지 않는다");
  assert.equal(scriptCalls(), callsHeld, "script는 다시 실행되지 않았다");
  assert.equal(runs("b-sc").find((r) => r.id === held.id)!.status, "running", "정산은 유보됐다");
  extra.groupKnown = true;
  setControl();
  await waitUntil("그룹 확인 뒤 정산과 다음 슬롯", () => runs("b-sc").find((r) => r.id === held.id)?.status === "failed" && runs("b-sc").some((r) => r.slot_at === slots6.b && r.status === "succeeded"), { timeoutMs: 40_000, why: why(second) });
  assert.equal(runs("b-sc").find((r) => r.id === held.id)!.error, "executor_exception: qa_executor_crashed");
  await expectNoDuplicates(6, 1);
  assert.ok(second.alive() && (await healthStatus(second.port)) === 200);
  sb.note("QA08 그룹 불명 유보", `${held.id}: 확인 전 다음 슬롯 0회, 확인 뒤 정산·진행`);

  /** 슬롯별 실행 기록·script 호출·알림·경보가 겹치지 않고, 몇 틱 더 지나도 늘지 않는다. slots: a-wf의 기록 수, bFailed: 정산된 b-sc 실패 수 */
  async function expectNoDuplicates(slots: number, bFailed: number): Promise<void> {
    const snapshot = () => JSON.stringify({
      a: runs("a-wf").map((r) => [r.slot_at, r.status, r.mission_id]),
      b: runs("b-sc").map((r) => [r.slot_at, r.status]),
      scripts: scriptCalls(),
      notices: (db.prepare("SELECT count(*) AS n FROM events WHERE type='ops.notify'").get() as { n: number }).n,
      missions: (db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n,
    });
    let last = snapshot();
    let since = Date.now();
    await waitUntil("기록이 안정됨(후속 틱에도 변하지 않음)", () => {
      const now = snapshot();
      if (now !== last) {
        last = now;
        since = Date.now();
      }
      return Date.now() - since >= 600;
    }, { timeoutMs: 20_000, intervalMs: 50 });
    for (const id of ["a-wf", "b-sc"]) {
      const rows = runs(id);
      assert.equal(new Set(rows.map((r) => r.slot_at)).size, rows.length, `${id}: 슬롯별 실행 기록이 중복되지 않는다`);
    }
    assert.equal(runs("a-wf").length, slots, "a-wf 슬롯 수");
    assert.equal(runs("b-sc").length, slots, "b-sc 슬롯 수");
    assert.equal(runs("b-sc").filter((r) => r.status === "failed").length, bFailed);
    assert.equal(scriptCalls(), runs("b-sc").length, "script는 슬롯마다 한 번만 호출됐다");
    const reports = notices("b-sc", "ops.schedule").length;
    assert.equal(reports, runs("b-sc").filter((r) => r.status === "succeeded").length, "script 알림은 성공한 슬롯마다 한 번씩만 나갔다");
    const missions = missionIdsOf();
    assert.equal(new Set(missions).size, missions.length, "미션은 슬롯마다 한 번만 접수됐다");
    assert.equal((db.prepare("SELECT count(*) AS n FROM ops_alerts WHERE fingerprint='schedule_failed:a-wf'").get() as { n: number }).n, 1, "a-wf 슬롯 실패는 같은 경보 하나로 합쳐져 남는다");
    const opened = (db.prepare("SELECT data_json FROM events WHERE type='ops.notify'").all() as { data_json: string }[])
      .map((r) => JSON.parse(r.data_json) as { kind?: string; state?: string }).filter((n) => n.kind === "schedule_failed" && n.state === "open");
    assert.ok(opened.length >= 1 + bFailed, `실패 알림이 빠지지 않았다(a-wf 1회 + b-sc 정산 실패 ${bFailed}회 이상, 실제 ${opened.length})`);
    assert.ok(opened.length <= 2, "실패 알림은 실패마다 한 번(a-wf 1회, b-sc 정산 실패 1회)");
  }
}
