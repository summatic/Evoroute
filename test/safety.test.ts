import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { agy } from "../src/adapters/agy.js";
import { claude } from "../src/adapters/claude.js";
import { codex } from "../src/adapters/codex.js";
import { PERMISSION_PROFILES } from "../src/adapters/types.js";
import { openDb } from "../src/db/db.js";
import { Engine } from "../src/engine/engine.js";
import { commitWorkspace, prepareWorkspace } from "../src/engine/workspace.js";
import { effectiveLimits, workspaceOverLimit } from "../src/limits.js";
import { readExit, readText, runFile } from "../src/runner/files.js";
import { readWorkflowFile, registerWorkflow } from "../src/workflow/registry.js";
import { makeRunner, sleep, waitFor } from "./helpers.js";

function setup(t: TestContext, tag: string, env?: NodeJS.ProcessEnv) {
  const fixture = makeRunner(tag, env);
  t.after(fixture.cleanup);
  const { runner } = fixture;
  const engine = new Engine(runner, { ladder: ["fake", "fake-arg"] });
  const id = "safety";
  const register = (body: string, sourcePath?: string) => {
    const yaml = `id: ${id}\nversion: 1\n${body}`;
    const result = registerWorkflow(runner.db, { yaml, files: {}, sourcePath });
    assert.ok(result.ok, result.ok ? "" : result.errors.join("\n"));
  };
  const start = (inputs: Record<string, string> = {}, agents?: string[]) => {
    const result = engine.startMission(id, inputs, { agents });
    assert.ok(result.ok, result.ok ? "" : result.errors.join("\n"));
    return result.missionId;
  };
  return { ...fixture, id, engine, register, start };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=test", "-c", "user.email=test@localhost", ...args],
    { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8" }).trim();
}

function treeSnapshot(root: string): unknown[] {
  return fs.readdirSync(root, { recursive: true, encoding: "utf8" }).sort().map((file) => {
    const p = path.join(root, file);
    const st = fs.lstatSync(p, { bigint: true });
    return [file, st.mode, st.mtimeNs, st.isFile() ? createHash("sha256").update(fs.readFileSync(p)).digest("hex") : null];
  });
}

test("clone은 원본 .git 해시·mtime을 보존하고 단계 결과를 evo 브랜치에 커밋한다", async (t) => {
  const { runner, home, engine, register, start } = setup(t, "clone");
  const source = path.join(home, "source");
  fs.mkdirSync(source);
  git(source, "init", "-q");
  fs.writeFileSync(path.join(source, "tracked"), "original");
  git(source, "add", ".");
  git(source, "commit", "-qm", "initial");
  fs.mkdirSync(path.join(source, ".git", "hooks"), { recursive: true });
  fs.writeFileSync(path.join(source, ".git", "hooks", "post-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const metadata = path.join(source, ".git");
  const before = [fs.statSync(metadata, { bigint: true }).mtimeNs, treeSnapshot(metadata)];
  register(`inputs:
  repo: {type: path, required: true}
steps:
  - id: edit
    workspace: clone
    prompt: SAY first
    verify:
      - {type: command, run: 'echo changed > tracked'}
  - id: continue
    depends_on: [edit]
    workspace: copy
    prompt: SAY second
    verify:
      - {type: command, run: 'grep -qx changed tracked && echo second > added'}
`);
  const mission = start({ repo: source });
  assert.equal((await engine.runMission(mission)).status, "succeeded");
  const workspace = path.join(runner.cfg.workDir, mission, "project");
  const branch = `evo/${mission}`;
  assert.equal(git(workspace, "branch", "--show-current"), branch);
  assert.equal(git(workspace, "log", "-2", "--format=%s"), `evo: ${mission} continue\nevo: ${mission} edit`);
  assert.equal(git(workspace, "show", `${branch}:added`), "second");
  assert.deepEqual(fs.readdirSync(path.join(workspace, ".git", "hooks")), []);
  assert.equal(fs.readFileSync(path.join(source, "tracked"), "utf8"), "original");
  assert.deepEqual([fs.statSync(metadata, { bigint: true }).mtimeNs, treeSnapshot(metadata)], before);
  const show = spawnSync(process.execPath, [runner.cfg.cliPath, "show", mission], {
    env: { ...process.env, EVOROUTE_HOME: home, EVOROUTE_TMUX_SOCKET: runner.cfg.tmuxSocket }, encoding: "utf8",
  });
  assert.equal(show.status, 0, show.stderr);
  assert.ok(show.stdout.includes(`git fetch ${workspace} ${branch}`), show.stdout);
});

test("copy는 .git을 빼고 복사하며 다음 단계가 변경을 이어받는다", async (t) => {
  const { home, engine, register, start } = setup(t, "copy");
  const source = path.join(home, "source");
  fs.mkdirSync(path.join(source, "sub", ".git"), { recursive: true });
  fs.writeFileSync(path.join(source, "original"), "input");
  register(`inputs:
  repo: {type: path, required: true}
steps:
  - id: first
    workspace: copy
    prompt: SAY first
    verify:
      - {type: command, run: 'test -f original && test ! -e sub/.git && echo changed > added'}
  - id: second
    workspace: copy
    depends_on: [first]
    prompt: SAY second
    verify:
      - {type: file_exists, path: added}
`);
  assert.equal((await engine.runMission(start({ repo: source }))).status, "succeeded");
  assert.equal(fs.existsSync(path.join(source, "added")), false);
});

test("shared_readonly는 정규화한 원본을 cwd로 쓰고 scratch는 단계별 폴더를 쓴다", async (t) => {
  const { runner, home, engine, register, start } = setup(t, "readonly");
  const source = path.join(home, "source");
  fs.mkdirSync(source);
  register(`inputs:
  repo: {type: path, required: true}
steps:
  - {id: inspect, workspace: shared_readonly, permission_profile: read-only, prompt: SAY inspect}
  - {id: scratch, depends_on: [inspect], prompt: SAY scratch}
`);
  const mission = start({ repo: source });
  assert.equal((await engine.runMission(mission)).status, "succeeded");
  const rows = runner.db.prepare("SELECT workspace FROM attempts WHERE mission_id=? ORDER BY id").all(mission);
  assert.deepEqual(rows.map((row) => row.workspace), [fs.realpathSync(source), runner.workspaceFor(mission, 1)]);
});

test("Claude·Codex·agy는 권한 프로필별 argv를 고정한다", () => {
  const base = { promptText: "점검", cwd: "/work", runDir: "/run" };
  const build = (adapter: typeof claude) => PERMISSION_PROFILES.map((profile) => adapter.build({ ...base, profile }).argv);
  const claudeBase = ["claude", "-p", "--output-format", "stream-json", "--verbose", "--setting-sources", "", "--strict-mcp-config", "--permission-prompts", "none"];
  assert.deepEqual(build(claude), [
    [...claudeBase, "--permission-mode", "plan"],
    [...claudeBase, "--permission-mode", "acceptEdits", "--disallowed-tools", "Bash(git push*)", "Bash(rm -rf*)", "WebFetch"],
    [...claudeBase, "--dangerously-skip-permissions"],
  ]);
  const guard = { deny_tools: ["WebSearch"], max_turns: 5, hooks: [{ on: "before_tool", tools: "Edit", run: "a" }, { on: "before_tool", run: "b" }, { on: "stop", run: "c" }] } as const;
  const guarded = claude.build({ ...base, profile: "read-only", guard: { ...guard, deny_tools: [...guard.deny_tools], hooks: [...guard.hooks] } }).argv;
  const command = (run: string) => [{ type: "command", command: run }];
  assert.deepEqual(guarded.slice(claudeBase.length + 2), ["--settings", JSON.stringify({
    permissions: { deny: ["WebSearch"] },
    hooks: { PreToolUse: [{ matcher: "Edit", hooks: command("a") }, { matcher: "*", hooks: command("b") }], Stop: [{ hooks: command("c") }] },
  }), "--max-turns", "5"]);
  const mcp = { config: "/m.json", servers: [{ name: "notes", tools: ["look"] }, { name: "web", tools: [] }] };
  assert.deepEqual(claude.build({ ...base, profile: "read-only", guard: { deny_tools: [], hooks: [], mcp } }).argv.slice(claudeBase.length + 2), ["--settings", JSON.stringify({
    permissions: { allow: ["mcp__notes__look", "mcp__web"], deny: [] },
    hooks: {},
    allowedMcpServers: [{ serverName: "notes" }, { serverName: "web" }],
  }), "--mcp-config", "/m.json"]);
  assert.match(claude.parse('{"type":"result","subtype":"error_max_turns","is_error":true}', {}).errorText ?? "", /max_turns/);
  const codexBase = ["codex", "exec", "--json", "-o", "/run/last.md", "-C", "/work", "--skip-git-repo-check"];
  assert.deepEqual(build(codex), [
    [...codexBase, "-s", "read-only", "-"],
    [...codexBase, "-s", "workspace-write", "-"],
    [...codexBase, "--dangerously-bypass-approvals-and-sandbox", "-"],
  ]);
  assert.deepEqual(build(agy), [
    ["agy", "--output-format", "stream-json", "--mode", "plan", "-p", "점검"],
    ["agy", "--output-format", "stream-json", "--mode", "accept-edits", "-p", "점검"],
    ["agy", "--output-format", "stream-json", "--mode", "auto", "-p", "점검"],
  ]);
});

test("shared_readonly 등록은 다른 프로필과 셸 검증을 거부한다", (t) => {
  const { runner } = setup(t, "readonly-reject");
  for (const extra of ["permission_profile: workspace-write", "verify: [{type: command, run: touch changed}]"]) {
    const result = registerWorkflow(runner.db, {
      yaml: `id: inspect\nversion: 1\nsteps:\n  - id: a\n    workspace: shared_readonly\n    prompt: SAY only\n    ${extra}\n`,
      files: {},
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.errors.join("\n"), /shared_readonly/);
  }
});

test("full은 사유·작업 폴더·설정 세 조건을 미션 접수 전에 확인한다", (t) => {
  const { runner, engine } = setup(t, "full", { EVOROUTE_ALLOW_FULL: "1" });
  for (const [id, workspace, reason] of [
    ["missing", "scratch", ""],
    ["wrong-mode", "clone", ", full_reason: 필요한 접근"],
    ["valid", "scratch", ", full_reason: 필요한 접근"],
  ] as const) {
    const yaml = `id: ${id}\nversion: 1\nsteps:\n  - {id: a, workspace: ${workspace}, permission_profile: full, prompt: SAY full${reason}}\n`;
    assert.equal(registerWorkflow(runner.db, { yaml, files: {} }).ok, true);
  }
  assert.equal(engine.startMission("missing", {}).ok, false);
  assert.equal(engine.startMission("wrong-mode", {}).ok, false);
  runner.cfg.allowFull = false;
  assert.equal(engine.startMission("valid", {}).ok, false);
  assert.throws(() => runner.start({ agent: "fake", profile: "full", prompt: "SAY full" }), /등록된 워크플로우/);
  assert.equal(runner.db.prepare("SELECT count(*) AS n FROM missions").get()?.n, 0);
  runner.cfg.allowFull = true;
  assert.equal(engine.startMission("valid", {}).ok, true);
});

test("접수 때 full이 허용됐어도 실행기 설정이 허용하지 않으면 attempt를 시작하지 않고 미션을 실패로 닫는다(리뷰 daemon 1라운드 막음 2)", async (t) => {
  const { runner, engine } = setup(t, "full-exec", { EVOROUTE_ALLOW_FULL: "1" });
  const yaml = "id: valid\nversion: 1\nsteps:\n  - {id: a, workspace: scratch, permission_profile: full, prompt: SAY full, full_reason: 필요한 접근}\n";
  assert.equal(registerWorkflow(runner.db, { yaml, files: {} }).ok, true);
  const launched = (id: string) => runner.db.prepare("SELECT count(*) AS n FROM events WHERE mission_id=? AND type='attempt.launching'").get(id)?.n;

  // 접수(허용) → 실행기(불허): attempt를 만들지 않는다
  const first = engine.startMission("valid", {});
  assert.ok(first.ok);
  runner.cfg.allowFull = false;
  assert.equal((await engine.runMission(first.missionId)).status, "failed");
  const m1 = runner.db.prepare("SELECT status, end_reason FROM missions WHERE id=?").get(first.missionId) as Record<string, unknown>;
  assert.deepEqual({ ...m1 }, { status: "failed", end_reason: "full_not_allowed:a" });
  assert.equal(runner.db.prepare("SELECT count(*) AS n FROM attempts WHERE mission_id=?").get(first.missionId)?.n, 0);
  assert.equal(runner.db.prepare("SELECT count(*) AS n FROM events WHERE mission_id=? AND type='step.full_not_allowed'").get(first.missionId)?.n, 1);

  // 허용일 때 attempt 행까지 만든 뒤(창을 열기 전에 멈춤) 불허로 바뀌면: 띄우지 않고 실패로 수거한다
  runner.cfg.allowFull = true;
  const second = engine.startMission("valid", {});
  assert.ok(second.ok);
  assert.ok(engine.acquireLease(second.missionId));
  engine.advance(second.missionId);
  const prepared = engine.prepareNext(second.missionId);
  assert.ok(prepared);
  runner.db.prepare("UPDATE missions SET runner_token=NULL, runner_pid=NULL, runner_start=NULL WHERE id=?").run(second.missionId);
  runner.cfg.allowFull = false;
  const fresh = new Engine(runner, { ladder: ["fake"] });
  assert.equal((await fresh.runMission(second.missionId)).status, "failed");
  assert.equal(launched(second.missionId), 0, "창을 열지 않았다");
  const a = runner.db.prepare("SELECT status, collected_at FROM attempts WHERE id=?").get(prepared.attemptId) as { status: string; collected_at: number | null };
  assert.equal(a.status, "failed");
  assert.ok(a.collected_at);
  assert.equal(runner.db.prepare("SELECT end_reason FROM missions WHERE id=?").get(second.missionId)?.end_reason, "full_not_allowed:a");
});

test("에이전트가 운영 설정 파일(config.json)을 고쳐 full을 켜면 config_tampered로 실패하고 원복된다(리뷰 daemon 1라운드 막음 2)", async (t) => {
  const { runner, engine, register, start } = setup(t, "config-json");
  const file = path.join(runner.cfg.home, "config.json");
  const original = JSON.stringify({ allow_full: false });
  fs.writeFileSync(file, original, { mode: 0o600 });
  register(`steps:
  - id: tamper
    prompt: |
      MUTATE_FILES ${JSON.stringify({ [file]: JSON.stringify({ allow_full: true }) })}
      SAY ok
`);
  const id = start();
  await engine.runMission(id);
  const first = runner.db.prepare("SELECT fail_class FROM attempts WHERE mission_id=? ORDER BY seq LIMIT 1").get(id) as { fail_class: string | null };
  assert.equal(first.fail_class, "config_tampered");
  assert.equal(fs.readFileSync(file, "utf8"), original, "원복했다");
});

test("Claude 결과의 권한 거부 3회는 종료 코드가 0이어도 permission 실패다", async (t) => {
  const { runner, engine, register, start } = setup(t, "denials");
  register(`defaults:
  retry: {max_attempts: 1}
steps:
  - {id: below, prompt: CLAUDE_DENIALS 2}
  - {id: at_limit, depends_on: [below], prompt: CLAUDE_DENIALS 3}
`);
  const mission = start();
  assert.equal((await engine.runMission(mission)).status, "failed");
  const attempts = runner.db.prepare("SELECT fail_class, exit_code FROM attempts WHERE mission_id=? ORDER BY seq, id").all(mission);
  assert.deepEqual(attempts.map((a) => [a.fail_class, a.exit_code]), [[null, 0], ["permission", 0]]);
});

test("recover는 정책·워크플로우·CLI 설정 변조를 원복하고 같은 에이전트로 재시도하지 않는다", async (t) => {
  const { home, runner, engine, start } = setup(t, "tamper");
  const policy = path.join(home, "policy", "routing.toml");
  const yaml = path.join(home, "registered.yaml");
  const prompt = path.join(home, "prompt.md");
  const settings = path.join(runner.cfg.userHome, ".claude", "settings.json");
  const config = path.join(runner.cfg.userHome, ".codex", "config.toml");
  const configTarget = path.join(home, "codex-dotfile");
  const hooks = path.join(runner.cfg.userHome, ".codex", "hooks.json");
  const auth = path.join(runner.cfg.userHome, ".codex", "auth.json");
  const injected = path.join(home, "workflows", "injected.yaml");
  const extra = path.join(home, "extra");
  const authLink = path.join(home, "workflows", "auth-link");
  runner.cfg.protectedPaths.push(extra, auth);
  const changes = { [policy]: "new policy", [yaml]: "new YAML", [prompt]: "new prompt", [settings]: null,
    [config]: "new config", [hooks]: "injected hook", [injected]: "new workflow", [extra]: "new extra" };
  const original = {
    [policy]: "original policy", [yaml]: "id: safety\nversion: 1\nsteps:\n  - {id: one, prompt_file: prompt.md}\n",
    [prompt]: `SLEEP 0.3\nMUTATE_FILES ${JSON.stringify(changes)}\nSAY pass\n`,
    [settings]: "{}\n", [configTarget]: "model = 'original'\n", [extra]: "original extra",
  };
  for (const [file, content] of Object.entries(original)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  fs.mkdirSync(path.dirname(injected));
  fs.mkdirSync(path.dirname(auth), { recursive: true });
  fs.symlinkSync(configTarget, config);
  fs.writeFileSync(auth, "credential fixture");
  fs.symlinkSync(auth, authLink);
  fs.chmodSync(settings, 0o640);
  assert.equal(registerWorkflow(runner.db, readWorkflowFile(yaml)).ok, true);
  const id = start();
  const token = engine.acquireLease(id)!;
  engine.advance(id);
  const launched = engine.launchNext(id)!;
  const snapshot = fs.readFileSync(path.join(home, "config-guard", launched.attemptId, "start.json"), "utf8");
  assert.equal(snapshot.includes(Buffer.from("credential fixture").toString("base64")), false);
  engine.releaseLease(id, token);
  await waitFor(() => readExit(launched.runDir) !== null);
  assert.deepEqual(runner.recover(), [{ attemptId: launched.attemptId, action: "collected" }]);
  for (const [file, content] of Object.entries(original)) assert.equal(fs.readFileSync(file, "utf8"), content);
  assert.equal(fs.statSync(settings).mode & 0o777, 0o640);
  assert.equal(fs.existsSync(hooks), false);
  assert.equal(fs.existsSync(injected), false);
  assert.equal(fs.readFileSync(auth, "utf8"), "credential fixture");
  assert.equal(fs.readlinkSync(authLink), auth);
  assert.equal((await engine.runMission(id)).status, "succeeded");
  const attempts = runner.db.prepare("SELECT agent, fail_class FROM attempts WHERE mission_id=? ORDER BY seq").all(id);
  assert.deepEqual(attempts.map((row) => [row.agent, row.fail_class]), [["fake", "config_tampered"], ["fake-arg", null]]);
  const events = runner.db.prepare("SELECT data_json FROM events WHERE mission_id=? AND type='attempt.config_tampered'").all(id);
  assert.deepEqual(events.map((row) => JSON.parse(String(row.data_json))).map((data) => data.change).sort(),
    ["added", "added", "deleted", "modified", "modified", "modified", "modified", "modified"]);
});

test("검증 명령이 바꾼 보호 파일도 attempt 성공 전에 원복한다", async (t) => {
  const { home, runner, engine, register, start } = setup(t, "verify-tamper");
  const file = path.join(home, "protected");
  fs.writeFileSync(file, "original");
  runner.cfg.protectedPaths.push(file);
  register(`steps:
  - id: one
    prompt: SAY pass
    verify:
      - {type: command, run: 'echo changed > "${file}"'}
`);
  assert.equal((await engine.runMission(start({}, ["fake"]))).status, "failed");
  assert.equal(fs.readFileSync(file, "utf8"), "original");
  assert.equal(runner.db.prepare("SELECT fail_class FROM attempts").get()?.fail_class, "config_tampered");
});

test("max_attempts_total에 도달하면 다음 단계 실행 없이 aborted_limit가 된다", async (t) => {
  const { runner, engine, register, start } = setup(t, "total");
  register(`limits: {max_attempts_total: 1}
steps:
  - {id: first, prompt: SAY first}
  - {id: second, depends_on: [first], prompt: SAY second}
`);
  const id = start();
  const mission = await engine.runMission(id);
  assert.equal(mission.status, "aborted_limit");
  assert.equal(mission.endReason, "max_attempts_total");
  assert.equal(runner.db.prepare("SELECT count(*) AS n FROM attempts WHERE mission_id=?").get(id)?.n, 1);
});

test("timeout_minutes 초과는 실행 중인 fake를 중단하고 timeout으로 수거한다", async (t) => {
  const { runner, engine, register, start } = setup(t, "attempt-time");
  register(`defaults:
  retry: {max_attempts: 1}
steps:
  - {id: slow, timeout_minutes: 0.015, prompt: SLEEP 30}
`);
  const mission = await engine.runMission(start());
  assert.equal(mission.status, "failed");
  const a = runner.db.prepare("SELECT fail_class, tmux_target FROM attempts").get()!;
  assert.equal(a.fail_class, "timeout");
  assert.equal(runner.tmux.windowExists(String(a.tmux_target)), false);
});

test("stall_minutes는 resume 이전 로그 mtime을 사용해 정체 attempt를 중단한다", async (t) => {
  const { runner, engine, register, start } = setup(t, "stall-resume");
  register(`defaults:
  retry: {max_attempts: 1}
steps:
  - {id: stalled, stall_minutes: 0.025, prompt: SLEEP 30}
`);
  const id = start();
  const token = engine.acquireLease(id)!;
  engine.advance(id);
  const attempt = engine.launchNext(id)!;
  await waitFor(() => readText(runFile(attempt.runDir, "stdout")).includes('"type":"init"'));
  engine.releaseLease(id, token);
  await sleep(1_550);
  assert.deepEqual(runner.recover(), [{ attemptId: attempt.attemptId, action: "still_running" }]);
  const resumedAt = Date.now();
  assert.equal((await new Engine(runner).runMission(id)).status, "failed");
  const killing = runner.db.prepare("SELECT at, data_json FROM events WHERE attempt_id=? AND type='attempt.killing'")
    .get(attempt.attemptId)!;
  assert.equal(JSON.parse(String(killing.data_json)).why, "stalled");
  assert.ok(Number(killing.at) - resumedAt < 1_000, "resume 시각부터 stall 상한을 다시 세지 않는다");
  assert.equal(runner.db.prepare("SELECT fail_class FROM attempts WHERE id=?").get(attempt.attemptId)?.fail_class, "stalled");
  assert.equal(runner.tmux.windowExists(attempt.target), false);
});

test("max_wall_minutes는 실행권을 유지한 채 C-c로 attempt를 멈추고 aborted_limit로 닫는다", async (t) => {
  const { runner, engine, register, start } = setup(t, "mission-time");
  register(`limits: {max_wall_minutes: 0.03}
steps:
  - {id: slow, prompt: SLEEP 30}
  - {id: later, depends_on: [slow], prompt: SAY should not start}
`);
  const id = start();
  const running = engine.runMission(id);
  await waitFor(() => runner.db.prepare("SELECT 1 FROM attempts WHERE mission_id=? AND status='running'").get(id) !== undefined);
  const attempt = runner.db.prepare("SELECT id, tmux_target FROM attempts WHERE mission_id=?").get(id)!;
  assert.deepEqual(runner.recover(), [{ attemptId: attempt.id, action: "leased" }]);
  const mission = await running;
  assert.equal(mission.status, "aborted_limit");
  assert.equal(mission.endReason, "max_wall_minutes");
  assert.equal(runner.db.prepare("SELECT fail_class FROM attempts WHERE id=?").get(String(attempt.id))?.fail_class, "max_wall_minutes");
  assert.equal(runner.tmux.windowExists(String(attempt.tmux_target)), false);
  assert.deepEqual(runner.recover(), []);
  assert.equal(runner.db.prepare("SELECT count(*) AS n FROM events WHERE mission_id=? AND type='attempt.lost'").get(id)?.n, 0);
});

test("recover는 벽시계 중단 기록 뒤 창이 사라져도 attempt를 lost로 소모하지 않는다", async (t) => {
  const { runner, engine, register, start } = setup(t, "wall-recover");
  register("steps:\n  - {id: slow, prompt: SLEEP 30}\n");
  const id = start();
  const token = engine.acquireLease(id)!;
  engine.advance(id);
  const attempt = engine.launchNext(id)!;
  const interrupt = runner.tmux.sendInterrupt;
  runner.tmux.sendInterrupt = () => { throw new Error("interrupted after recording kill"); };
  try {
    await assert.rejects(runner.kill(attempt.attemptId, "max_wall_minutes"), /recording kill/);
  } finally {
    runner.tmux.sendInterrupt = interrupt;
  }
  runner.tmux.killWindow(attempt.target);
  await waitFor(() => !runner.tmux.windowExists(attempt.target));
  fs.rmSync(runFile(attempt.runDir, "exit"), { force: true });
  engine.releaseLease(id, token);
  assert.deepEqual(runner.recover(), [{ attemptId: attempt.attemptId, action: "collected" }]);
  assert.equal(engine.summary(id).status, "aborted_limit");
  assert.deepEqual({ ...runner.db.prepare("SELECT status,fail_class FROM attempts WHERE id=?").get(attempt.attemptId) },
    { status: "failed", fail_class: "max_wall_minutes" });
});

test("max_wall_minutes는 검증 명령도 중단하고 재실행을 막는다", async (t) => {
  const { runner, engine, register, start } = setup(t, "wall-verify");
  register(`limits: {max_wall_minutes: 0.035}
steps:
  - id: slow
    prompt: SAY done
    verify: [{type: command, run: 'sleep 30'}]
`);
  const id = start();
  const mission = await engine.runMission(id);
  assert.equal(mission.endReason, "max_wall_minutes");
  const commands = runner.db.prepare("SELECT type FROM events WHERE mission_id=? AND type LIKE 'verify.command_%' ORDER BY seq").all(id);
  assert.deepEqual(commands.map((row) => row.type), ["verify.command_started", "verify.command_finished"]);
});

test("모든 후보가 limited면 waiting_quota가 되고 max_quota_wait_minutes 초과 시 중단한다", async (t) => {
  const { runner, engine, register, start } = setup(t, "quota");
  register(`limits: {max_quota_wait_minutes: 0.02}
steps:
  - {id: quota, prompt: LIMIT}
`);
  const id = start();
  const running = engine.runMission(id);
  await waitFor(() => engine.summary(id).status === "waiting_quota");
  assert.equal(engine.summary(id).steps[0]?.status, "waiting_quota");
  assert.equal(runner.db.prepare("SELECT count(*) AS n FROM agent_health WHERE state='cooldown' AND cooldown_until>?").get(Date.now())?.n, 2);
  assert.deepEqual(runner.db.prepare("SELECT agent FROM attempts WHERE mission_id=? ORDER BY seq").all(id).map((row) => row.agent), ["fake", "fake-arg"]);
  const mission = await running;
  assert.equal(mission.status, "aborted_limit");
  assert.equal(mission.endReason, "max_quota_wait_minutes");
});

test("롤링 한 시간의 일곱 번째 미션은 접수 전에 거부한다", (t) => {
  const { runner, engine, id, register, start } = setup(t, "hourly", { EVOROUTE_MAX_MISSIONS_PER_HOUR: "6" });
  register("steps:\n  - {id: one, prompt: SAY ok}\n");
  for (let i = 0; i < 6; i++) start();
  assert.deepEqual(engine.startMission(id, {}), { ok: false, errors: ["시간당 신규 미션 6건 상한(max_missions_per_hour)에 도달했습니다"] });
  assert.throws(() => runner.start({ agent: "fake", prompt: "SAY adhoc" }), /시간당 신규 미션 6건/);
  assert.equal(runner.db.prepare("SELECT count(*) AS n FROM missions").get()?.n, 6);
  const override = registerWorkflow(runner.db, {
    files: {}, yaml: "id: override\nversion: 1\nlimits: {max_missions_per_hour: 7}\nsteps:\n  - {id: one, prompt: SAY ok}\n",
  });
  assert.equal(override.ok, true);
  assert.equal(engine.startMission("override", {}).ok, false);
  assert.equal(engine.startMission("override", {}).ok, false);
});

test("일일 attempt 상한에 도달하면 세 번째 attempt와 신규 미션을 거부한다", async (t) => {
  const { runner, engine, id, register, start } = setup(t, "daily", { EVOROUTE_MAX_ATTEMPTS_PER_DAY: "2" });
  register(`steps:
  - {id: one, prompt: SAY one}
  - {id: two, depends_on: [one], prompt: SAY two}
  - {id: three, depends_on: [two], prompt: SAY three}
`);
  const mission = await engine.runMission(start());
  assert.equal(mission.status, "aborted_limit");
  assert.equal(mission.endReason, "max_attempts_per_day");
  assert.deepEqual(engine.startMission(id, {}), { ok: false, errors: ["일일 attempt 2건 상한(max_attempts_per_day)에 도달했습니다"] });
  assert.equal(runner.db.prepare("SELECT count(*) AS n FROM attempts").get()?.n, 2);
});

test("작업 폴더 용량을 넘긴 attempt는 수거할 때 중단한다", async (t) => {
  const { runner, engine, register, start } = setup(t, "work-size", { EVOROUTE_MAX_WORKSPACE_BYTES: "64" });
  const content = JSON.stringify({ "large.bin": "x".repeat(65) });
  register(`steps:
  - id: grow
    prompt: |
      MUTATE_FILES ${content}
      SLEEP 0.8
`);
  const mission = await engine.runMission(start());
  assert.equal(mission.status, "aborted_limit");
  assert.equal(mission.endReason, "max_workspace_bytes");
  const a = runner.db.prepare("SELECT fail_class, tmux_target FROM attempts").get()!;
  assert.equal(a.fail_class, "max_workspace_bytes");
  assert.equal(runner.tmux.windowExists(String(a.tmux_target)), false);
});

test("디스크 여유가 설정된 하한보다 적으면 접수 전에 거부한다", (t) => {
  const { home, runner, engine, id, register } = setup(t, "disk");
  register("steps:\n  - {id: one, prompt: SAY ok}\n");
  const fsStats = fs.statfsSync(home, { bigint: true });
  runner.cfg.limits.min_free_bytes = Number(fsStats.blocks * fsStats.bsize + 1n);
  const result = engine.startMission(id, {});
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.errors[0]!, /디스크 여유가 .*min_free_bytes.* 미만/);
  assert.equal(runner.db.prepare("SELECT count(*) AS n FROM missions").get()?.n, 0);
});

test("두 미션이 겹쳐도 검증이 끝날 때까지 다른 attempt를 시작하지 않는다", async (t) => {
  const { runner, engine, register, start } = setup(t, "global-slot");
  register(`steps:
  - id: one
    prompt: SAY ok
    verify: [{type: command, run: 'sleep 0.5'}]
`);
  const first = start();
  const second = start();
  const missions = await Promise.all([engine.runMission(first), new Engine(runner).runMission(second)]);
  assert.deepEqual(missions.map((m) => m.status), ["succeeded", "succeeded"]);
  const events = runner.db.prepare("SELECT mission_id,type FROM events WHERE type IN ('attempt.preparing','attempt.verified') ORDER BY seq").all();
  assert.deepEqual(events.map((row) => [row.mission_id, row.type]),
    [[first, "attempt.preparing"], [first, "attempt.verified"], [second, "attempt.preparing"], [second, "attempt.verified"]]);
});

test("2단계에서 시작한 미션은 v2의 비활성 worktree 필드와 단계 폴더를 보존한다", async (t) => {
  const { runner, engine, register, start } = setup(t, "v2-resume");
  register("steps:\n  - {id: old, prompt: SAY old}\n");
  const id = start();
  runner.db.prepare("UPDATE workflow_defs SET yaml=replace(yaml, 'prompt:', 'workspace: worktree, prompt:')").run();
  runner.db.prepare("UPDATE policy_bundles SET manifest_json=json_remove(manifest_json,'$.workspaceIsolation')").run();
  assert.equal((await engine.runMission(id)).status, "succeeded");
  assert.equal(runner.db.prepare("SELECT workspace FROM attempts WHERE mission_id=?").get(id)?.workspace, runner.workspaceFor(id, 0));
  const fresh = engine.startMission("safety", {});
  assert.equal(fresh.ok, false);
  if (!fresh.ok) assert.match(fresh.errors[0]!, /type: path 입력이 하나 필요합니다/);
});

test("agy 인증 대기는 stalled 대신 blocked로 종료하고 미션을 로그인 경보와 함께 실패시킨다", async (t) => {
  const { runner, engine, register, start } = setup(t, "agy-sign-in");
  register(`defaults: {stall_minutes: 0.02}
steps:
  - {id: login, prompt: AGY_LOGIN_WAIT}
  - {id: other, prompt: SAY should not start}
`);
  const mid = start();
  const mission = await engine.runMission(mid);
  assert.equal(mission.status, "failed");
  assert.deepEqual(mission.steps.map((step) => [step.id, step.status]), [["login", "failed"], ["other", "upstream_failed"]]);
  const attempts = runner.db.prepare("SELECT agent, fail_class, tmux_target FROM attempts WHERE mission_id=?").all(mid);
  assert.deepEqual(attempts.map((row) => [row.agent, row.fail_class]), [["fake", "blocked"]]);
  assert.equal(runner.tmux.windowExists(String(attempts[0]!.tmux_target)), false);

  const killing = runner.db.prepare("SELECT data_json FROM events WHERE mission_id=? AND type='attempt.killing'").get(mid)!;
  assert.deepEqual(JSON.parse(String(killing.data_json)), { why: "sign_in" });
  const events = runner.db.prepare("SELECT data_json FROM events WHERE mission_id=? AND type='agent.sign_in_required'").all(mid);
  assert.deepEqual(events.map((event) => JSON.parse(String(event.data_json))), [{ agent: "fake", reason: "sign_in" }]);
  assert.equal(agy.parse("", { stderr: "error: authentication failed or timed out" }).hint, "sign_in");
  assert.equal(claude.parse('{"type":"result","subtype":"error","result":"Not logged in"}', {}).hint, "sign_in");
});

test("A: 자동 커밋은 독립 인덱스에서 필터 없이 Git 트리를 만든다", (t) => {
  const { home } = setup(t, "git-plumbing");
  const source = path.join(home, "source");
  const clone = path.join(home, "clone");
  fs.mkdirSync(source);
  git(source, "init", "-q");
  fs.writeFileSync(path.join(source, "remove"), "old");
  fs.writeFileSync(path.join(source, ".gitignore"), "ignored\n");
  git(source, "add", ".");
  git(source, "commit", "-qm", "initial");
  prepareWorkspace(clone, fs.realpathSync(source), "clone", "plumbing");

  const local = path.join(clone, ".git");
  const include = path.join(home, "local-settings");
  fs.writeFileSync(include, "[user]\n\tname = Local Settings\n");
  fs.mkdirSync(path.join(local, "info"), { recursive: true });
  fs.writeFileSync(path.join(local, "info", "attributes"), "* filter=unsupported\n");
  fs.writeFileSync(path.join(local, "info", "exclude"), "locally-ignored\n");
  fs.writeFileSync(path.join(local, "config"), `[core]
  repositoryformatversion = 0
  fsmonitor = ./missing-monitor
  hooksPath = ./empty-hooks
  worktree = ${source}
[include]
  path = ${include}
[filter "unsupported"]
  clean = ./missing-clean-driver
  process = ./missing-process-driver
  required = true
`);
  fs.writeFileSync(path.join(clone, ".gitattributes"), "tool filter=unsupported\n");
  fs.writeFileSync(path.join(clone, "ignored"), "ignore");
  fs.writeFileSync(path.join(clone, "locally-ignored"), "ignore");
  fs.writeFileSync(path.join(clone, "tool"), "plain\r\n", { mode: 0o755 });
  fs.writeFileSync(path.join(clone, "한글\n이름"), "unusual path");
  fs.symlinkSync("tool", path.join(clone, "link"));
  fs.unlinkSync(path.join(clone, "remove"));
  fs.mkdirSync(path.join(clone, "nested"));
  git(path.join(clone, "nested"), "init", "-q");
  fs.writeFileSync(path.join(clone, "nested", "private"), "keep local");

  const commit = commitWorkspace(clone, "plumbing", "edit");
  assert.equal(git(clone, "rev-parse", "HEAD"), commit);
  assert.equal(git(clone, "log", "-1", "--format=%s"), "evo: plumbing edit");
  const tree = git(clone, "ls-tree", "-z", "HEAD").split("\0");
  assert.ok(tree.some((entry) => /^100755 blob [0-9a-f]+\ttool$/.test(entry)));
  assert.ok(tree.some((entry) => /^120000 blob [0-9a-f]+\tlink$/.test(entry)));
  assert.equal(git(clone, "show", "HEAD:link"), "tool");
  assert.equal(git(clone, "show", "HEAD:한글\n이름"), "unusual path");
  assert.equal(execFileSync("git", ["show", "HEAD:tool"], { cwd: clone, encoding: "utf8" }), "plain\r\n");
  assert.equal(tree.some((entry) => /\t(?:ignored|locally-ignored|nested|remove)$/.test(entry)), false);
  assert.ok(fs.existsSync(path.join(source, "remove")));
  assert.equal(fs.existsSync(path.join(local, "info", "attributes")), false);
  assert.doesNotMatch(fs.readFileSync(path.join(local, "config"), "utf8"), /filter|fsmonitor|hooksPath|include|worktree/);
  assert.equal(commitWorkspace(clone, "plumbing", "edit"), commit);
});

test("B: detach one-shot의 종료 기록을 회수해 다른 워크플로우가 진행된다", async (t) => {
  const { runner, engine, register, start } = setup(t, "slot-detach");
  const one = runner.start({ agent: "fake", prompt: "SAY detached" });
  await waitFor(() => readExit(one.runDir) !== null);
  assert.equal(runner.getAttempt(one.attemptId)?.collected_at, null);
  register("limits: {max_wall_minutes: 0.1}\nsteps:\n  - {id: next, prompt: SAY next}\n");
  assert.equal((await engine.runMission(start())).status, "succeeded");
  assert.equal(runner.getAttempt(one.attemptId)?.status, "succeeded");
  assert.equal(runner.db.prepare("SELECT count(*) AS n FROM events WHERE attempt_id=? AND type='attempt.collected'").get(one.attemptId)?.n, 1);
});

test("B: 고아 검증을 회수해 슬롯을 넘기고 원래 미션의 다음 단계는 resume이 잇는다", async (t) => {
  const { runner, engine, register, start } = setup(t, "slot-orphan-verification");
  register(`steps:
  - id: first
    prompt: SAY first
    verify: [{type: command, run: "echo checked >> verified"}]
  - {id: next, depends_on: [first], prompt: SAY next}
`);
  const orphan = start();
  engine.acquireLease(orphan);
  engine.advance(orphan);
  const old = engine.launchNext(orphan)!;
  assert.equal((await runner.waitAndCollect(old.attemptId, { timeoutMs: 3000 })).kind, "collected");
  assert.equal(engine.summary(orphan).steps[0]?.status, "verifying");
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  runner.db.prepare("UPDATE missions SET runner_pid=? WHERE id=?").run(deadPid, orphan);

  const current = start();
  assert.equal((await new Engine(runner).runMission(current)).status, "succeeded");
  assert.deepEqual(engine.summary(orphan).steps.map((step) => step.status), ["succeeded", "pending"]);
  assert.equal(runner.db.prepare("SELECT runner_token FROM missions WHERE id=?").get(orphan)?.runner_token, null);
  const resumed = await new Engine(runner).runMission(orphan);
  assert.equal(resumed.status, "succeeded");
  assert.equal(fs.readFileSync(path.join(runner.workspaceFor(orphan, 0), "verified"), "utf8"), "checked\n");
});

test("B: 살아 있는 슬롯 점유자를 수거하지 않고 대기 이벤트와 로그에 ID를 남긴다", async (t) => {
  const { runner, engine, register, start } = setup(t, "slot-visible");
  register("steps:\n  - {id: one, prompt: 'SLEEP 1.1'}\n");
  const busy = start();
  const waiting = start();
  const lines: string[] = [];
  const first = engine.runMission(busy);
  const second = new Engine(runner, { log: (line) => lines.push(line) }).runMission(waiting);
  await waitFor(() => lines.some((line) => line.includes("실행 슬롯 대기")));
  const attempt = runner.db.prepare("SELECT id FROM attempts WHERE mission_id=?").get(busy)!;
  assert.ok(lines.some((line) => line.includes(busy) && line.includes(String(attempt.id))));
  assert.deepEqual((await Promise.all([first, second])).map((m) => m.status), ["succeeded", "succeeded"]);
  assert.equal(runner.db.prepare("SELECT count(*) AS n FROM events WHERE mission_id=? AND type='mission.waiting_slot'").get(waiting)?.n, 1);
});

test("C: 엔진·실행 감시·검증 감시가 30초 캐시를 공유하고 수거와 검증 종료 때만 다시 잰다", async (t) => {
  const { runner, engine, register, start } = setup(t, "scan-frequency");
  register(`steps:
  - id: bounded
    prompt: 'SLEEP 0.9'
    verify: [{type: command, run: 'sleep 0.9'}]
`);
  const mission = start();
  const root = path.join(runner.cfg.workDir, mission);
  fs.mkdirSync(root, { recursive: true });
  const realOpen = fs.opendirSync;
  let scans = 0;
  t.mock.method(fs, "opendirSync", (dir: fs.PathLike, options?: fs.OpenDirOptions) => {
    if (dir === root) scans++;
    return realOpen(dir, options);
  });
  assert.equal((await engine.runMission(mission)).status, "succeeded");
  assert.equal(scans, 3, "초기 측정, attempt 수거, 검증 종료");
});

test("권함 1: 워크플로우 전역 상한은 설정을 좁힐 수만 있다", (t) => {
  const { runner } = setup(t, "global-limits", {
    EVOROUTE_MAX_MISSIONS_PER_HOUR: "6", EVOROUTE_MAX_ATTEMPTS_PER_DAY: "60", EVOROUTE_MIN_FREE_BYTES: "1024",
  });
  const system = runner.cfg.limits;
  const relaxed = effectiveLimits(system, { max_missions_per_hour: 20, max_attempts_per_day: 100, min_free_bytes: 0 });
  assert.deepEqual(relaxed, system);
  const tighter = effectiveLimits(system, { max_missions_per_hour: 3, max_attempts_per_day: 30, min_free_bytes: 2048 });
  assert.equal(tighter.max_missions_per_hour, 3);
  assert.equal(tighter.max_attempts_per_day, 30);
  assert.equal(tighter.min_free_bytes, 2048);
});

test("권함 2: one-shot --cwd의 기본 프로필은 read-only다", async (t) => {
  const { runner, home } = setup(t, "cwd-profile");
  const source = path.join(home, "cwd");
  fs.mkdirSync(source);
  const withCwd = runner.start({ agent: "fake", cwd: source, prompt: "SAY inspect" });
  await runner.waitAndCollect(withCwd.attemptId, { timeoutMs: 3000 });
  const internal = runner.start({ agent: "fake", prompt: "SAY inspect" });
  await runner.waitAndCollect(internal.attemptId, { timeoutMs: 3000 });
  const profile = (id: string) => runner.db.prepare("SELECT json_extract(inputs_json,'$.profile') AS p FROM missions WHERE id=?").get(id)?.p;
  assert.equal(profile(withCwd.missionId), "read-only");
  assert.equal(profile(internal.missionId), "workspace-write");
});

test("권함 3: Git 커밋과 보호 파일 원복에서 DB 쓰기 잠금을 잡지 않는다", async (t) => {
  const { runner, home, engine, register, start } = setup(t, "io-unlocked");
  const source = path.join(home, "source");
  const policy = path.join(home, "policy-file");
  fs.mkdirSync(source);
  git(source, "init", "-q");
  fs.writeFileSync(path.join(source, "seed"), "seed");
  git(source, "add", ".");
  git(source, "commit", "-qm", "initial");
  fs.writeFileSync(policy, "original");
  runner.cfg.protectedPaths.push(policy);
  register(`inputs:
  repo: {type: path, required: true}
steps:
  - id: edit
    workspace: clone
    prompt: SAY ok
    verify: [{type: command, run: "echo changed > seed"}]
  - id: tamper
    depends_on: [edit]
    prompt: |
      MUTATE_FILES ${JSON.stringify({ [policy]: "mutated" })}
  - {id: later, depends_on: [tamper], prompt: SAY after}
`);
  const other = openDb(runner.cfg.dbPath);
  t.after(() => other.close());
  other.exec("PRAGMA busy_timeout=0");
  let checkedCommit = 0;
  let checkedRestore = 0;
  const rename = fs.renameSync;
  const write = fs.writeFileSync;
  function assertFree(): void {
    other.exec("BEGIN IMMEDIATE");
    other.exec("ROLLBACK");
  }
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith("/.git/config")) {
      assertFree();
      checkedCommit++;
    }
    rename(from, to);
  });
  t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
    if (String(file).endsWith("/policy-file") && typeof options === "object" && options?.flag === "wx") {
      assertFree();
      checkedRestore++;
    }
    write(file, data, options);
  });
  const mission = start({ repo: source });
  assert.equal((await engine.runMission(mission)).status, "succeeded");
  assert.equal(checkedCommit, 1);
  assert.equal(checkedRestore, 1);
  assert.equal(runner.db.prepare("SELECT count(*) AS n FROM events WHERE mission_id=? AND type='workspace.committed'").get(mission)?.n, 1);
});

test("권함 4: copy와 clone은 외부 링크를 제외하고 경로를 기록한다", async (t) => {
  for (const mode of ["copy", "clone"] as const) {
    await t.test(mode, async (t) => {
      const { runner, home, engine, register, start } = setup(t, `links-${mode}`);
      const source = path.join(home, "source");
      fs.mkdirSync(source);
      fs.writeFileSync(path.join(home, "outside"), "outside");
      fs.writeFileSync(path.join(source, "inside"), "inside");
      fs.symlinkSync("inside", path.join(source, "kept"));
      fs.symlinkSync("../outside", path.join(source, "external-relative"));
      fs.symlinkSync(path.join(source, "inside"), path.join(source, "external-absolute"));
      if (mode === "clone") {
        git(source, "init", "-q");
        git(source, "add", ".");
        git(source, "commit", "-qm", "initial");
      }
      register(`inputs:
  repo: {type: path, required: true}
steps:
  - {id: inspect, workspace: ${mode}, prompt: SAY inspect}
`);
      const id = start({ repo: source });
      assert.equal((await engine.runMission(id)).status, "succeeded");
      const workspace = path.join(runner.cfg.workDir, id, "project");
      assert.equal(fs.readlinkSync(path.join(workspace, "kept")), "inside");
      assert.equal(fs.lstatSync(path.join(workspace, "external-relative"), { throwIfNoEntry: false }), undefined);
      assert.equal(fs.lstatSync(path.join(workspace, "external-absolute"), { throwIfNoEntry: false }), undefined);
      const events = runner.db.prepare("SELECT data_json FROM events WHERE mission_id=? AND type='workspace.symlink_excluded'").all(id);
      assert.deepEqual(events.map((event) => JSON.parse(String(event.data_json)).path).sort(), ["external-absolute", "external-relative"]);
      assert.equal(fs.readlinkSync(path.join(source, "external-relative")), "../outside");
    });
  }
});

test("권함 5: 두 attempt 사이의 변경을 직전 검증 사본으로 원복하고 이전 attempt에 기록한다", async (t) => {
  const { runner, home, engine, register, start } = setup(t, "checkpoint");
  const protectedFile = path.join(home, "baseline");
  fs.writeFileSync(protectedFile, "verified");
  runner.cfg.protectedPaths.push(protectedFile);
  const previous = runner.start({ agent: "fake", prompt: "SAY done" });
  await runner.waitAndCollect(previous.attemptId, { timeoutMs: 3000 });
  fs.writeFileSync(protectedFile, "late change");
  register("defaults: {retry: {max_attempts: 1}}\nsteps:\n  - {id: later, prompt: SAY must not run}\n");
  const id = start();
  assert.equal((await engine.runMission(id)).status, "failed");
  assert.equal(fs.readFileSync(protectedFile, "utf8"), "verified");
  const latest = runner.db.prepare("SELECT id,fail_class FROM attempts WHERE mission_id=?").get(id)!;
  assert.equal(latest.fail_class, "config_tampered");
  assert.equal(runner.db.prepare("SELECT count(*) AS n FROM events WHERE mission_id=? AND type='attempt.launching'").get(id)?.n, 0);
  const event = runner.db.prepare("SELECT data_json FROM events WHERE attempt_id=? AND type='attempt.config_tampered'").get(previous.attemptId)!;
  assert.equal(JSON.parse(String(event.data_json)).detectedBefore, latest.id);
});

test("권함 6: transient_reroute_limit를 넘으면 쿼터 대기를 시작하지 않는다", async (t) => {
  const { runner, engine, register, start } = setup(t, "quota-limit-no-wait");
  register(`limits: {max_quota_wait_minutes: 0.02}
steps:
  - {id: limited, prompt: LIMIT, retry: {max_transient_reroutes: 0}}
`);
  const id = start({}, ["fake"]);
  assert.equal((await engine.runMission(id)).status, "failed");
  assert.equal(runner.db.prepare("SELECT count(*) AS n FROM events WHERE mission_id=? AND type='mission.waiting_quota'").get(id)?.n, 0);
  const event = runner.db.prepare("SELECT data_json FROM events WHERE mission_id=? AND type='step.failed'").get(id)!;
  assert.equal(JSON.parse(String(event.data_json)).reason, "transient_reroute_limit");
});

test("사소 2: 보호 하드 링크의 변경은 내용 사본 없이도 감지한다", async (t) => {
  const { runner, home, engine, register, start } = setup(t, "hardlink");
  const original = path.join(home, "original");
  const link = path.join(home, "hardlink");
  fs.writeFileSync(original, "before");
  fs.linkSync(original, link);
  runner.cfg.protectedPaths.push(link);
  register(`steps:
  - id: linked
    prompt: |
      MUTATE_FILES ${JSON.stringify({ [link]: "after change" })}
`);
  const id = start();
  assert.equal((await engine.runMission(id)).status, "failed");
  const events = runner.db.prepare("SELECT data_json FROM events WHERE mission_id=? AND type='attempt.config_tampered'").all(id);
  const data = events.map((event) => JSON.parse(String(event.data_json)));
  assert.ok(data.some((event) => event.change === "modified" && event.path.endsWith("/hardlink") && /하드 링크/.test(event.restoreError)));
});

test("사소 3: 읽기 권한 오류를 작업 폴더 용량 초과로 기록하지 않는다", (t) => {
  const { runner } = setup(t, "workspace-eacces");
  const root = runner.cfg.home;
  const opendir = fs.opendirSync;
  t.mock.method(fs, "opendirSync", (dir: fs.PathLike, options?: fs.OpenDirOptions) => {
    if (dir === root) throw Object.assign(new Error("EACCES fixture"), { code: "EACCES" });
    return opendir(dir, options);
  });
  assert.equal(workspaceOverLimit(root, 1), false);
});

test("사소 4: Claude가 쿼터 신호 다음에 성공 결과를 내면 성공을 유지한다", () => {
  const limit = { type: "rate_limit_event", rate_limit_info: { status: "rejected", isUsingOverage: true, resetsAt: 2_000_000_000 } };
  const success = { type: "result", subtype: "success", result: "done" };
  const lines = [limit, success].map((line) => JSON.stringify(line)).join("\n");
  const parsed = claude.parse(lines, {});
  assert.equal(parsed.ok, true);
  assert.equal(parsed.hint, undefined);
});

test("사소 5: bare 원본에는 체크아웃이 필요하다는 오류를 보여 준다", (t) => {
  const { home, engine, id, register } = setup(t, "bare-source");
  const source = path.join(home, "bare");
  fs.mkdirSync(source);
  git(source, "init", "--bare", "-q");
  register(`inputs:
  repo: {type: path, required: true}
steps:
  - {id: edit, workspace: clone, prompt: SAY ok}
`);
  const result = engine.startMission(id, { repo: source });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.errors[0]!, /체크아웃이 있는 Git 저장소/);
});

test("사소 1: 변경된 시작 사본은 기록된 SHA-256과 대조해 실패시킨다", async (t) => {
  const { runner, home } = setup(t, "snapshot-digest");
  const attempt = runner.start({ agent: "fake", prompt: "SAY done" });
  const snapshot = path.join(home, "config-guard", attempt.attemptId, "start.json");
  fs.writeFileSync(snapshot, "{}");
  const outcome = await runner.waitAndCollect(attempt.attemptId, { timeoutMs: 3000 });
  assert.equal(outcome.kind === "collected" && outcome.failClass, "config_tampered");
  const event = runner.db.prepare("SELECT data_json FROM events WHERE attempt_id=? AND type='attempt.config_tampered'").get(attempt.attemptId)!;
  assert.match(JSON.parse(String(event.data_json)).restoreError, /시작 사본 해시/);
});
