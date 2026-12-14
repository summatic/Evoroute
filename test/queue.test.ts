import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { openDb } from "../src/db/db.js";
import { SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_VERSION } from "../src/db/schema.js";
import {
  acquireDaemonLease, claimNext, closeStuckMission, liveDaemon, queuePosition, queueStats, releaseDaemonLease, requestCancel, submitMission,
} from "../src/daemon/queue.js";
import { Daemon } from "../src/daemon/daemon.js";
import { Engine } from "../src/engine/engine.js";
import { abortMission, executionBlocker } from "../src/limits.js";
import { processStart } from "../src/proc.js";
import { registerWorkflow } from "../src/workflow/registry.js";
import { makeRunner, waitFor } from "./helpers.js";
import { runFile } from "../src/runner/files.js";

const WF = `
id: q
version: 1
inputs:
  topic: { type: string, required: true }
steps:
  - id: a
    prompt: "SAY {{inputs.topic}}"
  - id: b
    depends_on: [a]
    prompt: "SAY b"
`;

function legacyDb(version: 2 | 3 | 4): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `evoroute-legacy-v${version}-`));
  const file = path.join(dir, "evoroute.db");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys=OFF");
  db.exec(SCHEMA_V1);
  db.exec(SCHEMA_V2);
  if (version >= 3) db.exec(SCHEMA_V3);
  if (version >= 4) db.exec(SCHEMA_V4);
  db.exec(`PRAGMA user_version = ${version}`);
  db.exec("PRAGMA foreign_keys=ON");
  const now = Date.now();
  db.prepare("INSERT INTO workflow_defs (id, version, yaml, sha256, created_at) VALUES ('w',1,'id: w','x',?)").run(now);
  db.prepare(`INSERT INTO missions (id, workflow_id, workflow_ver, inputs_json, status, source, created_at, started_at, runner_pid, runner_token)
    VALUES ('m_20261201_0001','w',1,'{}','running','cli',?,?,123,'tok')`).run(now, now);
  // 이전 형식(기록한 프로세스의 TZ·로캘) 시작 시각
  db.prepare("UPDATE missions SET runner_start='Mon Dec  1 09:00:00 2026' WHERE id='m_20261201_0001'").run();
  db.prepare("INSERT INTO step_runs (mission_id, step_id, kind, depends_on, depth, status) VALUES ('m_20261201_0001','s','general','[]',0,'running')").run();
  db.prepare(`INSERT INTO attempts (id, mission_id, step_id, seq, agent, reason, status, workspace, run_dir, tmux_target, started_at)
    VALUES ('a_000001','m_20261201_0001','s',1,'fake','initial','running','/tmp/w','/tmp/r','m:a',?)`).run(now);
  db.prepare("INSERT INTO verifications (attempt_id, idx, type, verdict, evidence, created_at) VALUES ('a_000001',0,'exit_code','pass','0',?)").run(now);
  db.prepare(`INSERT INTO events (at, mission_id, step_id, attempt_id, type, source, data_json)
    VALUES (?,'m_20261201_0001','s','a_000001','verify.command_started','engine','{"pgid":4242,"start":"Mon Dec  1 09:00:01 2026"}')`).run(now);
  if (version >= 3) {
    db.prepare(`INSERT INTO missions (id, workflow_id, workflow_ver, inputs_json, status, source, created_at, started_at)
      VALUES ('m_20261201_0002','w',1,'{}','waiting_quota','cli',?,?)`).run(now, now);
  }
  if (version === 4) {
    db.prepare(`INSERT INTO route_decisions (id,mission_id,step_id,candidates_json,chosen_agent,decided_by,created_at)
      VALUES ('r_old','m_20261201_0001','s','[]','fake','pinned',?)`).run(now);
    db.prepare("UPDATE attempts SET route_decision_id='r_old' WHERE id='a_000001'").run();
    db.prepare("INSERT INTO agent_health (agent,state,reason,cooldown_until,checked_at) VALUES ('fake','cooldown','limited:2',?,?)")
      .run(now + 60_000, now);
  }
  db.close();
  return file;
}

describe("스키마 v4: 대기열·취소 요청·데몬 실행권", () => {
  for (const version of [2, 3, 4] as const) {
    it(`v${version} DB를 열면 v${SCHEMA_VERSION}로 올라가고 기존 미션·실행권 열이 남는다`, () => {
      const file = legacyDb(version);
      try {
        const db = openDb(file);
        try {
          assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION);
          const m = db.prepare("SELECT status, runner_pid, runner_token, cancel_requested_at FROM missions WHERE id='m_20261201_0001'").get() as Record<string, unknown>;
          assert.deepEqual({ ...m }, { status: "running", runner_pid: 123, runner_token: "tok", cancel_requested_at: null });
          assert.equal(db.prepare("SELECT count(*) AS n FROM step_runs").get()!.n, 1);
          // attempt·검증·검증 명령 시작 기록(이전 형식 시작 시각)이 그대로 남는다
          const a = db.prepare("SELECT status, collected_at, tmux_target FROM attempts WHERE id='a_000001'").get() as Record<string, unknown>;
          assert.deepEqual({ ...a }, { status: "running", collected_at: null, tmux_target: "m:a" });
          assert.equal(db.prepare("SELECT verdict FROM verifications WHERE attempt_id='a_000001'").get()!.verdict, "pass");
          const ev = db.prepare("SELECT data_json FROM events WHERE type='verify.command_started'").get() as { data_json: string };
          assert.equal((JSON.parse(ev.data_json) as { start: string }).start, "Mon Dec  1 09:00:01 2026");
          assert.equal(db.prepare("SELECT runner_start FROM missions WHERE id='m_20261201_0001'").get()!.runner_start, "Mon Dec  1 09:00:00 2026");
          if (version >= 3) {
            assert.equal(db.prepare("SELECT status FROM missions WHERE id='m_20261201_0002'").get()!.status, "waiting_quota");
            // waiting_quota 미션도 실행 중 미션으로 세어 대기열을 꺼내지 않는다
            assert.equal(queueStats(db).running, 2);
            assert.equal(claimNext(db), null);
          }
          if (version === 4) {
            const decision = db.prepare(`SELECT r.id,r.decided_by,r.reason FROM route_decisions r
              JOIN attempts a ON a.route_decision_id=r.id WHERE a.id='a_000001'`).get();
            assert.deepEqual({ ...decision }, { id: "r_old", decided_by: "pinned", reason: null });
            assert.equal(db.prepare("SELECT runs FROM agent_stats WHERE agent='fake'").get(), undefined);
            const health = db.prepare("SELECT state,reason,probe_failures FROM agent_health WHERE agent='fake'").get();
            assert.deepEqual({ ...health }, { state: "cooldown", reason: "limited:2", probe_failures: 0 });
          }
          assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
          // v3에서 생긴 waiting_quota와 queued·canceled를 받는다
          db.prepare("UPDATE missions SET status='waiting_quota' WHERE id='m_20261201_0001'").run();
          db.prepare("UPDATE missions SET status='queued' WHERE id='m_20261201_0001'").run();
          db.prepare("UPDATE missions SET status='canceled' WHERE id='m_20261201_0001'").run();
          assert.equal(db.prepare("SELECT count(*) AS n FROM daemon_lease").get()!.n, 0);
          assert.throws(() => db.prepare("INSERT INTO daemon_lease (id, pid, start, token, acquired_at) VALUES (2,1,'s','t',0)").run(), /CHECK/);
        } finally {
          db.close();
        }
      } finally {
        fs.rmSync(path.dirname(file), { recursive: true, force: true });
      }
    });
  }
});

describe("미션 대기열: 접수·꺼내기·취소", () => {
  let ctx: ReturnType<typeof makeRunner>;
  before(() => {
    ctx = makeRunner("queue", { EVOROUTE_LADDER: "fake", EVOROUTE_SLACK_ALLOWED_USERS: "U0TEST1", EVOROUTE_SLACK_ALLOWED_CHANNELS: "C0TEST1" });
    const r = registerWorkflow(ctx.runner.db, { yaml: WF, files: {} });
    assert.ok(r.ok);
  });
  after(() => ctx.cleanup());

  it("접수는 queued로 넣고 출처를 기록하며, 꺼내기는 가장 오래된 것부터 started_at을 찍는다", () => {
    const db = ctx.runner.db;
    const a = submitMission(ctx.runner, { workflow: "q", inputs: { topic: "x" }, source: "web" });
    const b = submitMission(ctx.runner, { workflow: "q", inputs: { topic: "y" }, source: "slack", slack: { channel: "C0TEST1", threadTs: "1.2", user: "U0TEST1" } });
    assert.ok(a.ok && b.ok);
    assert.equal(a.position, 1);
    assert.equal(b.position, 2);
    const rows = db.prepare("SELECT id, status, source, started_at, slack_channel, slack_thread_ts, requested_by FROM missions ORDER BY id").all() as Record<string, unknown>[];
    assert.deepEqual(rows.map((r) => ({ ...r })), [
      { id: a.missionId, status: "queued", source: "web", started_at: null, slack_channel: null, slack_thread_ts: null, requested_by: null },
      { id: b.missionId, status: "queued", source: "slack", started_at: null, slack_channel: "C0TEST1", slack_thread_ts: "1.2", requested_by: "U0TEST1" },
    ]);
    assert.deepEqual(queueStats(db), { queued: 2, running: 0 });
    assert.equal(claimNext(db), a.missionId);
    const started = db.prepare("SELECT status, started_at FROM missions WHERE id=?").get(a.missionId) as { status: string; started_at: number };
    assert.equal(started.status, "running");
    assert.ok(started.started_at > 0);
    assert.equal(queuePosition(db, b.missionId), 1);
    // 실행 중 미션이 있으면(실행 슬롯이 하나) 다음 것을 꺼내지 않고, 꺼내기 전까지 started_at은 비어 있다.
    assert.equal(claimNext(db), null);
    assert.equal((db.prepare("SELECT started_at FROM missions WHERE id=?").get(b.missionId) as { started_at: number | null }).started_at, null);
    db.prepare("UPDATE missions SET status='succeeded' WHERE id=?").run(a.missionId);
    assert.equal(claimNext(db), b.missionId);
    assert.equal(claimNext(db), null);
    db.prepare("UPDATE missions SET status='succeeded' WHERE status='running'").run();
  });

  it("잘못된 입력·없는 워크플로우는 invalid로 거부한다", () => {
    const missing = submitMission(ctx.runner, { workflow: "q", inputs: {}, source: "cli" });
    assert.deepEqual(missing, { ok: false, kind: "invalid", errors: ["inputs.topic: 필수 입력이 없습니다 (topic=<값>)"] });
    const unknown = submitMission(ctx.runner, { workflow: "nope", inputs: {}, source: "cli" });
    assert.equal(unknown.ok, false);
    assert.equal(!unknown.ok && unknown.kind, "invalid");
  });

  it("queued 취소는 즉시 canceled, 끝난 미션은 finished, 없는 미션은 not_found", () => {
    const db = ctx.runner.db;
    const s = submitMission(ctx.runner, { workflow: "q", inputs: { topic: "z" }, source: "cli" });
    assert.ok(s.ok);
    assert.deepEqual(requestCancel(db, s.missionId, "web"), { ok: true, missionId: s.missionId, status: "canceled" });
    const m = db.prepare("SELECT status, end_reason, finished_at FROM missions WHERE id=?").get(s.missionId) as Record<string, unknown>;
    assert.equal(m.status, "canceled");
    assert.equal(m.end_reason, "canceled");
    assert.ok(Number(m.finished_at) > 0);
    const steps = db.prepare("SELECT status FROM step_runs WHERE mission_id=? ORDER BY step_id").all(s.missionId) as { status: string }[];
    assert.deepEqual(steps.map((x) => x.status), ["upstream_failed", "upstream_failed"]);
    const ev = db.prepare("SELECT data_json FROM events WHERE mission_id=? AND type='mission.canceled'").get(s.missionId) as { data_json: string };
    assert.deepEqual(JSON.parse(ev.data_json), { endReason: "canceled", by: "web" });
    assert.equal(claimNext(db), null, "취소한 미션은 꺼내지 않는다");
    const again = requestCancel(db, s.missionId, "web");
    assert.equal(!again.ok && again.code, "finished");
    const none = requestCancel(db, "m_19990101_0001", "web");
    assert.equal(!none.ok && none.code, "not_found");
  });

  it("실행 중 미션 취소는 cancel_requested_at만 적고 한 번만 이벤트를 남긴다", () => {
    const db = ctx.runner.db;
    const s = submitMission(ctx.runner, { workflow: "q", inputs: { topic: "r" }, source: "cli" });
    assert.ok(s.ok);
    assert.equal(claimNext(db), s.missionId);
    assert.deepEqual(requestCancel(db, s.missionId, "slack"), { ok: true, missionId: s.missionId, status: "cancel_requested" });
    assert.deepEqual(requestCancel(db, s.missionId, "slack"), { ok: true, missionId: s.missionId, status: "cancel_requested" });
    const m = db.prepare("SELECT status, cancel_requested_at FROM missions WHERE id=?").get(s.missionId) as Record<string, unknown>;
    assert.equal(m.status, "running");
    assert.ok(Number(m.cancel_requested_at) > 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE mission_id=? AND type='mission.cancel_requested'").get(s.missionId)!.n, 1);
    db.prepare("UPDATE missions SET status='failed' WHERE id=?").run(s.missionId);
  });
});

describe("접수 때 10.4 상한 검사", () => {
  it("시간당 신규 상한을 넘는 접수는 limit으로 거부하고 이유를 돌려준다", (t) => {
    const ctx = makeRunner("queue-hour", { EVOROUTE_LADDER: "fake", EVOROUTE_MAX_MISSIONS_PER_HOUR: "2" });
    t.after(() => ctx.cleanup());
    assert.ok(registerWorkflow(ctx.runner.db, { yaml: WF, files: {} }).ok);
    for (let i = 0; i < 2; i++) assert.ok(submitMission(ctx.runner, { workflow: "q", inputs: { topic: "x" }, source: "cli" }).ok);
    assert.deepEqual(submitMission(ctx.runner, { workflow: "q", inputs: { topic: "x" }, source: "web" }), {
      ok: false, kind: "limit", errors: ["시간당 신규 미션 2건 상한(max_missions_per_hour)에 도달했습니다"],
    });
  });

  it("일일 attempt 상한과 디스크 여유 하한도 접수 때 거부한다", (t) => {
    const ctx = makeRunner("queue-day", { EVOROUTE_LADDER: "fake", EVOROUTE_MAX_ATTEMPTS_PER_DAY: "1" });
    t.after(() => ctx.cleanup());
    const db = ctx.runner.db;
    assert.ok(registerWorkflow(db, { yaml: WF, files: {} }).ok);
    db.prepare("INSERT INTO events (at, type, source) VALUES (?, 'attempt.preparing', 'engine')").run(Date.now());
    const day = submitMission(ctx.runner, { workflow: "q", inputs: { topic: "x" }, source: "cli" });
    assert.deepEqual(day, { ok: false, kind: "limit", errors: ["일일 attempt 1건 상한(max_attempts_per_day)에 도달했습니다"] });
    db.prepare("DELETE FROM events WHERE type='attempt.preparing'").run();
    const st = fs.statfsSync(ctx.home, { bigint: true });
    ctx.runner.cfg.limits.min_free_bytes = Number(st.blocks * st.bsize + 1n);
    const disk = submitMission(ctx.runner, { workflow: "q", inputs: { topic: "x" }, source: "cli" });
    assert.equal(!disk.ok && disk.kind, "limit");
    assert.match(!disk.ok ? disk.errors[0]! : "", /min_free_bytes/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM missions").get()!.n, 0, "거부한 접수는 행을 남기지 않는다");
  });
});

describe("데몬 실행권(daemon_lease)", () => {
  it("살아 있는 주인이 있으면 거부하고, 죽은 주인의 것은 회수한다", (t) => {
    const ctx = makeRunner("daemon-lease");
    t.after(() => ctx.cleanup());
    const db = ctx.runner.db;
    const first = acquireDaemonLease(db, "t");
    assert.ok(first.ok);
    assert.equal(liveDaemon(db)?.pid, process.pid);
    const second = acquireDaemonLease(db, "t");
    assert.equal(second.ok, false);
    assert.equal(!second.ok && second.holder.pid, process.pid);
    // 주인이 죽은 상황: 끝난 프로세스의 pid로 바꾼다
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    db.prepare("UPDATE daemon_lease SET pid=?").run(dead);
    assert.equal(liveDaemon(db), undefined);
    const third = acquireDaemonLease(db, "t");
    assert.ok(third.ok);
    assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE type='daemon.lease_reclaimed'").get()!.n, 1);
    releaseDaemonLease(db, first.ok ? first.token : "", "stale");
    assert.ok(liveDaemon(db), "남의 토큰으로는 풀리지 않는다");
    releaseDaemonLease(db, third.ok ? third.token : "", "test");
    assert.equal(liveDaemon(db), undefined);
  });
});

describe("대기열 중재(리뷰 daemon 1라운드 막음 3·4)", () => {
  it("데몬이 살아 있으면 직접 실행(startMission)도 같은 쓰기 잠금 안에서 대기열로 들어가고 started_at은 비어 있다", (t) => {
    const ctx = makeRunner("queue-arb", { EVOROUTE_LADDER: "fake" });
    const holder = spawn("sleep", ["30"], { stdio: "ignore" });
    t.after(() => {
      holder.kill("SIGKILL");
      ctx.cleanup();
    });
    assert.ok(registerWorkflow(ctx.runner.db, { yaml: WF, files: {} }).ok);
    const db = ctx.runner.db;
    const engine = new Engine(ctx.runner);
    // 데몬이 없으면 직접 실행은 running으로 바로 시작한다
    const direct = engine.startMission("q", { topic: "d" });
    assert.ok(direct.ok && !direct.queued);
    // 실행 중 미션(직접 run)이 있으면 대기 미션을 꺼내지 않는다
    const waiting = submitMission(ctx.runner, { workflow: "q", inputs: { topic: "w" }, source: "cli" });
    assert.ok(waiting.ok);
    assert.equal(claimNext(db), null);
    assert.equal(db.prepare("SELECT started_at FROM missions WHERE id=?").get(waiting.missionId)!.started_at, null);
    db.prepare("UPDATE missions SET status='succeeded' WHERE id=?").run(direct.missionId);
    assert.equal(claimNext(db), waiting.missionId);
    db.prepare("UPDATE missions SET status='succeeded' WHERE id=?").run(waiting.missionId);
    // 다른 프로세스의 살아 있는 데몬 실행권이 있으면 직접 실행도 queued로 들어간다
    db.prepare("INSERT INTO daemon_lease (id, pid, start, token, acquired_at) VALUES (1,?,?,?,?)").run(holder.pid!, processStart(holder.pid!)!, "t", Date.now());
    const raced = engine.startMission("q", { topic: "r" });
    assert.ok(raced.ok && raced.queued);
    const row = db.prepare("SELECT status, started_at FROM missions WHERE id=?").get(raced.missionId) as Record<string, unknown>;
    assert.deepEqual({ ...row }, { status: "queued", started_at: null });
  });

  it("이어 가기가 거듭 실패한 미션은 수거할 attempt가 없을 때만 failed로 닫아 대기열을 풀어 준다", (t) => {
    const ctx = makeRunner("queue-stuck", { EVOROUTE_LADDER: "fake" });
    t.after(() => ctx.cleanup());
    assert.ok(registerWorkflow(ctx.runner.db, { yaml: WF, files: {} }).ok);
    const db = ctx.runner.db;
    const s = submitMission(ctx.runner, { workflow: "q", inputs: { topic: "s" }, source: "cli" });
    assert.ok(s.ok);
    assert.equal(claimNext(db), s.missionId);
    db.prepare(`INSERT INTO attempts (id, mission_id, step_id, seq, agent, reason, status, workspace, run_dir)
      VALUES ('a_900001',?,'a',1,'fake','initial','running','/tmp/w','/tmp/r')`).run(s.missionId);
    assert.equal(closeStuckMission(db, s.missionId, "boom"), false, "수거 안 된 attempt가 있으면 닫지 않는다");
    db.prepare("UPDATE attempts SET collected_at=?, status='failed' WHERE id='a_900001'").run(Date.now());
    assert.equal(closeStuckMission(db, s.missionId, "boom"), true);
    const m = db.prepare("SELECT status, end_reason FROM missions WHERE id=?").get(s.missionId) as Record<string, unknown>;
    assert.deepEqual({ ...m }, { status: "failed", end_reason: "daemon_resume_failed" });
    assert.deepEqual(queueStats(db), { queued: 0, running: 0 });
  });

  it("마지막 루프 확인 뒤 finish 직전에 다른 연결에서 접수된 취소는 성공으로 덮이지 않고 canceled로 닫힌다", async (t) => {
    const ctx = makeRunner("queue-cancel-finish", { EVOROUTE_LADDER: "fake" });
    t.after(() => ctx.cleanup());
    assert.ok(registerWorkflow(ctx.runner.db, { yaml: WF, files: {} }).ok);
    const other = openDb(ctx.runner.cfg.dbPath); // API·CLI 같은 별도 연결
    t.after(() => other.close());
    const s = submitMission(ctx.runner, { workflow: "q", inputs: { topic: "f" }, source: "cli" });
    assert.ok(s.ok);
    claimNext(ctx.runner.db);
    const engine = new Engine(ctx.runner);
    const hooked = engine as unknown as { finish: (c: unknown) => void };
    const finish = hooked.finish.bind(engine);
    let answer: unknown;
    hooked.finish = (c) => {
      answer = requestCancel(other, s.missionId, "web");
      finish(c);
    };
    const summary = await engine.runMission(s.missionId);
    assert.deepEqual(answer, { ok: true, missionId: s.missionId, status: "cancel_requested" });
    assert.equal(summary.status, "canceled");
    const m = ctx.runner.db.prepare("SELECT status, end_reason FROM missions WHERE id=?").get(s.missionId) as Record<string, unknown>;
    assert.deepEqual({ ...m }, { status: "canceled", end_reason: "canceled" });
    assert.equal(ctx.runner.db.prepare("SELECT count(*) AS n FROM events WHERE mission_id=? AND type='mission.succeeded'").get(s.missionId)!.n, 0);
  });

  it("취소 요청을 받은 미션은 상한에 걸려 멈춰도 canceled로 닫는다", (t) => {
    const ctx = makeRunner("queue-cancel-limit", { EVOROUTE_LADDER: "fake" });
    t.after(() => ctx.cleanup());
    assert.ok(registerWorkflow(ctx.runner.db, { yaml: WF, files: {} }).ok);
    const db = ctx.runner.db;
    const s = submitMission(ctx.runner, { workflow: "q", inputs: { topic: "l" }, source: "cli" });
    assert.ok(s.ok);
    claimNext(db);
    assert.equal(requestCancel(db, s.missionId, "web").ok, true);
    db.exec("BEGIN IMMEDIATE");
    abortMission(db, s.missionId, "max_wall_minutes");
    db.exec("COMMIT");
    const m = db.prepare("SELECT status, end_reason FROM missions WHERE id=?").get(s.missionId) as Record<string, unknown>;
    assert.deepEqual({ ...m }, { status: "canceled", end_reason: "canceled" });
  });
});

describe("시작 승인 경계·슬롯 유지(리뷰 daemon 2라운드 막음 1~4)", () => {
  const VERIFY_WF = (marker: string) => `
id: v
version: 1
steps:
  - id: a
    prompt: "SAY v"
    verify:
      - { type: command, run: "touch ${marker}" }
`;
  const FULL_WF = "id: full\nversion: 1\nsteps:\n  - {id: a, workspace: scratch, permission_profile: full, prompt: SAY full, full_reason: 필요한 접근}\n";
  const count = (db: import("../src/db/db.js").Db, missionId: string, type: string) =>
    (db.prepare("SELECT count(*) AS n FROM events WHERE mission_id=? AND type=?").get(missionId, type) as { n: number }).n;
  const mission = (db: import("../src/db/db.js").Db, id: string) =>
    ({ ...db.prepare("SELECT status, end_reason FROM missions WHERE id=?").get(id) }) as Record<string, unknown>;

  it("one-shot 접수 트랜잭션은 살아 있는 데몬 실행권이 있으면 거부하고, 창을 열기 전인 남의 one-shot은 lost로 닫지 않는다", (t) => {
    const ctx = makeRunner("q2-adhoc", { EVOROUTE_LADDER: "fake" });
    const holder = spawn("sleep", ["30"], { stdio: "ignore" });
    t.after(() => {
      holder.kill("SIGKILL");
      ctx.cleanup();
    });
    const { runner } = ctx;
    // 창을 열기 전(행만 만든 상태)에서 멈춘 one-shot을 만든다
    const launch = runner.launch.bind(runner);
    (runner as unknown as { launch: unknown }).launch = () => ({});
    runner.start({ agent: "fake", prompt: "SAY x", timeoutMs: 60_000 });
    (runner as unknown as { launch: unknown }).launch = launch;
    const a = runner.db.prepare("SELECT a.id, a.mission_id, m.runner_pid FROM attempts a JOIN missions m ON m.id=a.mission_id").get() as { id: string; mission_id: string; runner_pid: number };
    assert.equal(a.runner_pid, process.pid, "접수한 프로세스를 남긴다");
    // 접수 프로세스가 다른 살아 있는 프로세스면 recover는 건드리지 않는다
    runner.db.prepare("UPDATE missions SET runner_pid=?, runner_start=? WHERE id=?").run(holder.pid!, processStart(holder.pid!)!, a.mission_id);
    assert.equal(runner.reconcile(a.id), "leased");
    runner.db.prepare("UPDATE missions SET runner_pid=?, runner_start=? WHERE id=?").run(holder.pid!, "utc:Thu Jan  1 00:00:00 1970", a.mission_id);
    assert.equal(runner.reconcile(a.id), "lost", "접수 프로세스가 끝났으면 기존처럼 lost로 닫는다");
    // 데몬 실행권이 살아 있으면 접수 트랜잭션이 거부한다(CLI 사전 검사 없이)
    runner.db.prepare("INSERT INTO daemon_lease (id, pid, start, token, acquired_at) VALUES (1,?,?,?,?)").run(holder.pid!, processStart(holder.pid!)!, "t", Date.now());
    assert.throws(() => runner.start({ agent: "fake", prompt: "SAY y", timeoutMs: 60_000 }), /데몬\(pid \d+\)이 이 데이터 폴더를 실행 중/);
    assert.equal((runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n, 1);
  });

  it("검증 중 attempt나 끝나지 않은 검증 명령 그룹이 남으면 미션을 닫지 않고 슬롯을 계속 점유한다", (t) => {
    const ctx = makeRunner("q2-stuck", { EVOROUTE_LADDER: "fake" });
    t.after(() => ctx.cleanup());
    assert.ok(registerWorkflow(ctx.runner.db, { yaml: WF, files: {} }).ok);
    const db = ctx.runner.db;
    const s1 = submitMission(ctx.runner, { workflow: "q", inputs: { topic: "s" }, source: "cli" });
    const s2 = submitMission(ctx.runner, { workflow: "q", inputs: { topic: "next" }, source: "cli" });
    assert.ok(s1.ok && s2.ok);
    assert.equal(claimNext(db), s1.missionId);
    db.prepare(`INSERT INTO attempts (id, mission_id, step_id, seq, agent, reason, status, workspace, run_dir, collected_at)
      VALUES ('a_900002',?,'a',1,'fake','initial','running','/tmp/w','/tmp/r',?)`).run(s1.missionId, Date.now());
    assert.equal(closeStuckMission(db, s1.missionId, "boom"), false, "수거 뒤 검증 중이면 닫지 않는다");
    db.prepare("UPDATE attempts SET status='failed' WHERE id='a_900002'").run();
    // 이전 형식 시작 시각으로 기록돼 확정할 수 없는 검증 그룹(reapGroup stuck)
    db.prepare(`INSERT INTO events (at, mission_id, step_id, attempt_id, type, source, data_json)
      VALUES (?,?,'a','a_900002','verify.command_started','engine','{"pgid":4242,"start":"Mon Dec  1 09:00:01 2026"}')`).run(Date.now(), s1.missionId);
    for (let i = 0; i < 3; i++) assert.equal(closeStuckMission(db, s1.missionId, "boom"), false, "검증 그룹이 남으면 닫지 않는다");
    assert.equal(mission(db, s1.missionId).status, "running");
    assert.equal(executionBlocker(db)?.id, "a_900002", "실행 슬롯 판정도 같은 그룹을 본다");
    assert.equal(claimNext(db), null, "다음 미션을 꺼내지 않는다");
    db.prepare(`INSERT INTO events (at, mission_id, step_id, attempt_id, type, source, data_json)
      VALUES (?,?,'a','a_900002','verify.command_reaped','engine','{"pgid":4242,"result":"gone"}')`).run(Date.now(), s1.missionId);
    assert.equal(executionBlocker(db), undefined);
    assert.equal(closeStuckMission(db, s1.missionId, "boom"), true);
    assert.equal(claimNext(db), s2.missionId);
  });

  it("데몬: 확정할 수 없는 검증 그룹 때문에 이어 가기가 거듭 실패해도 미션을 닫지 않고 다음 미션을 시작하지 않는다", async (t) => {
    const ctx = makeRunner("q2-stuck-daemon", { EVOROUTE_LADDER: "fake" });
    const group = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
    const lines: string[] = [];
    const daemon = new Daemon(ctx.runner, { port: 0, concurrency: 1, tickMs: 50, retryBackoffMs: 50, log: (l) => lines.push(l) });
    t.after(async () => {
      await daemon.stop("test");
      await daemon.drain();
      group.kill("SIGKILL");
      ctx.cleanup();
    });
    assert.ok(registerWorkflow(ctx.runner.db, { yaml: WF, files: {} }).ok);
    const db = ctx.runner.db;
    const s1 = submitMission(ctx.runner, { workflow: "q", inputs: { topic: "s" }, source: "cli" });
    const s2 = submitMission(ctx.runner, { workflow: "q", inputs: { topic: "next" }, source: "cli" });
    assert.ok(s1.ok && s2.ok);
    assert.equal(claimNext(db), s1.missionId);
    db.prepare(`INSERT INTO attempts (id, mission_id, step_id, seq, agent, reason, status, workspace, run_dir, collected_at)
      VALUES ('a_900003',?,'a',1,'fake','initial','failed','/tmp/w','/tmp/r',?)`).run(s1.missionId, Date.now());
    // 살아 있는 그룹을 이전 형식(맞지 않는) 시작 시각으로 기록: reapGroup은 확정하지 못해 stuck
    db.prepare(`INSERT INTO events (at, mission_id, step_id, attempt_id, type, source, data_json)
      VALUES (?,?,'a','a_900003','verify.command_started','engine',?)`).run(Date.now(), s1.missionId, JSON.stringify({ pgid: group.pid, start: "Mon Dec  1 09:00:01 2026" }));
    assert.ok((await daemon.start()).ok);
    await waitFor(() => lines.some((l) => /슬롯을 점유한 채 둡니다/.test(l)), 20_000);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(mission(db, s1.missionId).status, "running", "daemon_resume_failed로 닫지 않았다");
    assert.equal(mission(db, s2.missionId).status, "queued");
    assert.equal(count(db, s2.missionId, "attempt.launching"), 0);
    assert.equal(group.exitCode, null, "확정하지 못한 그룹은 죽이지 않았다");
  });

  it("attempt를 예약한 뒤 창을 열기 전에 들어온 취소는 attempt.launching을 남기지 않고 canceled로 닫는다", async (t) => {
    const ctx = makeRunner("q2-cancel-launch", { EVOROUTE_LADDER: "fake" });
    t.after(() => ctx.cleanup());
    const other = openDb(ctx.runner.cfg.dbPath);
    t.after(() => other.close());
    assert.ok(registerWorkflow(ctx.runner.db, { yaml: WF, files: {} }).ok);
    const s1 = submitMission(ctx.runner, { workflow: "q", inputs: { topic: "c" }, source: "cli" });
    assert.ok(s1.ok);
    claimNext(ctx.runner.db);
    const launch = ctx.runner.launch.bind(ctx.runner);
    (ctx.runner as unknown as { launch: typeof launch }).launch = (req) => {
      requestCancel(other, s1.missionId, "web"); // prepareNext 커밋 뒤, 작업 폴더·설정 사본 준비 전
      return launch(req);
    };
    const summary = await new Engine(ctx.runner).runMission(s1.missionId);
    assert.equal(summary.status, "canceled");
    assert.equal(count(ctx.runner.db, s1.missionId, "attempt.launching"), 0, "창을 열지 않았다");
    assert.equal(count(ctx.runner.db, s1.missionId, "attempt.running"), 0);
    const a = ctx.runner.db.prepare("SELECT fail_class, collected_at FROM attempts WHERE mission_id=?").get(s1.missionId) as { fail_class: string; collected_at: number };
    assert.equal(a.fail_class, "canceled");
    assert.ok(a.collected_at);
  });

  it("창을 연 뒤 시작 게이트를 열기 전에 들어온 취소는 attempt.running을 남기지 않고 에이전트를 시작하지 않는다", async (t) => {
    const ctx = makeRunner("q2-cancel-gate", { EVOROUTE_LADDER: "fake" });
    t.after(() => ctx.cleanup());
    const other = openDb(ctx.runner.cfg.dbPath);
    t.after(() => other.close());
    assert.ok(registerWorkflow(ctx.runner.db, { yaml: WF, files: {} }).ok);
    const s1 = submitMission(ctx.runner, { workflow: "q", inputs: { topic: "g" }, source: "cli" });
    assert.ok(s1.ok);
    claimNext(ctx.runner.db);
    const tmux = ctx.runner.tmux as unknown as { openWindow: (...a: unknown[]) => string };
    const open = tmux.openWindow.bind(tmux);
    tmux.openWindow = (...args) => {
      const target = open(...args);
      requestCancel(other, s1.missionId, "web"); // attempt.launching 커밋·창 생성 뒤, 승인 트랜잭션 전
      return target;
    };
    const summary = await new Engine(ctx.runner).runMission(s1.missionId);
    assert.equal(summary.status, "canceled");
    assert.equal(count(ctx.runner.db, s1.missionId, "attempt.launching"), 1);
    assert.equal(count(ctx.runner.db, s1.missionId, "attempt.running"), 0, "승인하지 않았다");
    const a = ctx.runner.db.prepare("SELECT fail_class, run_dir FROM attempts WHERE mission_id=?").get(s1.missionId) as { fail_class: string; run_dir: string };
    assert.equal(a.fail_class, "canceled");
    assert.equal(fs.existsSync(runFile(a.run_dir, "startGate")), false, "시작 게이트를 열지 않았다");
    assert.equal(fs.existsSync(runFile(a.run_dir, "stdout")), false, "에이전트가 시작하지 않았다");
  });

  it("작업 폴더·설정 사본 준비 중에 full 허용이 꺼지면 시작 승인 트랜잭션이 거부하고 창을 열지 않는다", async (t) => {
    const ctx = makeRunner("q2-full", { EVOROUTE_LADDER: "fake", EVOROUTE_ALLOW_FULL: "1" });
    t.after(() => ctx.cleanup());
    assert.ok(registerWorkflow(ctx.runner.db, { yaml: FULL_WF, files: {} }).ok);
    const engine = new Engine(ctx.runner);
    const started = engine.startMission("full", {});
    assert.ok(started.ok);
    const launch = ctx.runner.launch.bind(ctx.runner);
    (ctx.runner as unknown as { launch: typeof launch }).launch = (req) => {
      ctx.runner.cfg.allowFull = false; // prepareNext·launchPrepared의 확인은 지난 뒤
      return launch(req);
    };
    assert.equal((await engine.runMission(started.missionId)).status, "failed");
    assert.deepEqual(mission(ctx.runner.db, started.missionId), { status: "failed", end_reason: "full_not_allowed:a" });
    assert.equal(count(ctx.runner.db, started.missionId, "attempt.launching"), 0);
    assert.equal(count(ctx.runner.db, started.missionId, "step.full_not_allowed"), 1);
  });

  it("검증 명령 시작 기록 직전에 들어온 취소는 기록하지 않고 게이트를 열지 않은 채 명령을 죽인다", async (t) => {
    const ctx = makeRunner("q2-cancel-verify", { EVOROUTE_LADDER: "fake" });
    t.after(() => ctx.cleanup());
    const other = openDb(ctx.runner.cfg.dbPath);
    t.after(() => other.close());
    const marker = path.join(ctx.home, "verify-ran");
    assert.ok(registerWorkflow(ctx.runner.db, { yaml: VERIFY_WF(marker), files: {} }).ok);
    const engine = new Engine(ctx.runner);
    const started = engine.startMission("v", {});
    assert.ok(started.ok);
    const hooked = engine as unknown as { recordCommand: (...a: unknown[]) => void };
    const record = hooked.recordCommand.bind(engine);
    hooked.recordCommand = (...args) => {
      if (args[3] === "verify.command_started") requestCancel(other, started.missionId, "web");
      record(...args);
    };
    assert.equal((await engine.runMission(started.missionId)).status, "canceled");
    assert.equal(count(ctx.runner.db, started.missionId, "verify.command_started"), 0);
    assert.equal(fs.existsSync(marker), false, "검증 명령이 돌지 않았다");
    assert.equal(executionBlocker(ctx.runner.db), undefined);
  });
});

describe("종료 기록의 마감 판정은 두 수거 경로(waitAndCollect·reconcile)가 같다(리뷰 daemon 3라운드 막음 2)", () => {
  const exitOf = (runDir: string) => {
    const f = runFile(runDir, "exit");
    return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as { code: number; finishedAt: number }) : null;
  };
  const sleepUntil = async (at: number) => {
    while (Date.now() < at) await new Promise((r) => setTimeout(r, 50));
  };

  it("wall 마감 앞에 끝나고 마감 뒤에 기다리기 시작해도 지금 시각으로 wall 중단을 기록하지 않고 성공으로 수거한다", async (t) => {
    const ctx = makeRunner("wait-wall", { EVOROUTE_MAX_WALL_MINUTES: String(2_000 / 60_000) });
    t.after(() => ctx.cleanup());
    const started = ctx.runner.start({ agent: "fake", prompt: "SAY early", timeoutMs: 60_000 });
    await waitFor(() => exitOf(started.runDir) !== null, 10_000);
    const m = ctx.runner.db.prepare("SELECT started_at FROM missions WHERE id=?").get(started.missionId) as { started_at: number };
    assert.ok(exitOf(started.runDir)!.finishedAt < m.started_at + 2_000);
    await sleepUntil(m.started_at + 2_500);
    const outcome = await ctx.runner.waitAndCollect(started.attemptId, { timeoutMs: 60_000 });
    assert.equal(outcome.kind === "collected" && outcome.status, "succeeded");
    assert.equal((ctx.runner.db.prepare("SELECT status FROM missions WHERE id=?").get(started.missionId) as { status: string }).status, "succeeded");
  });

  it("attempt 마감은 폴링 시작이 아니라 기록된 started_at과 timeout으로 잡는다: 늦게 기다려도 마감 뒤에 끝난 것은 timeout", async (t) => {
    const ctx = makeRunner("wait-deadline");
    t.after(() => ctx.cleanup());
    const gate = path.join(ctx.home, "gate");
    const started = ctx.runner.start({ agent: "fake", prompt: `GATE ${gate}\nSAY late`, timeoutMs: 1_500 });
    const a = ctx.runner.getAttempt(started.attemptId)!;
    await sleepUntil(a.started_at! + 2_000);
    fs.writeFileSync(gate, ""); // 마감(started_at + 1.5초) 뒤에 끝나게 한다
    await waitFor(() => exitOf(started.runDir) !== null, 10_000);
    assert.equal(exitOf(started.runDir)!.code, 0);
    // 폴링 시작 기준이었다면 지금 + 1.5초가 마감이라 성공으로 보였을 것이다
    const outcome = await ctx.runner.waitAndCollect(started.attemptId, { timeoutMs: 1_500 });
    assert.equal(outcome.kind === "collected" && outcome.failClass, "timeout");
  });
});
