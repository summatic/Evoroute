import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Engine } from "../src/engine/engine.js";
import { readRouteDecisions } from "../src/engine/route-decisions.js";
import { readExit, runFile } from "../src/runner/files.js";
import type { Runner } from "../src/runner/runner.js";
import { registerWorkflow } from "../src/workflow/registry.js";
import { makeRunner, waitFor } from "./helpers.js";

type Row = Record<string, unknown>;

function register(runner: Runner, yaml: string): void {
  const r = registerWorkflow(runner.db, { yaml, files: {} });
  assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
}

async function run(engine: Engine, wf: string, inputs: Record<string, string> = {}, agents?: string[]) {
  const s = engine.startMission(wf, inputs, agents ? { agents } : {});
  assert.ok(s.ok, s.ok ? "" : s.errors.join("\n"));
  return { id: s.missionId, bundleId: s.bundleId, summary: await engine.runMission(s.missionId) };
}

function stepStatus(runner: Runner, mid: string): Record<string, string> {
  const rows = runner.db.prepare("SELECT step_id, status FROM step_runs WHERE mission_id=?").all(mid) as { step_id: string; status: string }[];
  return Object.fromEntries(rows.map((r) => [r.step_id, r.status]));
}
function attemptsOf(runner: Runner, mid: string, step?: string): Row[] {
  return (step
    ? runner.db.prepare("SELECT * FROM attempts WHERE mission_id=? AND step_id=? ORDER BY seq").all(mid, step)
    : runner.db.prepare("SELECT * FROM attempts WHERE mission_id=? ORDER BY id").all(mid)) as Row[];
}
function events(runner: Runner, mid: string, step?: string): { type: string; attempt_id: string | null; data: Row | null }[] {
  const rows = (step
    ? runner.db.prepare("SELECT type, attempt_id, data_json FROM events WHERE mission_id=? AND step_id=? ORDER BY seq").all(mid, step)
    : runner.db.prepare("SELECT type, attempt_id, data_json FROM events WHERE mission_id=? ORDER BY seq").all(mid)) as { type: string; attempt_id: string | null; data_json: string | null }[];
  return rows.map((r) => ({ type: r.type, attempt_id: r.attempt_id, data: r.data_json ? (JSON.parse(r.data_json) as Row) : null }));
}
/** 실행권을 쥔 엔진 프로세스가 죽은 상황: 실행권의 pid를 이미 끝난 프로세스의 pid로 바꾼다. */
function simulateDeath(runner: Runner, mid: string): void {
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  runner.db.prepare("UPDATE missions SET runner_pid=? WHERE id=?").run(dead, mid);
}

function prompt(a: Row): string {
  return fs.readFileSync(runFile(String(a.run_dir), "prompt"), "utf8");
}

const THREE = `
id: three
version: 1
inputs:
  topic: { type: string, required: true }
  fix: { type: string, default: "true" }
defaults:
  timeout_minutes: 1
steps:
  - id: analyze
    prompt: |
      SAY {"summary": "{{inputs.topic}} 요약", "needs_fix": {{inputs.fix}}}
    verify:
      - output_nonempty
      - { type: expr, check: "output.needs_fix != null" }
  - id: fix
    depends_on: [analyze]
    when: "steps.analyze.output.needs_fix == true"
    prompt: |
      SAY 고침({{steps.analyze.output.summary}})
  - id: report
    depends_on: [analyze, fix]
    optional_inputs: [fix]
    prompt: |
      SAY 보고 [{{steps.fix.output}}] 생략={{steps.fix.skipped}}
    verify: [output_nonempty]
`;

describe("워크플로우 엔진 (tmux + 가짜 에이전트)", () => {
  let ctx: ReturnType<typeof makeRunner>;
  let engine: Engine;
  before(() => {
    ctx = makeRunner("engine", { EVOROUTE_QUOTA_COOLDOWN_MINUTES: "0.001" });
    engine = new Engine(ctx.runner, { ladder: ["fake", "fake-arg"] });
    register(ctx.runner, THREE);
  });
  after(() => ctx.cleanup());

  it("c1: 3단계 DAG가 의존 순서대로 돌고 앞 단계 출력이 치환된다", async () => {
    const { runner } = ctx;
    const { id, summary } = await run(engine, "three", { topic: "WAL" });
    assert.equal(summary.status, "succeeded");
    assert.deepEqual(stepStatus(runner, id), { analyze: "succeeded", fix: "succeeded", report: "succeeded" });
    const order = events(runner, id).filter((e) => e.type === "step.running").map((e) => attemptsOf(runner, id).find((a) => a.id === e.attempt_id)?.step_id);
    assert.deepEqual(order, ["analyze", "fix", "report"]);
    const report = runner.db.prepare("SELECT output_summary FROM step_runs WHERE mission_id=? AND step_id='report'").get(id) as { output_summary: string };
    assert.equal(report.output_summary, "보고 [고침(WAL 요약)] 생략=false");
    const v = runner.db.prepare("SELECT idx, type, verdict FROM verifications WHERE attempt_id=? ORDER BY idx").all(String(attemptsOf(runner, id, "analyze")[0]!.id));
    assert.deepEqual(v.map((x) => ({ ...x })), [
      { idx: 0, type: "exit_code", verdict: "pass" },
      { idx: 1, type: "output_nonempty", verdict: "pass" },
      { idx: 2, type: "expr", verdict: "pass" },
    ]);
  });

  it("c2: when이 거짓이면 skipped_by_condition, 뒤 단계는 빈 값·skipped=true로 완료되고 미션에 bundle_id가 찍힌다", async () => {
    const { runner } = ctx;
    const { id, bundleId, summary } = await run(engine, "three", { topic: "WAL", fix: "false" });
    assert.equal(summary.status, "succeeded");
    assert.deepEqual(stepStatus(runner, id), { analyze: "succeeded", fix: "skipped_by_condition", report: "succeeded" });
    assert.equal(attemptsOf(runner, id, "fix").length, 0);
    const skipped = events(runner, id, "fix").find((e) => e.type === "step.skipped");
    assert.deepEqual(skipped?.data, { when: "steps.analyze.output.needs_fix == true", values: { "steps.analyze.output.needs_fix": false } });
    const report = runner.db.prepare("SELECT output_summary FROM step_runs WHERE mission_id=? AND step_id='report'").get(id) as { output_summary: string };
    assert.equal(report.output_summary, "보고 [] 생략=true");

    const m = runner.db.prepare("SELECT bundle_id FROM missions WHERE id=?").get(id) as { bundle_id: string };
    assert.match(m.bundle_id, /^b_[0-9a-f]{16}$/);
    assert.equal(m.bundle_id, bundleId);
    const b = runner.db.prepare("SELECT * FROM policy_bundles WHERE id=?").get(bundleId) as Row;
    const manifest = JSON.parse(String(b.manifest_json)) as { router: { ladder: string[] }; workflow: { id: string }; prompts: Record<string, unknown> };
    assert.deepEqual(manifest.router.ladder, ["fake", "fake-arg"]);
    assert.equal(manifest.workflow.id, "three");
    assert.deepEqual(Object.keys(manifest.prompts), ["analyze", "fix", "report"]);
    // 같은 정의·사다리면 묶음을 다시 만들지 않는다. 사다리가 다르면 다른 묶음.
    const again = engine.startMission("three", { topic: "x" });
    const other = engine.startMission("three", { topic: "x" }, { agents: ["fake-arg"] });
    assert.ok(again.ok && other.ok);
    assert.equal(again.bundleId, bundleId);
    assert.notEqual(other.bundleId, bundleId);
    for (const mid of [again.missionId, other.missionId]) {
      runner.db.prepare("UPDATE missions SET status='canceled' WHERE id=?").run(mid); // 이 테스트에서는 돌리지 않는다
    }
  });

  it("c1: 같은 에이전트 재시도 → 다른 에이전트 승격 → 같은 시그니처 반복으로 failed, 뒤 단계는 upstream_failed (c2)", async () => {
    const { runner } = ctx;
    register(runner, `
id: broken
version: 1
steps:
  - id: build
    prompt: |
      SAY {"ok": false}
    retry: { max_attempts: 5, same_agent_retries: 1 }
    verify:
      - { type: expr, check: "output.ok == true" }
  - id: ship
    depends_on: [build]
    prompt: SAY 배포
  - id: side
    prompt: SAY 독립 단계
`);
    const { id, summary } = await run(engine, "broken");
    assert.equal(summary.status, "failed");
    assert.deepEqual(stepStatus(runner, id), { build: "failed", ship: "upstream_failed", side: "succeeded" });
    const m = runner.db.prepare("SELECT end_reason FROM missions WHERE id=?").get(id) as { end_reason: string };
    assert.equal(m.end_reason, "step_failed:build");

    const at = attemptsOf(runner, id, "build");
    assert.deepEqual(at.map((a) => [a.seq, a.agent, a.reason, a.status, a.fail_class]), [
      [1, "fake", "first", "failed", "verify"],
      [2, "fake", "retry_same", "failed", "verify"],
      [3, "fake-arg", "escalate", "failed", "verify"],
    ]);
    assert.equal(new Set(at.map((a) => a.fail_signature)).size, 1, "세 번 모두 같은 실패 시그니처");
    assert.match(String(at[0]!.fail_signature), /^verify:[0-9a-f]{16}$/);
    assert.equal(attemptsOf(runner, id, "ship").length, 0);

    // 이벤트 순서: 상태 전이와 결정
    const flow = events(runner, id, "build")
      .filter((e) => /^step\./.test(e.type))
      .map((e) => e.type);
    assert.deepEqual(flow, [
      "step.pending", "step.ready",
      "step.running", "step.verifying", "step.retry_pending", "step.retry", "step.ready",
      "step.running", "step.verifying", "step.retry_pending", "step.escalated", "step.ready",
      "step.running", "step.verifying", "step.retry_pending", "step.failed",
    ]);
    const decisions = events(runner, id, "build").filter((e) => ["step.retry", "step.escalated", "step.failed"].includes(e.type));
    assert.deepEqual(decisions.map((e) => [e.type, e.data?.reason, e.data?.fromAgent, e.data?.nextAgent ?? null, e.data?.signature]), [
      ["step.retry", "retry_same", "fake", "fake", at[0]!.fail_signature],
      ["step.escalated", "escalate", "fake", "fake-arg", at[1]!.fail_signature],
      ["step.failed", "same_signature_cross_agent", "fake-arg", null, at[2]!.fail_signature],
    ]);
    assert.ok(events(runner, id, "ship").some((e) => e.type === "step.upstream_failed" && e.data?.because === "build"));

    // 재시도 프롬프트에는 직전 실패, 승격 프롬프트에는 인계 메모
    assert.equal(at[0]!.handoff_md, null);
    assert.match(prompt(at[1]!), /직전 실패: \[verify\] expr: output\.ok == true ← output\.ok=false/);
    const memo = prompt(at[2]!);
    for (const part of ["## 인계 메모", "### 지금까지 한 것", "### 실패 이유", "### 하지 말 것", "(2회 반복)", "### 직전 term.log 끝 40줄"]) {
      assert.ok(memo.includes(part), `인계 메모에 ${part}`);
    }
    assert.equal(memo.split("### 직전 term.log 끝 40줄\n```\n")[1]!.split("\n```")[0]!.split("\n").length <= 40, true);
    assert.equal(String(at[2]!.handoff_md).startsWith("---\n## 인계 메모"), true);
  });

  it("승격한 에이전트가 성공하면 단계가 succeeded로 끝난다", async () => {
    const { runner } = ctx;
    register(runner, `
id: escalate-ok
version: 1
steps:
  - id: a
    prompt: "ARG_ONLY 일"
    retry: { same_agent_retries: 0 }
`);
    const { id, summary } = await run(engine, "escalate-ok");
    assert.equal(summary.status, "succeeded");
    assert.deepEqual(attemptsOf(runner, id).map((a) => [a.agent, a.reason, a.status, a.fail_class]), [
      ["fake", "first", "failed", "exit_nonzero"],
      ["fake-arg", "escalate", "succeeded", null],
    ]);
    const [first, escalation] = readRouteDecisions(runner.db, id);
    assert.equal(first?.decided_by, "policy");
    assert.deepEqual([escalation?.reason, escalation?.chosen_agent], ["escalate", "fake-arg"]);
    assert.ok(escalation?.candidates.find((c) => c.agent === "fake")?.excluded.includes("failed_candidate"));
  });

  it("route.agent 고정은 prefer·tier와 일시적 재라우팅보다 앞서고 model·effort를 실행에 전달한다", async () => {
    const { runner } = ctx;
    register(runner, `
id: pinned
version: 1
steps:
  - id: a
    prompt: "LIMIT"
    route: { agent: fake-arg, model: probe-model, effort: high, prefer: [fake], tier: low }
    retry: { max_transient_reroutes: 1 }
`);
    const { id, summary } = await run(engine, "pinned");
    assert.equal(summary.status, "failed");
    assert.deepEqual(attemptsOf(runner, id).map((a) => [a.agent, a.model, a.reason]), [
      ["fake-arg", "probe-model", "first"],
      ["fake-arg", "probe-model", "transient_reroute"],
    ]);
    for (const a of attemptsOf(runner, id)) {
      assert.equal(a.effort, "high");
      const { argv } = JSON.parse(fs.readFileSync(runFile(String(a.run_dir), "spec"), "utf8")) as { argv: string[] };
      assert.equal(argv[argv.indexOf("--effort") + 1], "high");
    }
    const decisions = readRouteDecisions(runner.db, id);
    const selected = decisions.filter((d) => d.chosen_agent);
    assert.deepEqual(selected.map((d) => [d.id, d.chosen_agent, d.chosen_model, d.decided_by]),
      attemptsOf(runner, id).map((a) => [a.route_decision_id, "fake-arg", "probe-model", "policy"]));
    assert.ok(selected.every((d) => d.candidates.some((c) => c.agent === "fake" && c.excluded.includes("pinned_agent"))));
    assert.deepEqual([decisions.at(-1)?.chosen_agent, decisions.at(-1)?.reason, decisions.at(-1)?.decided_by],
      [null, "transient_reroute_limit", "rule"]);
  });

  it("tier는 첫 선택을 바꾸고 실패 후 승격은 기존 사다리를 따라서만 이동한다", async (t) => {
    const { runner, cleanup } = makeRunner("engine-tier");
    t.after(cleanup);
    const tierEngine = new Engine(runner, { ladder: ["fake", "fake-arg"] });
    register(runner, `
id: high-tier
version: 1
steps:
  - { id: a, prompt: "EXIT 1", route: { tier: high }, retry: { same_agent_retries: 0 } }
`);
    const { id, summary } = await run(tierEngine, "high-tier");
    assert.equal(summary.status, "failed");
    assert.deepEqual(attemptsOf(runner, id).map((a) => a.agent), ["fake-arg"]);
    assert.equal(readRouteDecisions(runner.db, id).at(-1)?.reason, "ladder_exhausted");
  });

  it("일시적 실패(한도): 사다리에 에이전트가 하나면 같은 에이전트로 다시, 단계당 3회 뒤 failed (R-8)", async () => {
    const { runner } = ctx;
    register(runner, `
id: limited
version: 1
steps:
  - { id: a, prompt: "LIMIT", retry: { max_attempts: 1 } }
`);
    const { id, summary } = await run(engine, "limited", {}, ["fake"]);
    assert.equal(summary.status, "failed");
    assert.deepEqual(attemptsOf(runner, id).map((a) => [a.agent, a.reason, a.fail_class]), [
      ["fake", "first", "limited"],
      ["fake", "transient_reroute", "limited"],
      ["fake", "transient_reroute", "limited"],
      ["fake", "transient_reroute", "limited"],
    ]);
    const ev = events(runner, id, "a").filter((e) => e.type === "step.retry" || e.type === "step.failed");
    assert.deepEqual(ev.map((e) => [e.type, e.data?.reason, e.data?.transientCount ?? null]), [
      ["step.retry", "transient_reroute", 1],
      ["step.retry", "transient_reroute", 2],
      ["step.retry", "transient_reroute", 3],
      ["step.failed", "transient_reroute_limit", null],
    ]);
  });

  it("검증: command는 실패하면 1회 다시 돌리고, file_exists·output_schema·미지원 종류(skipped)도 기록한다", async () => {
    const { runner } = ctx;
    register(runner, `
id: checks
version: 1
steps:
  - id: a
    prompt: 'SAY {"ok": true}'
    verify:
      - { type: command, run: "test -f marker || { touch marker; exit 1; }" }
      - { type: file_exists, path: marker }
      - { type: llm_judge, criteria: ["무언가"] }
      - { type: output_schema, schema: { type: object, required: [ok], properties: { ok: { type: boolean } }, additionalProperties: false } }
`);
    const { id, summary } = await run(engine, "checks");
    assert.equal(summary.status, "succeeded");
    const a = attemptsOf(runner, id)[0]!;
    const v = runner.db.prepare("SELECT type, verdict, reruns FROM verifications WHERE attempt_id=? ORDER BY idx").all(String(a.id));
    assert.deepEqual(v.map((x) => ({ ...x })), [
      { type: "exit_code", verdict: "pass", reruns: 0 },
      { type: "command", verdict: "pass", reruns: 1 },
      { type: "file_exists", verdict: "pass", reruns: 0 },
      { type: "llm_judge", verdict: "skipped", reruns: 0 },
      { type: "output_schema", verdict: "pass", reruns: 0 },
    ]);
  });

  it("재시작: 엔진이 멈춘 사이 끝난 attempt는 다시 돌리지 않고 수거·검증부터 이어 간다", async () => {
    const { runner } = ctx;
    register(runner, `
id: resume
version: 1
steps:
  - { id: a, prompt: "SLEEP 1\\nSAY 첫째", verify: [output_nonempty] }
  - { id: b, depends_on: [a], prompt: "SAY 둘째 {{steps.a.output}}" }
`);
    const first = new Engine(runner, { ladder: ["fake"] });
    const s = first.startMission("resume", {});
    assert.ok(s.ok);
    first.advance(s.missionId);
    const started = first.launchNext(s.missionId);
    assert.ok(started);
    // 엔진 프로세스가 여기서 죽었다고 본다(실행권의 pid를 죽은 pid로). 그 사이 attempt는 끝나고, 운영자가 recover만 돌렸다.
    simulateDeath(runner, s.missionId);
    await waitFor(() => readExit(started.runDir) !== null);
    assert.deepEqual(runner.recover(), [{ attemptId: started.attemptId, action: "collected" }]);
    assert.equal(stepStatus(runner, s.missionId).a, "verifying");

    const second = new Engine(runner, { ladder: ["fake"] });
    const summary = await second.runMission(s.missionId);
    assert.equal(summary.status, "succeeded");
    assert.equal(attemptsOf(runner, s.missionId, "a").length, 1, "a는 다시 돌지 않았다");
    assert.equal(events(runner, s.missionId).filter((e) => e.type === "attempt.launching" && e.attempt_id === started.attemptId).length, 1);
    const b = runner.db.prepare("SELECT output_summary FROM step_runs WHERE mission_id=? AND step_id='b'").get(s.missionId) as { output_summary: string };
    assert.equal(b.output_summary, "둘째 첫째");
    // 끝난 미션에 다시 불러도 아무것도 하지 않는다
    assert.equal((await second.runMission(s.missionId)).status, "succeeded");
    assert.equal(attemptsOf(runner, s.missionId).length, 2);
  });

  it("재시작: 실행 중이던 attempt는 창을 다시 만들지 않고 끝날 때까지 기다린다", async () => {
    const { runner } = ctx;
    const first = new Engine(runner, { ladder: ["fake"] });
    const s = first.startMission("resume", {});
    assert.ok(s.ok);
    first.advance(s.missionId);
    const started = first.launchNext(s.missionId);
    assert.ok(started);
    simulateDeath(runner, s.missionId);
    const summary = await new Engine(runner, { ladder: ["fake"] }).runMission(s.missionId);
    assert.equal(summary.status, "succeeded");
    assert.equal(attemptsOf(runner, s.missionId, "a").length, 1);
    assert.equal(events(runner, s.missionId).filter((e) => e.type === "attempt.launching" && e.attempt_id === started.attemptId).length, 1);
  });

  it("깊이 순, 같은 깊이면 정의 순으로 하나씩 실행한다", async () => {
    const { runner } = ctx;
    register(runner, `
id: order
version: 1
steps:
  - { id: z, depends_on: [a], prompt: SAY z }
  - { id: a, prompt: SAY a }
  - { id: b, prompt: SAY b }
  - { id: c, depends_on: [b], prompt: SAY c }
`);
    const { id } = await run(engine, "order");
    const at = attemptsOf(runner, id);
    assert.deepEqual(at.map((a) => a.step_id), ["a", "b", "z", "c"]);
    // 동시 실행 1: 앞 attempt가 끝난 뒤에 다음이 시작한다
    for (let i = 1; i < at.length; i++) assert.ok(Number(at[i]!.started_at) >= Number(at[i - 1]!.finished_at));
  });

  it("필수 입력 누락·모르는 에이전트는 미션을 만들지 않는다", () => {
    const { runner } = ctx;
    const before = (runner.db.prepare("SELECT count(*) n FROM missions").get() as { n: number }).n;
    assert.deepEqual(engine.startMission("three", {}), { ok: false, errors: ["inputs.topic: 필수 입력이 없습니다 (topic=<값>)"] });
    const bad = engine.startMission("three", { topic: "x" }, { agents: ["nope"] });
    assert.equal(bad.ok, false);
    assert.equal((runner.db.prepare("SELECT count(*) n FROM missions").get() as { n: number }).n, before);
  });

  it("1: 같은 미션을 두 실행기가 겹쳐 돌리면 하나만 실행권을 얻고 command 검증은 한 번만 돈다", async () => {
    const { runner } = ctx;
    register(runner, `
id: lease
version: 1
steps:
  - id: a
    prompt: "SLEEP 1\\nSAY ok"
    verify: [{ type: command, run: "echo x >> count.txt" }]
`);
    const s = engine.startMission("lease", {});
    assert.ok(s.ok);
    const e1 = new Engine(runner, { ladder: ["fake"] });
    const e2 = new Engine(runner, { ladder: ["fake"] });
    const [r1, r2] = await Promise.allSettled([e1.runMission(s.missionId), e2.runMission(s.missionId)]);
    assert.equal(r1.status, "fulfilled");
    assert.equal(r2.status, "rejected");
    assert.match(String((r2 as PromiseRejectedResult).reason), new RegExp(`다른 실행기\\(pid ${process.pid}\\)가 돌리고 있습니다`));
    const a = attemptsOf(runner, s.missionId)[0]!;
    assert.equal(attemptsOf(runner, s.missionId).length, 1);
    assert.equal(fs.readFileSync(path.join(String(a.workspace), "count.txt"), "utf8"), "x\n", "검증 명령은 한 번");
    const m = runner.db.prepare("SELECT status, runner_pid, runner_token FROM missions WHERE id=?").get(s.missionId) as Row;
    assert.deepEqual({ ...m }, { status: "succeeded", runner_pid: null, runner_token: null }, "끝나면 실행권을 놓는다");
    // ready 고르기는 쓰기 트랜잭션 안: 같은 ready 단계를 두 번 가져가지 않는다
    const s2 = engine.startMission("lease", {});
    assert.ok(s2.ok);
    engine.advance(s2.missionId);
    assert.ok(engine.prepareNext(s2.missionId));
    assert.equal(engine.prepareNext(s2.missionId), null);
    runner.db.prepare("UPDATE missions SET status='canceled' WHERE id=?").run(s2.missionId);
  });

  it("1: 죽은 pid가 잡고 있던 실행권은 회수한다", async () => {
    const { runner } = ctx;
    const s = engine.startMission("lease", {});
    assert.ok(s.ok);
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    runner.db.prepare("UPDATE missions SET runner_pid=?, runner_token='stale' WHERE id=?").run(dead, s.missionId);
    assert.equal((await engine.runMission(s.missionId)).status, "succeeded");
    const ev = events(runner, s.missionId).find((e) => e.type === "mission.lease_reclaimed");
    assert.deepEqual(ev?.data, { deadPid: dead, deadStart: null });
  });

  it("2: recover는 창을 연 적 없는 워크플로우 attempt를 lost로 소모하지 않고 resume이 그대로 실행한다", async () => {
    const { runner } = ctx;
    register(runner, `
id: notstarted
version: 1
steps:
  - { id: a, prompt: SAY 한 번, retry: { max_transient_reroutes: 0 } }
`);
    const first = new Engine(runner, { ladder: ["fake"] });
    const s = first.startMission("notstarted", {});
    assert.ok(s.ok);
    first.advance(s.missionId);
    const p = first.prepareNext(s.missionId); // 행을 만들고 창을 열기 전에 멈춘 상태
    assert.ok(p);
    const rec = runner.recover(); // 앞 테스트가 취소한 미션의 preparing 행도 not_started로 남는다
    assert.deepEqual(rec.filter((r) => r.attemptId === p.attemptId), [{ attemptId: p.attemptId, action: "not_started" }]);
    assert.ok(rec.every((r) => r.action === "not_started"));
    assert.equal(attemptsOf(runner, s.missionId)[0]!.status, "preparing");
    const summary = await new Engine(runner, { ladder: ["fake"] }).runMission(s.missionId);
    assert.equal(summary.status, "succeeded", "재라우팅 여유 0이어도 성공");
    assert.deepEqual(attemptsOf(runner, s.missionId).map((a) => [a.id, a.reason, a.status]), [[p.attemptId, "first", "succeeded"]]);
  });

  it("3: 64 KiB를 넘는 출력도 when·템플릿에는 전체가 쓰이고 DB에는 표시용만 잘린다", async () => {
    const { runner } = ctx;
    const pad = "가".repeat(70_000);
    register(runner, `
id: big
version: 1
steps:
  - id: a
    prompt: 'SAY {"pad": "${pad}", "needs_fix": true}'
  - id: b
    depends_on: [a]
    when: "steps.a.output.needs_fix == true"
    prompt: "SAY 길이={{steps.a.output.needs_fix}}"
`);
    const { id, summary } = await run(engine, "big");
    assert.equal(summary.status, "succeeded");
    assert.deepEqual(stepStatus(runner, id), { a: "succeeded", b: "succeeded" });
    const b = runner.db.prepare("SELECT output_summary FROM step_runs WHERE mission_id=? AND step_id='b'").get(id) as { output_summary: string };
    assert.equal(b.output_summary, "길이=true");
    const a = attemptsOf(runner, id, "a")[0]!;
    const art = runner.db.prepare("SELECT path, length(inline_text) n FROM artifacts WHERE attempt_id=? AND kind='final'").get(String(a.id)) as { path: string; n: number };
    assert.equal(art.n, 64 * 1024);
    assert.ok(fs.readFileSync(art.path, "utf8").endsWith(`"needs_fix": true}`));
  });

  it("A: 실행권의 pid가 다른 프로세스에 재사용됐으면(시작 시각 불일치) 회수한다", async () => {
    const { runner } = ctx;
    const s = engine.startMission("lease", {});
    assert.ok(s.ok);
    const other = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      runner.db.prepare("UPDATE missions SET runner_pid=?, runner_start='utc:Thu Jan  1 00:00:00 1970', runner_token='old' WHERE id=?").run(other.pid!, s.missionId);
      assert.equal((await engine.runMission(s.missionId)).status, "succeeded");
      assert.ok(events(runner, s.missionId).some((e) => e.type === "mission.lease_reclaimed" && e.data?.deadPid === other.pid));
    } finally {
      other.kill("SIGKILL");
    }
  });

  it("A: 검증 중 실행기가 SIGKILL되면 다음 실행기는 남은 명령 그룹을 정리한 뒤 다시 돌린다(start,start,done)", async () => {
    const { runner, home } = ctx;
    register(runner, `
id: orphan
version: 1
steps:
  - id: a
    prompt: SAY ok
    verify: [{ type: command, run: "echo start >> log.txt; sleep 3; echo done >> log.txt" }]
`);
    const s = engine.startMission("orphan", {}, { agents: ["fake"] });
    assert.ok(s.ok);
    const cli = path.resolve(import.meta.dirname, "..", "src", "cli.js");
    const env: NodeJS.ProcessEnv = Object.assign({}, process.env, {
      HOME: runner.cfg.userHome,
      EVOROUTE_HOME: home,
      EVOROUTE_TMUX_SOCKET: runner.cfg.tmuxSocket,
      EVOROUTE_ENABLE_FAKE: "1",
    });
    const child = spawn(process.execPath, [cli, "resume", s.missionId], { env, stdio: "ignore" });
    const log = () => {
      const a = attemptsOf(runner, s.missionId)[0];
      return a ? path.join(String(a.workspace), "log.txt") : "";
    };
    await waitFor(() => log() !== "" && fs.existsSync(log()) && fs.readFileSync(log(), "utf8") === "start\n", 20_000);
    const started = events(runner, s.missionId).find((e) => e.type === "verify.command_started");
    assert.ok(started?.data?.pgid, "명령 그룹이 시작 직후 기록됐다");
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));

    const summary = await new Engine(runner, { ladder: ["fake"] }).runMission(s.missionId);
    assert.equal(summary.status, "succeeded");
    await new Promise((r) => setTimeout(r, 3500)); // 옛 명령이 살아 있었다면 이 사이에 done을 썼을 것이다
    assert.equal(fs.readFileSync(log(), "utf8"), "start\nstart\ndone\n");
    const reaped = events(runner, s.missionId).find((e) => e.type === "verify.command_reaped");
    assert.deepEqual(reaped?.data, { pgid: started.data.pgid, result: "reaped" });
    assert.equal(attemptsOf(runner, s.missionId).length, 1, "에이전트 attempt는 다시 돌지 않았다");
  });

  it("B: 살아 있는 실행권이 있는 미션의 attempt는 recover가 건드리지 않고, 실행권 없는 launch는 창을 열지 않는다", async () => {
    const { runner } = ctx;
    const s = engine.startMission("notstarted", {});
    assert.ok(s.ok);
    const holder = new Engine(runner, { ladder: ["fake"] });
    const token = holder.acquireLease(s.missionId);
    assert.ok(token);
    holder.advance(s.missionId);
    const p = holder.prepareNext(s.missionId);
    assert.ok(p);
    const mine = () => runner.recover().filter((r) => r.attemptId === p.attemptId);
    assert.deepEqual(mine(), [{ attemptId: p.attemptId, action: "leased" }]);
    // 실행권 토큰이 다르면(또는 없으면) preparing → launching으로 가지 않고 창도 열지 않는다
    const a = attemptsOf(runner, s.missionId)[0]!;
    const spec = {
      missionId: s.missionId, stepId: "a", attemptId: p.attemptId, agent: "fake", promptText: "SAY x",
      workspace: String(a.workspace), runDir: String(a.run_dir), profile: "read-only" as const,
    };
    assert.throws(() => runner.launch({ ...spec, leaseToken: "남의 토큰" }), /미션 실행권이 없음/);
    assert.throws(() => runner.launch(spec), /미션 실행권이 없음/);
    assert.equal(events(runner, s.missionId).filter((e) => e.type === "attempt.launching").length, 0);
    assert.equal(attemptsOf(runner, s.missionId)[0]!.tmux_target, null, "창을 열지 않았다");
    // 실행권을 놓은 뒤(실행기가 끝남) recover는 다시 not_started로 본다
    holder.releaseLease(s.missionId, token);
    assert.deepEqual(mine(), [{ attemptId: p.attemptId, action: "not_started" }]);
    assert.equal((await holder.runMission(s.missionId)).status, "succeeded");
  });

  it("C: 작업 폴더는 단계 번호로 만든다('A'·'a'·'.x'가 대소문자 무시 파일시스템에서도 겹치지 않음)", async () => {
    const { runner } = ctx;
    register(runner, `
id: names
version: 1
steps:
  - { id: A, prompt: SAY 1, verify: [{ type: command, run: "echo A > who.txt" }] }
  - { id: a, prompt: SAY 2, verify: [{ type: command, run: "test ! -e who.txt && echo a > who.txt" }] }
  - { id: .x, prompt: SAY 3, verify: [{ type: command, run: "test ! -e who.txt" }] }
`);
    const { id, summary } = await run(engine, "names");
    assert.equal(summary.status, "succeeded");
    const at = attemptsOf(runner, id);
    assert.deepEqual(at.map((a) => path.relative(runner.cfg.workDir, String(a.workspace))), [`${id}/steps/0`, `${id}/steps/1`, `${id}/steps/2`]);
    assert.deepEqual(at.map((a) => path.relative(runner.cfg.runsDir, String(a.run_dir))), at.map((a, i) => `${id}/steps/${i}/${String(a.id)}`));
    const meta = JSON.parse(fs.readFileSync(path.join(runner.cfg.runsDir, id, "steps", "2", "step.json"), "utf8")) as Row;
    assert.equal(meta.stepId, ".x");
  });

  it("A 3라운드: 명령 자식을 만든 뒤 시작 기록 전에 실행기가 SIGKILL돼도 옛 명령은 돌지 않는다(start,done)", async () => {
    const { runner, home } = ctx;
    register(runner, `
id: gate
version: 1
steps:
  - id: a
    prompt: SAY ok
    verify: [{ type: command, run: "echo start >> log.txt; sleep 2; echo done >> log.txt" }]
`);
    const s = engine.startMission("gate", {}, { agents: ["fake"] });
    assert.ok(s.ok);
    const hold = path.join(home, `hold-${s.missionId}`);
    const cli = path.resolve(import.meta.dirname, "..", "src", "cli.js");
    const env: NodeJS.ProcessEnv = Object.assign({}, process.env, {
      HOME: runner.cfg.userHome,
      EVOROUTE_HOME: home,
      EVOROUTE_TMUX_SOCKET: runner.cfg.tmuxSocket,
      EVOROUTE_ENABLE_FAKE: "1",
      EVOROUTE_TEST_HOLD_BEFORE_RECORD: hold,
    });
    const child = spawn(process.execPath, [cli, "resume", s.missionId], { env, stdio: "ignore" });
    await waitFor(() => fs.existsSync(hold), 20_000); // 자식(게이트 앞 셸)은 만들었고 verify.command_started는 아직
    assert.equal(events(runner, s.missionId).filter((e) => e.type === "verify.command_started").length, 0);
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));

    const summary = await new Engine(runner, { ladder: ["fake"] }).runMission(s.missionId);
    assert.equal(summary.status, "succeeded");
    await new Promise((r) => setTimeout(r, 2500)); // 옛 명령이 돌았다면 이 사이에 start/done을 더 썼을 것이다
    const log = path.join(String(attemptsOf(runner, s.missionId)[0]!.workspace), "log.txt");
    assert.equal(fs.readFileSync(log, "utf8"), "start\ndone\n");
    assert.equal(events(runner, s.missionId).filter((e) => e.type === "verify.command_started").length, 1);
    const left = spawnSync("sh", ["-c", "ps -axo pid,ppid,pgid,stat,command | grep evoroute-verify | grep -v grep"], { encoding: "utf8" }).stdout;
    assert.equal(left, "", "게이트 앞에 남은 셸이 없다");
  });

  it("C 3라운드: 이미 시작된 단계의 재시도는 고정된 작업 폴더(첫 attempt의 폴더)를 이어 쓴다", async () => {
    const { runner } = ctx;
    // 세 번째 실행에서야 통과: 첫 attempt의 검증(1회 + 재실행 1회)이 남긴 카운터를 재시도가 이어 써야 성공한다
    register(runner, `
id: pin
version: 1
steps:
  - id: a
    prompt: SAY ok
    retry: { max_attempts: 2, same_agent_retries: 1 }
    verify: [{ type: command, run: "n=$(cat n 2>/dev/null || echo 0); n=$((n+1)); echo $n > n; test $n -ge 3" }]
`);
    const s = engine.startMission("pin", {}, { agents: ["fake"] });
    assert.ok(s.ok);
    const holder = new Engine(runner, { ladder: ["fake"] });
    const token = holder.acquireLease(s.missionId);
    assert.ok(token);
    holder.advance(s.missionId);
    const p = holder.prepareNext(s.missionId);
    assert.ok(p);
    // 번호 경로가 아닌 폴더(예: 앞 버전이 만든 폴더)를 쓰던 단계라고 본다. step_runs 고정값은 비워 첫 attempt로 되짚는지도 본다.
    const legacy = path.join(runner.cfg.workDir, s.missionId, "a");
    fs.mkdirSync(legacy, { recursive: true });
    runner.db.prepare("UPDATE attempts SET workspace=? WHERE id=?").run(legacy, p.attemptId);
    runner.db.prepare("UPDATE step_runs SET workspace=NULL WHERE mission_id=? AND step_id='a'").run(s.missionId);
    holder.releaseLease(s.missionId, token);

    const summary = await holder.runMission(s.missionId);
    assert.equal(summary.status, "succeeded");
    const at = attemptsOf(runner, s.missionId);
    assert.deepEqual(at.map((a) => [a.reason, a.workspace, a.status]), [["first", legacy, "failed"], ["retry_same", legacy, "succeeded"]]);
    assert.equal(fs.readFileSync(path.join(legacy, "n"), "utf8").trim(), "3");
    const sr = runner.db.prepare("SELECT workspace FROM step_runs WHERE mission_id=? AND step_id='a'").get(s.missionId) as { workspace: string };
    assert.equal(sr.workspace, legacy, "재시도 때 고정됐다");
  });

  it("C 3라운드: 새 단계는 첫 attempt 때 번호 경로를 step_runs.workspace에 고정한다", async () => {
    const { runner } = ctx;
    const { id, summary } = await run(engine, "names");
    assert.equal(summary.status, "succeeded");
    const rows = runner.db.prepare("SELECT step_id, workspace FROM step_runs WHERE mission_id=? ORDER BY rowid").all(id) as { step_id: string; workspace: string }[];
    assert.deepEqual(rows.map((r) => [r.step_id, path.relative(runner.cfg.workDir, r.workspace)]), [["A", `${id}/steps/0`], ["a", `${id}/steps/1`], [".x", `${id}/steps/2`]]);
  });
});
