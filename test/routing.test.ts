import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { readRouteDecisions } from "../src/engine/route-decisions.js";
import { nextAttemptId } from "../src/ids.js";
import { candidateExclusions, nearBudget, policyLadder, selectCandidate } from "../src/engine/routing.js";
import { BUDGET_WINDOW_MS, budgetUsage, candidateHealth, clearQuota, recordQuota } from "../src/runner/quota.js";
import { registerWorkflow, sourceSha } from "../src/workflow/registry.js";
import { makeRunner, waitFor } from "./helpers.js";

const candidate = { agent: "fake", model: "m" };
const healthy = { unavailable: false, cooldownUntil: 0, budgets: [] };
const write = { capability: ["read_code", "edit_code", "run_tests"], profile: "workspace-write" } as const;

test("라우터 하드 규칙은 모든 제외 사유를 남긴다", () => {
  const health = { unavailable: true, cooldownUntil: 101, budgets: [{ used: 5, cap: 5 }] };
  assert.deepEqual(candidateExclusions(candidate, health, { ...write, profile: "read-only" },
    [{ ...candidate, failClass: "verify" }], false, 100),
  ["unavailable", "cooldown", "budget_exhausted", "capability:edit_code", "capability:run_tests", "failed_candidate"]);
});

test("동일 모델 실패만 제외하며 시그니처 재시도와 일시적 실패가 예외다. 변조는 에이전트 전체를 제외한다", () => {
  const failed = { ...candidate, failClass: "verify" };
  assert.deepEqual(candidateExclusions(candidate, healthy, write, [failed], true, 100), []);
  assert.deepEqual(candidateExclusions(candidate, healthy, write, [{ ...failed, model: "other" }], false, 100), []);
  assert.deepEqual(candidateExclusions(candidate, healthy, write, [{ ...failed, failClass: "limited" }], false, 100), []);
  assert.deepEqual(candidateExclusions(candidate, healthy, write, [{ ...failed, model: "other", failClass: "config_tampered" }], true, 100),
    ["config_tampered"]);
});

test("80%에서 저등급 단계의 후보를 제외하고 다른 단계에서는 우선순위를 낮춘다", () => {
  const health = { ...healthy, budgets: [{ used: 4, cap: 5 }] };
  const low = { ...write, tier: "low" } as const;
  assert.equal(nearBudget(health), true);
  assert.deepEqual(candidateExclusions(candidate, health, low, [], false, 100), ["budget_low_tier"]);
  assert.deepEqual(candidateExclusions(candidate, health, write, [], false, 100), []);
});

test("prefer, tier, 기본 사다리 순서로 우선하며 시그니처 재시도에는 같은 후보를 유지한다", () => {
  const ladder = ["agy", "codex", "claude"];
  assert.deepEqual(policyLadder(ladder, ["fake", "agy"], "high"), ["agy", "claude", "codex"]);
  assert.deepEqual(policyLadder(ladder, [], "mid"), ["codex", "agy", "claude"]);
  assert.deepEqual(policyLadder(ladder, [], "low"), ladder);
  const hot = { ...candidate, excluded: [], nearBudget: true };
  const other = { agent: "fake-arg", model: null, excluded: [], nearBudget: false };
  assert.equal(selectCandidate([hot, other], hot.agent, "first"), other);
  assert.equal(selectCandidate([hot, other], hot.agent, "retry_same"), hot);
  assert.equal(selectCandidate([{ ...hot, excluded: ["cooldown"] }, other], hot.agent, "retry_same"), other);
  assert.equal(selectCandidate([hot, other], hot.agent, "transient_reroute", other.agent), hot);
});

test("강제 쿨다운을 피해 다른 에이전트를 선택하고, 모두 쿨다운이면 waiting_quota 후 중단한다", async (t) => {
  const { runner, cleanup } = makeRunner("router-quota");
  t.after(cleanup);
  const engine = new Engine(runner, { ladder: ["fake", "fake-arg"] });
  assert.equal(registerWorkflow(runner.db, { files: {}, yaml: `
id: quota
version: 1
limits: { max_quota_wait_minutes: 0.02 }
steps: [{ id: a, prompt: SAY ok }]
` }).ok, true);
  const start = () => {
    const s = engine.startMission("quota", {});
    assert.ok(s.ok);
    return s.missionId;
  };
  recordQuota(runner.db, "fake", null, Date.now(), 30);
  const routed = start();
  assert.equal((await engine.runMission(routed)).status, "succeeded");
  assert.equal(runner.db.prepare("SELECT agent FROM attempts WHERE mission_id=?").get(routed)?.agent, "fake-arg");

  recordQuota(runner.db, "fake-arg", null, Date.now(), 30);
  const waiting = start();
  const pending = engine.runMission(waiting);
  await waitFor(() => engine.summary(waiting).status === "waiting_quota");
  const summary = await pending;
  assert.equal(summary.status, "aborted_limit");
  assert.equal(summary.endReason, "max_quota_wait_minutes");
  assert.equal(summary.steps[0]?.attempts, 0);
  const decisions = readRouteDecisions(runner.db, waiting);
  assert.deepEqual(decisions.map((d) => [d.chosen_agent, d.reason, d.decided_by]), [[null, "waiting_quota", "rule"]]);
  assert.ok(decisions[0]!.candidates.every((c) => c.excluded.includes("cooldown")));
});

test("재개 직전에 후보가 다시 막혀도 최초 대기 시각으로 상한을 잰다", async (t) => {
  const { runner, cleanup } = makeRunner("router-quota-since");
  t.after(cleanup);
  const { db } = runner;
  const engine = new Engine(runner, { ladder: ["fake"] });
  assert.equal(registerWorkflow(db, { files: {}, yaml: `
id: quota-again
version: 1
limits: { max_quota_wait_minutes: 0.06 }
steps: [{ id: a, prompt: SAY ok }]
` }).ok, true);
  const s = engine.startMission("quota-again", {});
  assert.ok(s.ok);
  const waits = () => db.prepare(`SELECT json_extract(data_json,'$.since') AS since FROM events
    WHERE mission_id=? AND type='step.waiting_quota' ORDER BY seq`).all(s.missionId);
  const prepare = engine.prepareNext.bind(engine);
  t.mock.method(engine, "prepareNext", (missionId: string) => {
    if (waits().length === 1) recordQuota(db, "fake", null, Date.now(), 30);
    return prepare(missionId);
  });
  recordQuota(db, "fake", null, Date.now(), 30);
  const run = engine.runMission(s.missionId);
  await waitFor(() => waits().length === 1);
  db.prepare("UPDATE agent_health SET cooldown_until=0 WHERE agent='fake'").run();
  await waitFor(() => waits().length === 2);
  const [initial, repeated] = waits();
  assert.equal(repeated?.since, initial?.since);
  assert.equal((await run).endReason, "max_quota_wait_minutes");
});

test("등록할 때 모르는 capability와 프로필이 충족하지 못하는 capability를 거부한다", (t) => {
  const { runner, cleanup } = makeRunner("router-capability-validation");
  t.after(cleanup);
  const result = registerWorkflow(runner.db, { files: {}, yaml: `
id: unsupported-capability
version: 1
defaults: { permission_profile: read-only }
steps:
  - id: a
    prompt: SAY ok
    route: { capability: [edit_code, web_search] }
` });
  assert.ok(!result.ok);
  assert.match(result.errors.join("\n"), /route\.capability.*edit_code/);
  assert.match(result.errors.join("\n"), /route\.capability.*web_search/);
});

test("접수할 때 미션 사다리 밖 고정 에이전트를 거부한다", (t) => {
  const { runner, cleanup } = makeRunner("router-pin-outside");
  t.after(cleanup);
  const engine = new Engine(runner, { ladder: ["fake"] });
  assert.equal(registerWorkflow(runner.db, { files: {}, yaml: `
id: pinned-outside
version: 1
steps: [{ id: a, prompt: SAY ok, route: { agent: fake-arg } }]
` }).ok, true);
  const result = engine.startMission("pinned-outside", {}, { queued: true });
  assert.ok(!result.ok);
  assert.match(result.errors.join("\n"), /route\.agent.*fake-arg.*사다리/);
  assert.equal(runner.db.prepare("SELECT count(*) AS n FROM missions").get()?.n, 0);
});

test("예전에 등록된 능력 불충족 단계와 현재 비가용인 고정 단계는 한도 대기 없이 실패한다", async (t) => {
  const { runner, cleanup } = makeRunner("router-permanent");
  t.after(cleanup);
  const engine = new Engine(runner, { ladder: ["fake", "fake-arg"] });
  const { db } = runner;
  const legacy = { files: {}, yaml: `
id: legacy-capability
version: 1
limits: { max_quota_wait_minutes: 0.02 }
steps:
  - { id: a, prompt: SAY ok, permission_profile: read-only, route: { capability: [edit_code, web_search] } }
` };
  db.prepare("INSERT INTO workflow_defs (id,version,yaml,sha256,created_at) VALUES ('legacy-capability',1,?,?,?)")
    .run(legacy.yaml, sourceSha(legacy), Date.now());
  assert.equal(registerWorkflow(db, { files: {}, yaml: `
id: pinned-unavailable
version: 1
limits: { max_quota_wait_minutes: 0.02 }
steps: [{ id: a, prompt: SAY ok, route: { agent: fake-arg } }]
` }).ok, true);
  db.prepare("INSERT INTO agent_health (agent,state,checked_at) VALUES ('fake-arg','unavailable',?)").run(Date.now());
  recordQuota(db, "fake", null, Date.now(), 30);
  for (const wf of ["legacy-capability", "pinned-unavailable"]) {
    const s = engine.startMission(wf, {});
    assert.ok(s.ok);
    assert.equal((await engine.runMission(s.missionId)).status, "failed");
    const decisions = readRouteDecisions(db, s.missionId);
    assert.deepEqual(decisions.map((d) => [d.reason, d.chosen_agent]), [["no_eligible_candidate", null]]);
    if (wf === "legacy-capability") assert.ok(decisions[0]!.candidates.every((c) => c.excluded.includes("capability:web_search")));
    else {
      assert.ok(decisions[0]!.candidates.find((c) => c.agent === "fake-arg")?.excluded.includes("unavailable"));
      assert.match(String(engine.steps(s.missionId)[0]?.output_summary), /doctor --probe/);
    }
  }
});

test("이미 대기하는 단계도 마지막 쿼터 후보가 비가용으로 바뀌면 즉시 실패한다", async (t) => {
  const { runner, cleanup } = makeRunner("router-wait-unavailable");
  t.after(cleanup);
  const engine = new Engine(runner, { ladder: ["fake"] });
  assert.equal(registerWorkflow(runner.db, { files: {}, yaml: `
id: wait-unavailable
version: 1
limits: { max_quota_wait_minutes: 0.03 }
steps: [{ id: a, prompt: SAY ok }]
` }).ok, true);
  recordQuota(runner.db, "fake", null, Date.now(), 30);
  const s = engine.startMission("wait-unavailable", {});
  assert.ok(s.ok);
  const run = engine.runMission(s.missionId);
  await waitFor(() => engine.summary(s.missionId).status === "waiting_quota");
  runner.db.prepare("UPDATE agent_health SET state='unavailable' WHERE agent='fake'").run();
  assert.equal((await run).status, "failed");
  assert.deepEqual(readRouteDecisions(runner.db, s.missionId).map((r) => r.reason), ["waiting_quota", "no_eligible_candidate"]);
});

test("창을 연 뒤 들어온 쿨다운은 시작 게이트를 닫고 기존 재시도 한도를 쓰지 않고 재라우팅한다", async (t) => {
  const { runner, cleanup } = makeRunner("router-gate");
  t.after(cleanup);
  const engine = new Engine(runner, { ladder: ["fake", "fake-arg"] });
  assert.equal(registerWorkflow(runner.db, { files: {}, yaml: `
id: gate
version: 1
steps:
  - { id: a, prompt: SAY ok, retry: { max_attempts: 1, max_transient_reroutes: 0 } }
` }).ok, true);
  const realOpen = runner.tmux.openWindow.bind(runner.tmux);
  t.mock.method(runner.tmux, "openWindow", (...args: Parameters<typeof realOpen>) => {
    const target = realOpen(...args);
    if (args[1] === rejected) recordQuota(runner.db, "fake", null, Date.now(), 30);
    return target;
  });
  const mission = engine.startMission("gate", {});
  assert.ok(mission.ok);
  engine.advance(mission.missionId);
  const prepared = engine.prepareNext(mission.missionId);
  assert.ok(prepared);
  const rejected = prepared.attemptId;
  assert.equal((await engine.runMission(mission.missionId)).status, "succeeded");
  const attempts = runner.db.prepare("SELECT agent, reason, fail_class, started_at FROM attempts WHERE mission_id=? ORDER BY seq").all(mission.missionId);
  assert.deepEqual(attempts.map((a) => [a.agent, a.reason, a.fail_class]), [
    ["fake", "first", "route_changed"],
    ["fake-arg", "first", null],
  ]);
  assert.equal(attempts[0]?.started_at, null);
  const decisions = readRouteDecisions(runner.db, mission.missionId);
  assert.equal(decisions.at(-1)?.chosen_agent, "fake-arg");
  assert.deepEqual(decisions.at(-1)?.candidates[0]?.excluded, ["cooldown"]);
});

test("5시간 예산은 에이전트 전체와 요청 모델을 집계하고 창 경계의 시작 기록을 뺀다", async (t) => {
  const env = { EVOROUTE_AGENT_BUDGETS: '{"fake":2,"fake/m":1}' };
  const { runner, cleanup } = makeRunner("router-budget", env);
  t.after(cleanup);
  const { attemptId } = runner.start({ agent: "fake", model: "m", prompt: "SAY ok" });
  await runner.waitAndCollect(attemptId, { timeoutMs: 10_000 });
  assert.throws(() => runner.start({ agent: "fake", model: "m", prompt: "SAY ok" }), /5시간 자체 예산/);
  const now = Date.now();
  const budgets = (model: string | null) => budgetUsage(runner.db, "fake", model, runner.cfg.agentBudgets, now);
  assert.deepEqual(budgets("m"), [{ key: "fake", cap: 2, used: 1 }, { key: "fake/m", cap: 1, used: 1 }]);
  assert.deepEqual(budgets("other"), [{ key: "fake", cap: 2, used: 1 }]);
  runner.db.prepare("UPDATE attempts SET started_at=? WHERE id=?").run(now + 120_000, attemptId);
  assert.deepEqual(budgets("m").map((b) => b.used), [1, 1]);
  runner.db.prepare("UPDATE attempts SET started_at=? WHERE id=?").run(now - BUDGET_WINDOW_MS, attemptId);
  assert.deepEqual(budgets("m").map((b) => b.used), [0, 0]);
  runner.db.prepare("UPDATE attempts SET started_at=NULL WHERE id=?").run(attemptId);
  assert.deepEqual(budgets("m").map((b) => b.used), [0, 0]);
});

test("자체 예산은 보호 설정에서 읽고 환경 변수 또는 빈 객체로 덮어쓸 수 있다", (t) => {
  const { home, cleanup } = makeRunner("router-budget-config");
  t.after(cleanup);
  const env = { EVOROUTE_HOME: home, HOME: path.join(home, "user") };
  fs.writeFileSync(path.join(home, "config.json"), '{"agent_budgets":{"claude":20,"claude/opus":8}}', { mode: 0o600 });
  assert.deepEqual(loadConfig(env).agentBudgets, { claude: 20, "claude/opus": 8 });
  assert.deepEqual(loadConfig({ ...env, EVOROUTE_AGENT_BUDGETS: "{}" }).agentBudgets, {});
  assert.throws(() => loadConfig({ ...env, EVOROUTE_AGENT_BUDGETS: '{"claude":0}' }), /agent_budgets\.claude/);
});

test("자체 모델 예산이 찬 단계는 대기하다가 5시간 창에서 빠지면 이어서 실행한다", async (t) => {
  const { runner, cleanup } = makeRunner("router-budget-wait", { EVOROUTE_AGENT_BUDGETS: '{"fake/m":1}' });
  t.after(cleanup);
  const first = runner.start({ agent: "fake", model: "m", prompt: "SAY ok" });
  await runner.waitAndCollect(first.attemptId, { timeoutMs: 10_000 });
  assert.equal(registerWorkflow(runner.db, { files: {}, yaml: `
id: budget
version: 1
steps: [{ id: a, prompt: SAY ok, route: { agent: fake, model: m } }]
` }).ok, true);
  const engine = new Engine(runner, { ladder: ["fake"] });
  const next = engine.startMission("budget", {});
  assert.ok(next.ok);
  const pending = engine.runMission(next.missionId);
  await waitFor(() => engine.summary(next.missionId).status === "waiting_quota");
  const [waiting] = readRouteDecisions(runner.db, next.missionId);
  assert.deepEqual(waiting?.candidates[0]?.excluded, ["budget_exhausted"]);
  runner.db.prepare("UPDATE attempts SET started_at=? WHERE id=?").run(Date.now() - BUDGET_WINDOW_MS, first.attemptId);
  assert.equal((await pending).status, "succeeded");
  assert.deepEqual(readRouteDecisions(runner.db, next.missionId).map((d) => d.chosen_agent), [null, "fake"]);
});

test("쿨다운은 30→60→120분에서 멈추며 리셋 시각을 반영하고 성공 후 초기화한다", (t) => {
  const { runner: { db }, cleanup } = makeRunner("router-backoff");
  t.after(cleanup);
  const minute = 60_000;
  let now = Date.now();
  const quotaUntil = () => candidateHealth(db, "fake", null, {}, now).cooldownUntil;
  for (const minutes of [30, 60, 120, 120]) {
    recordQuota(db, "fake", null, now, 30);
    assert.equal(quotaUntil(), now + minutes * minute);
    now += minutes * minute;
  }
  recordQuota(db, "fake", null, now, 30, now + minute);
  assert.equal(quotaUntil(), now + minute);
  recordQuota(db, "fake", null, now, 30, now + minute / 2);
  assert.equal(quotaUntil(), now + minute / 2);
  clearQuota(db, "fake", now);
  assert.equal(quotaUntil(), now + minute / 2);
  clearQuota(db, "fake", now + minute);
  recordQuota(db, "fake", null, now + minute, 30);
  assert.equal(quotaUntil(), now + 31 * minute);
  now += 31 * minute + BUDGET_WINDOW_MS;
  recordQuota(db, "fake", null, now, 30);
  assert.equal(quotaUntil(), now + 30 * minute);
});

test("retry_same 일시 실패 뒤 다른 에이전트 transient_reroute도 일시 실패하면 원 에이전트로 복귀할 수 있다", async (t) => {
  const { runner, home, cleanup } = makeRunner("router-return-origin");
  t.after(cleanup);
  const { db } = runner;
  assert.equal(registerWorkflow(db, { files: {}, yaml: `
id: return-origin
version: 1
limits: { max_quota_wait_minutes: 0.01 }
steps:
  - id: a
    prompt: SAY ok
    verify: [output_nonempty]
    retry: { max_attempts: 3, same_agent_retries: 1, max_transient_reroutes: 3 }
` }).ok, true);

  const seed = (ladder: string[], attempts: [string, string, string, string | null, string | null][]) => {
    const engine = new Engine(runner, { ladder });
    const s = engine.startMission("return-origin", {});
    assert.ok(s.ok);
    const now = Date.now();
    attempts.forEach(([agent, reason, status, failClass, sig], i) => {
      const aid = nextAttemptId(db);
      db.prepare(`INSERT INTO attempts (id, mission_id, step_id, seq, agent, reason, status, fail_class, fail_signature, workspace, run_dir, collected_at, started_at, finished_at)
        VALUES (?, ?, 'a', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(aid, s.missionId, i + 1, agent, reason, status, failClass, sig, home, home, now, now, now);
    });
    db.prepare("UPDATE step_runs SET status='retry_pending', attempts_used=? WHERE mission_id=? AND step_id='a'").run(attempts.length, s.missionId);
    return { engine, missionId: s.missionId };
  };

  // 1) 2-에이전트: fake(first, verify) -> fake(retry_same, lost) -> fake-arg(transient_reroute, limited) -> fake 복귀 성공
  const two = seed(["fake", "fake-arg"], [
    ["fake", "first", "failed", "verify", "sig-1"],
    ["fake", "retry_same", "lost", "lost", null],
    ["fake-arg", "transient_reroute", "failed", "limited", null],
  ]);
  recordQuota(db, "fake-arg", null, Date.now(), 30);
  const res2 = await two.engine.runMission(two.missionId);
  assert.equal(res2.status, "succeeded");
  const dec2 = readRouteDecisions(db, two.missionId);
  assert.equal(dec2.at(-1)?.chosen_agent, "fake");
  assert.deepEqual(dec2.at(-1)?.candidates.find((c) => c.agent === "fake")?.excluded, []);

  // 2) 3-에이전트 연속 일시 실패 체인: fake(first, verify) -> fake(retry_same, lost) -> claude(transient_reroute, lost) -> fake-arg(transient_reroute, limited) -> fake 복귀
  const three = seed(["fake", "claude", "fake-arg"], [
    ["fake", "first", "failed", "verify", "sig-1"],
    ["fake", "retry_same", "lost", "lost", null],
    ["claude", "transient_reroute", "lost", "lost", null],
    ["fake-arg", "transient_reroute", "failed", "limited", null],
  ]);
  recordQuota(db, "claude", null, Date.now(), 30);
  recordQuota(db, "fake-arg", null, Date.now(), 30);
  const res3 = await three.engine.runMission(three.missionId);
  assert.equal(res3.status, "succeeded");
  const dec3 = readRouteDecisions(db, three.missionId);
  assert.equal(dec3.at(-1)?.chosen_agent, "fake");
  assert.deepEqual(dec3.at(-1)?.candidates.find((c) => c.agent === "fake")?.excluded, []);

  // 3) 반례: fake의 retry_same이 비일시 실패(verify)로 이미 소진된 뒤 승격한 fake-arg가 일시 실패하면 fake는 여전히 failed_candidate로 제외된다
  const exhausted = seed(["fake", "fake-arg"], [
    ["fake", "first", "failed", "verify", "sig-1"],
    ["fake", "retry_same", "failed", "verify", "sig-2"],
    ["fake-arg", "escalate", "failed", "limited", null],
  ]);
  recordQuota(db, "fake-arg", null, Date.now(), 30);
  const resEx = await exhausted.engine.runMission(exhausted.missionId);
  assert.equal(resEx.status, "aborted_limit");
  assert.equal(resEx.endReason, "max_quota_wait_minutes");
  const decEx = readRouteDecisions(db, exhausted.missionId);
  assert.equal(decEx.at(-1)?.chosen_agent, null);
  assert.ok(decEx.at(-1)?.candidates.find((c) => c.agent === "fake")?.excluded.includes("failed_candidate"));
});
