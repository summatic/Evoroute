import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ApiServer } from "../src/daemon/api.js";
import { agy } from "../src/adapters/agy.js";
import { codex } from "../src/adapters/codex.js";
import { keychainService, loadConfig } from "../src/config.js";
import { restoreConfig, snapshotConfig } from "../src/runner/config-guard.js";
import { candidateHealth, markSignInUnavailable } from "../src/runner/quota.js";
import { agentEnvironment } from "../src/runner/agent-env.js";
import { readSlackTokens } from "../src/slack/tokens.js";
import { makeRunner, waitFor } from "./helpers.js";

/** 한 사용자가 인스턴스를 여러 개 띄울 때 계정·키체인·샌드박스를 나누는 설정 */

function homeWith(t: TestContext, config?: object): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-instance-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  if (config) fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });
  return home;
}

test("설정이 없으면 계정 폴더·키체인 이름·샌드박스가 기존과 같다", (t) => {
  // 셸의 CLAUDE_CONFIG_DIR·CODEX_HOME은 전과 같이 에이전트에 넘기지 않는다.
  const cfg = loadConfig({ HOME: "/h", EVOROUTE_HOME: homeWith(t), CLAUDE_CONFIG_DIR: "/shell/claude", CODEX_HOME: "/shell/codex" });
  assert.deepEqual(cfg.accounts, {});
  assert.equal(cfg.externalSandbox, false);
  assert.deepEqual((["slack", "google", "groq"] as const).map((name) => keychainService(cfg, name)), ["evoroute-slack", "evoroute-google", "evoroute-groq"]);
  const user = process.env.USER;
  t.after(() => user === undefined ? delete process.env.USER : process.env.USER = user);
  process.env.USER = "someone";
  assert.deepEqual(Object.keys(agentEnvironment(cfg.userHome, cfg.accounts)), ["HOME", "USER", "PATH", "LANG"]);
  assert.equal(agentEnvironment(cfg.userHome).USER, "someone");
  delete process.env.USER;
  assert.deepEqual(Object.keys(agentEnvironment(cfg.userHome, cfg.accounts)), ["HOME", "PATH", "LANG"]);
});

test("accounts와 keychain_prefix는 파일에서 읽고 환경변수가 우선한다", (t) => {
  const home = homeWith(t, { accounts: { claude_config_dir: "/file/claude", codex_home: "/file/codex" }, keychain_prefix: "evoroute-work" });
  const cfg = loadConfig({ HOME: "/h", EVOROUTE_HOME: home, EVOROUTE_CODEX_HOME: "/env/codex" });
  const env = agentEnvironment(cfg.userHome, cfg.accounts);
  assert.equal(env.CLAUDE_CONFIG_DIR, "/file/claude");
  assert.equal(env.CODEX_HOME, "/env/codex");
  assert.equal(keychainService(cfg, "slack"), "evoroute-work-slack");
});

test("상대 경로, 모르는 키, 잘못된 이름과 파일의 external_sandbox는 거부한다", (t) => {
  for (const [config, message] of [
    [{ accounts: { claude_config_dir: "rel" } }, /절대 경로/],
    [{ accounts: { gemini: "/x" } }, /모르는 키/],
    [{ keychain_prefix: "-s x" }, /keychain_prefix/],
    [{ external_sandbox: true }, /모르는 키/],
  ] as const) {
    assert.throws(() => loadConfig({ HOME: "/h", EVOROUTE_HOME: homeWith(t, config) }), message);
  }
});

test("Slack 토큰은 지정한 키체인 서비스에서 읽는다", async () => {
  const seen: string[] = [];
  const result = await readSlackTokens({ platform: "darwin", service: "evoroute-work-slack", exec: async (args) => {
    seen.push(args[args.indexOf("-s") + 1]!);
    return args.includes("app-token") ? "xapp-1\n" : "xoxb-1\n";
  } });
  assert.ok(result.ok);
  assert.deepEqual(seen, ["evoroute-work-slack", "evoroute-work-slack"]);
});

test("바깥 샌드박스 안에서는 Codex 자체 샌드박스를 켜지 않는다", () => {
  const base = { promptText: "x", cwd: "/w", runDir: "/r", externalSandbox: true };
  for (const profile of ["read-only", "workspace-write"] as const) {
    const { argv } = codex.build({ ...base, profile });
    assert.deepEqual(argv.slice(argv.indexOf("-s"), -1), ["-s", "danger-full-access"]);
  }
  assert.ok(codex.build({ ...base, profile: "full" }).argv.includes("--dangerously-bypass-approvals-and-sandbox"));
});

test("바깥 샌드박스 안에서는 Antigravity 자체 샌드박스를 켜지 않는다", () => {
  const base = { promptText: "x", cwd: "/w", runDir: "/r" };
  for (const [profile, inside, outside] of [
    ["read-only", "plan", "plan"],
    ["workspace-write", "accept-edits", "accept-edits"],
    ["full", "accept-edits", "auto"],
  ] as const) {
    const args = (externalSandbox: boolean) => agy.build({ ...base, profile, externalSandbox }).argv.slice(3, -2);
    assert.deepEqual(args(true), ["--mode", inside, "--settings", '{"enableTerminalSandbox":false}']);
    assert.deepEqual(args(false), ["--mode", outside]);
  }
});

test("Antigravity가 권한 거부로 답 없이 끝나면 SUCCESS여도 permission 실패다", () => {
  const parse = (response: string) => agy.parse(JSON.stringify({
    event: "result",
    result: { status: "SUCCESS", response, denied_actions: [{ action: "command" }] },
  }), { stderr: "" });
  const refused = parse("");
  assert.equal(refused.ok, false);
  assert.equal(refused.hint, "permission");
  assert.equal(parse("답").ok, true);
});

test("설정 변조 검사는 지정한 계정 폴더를 지키고, 바깥 샌드박스면 사람이 함께 쓰는 설정을 되돌리지 않는다", (t) => {
  for (const external of [false, true]) {
    const codexHome = homeWith(t);
    const file = path.join(codexHome, "config.toml");
    fs.writeFileSync(file, "before");
    const { runner, cleanup } = makeRunner(`accounts-${external}`, { EVOROUTE_CODEX_HOME: codexHome, ...(external ? { EVOROUTE_EXTERNAL_SANDBOX: "1" } : {}) });
    t.after(cleanup);
    const hash = snapshotConfig(runner.cfg, runner.db, "attempt");
    fs.writeFileSync(file, "after");
    const changes = restoreConfig(runner.cfg, "attempt", hash);
    assert.equal(changes.length, external ? 0 : 1);
    assert.equal(fs.readFileSync(file, "utf8"), external ? "after" : "before");
  }
});

test("tmux에서 실행한 에이전트가 이 인스턴스의 계정 폴더를 받는다", async (t) => {
  const bin = homeWith(t);
  fs.writeFileSync(path.join(bin, "codex"), `#!/bin/sh
cat >/dev/null
printf '{"type":"item.completed","item":{"type":"agent_message","text":"%s|%s"}}\\n{"type":"turn.completed"}\\n' "$CODEX_HOME" "$CLAUDE_CONFIG_DIR"
`, { mode: 0o700 });
  const previous = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previous}`;
  t.after(() => { process.env.PATH = previous; });
  const { runner, cleanup } = makeRunner("account-env", { EVOROUTE_CODEX_HOME: "/work/codex", EVOROUTE_CLAUDE_CONFIG_DIR: "/work/claude" });
  t.after(cleanup);
  const started = runner.start({ agent: "codex", prompt: "x", timeoutMs: 20_000 });
  await waitFor(() => fs.existsSync(path.join(started.runDir, "exit.json")), 15_000);
  assert.match(fs.readFileSync(path.join(started.runDir, "stream.jsonl"), "utf8"), /"\/work\/codex\|\/work\/claude"/);
});

test("로그인한 뒤 에이전트 하나만 다시 확인해 비가용 표시를 푼다", async (t) => {
  const bin = homeWith(t);
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh
[ "$1" = --version ] && echo 1.2.3 && exit
cat >/dev/null
[ -e "$CLAUDE_CONFIG_DIR/login" ] || { echo "authentication required" >&2; exit 1; }
echo '{"type":"result","subtype":"success","result":"ok"}'
`, { mode: 0o700 });
  const previous = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previous}`;
  t.after(() => { process.env.PATH = previous; });
  const account = homeWith(t);
  const { runner, cleanup } = makeRunner("probe", { EVOROUTE_CLAUDE_CONFIG_DIR: account });
  const token = "a".repeat(64);
  const api = new ApiServer({ runner, token, version: "0", port: 0 });
  const port = await api.listen();
  t.after(async () => { await api.close(); cleanup(); });
  const probe = (agent: string, headers: Record<string, string> = { "x-evoroute-token": token }) =>
    fetch(`http://127.0.0.1:${port}/api/agents/${agent}/probe`, { method: "POST", headers });
  const unavailable = () => candidateHealth(runner.db, "claude", null, {}, Date.now()).unavailable;

  markSignInUnavailable(runner.db, "claude", Date.now());
  assert.equal((await probe("claude", {})).status, 401);
  assert.equal((await probe("fake")).status, 404);
  assert.equal((await (await probe("claude")).json() as { failure: string }).failure, "sign_in");
  assert.equal(unavailable(), true);
  fs.writeFileSync(path.join(account, "login"), "");
  assert.equal((await (await probe("claude")).json() as { state: string }).state, "ok");
  assert.equal(unavailable(), false);
});
