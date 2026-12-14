import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { getAdapter, REAL_AGENTS } from "../src/adapters/index.js";
import { parsePatterns } from "../src/adapters/patterns.js";
import { openDb } from "../src/db/db.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("doctor --probe는 CLI마다 한 번씩 점검하고 두 번째 연속 실패에서 비가용, 성공하면 다시 가용으로 기록한다", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-test-doctor-"));
  const bin = path.join(home, "bin");
  const trace = path.join(home, "trace");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(bin);
  for (const name of REAL_AGENTS) {
    fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const agent = ${JSON.stringify(name)};
const version = process.argv.includes("--version");
const mode = fs.readFileSync(path.join(process.env.HOME, "mode"), "utf8");
fs.appendFileSync(path.join(process.env.HOME, "trace"), agent + (version ? ":version" : ":run") + "\\n");
if (version) {
  console.log(agent + " 1.2.3");
} else {
  if (process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.PROBE_SECRET) process.exit(4);
  const prompt = agent === "agy" ? process.argv.at(-1) : fs.readFileSync(0, "utf8");
  if (!prompt.includes("word ok")) process.exit(3);
  if (mode === "limit" && agent === "codex") {
    console.log(JSON.stringify({ type: "turn.failed", error: { message: "rate_limit" } }));
    process.exit(1);
  }
  if (mode === "fail") {
    console.error(agent === "agy" ? "waiting for authentication (timeout 60s)" : "authentication required");
    if (agent === "agy") setInterval(() => {}, 1000);
    else process.exit(1);
  } else {
    const text = mode === "different" ? "Ok." : "ok";
    const events = {
      claude: [{ type: "result", subtype: "success", result: text }],
      codex: [{ type: "item.completed", item: { type: "agent_message", text } }, { type: "turn.completed" }],
      agy: [{ event: "result", result: { status: "SUCCESS", response: text } }],
    };
    for (const e of events[agent]) console.log(JSON.stringify(e));
  }
}
`, { mode: 0o700 });
  }
  const data = path.join(home, "data");
  const call = (mode: string, enabled = true) => {
    fs.writeFileSync(trace, "");
    fs.writeFileSync(path.join(home, "mode"), mode);
    const result = spawnSync(process.execPath, [cli, "doctor", ...(enabled ? ["--probe"] : [])], {
      env: { ...process.env, PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
        EVOROUTE_HOME: data, HOME: home, OPENAI_API_KEY: "test-key", ANTHROPIC_API_KEY: "test-key", PROBE_SECRET: "test-only" },
      cwd: home, encoding: "utf8", timeout: 8_000,
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    assert.deepEqual(fs.readFileSync(trace, "utf8").trim().split("\n").sort(),
      REAL_AGENTS.flatMap((a) => enabled ? [`${a}:run`, `${a}:version`] : [`${a}:version`]).sort());
    return result.stdout;
  };
  const dbPath = path.join(data, "evoroute.db");
  call("fail", false);
  assert.equal(fs.existsSync(dbPath), false);
  assert.match(call("fail"), /agy\s+agy 1\.2\.3 · ok · 실패 1회 \(sign_in\)/);
  const db = openDb(dbPath);
  t.after(() => db.close());
  const rows = () => db.prepare("SELECT agent,state,probe_failures,cli_version,probe_checked_at,probe_reason FROM agent_health ORDER BY agent").all();
  assert.equal(rows().length, 3);
  assert.ok(rows().every((r) => r.probe_failures === 1 && Number(r.probe_checked_at) > 0 && r.probe_reason === "sign_in"));
  call("fail");
  assert.deepEqual(rows().map((r) => [r.agent, r.state, r.probe_failures, r.cli_version]),
    ["agy", "claude", "codex"].map((a) => [a, "unavailable", 2, `${a} 1.2.3`]));
  call("different");
  assert.ok(rows().every((r) => r.state === "ok" && r.probe_failures === 0 && r.probe_reason === "unexpected_reply"));
  call("ok");
  assert.ok(rows().every((r) => r.state === "ok" && r.probe_failures === 0 && r.probe_reason === null));
  call("limit");
  call("limit");
  const limited = rows().find((r) => r.agent === "codex");
  assert.deepEqual([limited?.state, limited?.probe_failures, limited?.probe_reason], ["cooldown", 0, "limit"]);
  call("ok");
  assert.equal(rows().find((r) => r.agent === "codex")?.state, "cooldown");
});

test("CLI별 패턴은 오류 신호에 적용되며 성공한 모델 출력은 오류로 보지 않는다", () => {
  const claude = getAdapter("claude");
  const codex = getAdapter("codex");
  const agy = getAdapter("agy");
  assert.equal(claude.parse("", { stderr: "Invalid API key · run /login" }).hint, "sign_in");
  assert.equal(codex.parse('{"type":"turn.failed","error":{"message":"refresh token has expired"}}', {}).hint, "sign_in");
  assert.equal(agy.isWaitingForSignIn?.("Waiting for authentication (timeout 60s)"), true);
  assert.equal(agy.parse("", { stderr: "quota exceeded" }).hint, "limit");
  assert.equal(codex.parse("", { stderr: "HTTP 429" }).hint, "limit");
  assert.equal(codex.parse("", { stderr: "Request 14298" }).hint, undefined);
  assert.equal(claude.parse('{"type":"result","subtype":"success","result":"usage limit"}', {}).hint, undefined);
});

test("잘못된 패턴은 파일과 YAML 키를 알려 준다", () => {
  assert.throws(() => parsePatterns("version: 1\nclaude: { sign_in: [null] }", "example.yaml"),
    /example\.yaml: claude\.sign_in/);
});
