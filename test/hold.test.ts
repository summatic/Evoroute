import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { claimNext, queuePosition, requestCancel, setHold } from "../src/daemon/queue.js";
import { Engine } from "../src/engine/engine.js";
import { decideInteraction } from "../src/interactions/decide.js";
import { registerWorkflow } from "../src/workflow/registry.js";
import { makeRunner, waitFor } from "./helpers.js";

function setup(t: TestContext, tag: string, first: string) {
  const fixture = makeRunner(`hold-${tag}`, { EVOROUTE_LADDER: "fake" });
  t.after(fixture.cleanup);
  const { runner, home } = fixture;
  const yaml = `id: wf
version: 1
steps:
  - id: a
    prompt: |
${first.replaceAll("$HOME", home).split("\n").map((line) => `      ${line}`).join("\n")}
  - id: b
    depends_on: [a]
    prompt: SAY b done
`;
  const registered = registerWorkflow(runner.db, { yaml, files: {} });
  assert.ok(registered.ok, registered.ok ? "" : registered.errors.join("\n"));
  const engine = new Engine(runner);
  const start = () => {
    const started = engine.startMission("wf", {});
    assert.ok(started.ok, started.ok ? "" : started.errors.join("\n"));
    return started.missionId;
  };
  const mission = (id: string) => runner.db.prepare("SELECT status, held_at, paused_at, paused_ms FROM missions WHERE id=?").get(id) as {
    status: string; held_at: number | null; paused_at: number | null; paused_ms: number;
  };
  const steps = (id: string) => Object.fromEntries((runner.db.prepare("SELECT step_id, status FROM step_runs WHERE mission_id=?").all(id) as { step_id: string; status: string }[])
    .map((s) => [s.step_id, s.status]));
  return { runner, home, engine, start, mission, steps };
}

test("일시정지하면 도는 단계만 끝내고 자리를 비우며, 풀면 다음 단계부터 이어 간다", async (t) => {
  const m = setup(t, "drain", "GATE $HOME/go\nSAY a done");
  const id = m.start();
  const running = m.engine.runMission(id);
  await waitFor(() => m.steps(id).a === "running");
  assert.deepEqual(setHold(m.runner.db, id, true, "web"), { ok: true, missionId: id, status: "running", held: true });
  assert.ok(setHold(m.runner.db, id, true, "web").ok);
  fs.writeFileSync(path.join(m.home, "go"), "");
  assert.equal((await running).status, "queued");
  assert.deepEqual(m.steps(id), { a: "succeeded", b: "ready" });
  assert.notEqual(m.mission(id).paused_at, null);
  assert.equal(queuePosition(m.runner.db, id), 0);
  assert.equal(claimNext(m.runner.db), null);

  assert.ok(setHold(m.runner.db, id, false, "web", m.mission(id).paused_at! + 5000).ok);
  assert.deepEqual({ ...m.mission(id) }, { status: "queued", held_at: null, paused_at: null, paused_ms: 5000 });
  assert.equal(claimNext(m.runner.db), id);
  assert.equal((await m.engine.runMission(id)).status, "succeeded");
  const holds = m.runner.db.prepare("SELECT type FROM events WHERE mission_id=? AND type IN ('mission.held','mission.parked','mission.released') ORDER BY seq").all(id);
  assert.deepEqual(holds.map((e) => (e as { type: string }).type), ["mission.held", "mission.parked", "mission.released"]);
  assert.equal(m.runner.db.prepare("SELECT 1 FROM attempts WHERE mission_id=? AND step_id='a' AND seq>1").get(id), undefined);
});

test("도는 단계가 끝나기 전에 풀면 멈추지 않고, 남은 단계가 없으면 그대로 끝난다", async (t) => {
  const m = setup(t, "early", "GATE $HOME/go\nSAY a done");
  const id = m.start();
  const running = m.engine.runMission(id);
  await waitFor(() => m.steps(id).a === "running");
  setHold(m.runner.db, id, true, "web");
  setHold(m.runner.db, id, false, "web");
  fs.writeFileSync(path.join(m.home, "go"), "");
  assert.equal((await running).status, "succeeded");
  const late = setHold(m.runner.db, id, true, "web");
  assert.equal(late.ok ? "" : late.code, "finished");
});

test("일시정지 중에 취소할 수 있다", async (t) => {
  const m = setup(t, "cancel", "GATE $HOME/go\nSAY a done");
  const id = m.start();
  const running = m.engine.runMission(id);
  await waitFor(() => m.steps(id).a === "running");
  setHold(m.runner.db, id, true, "web");
  fs.writeFileSync(path.join(m.home, "go"), "");
  await running;
  const canceled = requestCancel(m.runner.db, id, "web");
  assert.equal(canceled.ok && canceled.status, "canceled");
  assert.equal(m.mission(id).paused_at, null);
});

test("일시정지 중에 질문에 답해도 풀기 전에는 시작하지 않는다", async (t) => {
  const ask = JSON.stringify({ request_input: { title: "색", text: "어떤 색?", options: [{ id: "blue", label: "파랑" }] } });
  const m = setup(t, "answer", `SAY ${ask}`);
  const id = m.start();
  assert.equal((await m.engine.runMission(id)).status, "waiting_input");
  setHold(m.runner.db, id, true, "web");
  const { id: question } = m.runner.db.prepare("SELECT id FROM interactions WHERE target_id=? AND status='open'").get(id) as { id: string };
  const answered = decideInteraction(m.runner, { id: question, action: "blue", decidedBy: "api", source: "api" });
  assert.ok(answered.ok, JSON.stringify(answered));
  assert.equal(m.mission(id).status, "queued");
  assert.notEqual(m.mission(id).paused_at, null);
  assert.equal(claimNext(m.runner.db), null);
  setHold(m.runner.db, id, false, "web");
  assert.equal(m.mission(id).paused_at, null);
  assert.equal(claimNext(m.runner.db), id);
});
