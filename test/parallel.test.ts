import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { claimNext, requestCancel } from "../src/daemon/queue.js";
import { getMission } from "../src/daemon/service.js";
import { Engine } from "../src/engine/engine.js";
import { decideInteraction } from "../src/interactions/decide.js";
import { registerWorkflow } from "../src/workflow/registry.js";
import { makeRunner, waitFor } from "./helpers.js";

const ASK = JSON.stringify({ request_input: { title: "색", text: "어떤 색?", options: [{ id: "blue", label: "파랑" }] } });

function setup(t: TestContext, tag: string, steps: string, env: NodeJS.ProcessEnv = {}) {
  const fixture = makeRunner(`parallel-${tag}`, { EVOROUTE_LADDER: "fake", EVOROUTE_MAX_PARALLEL: "2", ...env });
  t.after(fixture.cleanup);
  const { runner, home } = fixture;
  const source = path.join(home, "source");
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, "shared"), "original\n");
  git(source, "init", "-q");
  git(source, "add", ".");
  git(source, "commit", "-qm", "initial");
  const yaml = `id: wf\nversion: 1\ninputs:\n  repo: {type: path, required: true}\nsteps:\n${steps.replaceAll("$HOME", home)}`;
  const registered = registerWorkflow(runner.db, { yaml, files: {} });
  assert.ok(registered.ok, registered.ok ? "" : registered.errors.join("\n"));
  const engine = new Engine(runner);
  const started = engine.startMission("wf", { repo: source });
  assert.ok(started.ok, started.ok ? "" : started.errors.join("\n"));
  const id = started.missionId;
  const rows = (sql: string) => runner.db.prepare(sql).all(id) as Record<string, string | number | null>[];
  return {
    runner, home, engine, id, project: path.join(runner.cfg.workDir, id, "project"),
    steps: () => Object.fromEntries(rows("SELECT step_id, status FROM step_runs WHERE mission_id=?").map((r) => [r.step_id, r.status])),
    attempts: () => rows("SELECT * FROM attempts WHERE mission_id=? ORDER BY id"),
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", ...args], { cwd, encoding: "utf8" }).trim();
}

/** 서로의 파일을 기다리므로 두 단계가 함께 돌 때만 끝난다. */
const meet = (id: string, other: string, run: string) => `  - id: ${id}
    workspace: clone
    timeout_minutes: 0.5
    retry: {max_attempts: 1}
    prompt: |
      WRITE_FILE $HOME/met-${id} here
      GATE $HOME/met-${other}
      SAY ${id} done
    verify:
      - {type: command, run: '${run}'}
`;

test("이어지지 않은 단계는 각자 복제본에서 함께 돌고 다음 단계는 합친 결과를 본다", async (t) => {
  const m = setup(t, "merge", `${meet("a", "b", "echo a > a.txt")}${meet("b", "a", "test ! -e a.txt && echo b > b.txt")}  - id: check
    workspace: clone
    depends_on: [a, b]
    prompt: SAY [{{steps.a.output}}] [{{steps.b.output}}]
    verify:
      - {type: command, run: 'grep -qx a a.txt && grep -qx b b.txt && grep -qx original shared'}
`);
  assert.equal((await m.engine.runMission(m.id)).status, "succeeded");
  const [a, b, check] = m.attempts();
  assert.notEqual(a!.workspace, b!.workspace);
  assert.equal(check!.workspace, m.project);
  assert.equal(git(m.project, "ls-tree", "--name-only", `evo/${m.id}`), "a.txt\nb.txt\nshared");
  assert.equal(git(m.project, "status", "--porcelain"), "");
  assert.equal(getMission(m.runner.db, m.id)?.mission.workspace, m.project);
  const ready = m.runner.db.prepare("SELECT data_json FROM events WHERE mission_id=? AND type='mission.clone_ready'").all(m.id) as { data_json: string }[];
  assert.deepEqual(ready.map((e) => JSON.parse(e.data_json)), [{ workspace: m.project }]);
});

test("같은 곳을 다르게 고치면 늦게 끝난 단계가 파일 이름과 함께 실패하고 먼저 합친 결과는 남는다", async (t) => {
  const m = setup(t, "conflict", `${meet("a", "b", "echo a > shared")}${meet("b", "a", "echo b > shared")}`);
  assert.equal((await m.engine.runMission(m.id)).status, "failed");
  assert.deepEqual(Object.values(m.steps()).sort(), ["failed", "succeeded"]);
  const winner = m.steps().a === "succeeded" ? "a" : "b";
  assert.equal(git(m.project, "show", `evo/${m.id}:shared`), winner);
  const failed = m.runner.db.prepare("SELECT output_summary FROM step_runs WHERE mission_id=? AND status='failed'").get(m.id) as { output_summary: string };
  assert.match(failed.output_summary, /합치지 못했습니다: shared/);
});

test("워크플로우가 설정보다 작은 동시 실행 수를 적으면 하나씩 돈다", async (t) => {
  const m = setup(t, "one", `  - id: a
    prompt: SAY a
  - id: b
    prompt: SAY b
limits: {max_parallel: 1}
`);
  assert.equal((await m.engine.runMission(m.id)).status, "succeeded");
  const [a, b] = m.attempts();
  assert.ok(Number(b!.started_at) >= Number(a!.finished_at));
});

test("질문은 함께 돌던 단계가 끝난 뒤에 묻고 답하면 남은 단계를 잇는다", async (t) => {
  const m = setup(t, "ask", `  - id: ask
    prompt: |
      ASK_INPUT ${ASK}
      SAY answered
  - id: work
    prompt: |
      SLEEP 1.5
      SAY worked
  - id: end
    depends_on: [ask, work]
    prompt: SAY [{{steps.ask.output}}] [{{steps.work.output}}]
`);
  assert.equal((await m.engine.runMission(m.id)).status, "waiting_input");
  assert.equal(m.steps().work, "succeeded");
  const { db } = m.runner;
  const question = db.prepare("SELECT id FROM interactions WHERE target_kind='mission_input' AND target_id=?").get(m.id) as { id: string };
  assert.ok(decideInteraction(m.runner, { id: question.id, action: "blue", decidedBy: "api", source: "api" }).ok);
  assert.equal(claimNext(db), m.id);
  assert.equal((await new Engine(m.runner).runMission(m.id)).status, "succeeded");
  assert.equal(m.attempts().length, 4);
});

const HANG = `  - id: a
    prompt: |
      SLEEP 60
      SAY a
  - id: b
    prompt: |
      SLEEP 60
      SAY b
`;

test("취소하면 함께 돌던 단계를 모두 멈춘다", async (t) => {
  const m = setup(t, "cancel", HANG);
  const running = m.engine.runMission(m.id);
  await waitFor(() => m.attempts().filter((a) => a.status === "running").length === 2);
  assert.ok(requestCancel(m.runner.db, m.id, "cli").ok);
  assert.equal((await running).status, "canceled");
  assert.deepEqual(m.attempts().map((a) => [a.status, a.fail_class]), [["failed", "canceled"], ["failed", "canceled"]]);
  assert.deepEqual(m.steps(), { a: "failed", b: "failed" });
});

test("미션 시간 상한이면 함께 돌던 단계를 모두 멈춘다", async (t) => {
  const m = setup(t, "wall", HANG, { EVOROUTE_MAX_WALL_MINUTES: "0.05" });
  const summary = await m.engine.runMission(m.id);
  assert.equal(summary.status, "aborted_limit");
  assert.ok(m.attempts().every((a) => a.status === "failed" && a.collected_at !== null));
  assert.deepEqual(m.steps(), { a: "failed", b: "failed" });
});

test("엔진이 죽었다 다시 이어도 돌던 두 단계를 모두 수거한다", async (t) => {
  const m = setup(t, "resume", `${meet("a", "b", "echo a > a.txt")}${meet("b", "a", "echo b > b.txt")}`);
  m.engine.advance(m.id);
  while (m.engine.launchNext(m.id));
  assert.equal(m.attempts().length, 2);
  const token = (m.runner.db.prepare("SELECT runner_token FROM missions WHERE id=?").get(m.id) as { runner_token: string }).runner_token;
  m.engine.releaseLease(m.id, token);
  assert.equal((await new Engine(m.runner).runMission(m.id)).status, "succeeded");
  assert.equal(m.attempts().length, 2);
  assert.equal(git(m.project, "ls-tree", "--name-only", `evo/${m.id}`), "a.txt\nb.txt\nshared");
});
