import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { codex } from "../src/adapters/codex.js";
import { loadConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { registerWorkflow } from "../src/workflow/registry.js";
import { makeRunner } from "./helpers.js";

test("에이전트·검증 명령·git은 모두 지정한 실행 파일이 띄운다", async (t) => {
  const { runner, home, cleanup } = makeRunner("launcher", { EVOROUTE_LADDER: "fake" });
  const before = { PATH: process.env.PATH, EVOROUTE_AGENT_LAUNCHER: process.env.EVOROUTE_AGENT_LAUNCHER };
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    cleanup();
  });
  const source = path.join(home, "source");
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, "a.txt"), "a\n");
  for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-qm", "first"]]) {
    execFileSync("git", args, { cwd: source });
  }

  const trace = path.join(home, "trace");
  const script = (name: string, body: string) => {
    const file = path.join(home, "bin", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  const launcher = script("launcher", `echo "$1" >> '${trace}'; LAUNCHED=1 exec "$@"`);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  // 실행 파일을 거치지 않은 git은 여기서 실패한다.
  script("git", `[ -n "$LAUNCHED" ] || exit 99; exec '${realGit}' "$@"`);
  process.env.PATH = `${path.join(home, "bin")}${path.delimiter}${process.env.PATH}`;
  process.env.EVOROUTE_AGENT_LAUNCHER = launcher;

  const registered = registerWorkflow(runner.db, { files: {}, yaml: `id: wf
version: 1
inputs:
  repo: {type: path, required: true}
steps:
  - id: edit
    workspace: clone
    prompt: SAY ok
    verify:
      - {type: command, run: 'test "$LAUNCHED" = 1 && echo b > b.txt'}
      - {type: diff_nonempty}
` });
  assert.ok(registered.ok, registered.ok ? "" : registered.errors.join("\n"));
  const engine = new Engine(runner);
  const started = engine.startMission("wf", { repo: source });
  assert.ok(started.ok, started.ok ? "" : started.errors.join("\n"));
  assert.equal((await engine.runMission(started.missionId)).status, "succeeded");
  assert.deepEqual([...new Set(fs.readFileSync(trace, "utf8").trim().split("\n"))].sort(), ["/bin/sh", process.execPath, "git"].sort());

  // Codex는 실행 폴더에 쓰지 못하므로 답을 JSONL에서 읽는다.
  const input = { promptText: "x", cwd: "/w", runDir: "/r", profile: "workspace-write" } as const;
  assert.ok(!codex.build(input).argv.includes("-o"));
  delete process.env.EVOROUTE_AGENT_LAUNCHER;
  assert.ok(codex.build(input).argv.includes("-o"));
});

test("실행 파일이 절대 경로가 아니면 시작할 때 멈춘다", () => {
  assert.throws(() => loadConfig({ HOME: "/h", EVOROUTE_AGENT_LAUNCHER: "launcher" }), /절대 경로/);
});
