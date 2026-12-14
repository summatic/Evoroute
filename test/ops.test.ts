import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig, parseOpsConfig, parseSchedulesConfig, parseSmsConfig } from "../src/config.js";
import { appendEvent, openDb } from "../src/db/db.js";
import { SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_VERSION } from "../src/db/schema.js";
import { probeAvailability } from "../src/doctor.js";
import { listAlerts, raiseAlert, resolveAlert } from "../src/ops/alerts.js";
import { runHealthChecks } from "../src/ops/health.js";
import { dailyProbeWindow, planPeriodicProbe, runPeriodicProbe } from "../src/ops/probe.js";
import { SlackBridge } from "../src/slack/bridge.js";
import { renderOpsNotice } from "../src/slack/format.js";
import { makeRedactor } from "../src/slack/redact.js";
import { makeRunner, stripNodeWarnings, waitFor } from "./helpers.js";
import { ALLOWED_CHANNEL, ALLOWED_USER, FakeSlack } from "./slack-fake.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const GB = 1024n ** 3n;

describe("c1: DB v5→v6 마이그레이션과 config.json ops/schedules/sms 검증", () => {
  it("v5 DB를 열면 기존 데이터를 유지한 채 v6 5개 테이블을 만들고 foreign_key_check를 통과한다", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-v5v6-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, "evoroute.db");

    // 1) v5 DB를 직접 만들고 기존 데이터를 넣는다.
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA foreign_keys=OFF");
    raw.exec(SCHEMA_V1);
    raw.exec(SCHEMA_V2);
    raw.exec(SCHEMA_V3);
    raw.exec(SCHEMA_V4);
    raw.exec(SCHEMA_V5);
    raw.exec("PRAGMA user_version = 5");
    raw.exec("PRAGMA foreign_keys=ON");
    const now = 1_770_000_000_000;
    raw.prepare("INSERT INTO workflow_defs (id, version, yaml, sha256, created_at) VALUES ('wf1', 1, 'id: wf1', 'abc', ?)").run(now);
    raw.prepare(
      "INSERT INTO missions (id, workflow_id, workflow_ver, title, inputs_json, status, source, created_at) VALUES ('m_v5', 'wf1', 1, '기존 미션', '{}', 'succeeded', 'cli', ?)",
    ).run(now);
    raw.prepare(
      "INSERT INTO step_runs (mission_id, step_id, kind, depends_on, depth, status) VALUES ('m_v5', 's1', 'agent', '[]', 0, 'succeeded')",
    ).run();
    raw.prepare(
      "INSERT INTO agent_health (agent, model, state, checked_at, probe_failures) VALUES ('codex', '*', 'ok', ?, 0)",
    ).run(now);
    raw.close();

    // 2) openDb로 열어 v6로 자동 이전한다.
    const db = openDb(dbPath);
    t.after(() => db.close());

    const ver = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    assert.equal(ver, SCHEMA_VERSION);
    assert.ok(ver >= 6);

    // 3) 5개 신규 테이블 존재 확인
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
    for (const name of ["ops_alerts", "schedules", "schedule_runs", "sms_messages", "sms_replies"]) {
      assert.ok(tables.includes(name), `테이블 누락: ${name}`);
    }

    // 4) 기존 v5 데이터 무손실 유지
    const m = db.prepare("SELECT id, title, status FROM missions WHERE id='m_v5'").get() as { id: string; title: string; status: string };
    assert.deepEqual({ ...m }, { id: "m_v5", title: "기존 미션", status: "succeeded" });
    const ah = db.prepare("SELECT agent, state FROM agent_health WHERE agent='codex'").get() as { agent: string; state: string };
    assert.deepEqual({ ...ah }, { agent: "codex", state: "ok" });

    // 5) 신규 테이블 쓰기 및 외래 키 제약 검증
    db.prepare(
      "INSERT INTO schedules (id, name, kind, every_minutes, spec_json, updated_at) VALUES ('sc1', '점검', 'script', 10, '{}', ?)",
    ).run(now);
    db.prepare(
      "INSERT INTO schedule_runs (id, schedule_id, status, started_at) VALUES ('sr1', 'sc1', 'succeeded', ?)",
    ).run(now);
    db.prepare(
      "INSERT INTO sms_messages (id, sender, received_at, body_redacted, created_at, updated_at) VALUES ('sms1', '+821000000000', ?, '확인 부탁', ?, ?)",
    ).run(now, now, now);
    db.prepare(
      "INSERT INTO sms_replies (id, sms_id, idempotency_key, recipient, body, approved_by, approved_channel, status, created_at, updated_at) VALUES ('rep1', 'sms1', 'k1', '+821000000000', '네', 'U1', 'C1', 'queued', ?, ?)",
    ).run(now, now);

    assert.throws(() => {
      db.prepare("INSERT INTO schedule_runs (id, schedule_id, status, started_at) VALUES ('sr_bad', 'missing', 'failed', ?)").run(now);
    });
    assert.throws(() => {
      db.prepare(
        "INSERT INTO sms_replies (id, sms_id, idempotency_key, recipient, body, approved_by, approved_channel, status, created_at, updated_at) VALUES ('rep_bad', 'missing', 'k2', '+82', 'x', 'U1', 'C1', 'queued', ?, ?)",
      ).run(now, now);
    });
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  });

  it("config.json에 ops/schedules/sms가 없으면 기본값(비활성)으로 기존 동작과 100% 호환되고, 잘못된 설정은 거부한다", (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-cfg-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));

    // 설정 파일 없음 -> ops/sms 비활성, schedules 빈 배열
    const bare = loadConfig({ EVOROUTE_HOME: home, HOME: home });
    assert.equal(bare.ops.enabled, false);
    assert.equal(bare.ops.alertChannel, null);
    assert.deepEqual(bare.schedules, []);
    assert.equal(bare.sms.enabled, false);

    // 정상 설정 파일
    const cfgFile = path.join(home, "config.json");
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        ops: { disk_min_gb: 5, alert_cooldown_minutes: 30, check_tailscale: true, alert_channel: ALLOWED_CHANNEL },
        schedules: [
          { id: "morning", name: "아침 브리핑", kind: "briefing", cron: "0 8 * * *", jitter_sec: 120 },
          { id: "ping", kind: "script", every_minutes: 15, command: "echo NO_REPLY" },
        ],
        sms: { enabled: true, remind_after_minutes: 45, notify_channel: ALLOWED_CHANNEL },
      }),
      { mode: 0o600 },
    );
    const loaded = loadConfig({ EVOROUTE_HOME: home, HOME: home });
    assert.equal(loaded.ops.enabled, true);
    assert.equal(loaded.ops.diskMinGb, 5);
    assert.equal(loaded.ops.alertCooldownMinutes, 30);
    assert.equal(loaded.ops.checkTailscale, true);
    assert.equal(loaded.ops.alertChannel, ALLOWED_CHANNEL);
    assert.equal(loaded.schedules.length, 2);
    assert.equal(loaded.schedules[0]!.cron, "0 8 * * *");
    assert.equal(loaded.schedules[0]!.jitterSec, 120);
    assert.equal(loaded.schedules[1]!.everyMinutes, 15);
    assert.equal(loaded.schedules[1]!.silentToken, "NO_REPLY");
    assert.equal(loaded.sms.enabled, true);
    assert.equal(loaded.sms.remindAfterMinutes, 45);

    // 잘못된 설정들 거부
    assert.throws(() => parseOpsConfig({ alert_channel: "D12345678" }), /DM 제외/);
    assert.throws(() => parseOpsConfig({ unknown_key: 1 }), /모르는 키/);
    assert.throws(() => parseSchedulesConfig([{ id: "a", kind: "script", cron: "0 8 * * *", every_minutes: 5, command: "true" }]), /하나만/);
    assert.throws(() => parseSchedulesConfig([{ id: "a", kind: "script", cron: "0 0 31 2 *", command: "true" }]), /달력/);
    assert.throws(() => parseSchedulesConfig([{ id: "a", kind: "briefing", every_minutes: 60, command: "echo hi" }]), /쓰지 않습니다/);
    assert.throws(
      () =>
        parseSchedulesConfig([
          { id: "dup", kind: "briefing", every_minutes: 60 },
          { id: "dup", kind: "briefing", every_minutes: 30 },
        ]),
      /겹칩니다/,
    );
    assert.throws(() => parseSmsConfig({ notify_channel: "D99999999" }), /DM 제외/);

    // 그룹/기타 쓰기 권한 거부(config-guard 보호)
    fs.chmodSync(cfgFile, 0o666);
    assert.throws(() => loadConfig({ EVOROUTE_HOME: home, HOME: home }), /쓸 수 있습니다/);
  });
});

describe("c2: 0-토큰 헬스체크·쿨다운·복구 전환과 주기 doctor --probe", () => {
  it("모두 정상이면 알림 0건(무음 억제), 이상 발생·쿨다운 경과·복구 전환 시에만 ops.notify를 남긴다", async (t) => {
    const { runner, cleanup } = makeRunner("ops-health", {
      EVOROUTE_OPS_JSON: JSON.stringify({ enabled: true, disk_min_gb: 2, alert_cooldown_minutes: 60, check_tailscale: true }),
    });
    t.after(cleanup);
    const db = runner.db;
    const notices = () => db.prepare("SELECT seq, at, data_json FROM events WHERE type='ops.notify' ORDER BY seq").all() as { seq: number; at: number; data_json: string }[];

    const t0 = 1_770_000_000_000;
    let free = 10n * GB;
    let tsOk = true;
    const check = (now: number) =>
      runHealthChecks(db, runner.cfg, {
        now,
        freeBytes: () => free,
        checkTailscale: async () => (tsOk ? { ok: true, backendState: "Running", online: true } : { ok: false, backendState: "Stopped", error: "BackendState=Stopped" }),
      });

    // 1) 정상 상태: 알림 0건, ops_alerts 0행
    const r0 = await check(t0);
    assert.equal(r0.observed.length, 0);
    assert.equal(listAlerts(db, { all: true }).length, 0);
    assert.equal(notices().length, 0);

    // 2) 디스크 부족 + Tailscale 끊김 + agent unavailable + signin_expiring + daemon.lease_reclaimed 동시 발생
    free = 1n * GB;
    tsOk = false;
    db.prepare("INSERT INTO agent_health (agent, model, state, probe_reason, probe_failures, checked_at) VALUES ('codex','*','unavailable','sign_in',2,?)").run(t0);
    appendEvent(db, { type: "agent.signin_expiring", source: "process", at: t0, data: { agent: "claude", message: "token expires soon" } });
    appendEvent(db, { type: "daemon.lease_reclaimed", source: "daemon", at: t0, data: { deadPid: 4242, deadStart: "x" } });

    const r1 = await check(t0 + 1_000);
    assert.deepEqual(r1.reconciled.opened.sort(), [
      "agent_unavailable:codex/*",
      "daemon_restart:lease_reclaimed",
      "disk_low",
      "signin_expiring:claude",
      "tailscale_down",
    ]);
    assert.equal(notices().length, 5);
    assert.equal(listAlerts(db).length, 5);

    // 3) 쿨다운(60분) 이내 재점검: 모두 suppressed, 추가 알림 0건
    const r2 = await check(t0 + 30 * 60_000);
    assert.equal(r2.reconciled.opened.length, 0);
    assert.equal(r2.reconciled.reminded.length, 0);
    assert.equal(r2.reconciled.suppressed.length, 5);
    assert.equal(notices().length, 5);

    // 4) 쿨다운 경과(61분 뒤): 재알림(reminder) 발송 (daemon_restart는 1시간 창 경과로 복구됨!)
    const r3 = await check(t0 + 61 * 60_000);
    assert.deepEqual(r3.reconciled.resolved, ["daemon_restart:lease_reclaimed"]);
    assert.deepEqual(r3.reconciled.reminded.sort(), [
      "agent_unavailable:codex/*",
      "disk_low",
      "signin_expiring:claude",
      "tailscale_down",
    ]);
    assert.equal(notices().length, 5 + 5);

    // 5) 나머지 4종 모두 복구: open → resolved 알림 4건
    free = 8n * GB;
    tsOk = true;
    db.prepare("UPDATE agent_health SET state='ok', probe_failures=0, probe_checked_at=? WHERE agent='codex'").run(t0 + 62 * 60_000);
    db.prepare("INSERT INTO agent_health (agent, model, state, probe_failures, checked_at, probe_checked_at) VALUES ('claude','*','ok',0,?,?)").run(
      t0 + 62 * 60_000,
      t0 + 62 * 60_000,
    );
    const r4 = await check(t0 + 62 * 60_000);
    assert.deepEqual(r4.reconciled.resolved.sort(), [
      "agent_unavailable:codex/*",
      "disk_low",
      "signin_expiring:claude",
      "tailscale_down",
    ]);
    assert.equal(listAlerts(db).length, 0);
    assert.equal(listAlerts(db, { all: true }).length, 5);
    assert.equal(notices().length, 14);

    // 6) 복구 후 정상 유지: 추가 알림 0건
    const r5 = await check(t0 + 63 * 60_000);
    assert.equal(r5.observed.length, 0);
    assert.equal(notices().length, 14);
  });

  it("check_tailscale=false이면 tailscale 점검을 호출하지 않는다", async (t) => {
    const { runner, cleanup } = makeRunner("ops-no-ts", {
      EVOROUTE_OPS_JSON: JSON.stringify({ enabled: true, disk_min_gb: 0, check_tailscale: false }),
    });
    t.after(cleanup);
    let called = false;
    const res = await runHealthChecks(runner.db, runner.cfg, {
      now: 1_770_000_000_000,
      checkTailscale: async () => {
        called = true;
        return { ok: false, error: "should not run" };
      },
    });
    assert.equal(called, false);
    assert.ok(!res.checkedKinds.includes("tailscale_down"));
  });

  it("주기 doctor --probe는 유휴 슬롯일 때만, unavailable 15분 복구 확인 및 정상 시 일 1회(지터 포함) 정기 점검을 수행한다", async (t) => {
    const { runner, cleanup } = makeRunner("ops-probe", {
      EVOROUTE_OPS_JSON: JSON.stringify({ enabled: true, probe_recovery_minutes: 15, probe_daily_hour: 4 }),
    });
    t.after(cleanup);
    const db = runner.db;
    const probed: string[][] = [];
    const fakeProbe: typeof probeAvailability = async (_cfg, agents = []) => {
      probed.push([...agents]);
      return agents.map((agent) => ({ agent, version: `${agent} 1.0`, failure: null, reason: null, state: "ok", streak: 0 }));
    };

    const base = new Date(2026, 5, 10, 4, 0, 0, 0).getTime(); // 지역 시각 04:00:00

    // 1) 슬롯 사용 중이면(isBusy=true) 실행하지 않는다
    const busyPlan = planPeriodicProbe(db, runner.cfg, { now: base + 600_000, isBusy: () => true, dailyJitterSec: 0 });
    assert.deepEqual(busyPlan, { run: false, reason: "busy" });

    // 실행 중 미션이 DB에 있어도 실행하지 않는다
    db.prepare("INSERT INTO workflow_defs (id, version, yaml, sha256, created_at) VALUES ('w', 1, 'id: w', 'h', ?)").run(base);
    db.prepare("INSERT INTO missions (id, workflow_id, workflow_ver, inputs_json, status, source, created_at) VALUES ('m_run', 'w', 1, '{}', 'running', 'cli', ?)").run(base);
    assert.deepEqual(planPeriodicProbe(db, runner.cfg, { now: base + 600_000, dailyJitterSec: 0 }), { run: false, reason: "busy" });
    db.prepare("UPDATE missions SET status='succeeded' WHERE id='m_run'").run();

    // 2) unavailable 에이전트 15분 복구 확인(해당 에이전트만 probe)
    db.prepare("INSERT INTO agent_health (agent, model, state, probe_failures, checked_at, probe_checked_at) VALUES ('codex','*','unavailable',2,?,?)").run(base, base);
    // 10분 뒤: 아직 대기
    const wait1 = await runPeriodicProbe(db, runner.cfg, { now: base + 10 * 60_000, probe: fakeProbe, recoveryJitterSec: 0 });
    assert.equal(wait1.ran, false);
    assert.equal(wait1.reason, "recovery_wait");
    // 15분 뒤: codex만 probe
    const rec = await runPeriodicProbe(db, runner.cfg, {
      now: base + 15 * 60_000,
      probe: async (cfg, agents = []) => {
        const res = await fakeProbe(cfg, agents);
        for (const a of agents) {
          db.prepare("UPDATE agent_health SET state='ok', probe_failures=0, probe_checked_at=? WHERE agent=?").run(base + 15 * 60_000, a);
        }
        return res;
      },
      recoveryJitterSec: 0,
    });
    assert.equal(rec.ran, true);
    assert.equal(rec.mode, "recovery");
    assert.deepEqual(rec.agents, ["codex"]);
    assert.deepEqual(probed, [["codex"]]);

    // 3) 모두 정상이 된 뒤 일 1회 정기 점검(지터 준수 + 하루 1회 중복 방지)
    const { targetAt } = dailyProbeWindow(base, 4, 300, () => 0.5); // 04:00:00 + 150s
    assert.ok(targetAt > base && targetAt <= base + 300_000);
    // 지터 시각 직전 -> 아직 실행 안 함
    const beforeJitter = await runPeriodicProbe(db, runner.cfg, { now: targetAt - 1, probe: fakeProbe, dailyJitterSec: 300, random: () => 0.5 });
    assert.equal(beforeJitter.ran, false);
    assert.equal(beforeJitter.reason, "daily_not_due");
    // 지터 시각 도달 -> 전체 에이전트 daily probe 1회 실행
    const daily1 = await runPeriodicProbe(db, runner.cfg, { now: targetAt, probe: fakeProbe, dailyJitterSec: 300, random: () => 0.5 });
    assert.equal(daily1.ran, true);
    assert.equal(daily1.mode, "daily");
    assert.deepEqual([...daily1.agents!].sort(), ["agy", "claude", "codex"]);
    // 같은 날 몇 시간 뒤 -> 이미 실행했으므로 건너뜀
    const dailyAgain = await runPeriodicProbe(db, runner.cfg, { now: base + 5 * 60 * 60_000, probe: fakeProbe, dailyJitterSec: 300, random: () => 0.5 });
    assert.equal(dailyAgain.ran, false);
    assert.equal(dailyAgain.reason, "daily_not_due");
    // 다음 날 04:05 -> 다시 1회 실행
    const nextDay = new Date(2026, 5, 11, 4, 6, 0, 0).getTime();
    const daily2 = await runPeriodicProbe(db, runner.cfg, { now: nextDay, probe: fakeProbe, dailyJitterSec: 300, random: () => 0.5 });
    assert.equal(daily2.ran, true);
    assert.equal(daily2.mode, "daily");
  });

  it("doctor.probeAvailability는 지정된 에이전트만 선택 점검할 수 있다", async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-probe-sel-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const bin = path.join(home, "bin");
    const trace = path.join(home, "trace");
    fs.mkdirSync(bin);
    for (const name of ["agy", "claude", "codex"]) {
      fs.writeFileSync(
        path.join(bin, name),
        `#!/usr/bin/env node
const fs = require("node:fs");
const agent = ${JSON.stringify(name)};
fs.appendFileSync(${JSON.stringify(trace)}, agent + "\\n");
if (process.argv.includes("--version")) {
  console.log(agent + " 1.0.0");
} else {
  const out = agent === "codex"
    ? [{ type: "item.completed", item: { type: "agent_message", text: "ok" } }, { type: "turn.completed" }]
    : agent === "claude"
      ? [{ type: "result", subtype: "success", result: "ok" }]
      : [{ event: "result", result: { status: "SUCCESS", response: "ok" } }];
  for (const e of out) console.log(JSON.stringify(e));
}
`,
        { mode: 0o700 },
      );
    }
    const prevPath = process.env.PATH;
    process.env.PATH = [bin, path.dirname(process.execPath), prevPath].join(path.delimiter);
    t.after(() => {
      process.env.PATH = prevPath;
    });

    const cfg = loadConfig({ EVOROUTE_HOME: path.join(home, "data"), HOME: home });
    const results = await probeAvailability(cfg, ["codex"]);
    assert.equal(results.length, 1);
    assert.equal(results[0]!.agent, "codex");
    assert.equal(results[0]!.state, "ok");
    const called = fs.readFileSync(trace, "utf8").trim().split("\n");
    assert.ok(called.every((c) => c === "codex"), `codex만 호출되어야 함: ${called.join(",")}`);
  });
});

describe("c2: Slack 운영 경보 전송·허용 채널 검증·비밀/URL 마스킹과 evoroute alerts CLI", () => {
  it("허용된 alert_channel로만 경보를 보내고, 토큰·URL·Slack 멘션을 마스킹·이스케이프하며 끊김 뒤 재전송한다", async (t) => {
    const botSecret = "xoxb-secret-9999999999-testtoken";
    const { runner, cleanup } = makeRunner("ops-slack", {
      EVOROUTE_SLACK_ENABLED: "1",
      EVOROUTE_SLACK_ALLOWED_USERS: ALLOWED_USER,
      EVOROUTE_SLACK_ALLOWED_CHANNELS: ALLOWED_CHANNEL,
      EVOROUTE_OPS_JSON: JSON.stringify({ enabled: true, alert_channel: ALLOWED_CHANNEL, alert_cooldown_minutes: 60 }),
    });
    const clock = { t: 1_770_100_000_000 };
    const fake = new FakeSlack(() => clock.t);
    fake.autoConnect = false;
    const logs: string[] = [];
    const bridge = new SlackBridge({
      runner,
      cfg: runner.cfg.slack!,
      socket: fake.socket,
      api: fake.api,
      dashboard: () => "http://127.0.0.1:7799",
      wake: () => {},
      log: (l) => logs.push(l),
      redact: makeRedactor([botSecret]),
      now: () => clock.t,
      tickMs: 1_000_000,
      sendGapMs: 0,
      random: () => 0.5,
    });
    t.after(async () => {
      await bridge.stop();
      cleanup();
    });

    bridge.start();
    // 1) 끊긴 상태에서 경보 발생 + 복구(비밀 토큰·URL·<!channel> 포함)
    raiseAlert(
      runner.db,
      {
        kind: "disk_low",
        fingerprint: "disk_low",
        severity: "critical",
        message: `<!channel> 부족 ${botSecret} https://internal.example.com/hook?a=1`,
      },
      clock.t,
      60 * 60_000,
    );
    await bridge.kick();
    assert.equal(fake.posts().length, 0, "끊긴 동안에는 전송하지 않고 slack.pending에 보관");

    resolveAlert(runner.db, "disk_low", clock.t + 5_000, "디스크 여유 10 GB로 복구");
    await bridge.kick();

    // 2) 연결 복구 → 순서대로 2건 전송, 중복 없음
    fake.restore();
    await waitFor(() => bridge.connected, 2_000);
    await bridge.kick();
    const posts = fake.posts();
    assert.equal(posts.length, 2);
    assert.equal(posts[0]!.args.channel, ALLOWED_CHANNEL);
    const firstText = String(posts[0]!.args.text);
    const secondText = String(posts[1]!.args.text);
    assert.match(firstText, /경보/);
    assert.match(firstText, /\[redacted\]/);
    assert.match(firstText, /\[url\]/);
    assert.ok(!firstText.includes(botSecret));
    assert.ok(!firstText.includes("https://internal.example.com"));
    assert.ok(firstText.includes("&lt;!channel&gt;"));
    assert.match(secondText, /복구/);

    // 다시 kick해도 중복 전송 없음
    await bridge.kick();
    assert.equal(fake.posts().length, 2);

    // renderOpsNotice 직접 확인: 토큰·URL·제어문자·런타임 환경 비밀 마스킹
    const prevKey = process.env.ANTHROPIC_API_KEY;
    const dummyApi = "sk-ant-api03-runtime-secret-1234567890";
    process.env.ANTHROPIC_API_KEY = dummyApi;
    t.after(() => {
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
    });
    const rendered = renderOpsNotice(
      { category: "ops.alert", state: "open", severity: "warn", title: "<@U999> 경고", text: `토큰 ${botSecret} api=${dummyApi} url http://a.b/c` },
      clock.t,
      makeRedactor([botSecret]),
    );
    assert.ok(!rendered.includes(botSecret));
    assert.ok(!rendered.includes(dummyApi));
    assert.ok(!rendered.includes("http://a.b/c"));
    assert.ok(rendered.includes("&lt;@U999&gt;"));

    // detail_json은 긴 페이로드여도 유효한 JSON을 유지하며 비밀을 절단 전에 가린다
    raiseAlert(
      runner.db,
      {
        kind: "disk_low",
        fingerprint: "disk_low_json",
        severity: "warn",
        message: `키=${dummyApi}`,
        detail: { big: "a".repeat(5_000) + dummyApi, apiKey: dummyApi },
      },
      clock.t + 10_000,
      60_000,
    );
    const row = runner.db.prepare("SELECT message, detail_json FROM ops_alerts WHERE fingerprint='disk_low_json'").get() as { message: string; detail_json: string };
    assert.ok(!row.message.includes(dummyApi));
    assert.ok(!row.detail_json.includes(dummyApi));
    assert.doesNotThrow(() => JSON.parse(row.detail_json), "detail_json은 항상 유효한 JSON이어야 한다");
  });

  it("alert_channel이 slack.allowed_channels 밖이면 운영 알림을 절대 보내지 않는다", async (t) => {
    const { runner, cleanup } = makeRunner("ops-slack-deny", {
      EVOROUTE_SLACK_ENABLED: "1",
      EVOROUTE_SLACK_ALLOWED_USERS: ALLOWED_USER,
      EVOROUTE_SLACK_ALLOWED_CHANNELS: ALLOWED_CHANNEL,
      EVOROUTE_OPS_JSON: JSON.stringify({ enabled: true, alert_channel: "C99999999" }),
    });
    const clock = { t: 1_770_100_000_000 };
    const fake = new FakeSlack(() => clock.t);
    const logs: string[] = [];
    const bridge = new SlackBridge({
      runner,
      cfg: runner.cfg.slack!,
      socket: fake.socket,
      api: fake.api,
      dashboard: () => null,
      wake: () => {},
      log: (l) => logs.push(l),
      now: () => clock.t,
      tickMs: 1_000_000,
      sendGapMs: 0,
    });
    t.after(async () => {
      await bridge.stop();
      cleanup();
    });

    bridge.start();
    await waitFor(() => bridge.connected, 2_000);
    raiseAlert(runner.db, { kind: "disk_low", fingerprint: "disk_low", severity: "warn", message: "부족" }, clock.t, 60_000);
    await bridge.kick();
    assert.equal(fake.posts().length, 0);
    assert.ok(logs.some((l) => l.includes("allowed_channels 밖")));
  });

  it("slack.pending에 담긴 뒤 허용 채널에서 빠지면 전송 직전 차단(channel_not_allowed)하고 보내지 않는다", async (t) => {
    const { runner, cleanup } = makeRunner("ops-slack-revoke", {
      EVOROUTE_SLACK_ENABLED: "1",
      EVOROUTE_SLACK_ALLOWED_USERS: ALLOWED_USER,
      EVOROUTE_SLACK_ALLOWED_CHANNELS: ALLOWED_CHANNEL,
      EVOROUTE_OPS_JSON: JSON.stringify({ enabled: true, alert_channel: ALLOWED_CHANNEL }),
    });
    const clock = { t: 1_770_100_000_000 };
    const fake = new FakeSlack(() => clock.t);
    fake.autoConnect = false;
    const bridge = new SlackBridge({
      runner,
      cfg: runner.cfg.slack!,
      socket: fake.socket,
      api: fake.api,
      dashboard: () => null,
      wake: () => {},
      log: () => {},
      now: () => clock.t,
      tickMs: 1_000_000,
      sendGapMs: 0,
    });
    t.after(async () => {
      await bridge.stop();
      cleanup();
    });

    bridge.start();
    raiseAlert(runner.db, { kind: "disk_low", fingerprint: "disk_low", severity: "warn", message: "부족" }, clock.t, 60_000);
    await bridge.kick();
    // 연결 복구 전 허용 목록에서 채널 제거
    runner.cfg.slack!.allowedChannels = [];
    fake.restore();
    await waitFor(() => bridge.connected, 2_000);
    await bridge.kick();
    assert.equal(fake.posts().length, 0);
    const failed = runner.db.prepare("SELECT data_json FROM events WHERE type='slack.failed' ORDER BY seq DESC LIMIT 1").get() as { data_json: string } | undefined;
    assert.ok(failed && failed.data_json.includes("channel_not_allowed"));
  });

  it("evoroute alerts [--all] [--json] CLI가 미해결·전체 경보를 조회한다", (t) => {
    const { runner, home, cleanup } = makeRunner("cli-alerts");
    t.after(cleanup);
    const now = 1_770_200_000_000;
    raiseAlert(runner.db, { kind: "disk_low", fingerprint: "disk_low", severity: "critical", message: "디스크 1.0 GB" }, now, 60_000);
    raiseAlert(runner.db, { kind: "tailscale_down", fingerprint: "tailscale_down", severity: "warn", message: "연결 끊김" }, now + 1000, 60_000);
    resolveAlert(runner.db, "tailscale_down", now + 2000);

    const runCli = (args: string[]) => {
      const r = spawnSync(process.execPath, [cli, ...args], {
        env: { ...process.env, EVOROUTE_HOME: home, HOME: path.join(home, "user") },
        encoding: "utf8",
        timeout: 8_000,
      });
      assert.equal(r.status, 0, stripNodeWarnings(r.stderr));
      assert.equal(stripNodeWarnings(r.stderr).trim(), "");
      return r.stdout;
    };

    const openOut = runCli(["alerts"]);
    assert.match(openOut, /disk_low/);
    assert.ok(!openOut.includes("tailscale_down"));

    const allJson = JSON.parse(runCli(["alerts", "--all", "--json"])) as { alerts: { kind: string; status: string }[] };
    assert.equal(allJson.alerts.length, 2);
    assert.deepEqual(
      allJson.alerts.map((a) => [a.kind, a.status]).sort(),
      [
        ["disk_low", "open"],
        ["tailscale_down", "resolved"],
      ],
    );
  });
});
