import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it, test } from "node:test";
import { PATTERNS_PATH } from "../src/adapters/patterns.js";
import { readExit, runFile } from "../src/runner/files.js";
import type { Runner } from "../src/runner/runner.js";
import { runWrapper } from "../src/runner/wrapper.js";
import { makeRunner, sleep, waitFor } from "./helpers.js";

function attempt(runner: Runner, id: string) {
  return runner.db.prepare("SELECT * FROM attempts WHERE id=?").get(id) as Record<string, unknown>;
}
function mission(runner: Runner, id: string) {
  return runner.db.prepare("SELECT * FROM missions WHERE id=?").get(id) as Record<string, unknown>;
}
function countEvents(runner: Runner, attemptId: string, type: string): number {
  return (runner.db.prepare("SELECT count(*) c FROM events WHERE attempt_id=? AND type=?").get(attemptId, type) as { c: number }).c;
}

describe("one-shot 러너 (tmux + 가짜 에이전트)", () => {
  let ctx: ReturnType<typeof makeRunner>;
  before(() => {
    ctx = makeRunner("runner");
  });
  after(() => ctx.cleanup());

  it("stdin 프롬프트: 한글·탭이 그대로 전달되고 결과·파일·검증이 남는다", async () => {
    const { runner } = ctx;
    const s = runner.start({ agent: "fake", prompt: "안녕\t세계" });
    const snapshot = JSON.parse(fs.readFileSync(path.join(runner.cfg.home, "config-guard", s.attemptId, "start.json"), "utf8"));
    assert.ok(snapshot.roots.includes(PATTERNS_PATH));
    const out = await runner.waitAndCollect(s.attemptId, { timeoutMs: 15_000 });
    assert.equal(out.kind, "collected");
    const a = attempt(runner, s.attemptId);
    assert.equal(a.status, "succeeded");
    assert.equal(a.exit_code, 0);
    assert.equal(a.session_ref, "s-fake");
    assert.equal(mission(runner, s.missionId).status, "succeeded");
    const final = runner.db.prepare("SELECT inline_text FROM artifacts WHERE attempt_id=? AND kind='final'").get(s.attemptId) as { inline_text: string };
    assert.equal(final.inline_text, "echo: 안녕    세계");
    for (const f of ["spec", "prompt", "stdout", "exit", "term"] as const) assert.ok(fs.existsSync(runFile(s.runDir, f)), f);
    const v = runner.db.prepare("SELECT type, verdict FROM verifications WHERE attempt_id=? ORDER BY idx").all(s.attemptId);
    assert.deepEqual(v.map((x) => ({ ...x })), [
      { type: "exit_code", verdict: "pass" },
      { type: "output_nonempty", verdict: "pass" },
    ]);
    assert.equal(runner.tmux.windowExists(s.target), false, "수거 후 창은 닫힌다");
  });

  it("인자 프롬프트(agy 방식): 따옴표·특수문자도 셸을 거치지 않고 그대로 간다", async () => {
    const { runner } = ctx;
    const prompt = `작은'따옴표 "큰따옴표" $HOME \`x\``;
    const s = runner.start({ agent: "fake-arg", prompt });
    await runner.waitAndCollect(s.attemptId, { timeoutMs: 15_000 });
    const final = runner.db.prepare("SELECT inline_text FROM artifacts WHERE attempt_id=? AND kind='final'").get(s.attemptId) as { inline_text: string };
    assert.equal(final.inline_text, `echo: ${prompt}`);
  });

  it("종료 코드 ≠ 0 → failed/exit_nonzero, 미션 failed", async () => {
    const { runner } = ctx;
    const s = runner.start({ agent: "fake", prompt: "EXIT 3" });
    const out = await runner.waitAndCollect(s.attemptId, { timeoutMs: 15_000 });
    assert.deepEqual(out, { kind: "collected", status: "failed", failClass: "exit_nonzero", exitCode: 3 });
    assert.equal(mission(runner, s.missionId).end_reason, "step_failed:main");
    assert.match(String(attempt(runner, s.attemptId).fail_signature), /^exit_nonzero:[0-9a-f]{16}$/);
  });

  it("로그인 안 됨 → fail_class blocked와 계정 비가용 기록 (설계 4.5 로그인 화면)", async (t) => {
    const { runner, cleanup } = makeRunner("runner-blocked");
    t.after(cleanup);
    const s = runner.start({ agent: "fake", prompt: "LOGIN" });
    const out = await runner.waitAndCollect(s.attemptId, { timeoutMs: 15_000 });
    assert.equal(out.kind === "collected" && out.failClass, "blocked");
    assert.equal(runner.db.prepare("SELECT state FROM agent_health WHERE agent='fake'").get()?.state, "unavailable");
    assert.throws(() => runner.start({ agent: "fake", prompt: "SAY ok" }), /비가용 상태/);
  });

  it("빈 결과 → output_nonempty 실패, fail_class verify", async () => {
    const { runner } = ctx;
    const s = runner.start({ agent: "fake", prompt: "EMPTY" });
    const out = await runner.waitAndCollect(s.attemptId, { timeoutMs: 15_000 });
    assert.equal(out.kind === "collected" && out.failClass, "verify");
  });

  it("시간 초과 → C-c로 멈추고 fail_class timeout", async () => {
    const { runner } = ctx;
    const s = runner.start({ agent: "fake", prompt: "SLEEP 30" });
    const t0 = Date.now();
    const out = await runner.waitAndCollect(s.attemptId, { timeoutMs: 800 });
    assert.equal(out.kind === "collected" && out.failClass, "timeout");
    assert.ok(Date.now() - t0 < 12_000);
    assert.equal(runner.tmux.windowExists(s.target), false);
  });

  it("데몬이 멈춘 사이 끝난 attempt는 재시작 후 정확히 한 번만 수거한다", async () => {
    const { runner } = ctx;
    const s = runner.start({ agent: "fake", prompt: "SLEEP 1" });
    // 아직 실행 중: 복구는 손대지 않는다
    assert.deepEqual(runner.recover(), [{ attemptId: s.attemptId, action: "still_running" }]);
    await waitFor(() => readExit(s.runDir) !== null);
    assert.deepEqual(runner.recover(), [{ attemptId: s.attemptId, action: "collected" }]);
    assert.deepEqual(runner.recover(), []);
    assert.deepEqual(runner.collect(s.attemptId), { kind: "already" });
    assert.equal(countEvents(runner, s.attemptId, "attempt.collected"), 1);
    assert.equal(countEvents(runner, s.attemptId, "attempt.launching"), 1, "같은 attempt로 창을 다시 만들지 않는다");
    const n = runner.db.prepare("SELECT count(*) c FROM attempts WHERE mission_id=?").get(s.missionId) as { c: number };
    assert.equal(n.c, 1);
  });

  it("창도 종료 기록도 없으면 lost로 두고 재실행하지 않는다", async () => {
    const { runner } = ctx;
    const s = runner.start({ agent: "fake", prompt: "SLEEP 30" });
    runner.tmux.killWindow(s.target);
    await waitFor(() => !runner.tmux.windowExists(s.target));
    await sleep(500);
    fs.rmSync(runFile(s.runDir, "exit"), { force: true }); // 종료 기록이 남지 못한 상황을 만든다
    assert.deepEqual(runner.recover(), [{ attemptId: s.attemptId, action: "lost" }]);
    const a = attempt(runner, s.attemptId);
    assert.equal(a.status, "lost");
    assert.equal(countEvents(runner, s.attemptId, "attempt.launching"), 1);
    assert.deepEqual(runner.recover(), []);
  });

  it("미션 ID는 날짜별 순번, attempt ID는 전역 순번", () => {
    const ids = runner_ids(ctx.runner);
    assert.ok(ids.missions.every((id) => /^m_\d{8}_\d{4}$/.test(id)));
    assert.deepEqual(ids.attempts, [...ids.attempts].sort());
    assert.equal(new Set(ids.attempts).size, ids.attempts.length);
  });
});

test("래퍼는 지정한 에이전트 환경만 넘긴다", (t) => {
  const { runner, home, cleanup } = makeRunner("runner-env");
  t.after(cleanup);
  const spec = runFile(home, "spec");
  fs.writeFileSync(runFile(home, "startGate"), "");
  fs.writeFileSync(spec, JSON.stringify({
    attemptId: "a_env", argv: [process.execPath, "-e", "console.log(process.env.HOME, Boolean(process.env.OPENAI_API_KEY))"],
    cwd: home, env: { HOME: home, PATH: process.env.PATH }, promptVia: "arg", runDir: home,
  }));
  const result = spawnSync(process.execPath, [runner.cfg.cliPath, "exec", "--spec", spec], {
    encoding: "utf8", env: { ...process.env, HOME: home, OPENAI_API_KEY: "test-key" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), `${home} false`);
});

function runner_ids(runner: Runner) {
  return {
    missions: (runner.db.prepare("SELECT id FROM missions ORDER BY id").all() as { id: string }[]).map((r) => r.id),
    attempts: (runner.db.prepare("SELECT id FROM attempts ORDER BY rowid").all() as { id: string }[]).map((r) => r.id),
  };
}

test("Claude 로그인 만료 경고는 stderr나 stdout에서 원문 한 줄을 한 번만 수거한다", (t) => {
  const { runner, cleanup } = makeRunner("signin");
  t.after(cleanup);
  t.mock.method(runner.tmux, "openWindow", () => "");
  t.mock.method(runner.tmux, "pipeToFile", () => {});
  t.mock.method(runner.tmux, "killWindow", () => {});

  const warning = "  Warning: this sign-in ends between 2026-12-10 and 2026-12-13. Run claude auth login.";
  const result = JSON.stringify({ type: "result", subtype: "success", result: "ok" });
  for (const stream of ["stderr", "stdout"] as const) {
    const { attemptId, runDir } = runner.start({ agent: "claude", prompt: "ok만 답하라" });
    const stdout = stream === "stdout" ? `${warning}\r\n${result}\n` : `${result}\n`;
    fs.writeFileSync(runFile(runDir, "stdout"), stdout);
    if (stream === "stderr") fs.writeFileSync(runFile(runDir, "stderr"), `진단 메시지\n${warning}\n`);
    fs.writeFileSync(runFile(runDir, "exit"), JSON.stringify({ code: 0, signal: null, finishedAt: Date.now() }));

    assert.deepEqual(runner.collect(attemptId), { kind: "collected", status: "succeeded", failClass: null, exitCode: 0 });
    assert.deepEqual(runner.collect(attemptId), { kind: "already" });
    const events = runner.db.prepare("SELECT data_json FROM events WHERE attempt_id=? AND type=?")
      .all(attemptId, "agent.signin_expiring");
    assert.deepEqual(events.map((event) => event.data_json), [JSON.stringify(warning)]);
  }
});

describe("실행 래퍼", () => {
  it("실행 파일이 없으면 종료 기록에 127과 spawnError를 남긴다", async () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "evoroute-wrap-"));
    try {
      fs.writeFileSync(runFile(dir, "prompt"), "x");
      fs.writeFileSync(runFile(dir, "startGate"), "1");
      fs.writeFileSync(
        runFile(dir, "spec"),
        JSON.stringify({ attemptId: "a_x", argv: ["/nonexistent/evoroute-cli"], cwd: dir, env: {}, promptVia: "stdin", runDir: dir }),
      );
      const code = await runWrapper(runFile(dir, "spec"));
      assert.equal(code, 127);
      const ex = readExit(dir);
      assert.equal(ex?.code, 127);
      assert.match(String(ex?.spawnError), /ENOENT/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
