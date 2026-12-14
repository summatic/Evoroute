import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/db.js";
import { Engine } from "../src/engine/engine.js";
import { Runner } from "../src/runner/runner.js";
import { registerWorkflow } from "../src/workflow/registry.js";
import { stripNodeWarnings } from "./helpers.js";

const CLI = path.resolve(import.meta.dirname, "..", "src", "cli.js");
const REPO = path.resolve(import.meta.dirname, "..", "..");

describe("CLI: workflow add / run <워크플로우> key=value / show", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  const socket = `evoroute-test-${process.pid}-cli`;
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 60_000 });
    return { code: r.status, out: r.stdout, err: stripNodeWarnings(r.stderr), rawErr: r.stderr };
  };
  const write = (name: string, body: string) => {
    const p = path.join(home, name);
    fs.writeFileSync(p, body);
    return p;
  };

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-cli-"));
    env = { ...process.env, HOME: path.join(home, "user"), EVOROUTE_HOME: home, EVOROUTE_TMUX_SOCKET: socket, EVOROUTE_ENABLE_FAKE: "1", EVOROUTE_LADDER: "fake,fake-arg" };
  });
  after(() => {
    spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("c3: 순환·모르는 키·optional_inputs 누락은 등록을 거부하고 이유를 한 줄씩 보여 준다", () => {
    const cycle = cli("workflow", "add", write("cycle.yaml", `
id: cycle
version: 1
steps:
  - { id: a, prompt: x, depends_on: [b] }
  - { id: b, prompt: x, depends_on: [a] }
`));
    assert.equal(cycle.code, 1);
    assert.match(cycle.err, /^등록 거부: .*cycle\.yaml\n {2}steps: DAG 순환: (a → b → a|b → a → b)\n$/);

    const unknown = cli("workflow", "add", write("unknown.yaml", `
id: unknown
version: 1
steps:
  - { id: a, prompt: x, retries: 3 }
`));
    assert.equal(unknown.code, 1);
    assert.match(unknown.err, /\n {2}steps\[0\] a: 모르는 필드 'retries' \(혹시 'retry'\?\)\n$/);

    const optional = cli("workflow", "add", write("optional.yaml", `
id: optional
version: 1
steps:
  - { id: a, prompt: x }
  - { id: b, depends_on: [a], when: "steps.a.output.go == true", prompt: x }
  - { id: c, depends_on: [b], prompt: "{{steps.b.output}}" }
`));
    assert.equal(optional.code, 1);
    assert.match(optional.err, /\n {2}steps\[2\] c: 조건부 단계 'b'\(when 있음\)의 출력을 쓰므로 optional_inputs: \[b\] 선언이 필요합니다\n$/);

    assert.match(cli("workflow", "list").out, /등록된 워크플로우 없음/);
  });

  it("c3: 등록 후 run <워크플로우> key=value로 미션을 시작해 끝까지 돌고 show로 단계·attempt를 본다", () => {
    assert.match(cli("workflow", "add", path.join(REPO, "workflows", "example-3step.yaml")).out, /^등록 example-3step v1 · 단계 3개 · sha [0-9a-f]{12}\n$/);
    const wf = write("demo.yaml", `
id: demo
version: 1
inputs:
  topic: { type: string, required: true }
steps:
  - { id: analyze, prompt: 'SAY {"summary": "{{inputs.topic}}", "needs_fix": false}' }
  - { id: fix, depends_on: [analyze], when: "steps.analyze.output.needs_fix == true", prompt: SAY 고침 }
  - { id: report, depends_on: [analyze, fix], optional_inputs: [fix], prompt: "SAY 보고 {{steps.analyze.output.summary}}" }
`);
    assert.equal(cli("workflow", "add", wf).code, 0);
    const list = cli("workflow", "list").out.trim().split("\n");
    assert.deepEqual(list.map((l) => l.split("\t").slice(0, 3)), [["demo", "v1", "단계 3"], ["example-3step", "v1", "단계 3"]]);

    const missing = cli("run", "demo");
    assert.equal(missing.code, 1);
    assert.match(missing.err, /inputs\.topic: 필수 입력이 없습니다/);

    const r = cli("run", "demo", "topic=WAL 모드");
    assert.equal(r.code, 0, r.err);
    const id = /접수 (m_\d{8}_\d{4})/.exec(r.out)?.[1];
    assert.ok(id, r.out);
    const show = cli("show", id).out;
    assert.match(show, new RegExp(`${id} {2}succeeded {2}\\(all_steps_done\\) {2}demo v1`));
    assert.match(show, /정책 묶음 b_[0-9a-f]{16}/);
    assert.match(show, /\[analyze\] succeeded · 깊이 0 · 시도 1\n {4}1\. a_\d{6} fake\(fake-1\) first → succeeded/);
    assert.match(show, /\[fix\] skipped_by_condition · 깊이 1 · 시도 0/);
    assert.match(show, /\[report\] succeeded · 깊이 2 · 시도 1[\s\S]*결과: 보고 WAL 모드/);
  });

  it("one-shot run --agent는 그대로 동작한다", () => {
    const r = cli("run", "--agent", "fake", "--prompt", "안녕");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /\[main\] succeeded/);
    assert.match(r.out, /결과: echo: 안녕/);
  });

  it("E 보충: resume 여러 개를 동시에 열어도 'database is locked' 없이 하나만 돌고 나머지는 실행권 거부(또는 끝난 미션)로 끝난다", async () => {
    const cfg = loadConfig(env);
    for (let round = 0; round < 3; round++) {
      // 매번 새 DB 파일로: 처음 여는 연결들이 journal_mode 전환과 이전을 동시에 하게 한다
      fs.rmSync(cfg.dbPath, { force: true });
      fs.rmSync(`${cfg.dbPath}-wal`, { force: true });
      fs.rmSync(`${cfg.dbPath}-shm`, { force: true });
      const db = openDb(cfg.dbPath);
      registerWorkflow(db, {
        files: {},
        yaml: `
id: slow
version: 1
steps:
  - { id: a, prompt: SAY ok, verify: [{ type: command, run: "sleep 1" }] }
`,
      });
      process.env.EVOROUTE_ENABLE_FAKE = "1"; // 이 프로세스에서 fake 에이전트로 미션을 만든다
      const s = new Engine(new Runner(db, cfg), { ladder: ["fake"] }).startMission("slow", {});
      assert.ok(s.ok, s.ok ? "" : s.errors.join("\n"));
      db.close();
      const one = () =>
        new Promise<{ code: number | null; err: string }>((resolve) => {
          const ch = spawn(process.execPath, [CLI, "resume", s.missionId], { env, stdio: ["ignore", "ignore", "pipe"] });
          let err = "";
          ch.stderr.on("data", (d: Buffer) => (err += d.toString()));
          ch.on("close", (code) => resolve({ code, err }));
        });
      const res = await Promise.all(Array.from({ length: 6 }, one));
      for (const r of res) {
        assert.doesNotMatch(r.err, /database is locked|SQLITE_BUSY/, `round ${round}: ${r.err}`);
        // 정상 결말은 둘뿐: 끝까지 돌았거나(또는 이미 끝난 미션을 보고) 0, 실행권 거부 메시지와 1
        if (r.code !== 0) assert.match(r.err, /다른 실행기\(pid \d+\)가 돌리고 있습니다/, `round ${round}: ${r.err}`);
      }
      assert.ok(res.some((r) => r.code === 0), `round ${round}`);
      const check = openDb(cfg.dbPath);
      const n = check.prepare("SELECT count(*) AS n FROM attempts WHERE mission_id=?").get(s.missionId) as { n: number };
      const runs = check.prepare("SELECT count(*) AS n FROM events WHERE mission_id=? AND type='verify.command_started'").get(s.missionId) as { n: number };
      check.close();
      assert.equal(n.n, 1, "에이전트는 한 번만 돌았다");
      assert.equal(runs.n, 1, "검증 명령도 한 번만 돌았다");
    }
  });

  it("Node 22 node:sqlite ExperimentalWarning이 실제 stderr에 출력되어도 CLI 오류 검증이 통과하고 실제 오류는 보존한다", () => {
    const preload = write("warn-sqlite.mjs", 'process.emitWarning("SQLite is an experimental feature and might change at any time", "ExperimentalWarning");\n');
    const cycleFile = write("cycle-warn.yaml", `
id: cycle-warn
version: 1
steps:
  - { id: a, prompt: x, depends_on: [b] }
  - { id: b, prompt: x, depends_on: [a] }
`);
    const cleanEnv = { ...env };
    delete cleanEnv.NODE_NO_WARNINGS;
    for (const extraArgs of [[], ["--trace-warnings"]]) {
      const r = spawnSync(process.execPath, [...extraArgs, "--import", preload, CLI, "workflow", "add", cycleFile], {
        env: cleanEnv,
        encoding: "utf8",
        timeout: 60_000,
      });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature/);
      assert.match(stripNodeWarnings(r.stderr), /^등록 거부: .*cycle-warn\.yaml\n {2}steps: DAG 순환: (a → b → a|b → a → b)\n$/);
    }
    const mixed = [
      "(node:12345) ExperimentalWarning: SQLite is an experimental feature and might change at any time",
      "(Use `node --trace-warnings ...` to show where the warning was created)",
      "Error: database is locked",
      "    at openDb (db.js:10:1)",
      "",
    ].join("\n");
    assert.equal(stripNodeWarnings(mixed), "Error: database is locked\n    at openDb (db.js:10:1)\n");
  });
});
