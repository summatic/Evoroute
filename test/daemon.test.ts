import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { type Db, openDb } from "../src/db/db.js";

/**
 * c1: 실제 `evoroute daemon` 프로세스(가짜 에이전트, 임시 EVOROUTE_HOME·tmux 소켓·임의 포트)로 대기열 실행,
 * SIGKILL 뒤 재기동, 단일 데몬, SIGTERM, 실행 중 취소를 확인한다.
 */

const CLI = path.resolve(import.meta.dirname, "..", "src", "cli.js");

const SLOW = `
id: slow
version: 1
inputs:
  tag: { type: string, required: true }
  secs: { type: string, default: "1" }
defaults:
  timeout_minutes: 1
steps:
  - id: work
    prompt: |
      SLEEP {{inputs.secs}}
      SAY done-{{inputs.tag}}
    verify: [output_nonempty]
  - id: after
    depends_on: [work]
    prompt: |
      SAY after-{{inputs.tag}}
`;

// 테스트가 정한 때(게이트 파일)까지 attempt가 돈다: 시간에 기대지 않고 "실행 중"을 만든다.
const GATED = `
id: gated
version: 1
inputs:
  gate: { type: string, required: true }
defaults:
  timeout_minutes: 2
steps:
  - id: work
    prompt: |
      GATE {{inputs.gate}}
      SAY gated
    verify: [output_nonempty]
`;

interface Env {
  home: string;
  env: NodeJS.ProcessEnv;
  db: Db;
  cli: (...args: string[]) => { code: number | null; out: string; err: string };
  daemons: DaemonProc[];
}

interface DaemonProc {
  child: ChildProcess;
  port: number;
  output: () => string;
  exited: Promise<number | null>;
}

function setup(t: TestContext, tag: string): Env {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `evoroute-daemon-${tag}-`));
  const socket = `evoroute-test-${process.pid}-d-${tag}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: path.join(home, "user"), EVOROUTE_HOME: home, EVOROUTE_TMUX_SOCKET: socket, EVOROUTE_ENABLE_FAKE: "1",
    EVOROUTE_LADDER: "fake", EVOROUTE_MAX_MISSIONS_PER_HOUR: "1000", EVOROUTE_MAX_ATTEMPTS_PER_DAY: "1000", EVOROUTE_MIN_FREE_BYTES: "0",
  };
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 60_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  fs.writeFileSync(path.join(home, "slow.yaml"), SLOW);
  fs.writeFileSync(path.join(home, "gated.yaml"), GATED);
  for (const wf of ["slow.yaml", "gated.yaml"]) {
    const added = cli("workflow", "add", path.join(home, wf));
    assert.equal(added.code, 0, added.err);
  }
  const e: Env = { home, env, db: openDb(path.join(home, "evoroute.db")), cli, daemons: [] };
  t.after(async () => {
    for (const d of e.daemons) {
      if (d.child.exitCode === null && d.child.signalCode === null) d.child.kill("SIGKILL");
      await d.exited;
    }
    spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
    e.db.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return e;
}

function spawnDaemon(e: Env, args: string[] = [], extra: NodeJS.ProcessEnv = {}): DaemonProc {
  const child = spawn(process.execPath, [CLI, "daemon", "--port", "0", ...args], { env: { ...e.env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout!.on("data", (b: Buffer) => (out += b.toString()));
  child.stderr!.on("data", (b: Buffer) => (out += b.toString()));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  const d: DaemonProc = { child, port: 0, output: () => out, exited };
  e.daemons.push(d);
  return d;
}

function listening(d: DaemonProc): boolean {
  const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(d.output());
  if (m) d.port = Number(m[1]);
  return m !== null;
}

function health(port: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    const r = http.get({ host: "127.0.0.1", port, path: "/api/health", agent: false }, (res) => {
      let body = "";
      res.on("data", (b: Buffer) => (body += b.toString()));
      res.on("end", () => resolve({ status: res.statusCode!, body }));
    });
    r.on("error", () => resolve({ status: 0, body: "" }));
  });
}

async function startDaemon(e: Env, ...args: string[]): Promise<DaemonProc> {
  const child = spawn(process.execPath, [CLI, "daemon", "--port", "0", ...args], { env: e.env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout!.on("data", (b: Buffer) => (out += b.toString()));
  child.stderr!.on("data", (b: Buffer) => (out += b.toString()));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  const d: DaemonProc = { child, port: 0, output: () => out, exited };
  e.daemons.push(d);
  await waitFor(() => /http:\/\/127\.0\.0\.1:(\d+)/.test(out) || child.exitCode !== null, 15_000, () => out);
  const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
  assert.ok(m, `데몬이 뜨지 않았습니다:\n${out}`);
  d.port = Number(m[1]);
  return d;
}

async function waitFor(pred: () => boolean, timeoutMs = 30_000, why: () => string = () => ""): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`waitFor 시간 초과\n${why()}`);
}

function submit(e: Env, tag: string, secs = "1"): string {
  const r = e.cli("submit", "slow", "--input", `tag=${tag}`, "--input", `secs=${secs}`);
  assert.equal(r.code, 0, r.err);
  const m = /접수 (m_\d+_\d+) · slow · queued/.exec(r.out);
  assert.ok(m, r.out);
  return m[1]!;
}

const status = (e: Env, id: string) => (e.db.prepare("SELECT status FROM missions WHERE id=?").get(id) as { status: string }).status;
const seqOf = (e: Env, id: string, type: string) => (e.db.prepare("SELECT seq FROM events WHERE mission_id=? AND type=? ORDER BY seq LIMIT 1").get(id, type) as { seq: number } | undefined)?.seq;
const attempts = (e: Env, id: string, step: string) =>
  e.db.prepare("SELECT id, status, fail_class, collected_at FROM attempts WHERE mission_id=? AND step_id=? ORDER BY seq").all(id, step) as { id: string; status: string; fail_class: string | null; collected_at: number | null }[];
const launches = (e: Env, attemptId: string) => (e.db.prepare("SELECT count(*) AS n FROM events WHERE attempt_id=? AND type='attempt.launching'").get(attemptId) as { n: number }).n;

describe("c1: 상주 데몬", () => {
  it("c1: 데몬은 대기열을 오래된 것부터 동시 1개씩 실행한다", async (t) => {
    const e = setup(t, "order");
    const a = submit(e, "a", "1");
    const b = submit(e, "b", "0");
    assert.equal(status(e, a), "queued");
    const d = await startDaemon(e);
    await waitFor(() => status(e, a) === "succeeded" && status(e, b) === "succeeded", 40_000, d.output);
    assert.ok(seqOf(e, a, "mission.started")! < seqOf(e, b, "mission.started")!, "먼저 넣은 것을 먼저 꺼낸다");
    assert.ok(seqOf(e, b, "mission.started")! > seqOf(e, a, "mission.succeeded")!, "동시 1: 앞 미션이 끝난 뒤에야 다음 미션을 꺼낸다");
    const src = e.db.prepare("SELECT source, started_at, created_at FROM missions WHERE id=?").get(a) as { source: string; started_at: number; created_at: number };
    assert.equal(src.source, "cli");
    assert.ok(src.started_at >= src.created_at);
    d.child.kill("SIGTERM");
    assert.equal(await d.exited, 0);
  });

  it("c1: 데몬을 SIGKILL한 뒤 다시 띄우면 recover·resume으로 이어 가고 같은 attempt를 다시 돌리지 않는다", async (t) => {
    const e = setup(t, "kill");
    const a = submit(e, "a", "4");
    const b = submit(e, "b", "0");
    const first = await startDaemon(e);
    await waitFor(() => attempts(e, a, "work")[0]?.status === "running", 20_000, first.output);
    const victim = attempts(e, a, "work")[0]!.id;
    first.child.kill("SIGKILL");
    await first.exited;
    // 데몬이 죽어도 tmux 창의 attempt는 계속 돈다. 미션은 running, 실행권은 죽은 데몬의 것, B는 아직 대기열.
    assert.equal(status(e, a), "running");
    assert.equal(status(e, b), "queued");
    const second = await startDaemon(e);
    await waitFor(() => status(e, a) === "succeeded" && status(e, b) === "succeeded", 40_000, second.output);
    const work = attempts(e, a, "work");
    assert.deepEqual(work.map((x) => x.id), [victim], "같은 단계에 새 attempt를 만들지 않는다");
    assert.equal(launches(e, victim), 1, "죽기 전에 연 창을 다시 열지 않는다");
    assert.equal(work[0]!.status, "succeeded");
    assert.ok(seqOf(e, a, "mission.lease_reclaimed"), "죽은 데몬의 미션 실행권을 회수했다");
    assert.equal((e.db.prepare("SELECT count(*) AS n FROM events WHERE type='daemon.lease_reclaimed'").get() as { n: number }).n, 1);
    assert.ok(seqOf(e, b, "mission.started")! > seqOf(e, a, "mission.succeeded")!, "중단된 미션을 먼저 이어 가고 그다음 대기열을 꺼낸다");
    second.child.kill("SIGTERM");
    assert.equal(await second.exited, 0);
  });

  it("두 번째 데몬은 즉시 종료하고 이유를 남기며, 데몬이 있으면 run은 대기열로 넘기고 resume·one-shot은 거부한다", async (t) => {
    const e = setup(t, "single");
    const d = await startDaemon(e);
    const second = spawnSync(process.execPath, [CLI, "daemon", "--port", "0"], { env: e.env, encoding: "utf8", timeout: 15_000 });
    assert.equal(second.status, 3, second.stderr);
    assert.match(second.stderr, new RegExp(`다른 데몬\\(pid ${d.child.pid}, 포트 ${d.port},`));
    assert.equal((e.db.prepare("SELECT pid FROM daemon_lease").get() as { pid: number }).pid, d.child.pid, "첫 데몬의 실행권은 그대로");

    const run = e.cli("run", "slow", "tag=r", "secs=0");
    assert.equal(run.code, 0, run.err + run.out);
    const id = /접수 (m_\d+_\d+)/.exec(run.out)![1]!;
    assert.match(run.out, new RegExp(`데몬\\(pid ${d.child.pid}\\)이 실행합니다`));
    assert.equal(status(e, id), "succeeded");
    const started = e.db.prepare("SELECT data_json, source FROM events WHERE mission_id=? AND type='mission.started'").get(id) as { data_json: string; source: string };
    assert.equal(started.source, "daemon");
    assert.equal((JSON.parse(started.data_json) as { pid: number }).pid, d.child.pid, "데몬 프로세스가 실행했다");

    const resume = e.cli("resume", id);
    assert.equal(resume.code, 2);
    assert.match(resume.err, /데몬\(pid \d+\)이 이 데이터 폴더를 실행 중이라 resume/);
    const oneShot = e.cli("run", "--agent", "fake", "--prompt", "SAY x");
    assert.equal(oneShot.code, 2);
    assert.match(oneShot.err, /one-shot run --agent/);
    d.child.kill("SIGTERM");
    assert.equal(await d.exited, 0);
  });

  it("SIGTERM이면 새 미션을 꺼내지 않고 실행 중 attempt는 그대로 둔 채 끝나며, 다음 기동이 그 attempt를 이어 수거한다", async (t) => {
    const e = setup(t, "term");
    const gate = path.join(e.home, "gate-a");
    const r = e.cli("submit", "gated", "--input", `gate=${gate}`);
    assert.equal(r.code, 0, r.err);
    const a = /접수 (m_\d+_\d+)/.exec(r.out)![1]!;
    const b = submit(e, "b", "0");
    const d = await startDaemon(e);
    await waitFor(() => attempts(e, a, "work")[0]?.status === "running", 20_000, d.output);
    const victim = attempts(e, a, "work")[0]!.id;
    d.child.kill("SIGTERM");
    // 게이트를 열지 않았으므로 attempt는 아직 돈다: 데몬이 그 끝을 기다렸다면 여기서 끝나지 않는다.
    assert.equal(await d.exited, 0);
    assert.equal(fs.existsSync(gate), false);
    assert.match(d.output(), /SIGTERM: 새 미션을 꺼내지 않고 종료합니다/);
    assert.equal(attempts(e, a, "work")[0]!.collected_at, null, "실행 중 attempt는 수거하지 않고 둔다");
    assert.equal(status(e, a), "running");
    assert.equal(status(e, b), "queued", "새 미션을 꺼내지 않았다");
    assert.equal((e.db.prepare("SELECT count(*) AS n FROM daemon_lease").get() as { n: number }).n, 0, "데몬 실행권은 풀었다");
    fs.writeFileSync(gate, "");
    const again = await startDaemon(e);
    await waitFor(() => status(e, a) === "succeeded" && status(e, b) === "succeeded", 40_000, again.output);
    assert.deepEqual(attempts(e, a, "work").map((x) => x.id), [victim]);
    assert.equal(launches(e, victim), 1);
    again.child.kill("SIGTERM");
    await again.exited;
  });

  it("실행 중 미션 취소는 attempt를 기존 중단 경로로 멈추고 canceled로 닫는다", async (t) => {
    const e = setup(t, "cancel");
    const a = submit(e, "a", "30");
    const d = await startDaemon(e);
    await waitFor(() => attempts(e, a, "work")[0]?.status === "running", 20_000, d.output);
    const r = e.cli("cancel", a);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /취소 요청/);
    await waitFor(() => status(e, a) === "canceled", 20_000, d.output);
    const [att] = attempts(e, a, "work");
    assert.equal(att!.fail_class, "canceled");
    assert.ok(att!.collected_at);
    const steps = e.db.prepare("SELECT step_id, status FROM step_runs WHERE mission_id=? ORDER BY step_id").all(a) as { step_id: string; status: string }[];
    assert.deepEqual(steps.map((s) => `${s.step_id}=${s.status}`), ["after=upstream_failed", "work=failed"]);
    assert.ok(seqOf(e, a, "attempt.killing"), "runner.kill 경로로 멈췄다");
    const again = e.cli("cancel", a);
    assert.equal(again.code, 1);
    assert.match(again.err, /이미 끝난 미션/);
    d.child.kill("SIGTERM");
    await d.exited;
  });

  it("서로 다른 TZ·로캘로 동시에 띄운 두 데몬 중 하나만 실행권을 잡고, 다른 하나는 종료 코드 3으로 끝난다(막음 1)", async (t) => {
    const e = setup(t, "tz");
    for (let round = 0; round < 3; round++) {
      const pair = [spawnDaemon(e, [], { TZ: "UTC" }), spawnDaemon(e, [], { TZ: "Asia/Seoul", LC_ALL: "fr_FR.UTF-8" })];
      await waitFor(() => pair.every((d) => listening(d) || d.child.exitCode !== null), 20_000, () => pair.map((d) => d.output()).join("\n---\n"));
      // 둘 다 떠 있으면 안 된다: 잠깐 더 지켜본다
      await new Promise((r) => setTimeout(r, 1_000));
      const up = pair.filter((d) => d.child.exitCode === null);
      assert.equal(up.length, 1, pair.map((d) => d.output()).join("\n---\n"));
      const down = pair.find((d) => d !== up[0])!;
      assert.equal(await down.exited, 3);
      const lease = e.db.prepare("SELECT pid, start FROM daemon_lease").get() as { pid: number; start: string };
      assert.equal(lease.pid, up[0]!.child.pid);
      assert.match(lease.start, /^utc:/);
      const h = await health(up[0]!.port);
      assert.equal(h.status, 200);
      assert.equal((JSON.parse(h.body) as { pid: number }).pid, up[0]!.child.pid);
      up[0]!.child.kill("SIGTERM");
      assert.equal(await up[0]!.exited, 0);
    }
  });

  it("데몬 실행권을 잃은 데몬은 API를 닫고 새 미션을 꺼내지 않으며 종료 코드 4로 끝난다", async (t) => {
    const e = setup(t, "lost");
    const d = await startDaemon(e);
    assert.equal((await health(d.port)).status, 200);
    // 다른 데몬이 회수한 것처럼 실행권 토큰을 바꾼다
    e.db.prepare("UPDATE daemon_lease SET token='stolen', pid=1 WHERE id=1").run();
    const b = submit(e, "b", "0");
    assert.equal(await d.exited, 4);
    assert.match(d.output(), /데몬 실행권을 잃었습니다/);
    assert.equal((await health(d.port)).status, 0, "포트를 닫았다");
    assert.equal(status(e, b), "queued", "새 미션을 꺼내지 않았다");
  });

  it("--wait-lease 데몬은 다른 데몬이 있으면 종료하지 않고 기다리다가, 그 데몬이 끝나면 실행권을 잡는다(LaunchAgent용)", async (t) => {
    const e = setup(t, "wait");
    const first = await startDaemon(e);
    const waiter = spawnDaemon(e, ["--wait-lease"], { EVOROUTE_LEASE_WAIT_MS: "200" });
    await waitFor(() => /끝날 때까지 기다립니다/.test(waiter.output()), 15_000, waiter.output);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(waiter.child.exitCode, null, "기다리는 동안 종료하지 않는다");
    assert.equal(listening(waiter), false);
    first.child.kill("SIGTERM");
    assert.equal(await first.exited, 0);
    await waitFor(() => listening(waiter), 15_000, waiter.output);
    const h = await health(waiter.port);
    assert.equal((JSON.parse(h.body) as { pid: number }).pid, waiter.child.pid);
    const a = submit(e, "a", "0");
    await waitFor(() => status(e, a) === "succeeded", 30_000, waiter.output);
    waiter.child.kill("SIGTERM");
    assert.equal(await waiter.exited, 0);
  });

  it("--concurrency 2 이상은 이유를 출력하고 거부한다(실행 슬롯이 하나)", (t) => {
    const e = setup(t, "conc");
    const r = spawnSync(process.execPath, [CLI, "daemon", "--port", "0", "--concurrency", "2"], { env: e.env, encoding: "utf8", timeout: 15_000 });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /지금은 1만 지원합니다/);
    assert.equal((e.db.prepare("SELECT count(*) AS n FROM daemon_lease").get() as { n: number }).n, 0);
  });

  describe("데몬 기동 전에 detach로 띄운 one-shot(2라운드 막음 1)", () => {
    function detach(e: Env, gate: string, ...extra: string[]): { mission: string; attempt: string } {
      const r = e.cli("run", "--agent", "fake", "--prompt", `GATE ${gate}\nSAY detached`, "--detach", ...extra);
      assert.equal(r.code, 0, r.err);
      const m = /접수 (m_\d+_\d+) · attempt (a_\d+)/.exec(r.out);
      assert.ok(m, r.out);
      return { mission: m[1]!, attempt: m[2]! };
    }

    it("정상 종료하면 데몬이 기존 수거 경로로 수거하고 대기 미션을 이어서 실행한다", async (t) => {
      const e = setup(t, "detach");
      const gate = path.join(e.home, "gate-detach");
      const one = detach(e, gate);
      const b = submit(e, "b", "0");
      const d = await startDaemon(e);
      // 접수 프로세스는 끝났고 창은 돈다: 데몬 기동 recover는 still_running으로 두고 대기 미션은 슬롯을 기다린다
      await new Promise((r) => setTimeout(r, 2_500));
      assert.equal(status(e, one.mission), "running");
      assert.equal(status(e, b), "queued", "one-shot이 슬롯을 쥔 동안 꺼내지 않는다");
      fs.writeFileSync(gate, "");
      await waitFor(() => status(e, one.mission) === "succeeded", 20_000, d.output);
      await waitFor(() => status(e, b) === "succeeded", 30_000, d.output);
      assert.match(d.output(), new RegExp(`one-shot ${one.attempt} 수거: collected`));
      assert.ok(seqOf(e, b, "attempt.launching")! > seqOf(e, one.mission, "mission.succeeded")!, "one-shot이 닫힌 뒤에 시작했다");
    });

    it("창이 계속 돌면 접수 때 정한 timeout을 넘긴 뒤 데몬이 멈추고 수거해 슬롯을 푼다", async (t) => {
      const e = setup(t, "detach-timeout");
      const one = detach(e, path.join(e.home, "never"), "--timeout-min", "0.05"); // 3초
      const b = submit(e, "b", "0");
      const d = await startDaemon(e);
      await waitFor(() => status(e, one.mission) === "failed", 40_000, d.output);
      const [a] = attempts(e, one.mission, "main");
      assert.equal(a?.fail_class, "timeout");
      assert.match(d.output(), /상한 초과\(timeout\)/);
      await waitFor(() => status(e, b) === "succeeded", 30_000, d.output);
    });

    describe("종료 기록을 마감과 비교(3라운드 막음 2): max_wall_minutes 3초", () => {
      const WALL_MS = 3_000;
      function wallSetup(t: TestContext, tag: string): Env {
        const e = setup(t, tag);
        fs.writeFileSync(path.join(e.home, "config.json"), JSON.stringify({ limits: { max_wall_minutes: WALL_MS / 60_000 } }), { mode: 0o600 });
        return e;
      }
      const row = (e: Env, mission: string) => e.db.prepare(`SELECT m.status, m.end_reason, m.started_at, a.run_dir, a.fail_class FROM missions m
        JOIN attempts a ON a.mission_id=m.id WHERE m.id=?`).get(mission) as { status: string; end_reason: string | null; started_at: number; run_dir: string; fail_class: string | null };
      const exitOf = (runDir: string) => {
        const f = path.join(runDir, "exit.json");
        return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as { code: number; finishedAt: number }) : null;
      };

      it("마감 앞에 끝나고 마감 뒤에 데몬이 수거하면 succeeded다", async (t) => {
        const e = wallSetup(t, "wall-before");
        const gate = path.join(e.home, "open");
        fs.writeFileSync(gate, "");
        const one = detach(e, gate);
        const r0 = row(e, one.mission);
        await waitFor(() => exitOf(r0.run_dir) !== null, 10_000);
        const exit = exitOf(r0.run_dir)!;
        assert.ok(exit.finishedAt < r0.started_at + WALL_MS, "마감 앞에 끝났다");
        while (Date.now() < r0.started_at + WALL_MS + 500) await new Promise((r) => setTimeout(r, 100));
        const d = await startDaemon(e); // 기동 recover가 마감 뒤에 수거한다
        await waitFor(() => status(e, one.mission) !== "running", 15_000, d.output);
        const r = row(e, one.mission);
        assert.deepEqual([r.status, r.fail_class], ["succeeded", null]);
      });

      it("마감 뒤에 끝난 것은 수거가 언제든 aborted_limit(max_wall_minutes)이다", async (t) => {
        const e = wallSetup(t, "wall-after");
        const gate = path.join(e.home, "late");
        const one = detach(e, gate);
        const r0 = row(e, one.mission);
        while (Date.now() < r0.started_at + WALL_MS + 300) await new Promise((r) => setTimeout(r, 100));
        fs.writeFileSync(gate, ""); // 마감 뒤에 끝나게 한다
        await waitFor(() => exitOf(r0.run_dir) !== null, 10_000);
        const exit = exitOf(r0.run_dir)!;
        assert.equal(exit.code, 0, "프로세스는 정상 종료");
        assert.ok(exit.finishedAt > r0.started_at + WALL_MS, "마감 뒤에 끝났다");
        const d = await startDaemon(e); // 종료 기록이 먼저 발견되는 경로(still_running이 아님)
        await waitFor(() => status(e, one.mission) !== "running", 15_000, d.output);
        const r = row(e, one.mission);
        assert.deepEqual([r.status, r.end_reason, r.fail_class], ["aborted_limit", "max_wall_minutes", "max_wall_minutes"]);
      });
    });

    it("데몬이 살아 있으면 one-shot 접수 트랜잭션이 거부한다(실행권과 같은 쓰기 잠금에서 중재)", async (t) => {
      const e = setup(t, "detach-refuse");
      await startDaemon(e);
      const r = e.cli("run", "--agent", "fake", "--prompt", "SAY x", "--detach");
      assert.notEqual(r.code, 0);
      assert.equal((e.db.prepare("SELECT count(*) AS n FROM missions WHERE workflow_id='adhoc'").get() as { n: number }).n, 0);
    });
  });

  it("시작 승인(attempt.running) 커밋 직후 startGate를 쓰기 전에 실행기가 죽으면, 복구는 게이트를 다시 열지 않고 게이트 시간 초과로 수거한 뒤 새 attempt로 이어 간다(2라운드 막음 3·4)", async (t) => {
    const e = setup(t, "crash-gate");
    const gate = path.join(e.home, "gate-open");
    fs.writeFileSync(gate, ""); // 에이전트가 시작만 하면 바로 끝나게
    const crashed = spawnSync(process.execPath, [CLI, "run", "gated", `gate=${gate}`], {
      env: { ...e.env, EVOROUTE_TEST_CRASH_AFTER_APPROVAL: "1", EVOROUTE_TEST_GATE_TIMEOUT_MS: "1500" }, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(crashed.signal, "SIGKILL", crashed.stdout + crashed.stderr);
    const m = (e.db.prepare("SELECT id FROM missions WHERE workflow_id='gated'").get() as { id: string }).id;
    const [first] = attempts(e, m, "work");
    assert.equal(first?.status, "running", "승인은 커밋됐다");
    const runDir = (e.db.prepare("SELECT run_dir FROM attempts WHERE id=?").get(first!.id) as { run_dir: string }).run_dir;
    assert.equal(fs.existsSync(path.join(runDir, "start")), false, "게이트는 열리지 않았다");
    const resumed = e.cli("resume", m);
    assert.equal(resumed.code, 0, resumed.out + resumed.err);
    assert.equal(status(e, m), "succeeded");
    const all = attempts(e, m, "work");
    assert.equal(all.length, 2, "죽은 attempt는 다시 돌리지 않고 새 attempt로 이어 간다");
    assert.equal(all[0]!.status, "failed");
    assert.equal(launches(e, first!.id), 1);
    assert.equal(fs.existsSync(path.join(runDir, "start")), false, "복구가 게이트를 열지 않았다");
    assert.equal(fs.existsSync(path.join(runDir, "stream.jsonl")), false, "에이전트는 시작하지 않았다");
    const exit = JSON.parse(fs.readFileSync(path.join(runDir, "exit.json"), "utf8")) as { code: number; spawnError?: string };
    assert.deepEqual([exit.code, exit.spawnError], [125, "start gate timeout"]);
  });
});
