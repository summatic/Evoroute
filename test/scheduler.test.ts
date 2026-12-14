import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Daemon } from "../src/daemon/daemon.js";
import { acquireDaemonLease } from "../src/daemon/queue.js";
import { listAlerts } from "../src/ops/alerts.js";
import { opsAddon } from "../src/ops/addon.js";
import { buildBriefing } from "../src/ops/briefing.js";
import { jitterMs, nextCronTime, nextIntervalTime, nextRunTime, parseCron } from "../src/ops/cron.js";
import { listScheduleRuns, listSchedules, reapProcessGroup, recoverScheduleRuns, runDueSchedules, runScriptCommand, syncSchedules, workflowRunPrefix } from "../src/ops/scheduler.js";
import { groupState, type ProcSys, processStart, selfProcessStart, type ToolRun } from "../src/proc.js";
import { SlackBridge } from "../src/slack/bridge.js";
import { registerWorkflow } from "../src/workflow/registry.js";
import { makeRunner, sleep, stripNodeWarnings, waitFor } from "./helpers.js";
import { ALLOWED_CHANNEL, ALLOWED_USER, FakeSlack } from "./slack-fake.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));

const ECHO_WF = `
id: sched-echo
version: 1
description: 예약 테스트 워크플로우
inputs:
  msg: { type: string, required: true }
steps:
  - id: say
    prompt: "SAY {{inputs.msg}}"
    verify: [output_nonempty]
`;

describe("c3: cron·간격·정시 지터 계산", () => {
  it("5필드 cron, every_minutes, 결정적 정시 지터를 정확히 계산한다", () => {
    const base = new Date(2026, 5, 10, 7, 30, 0, 0).getTime(); // 2026-06-10 07:30 (수)
    const c = parseCron("0 8 * * *");
    const next = nextCronTime(c, base)!;
    const d = new Date(next);
    assert.equal(d.getHours(), 8);
    assert.equal(d.getMinutes(), 0);
    assert.equal(d.getDate(), 10);

    // 일요일(0과 7 동일)
    const sun = parseCron("15 9 * * 7");
    assert.ok(sun.weekdays.has(0));

    // every_minutes epoch 정렬
    const iv = nextIntervalTime(15, 1_770_000_000_000);
    assert.equal(iv % (15 * 60_000), 0);
    assert.ok(iv > 1_770_000_000_000);

    // 정시 지터: 같은 (id, slot)이면 결정적으로 같고, [0, jitterSec*1000] 범위이며, 서로 다른 id는 분산된다
    const j1a = jitterMs("job-a", next, 120);
    const j1b = jitterMs("job-a", next, 120);
    assert.equal(j1a, j1b);
    assert.ok(j1a >= 0 && j1a <= 120_000);
    assert.equal(jitterMs("job-a", next, 0), 0);
    const spread = new Set(["a", "b", "c", "d", "e", "f"].map((id) => jitterMs(id, next, 120)));
    assert.ok(spread.size > 1, "서로 다른 스케줄은 지터가 분산되어야 한다");

    const withJitter = nextRunTime({ cron: "0 8 * * *", jitterSec: 60 }, "job-a", base, () => 0.5)!;
    assert.equal(withJitter, next + Math.floor(0.5 * 60_001));
  });
});

describe("c3: 내장 스케줄러 3종(script·workflow·briefing)과 NO_REPLY 침묵", () => {
  it("script의 NO_REPLY·빈 출력 침묵, 일반 보고, 실패 경보 및 복구를 처리한다", async (t) => {
    const { runner, cleanup } = makeRunner("sched-script", {
      EVOROUTE_SCHEDULES_JSON: JSON.stringify([
        { id: "silent-token", name: "침묵 토큰", kind: "script", every_minutes: 10, jitter_sec: 0, command: "printf 'NO_REPLY\\n'" },
        { id: "silent-empty", name: "빈 출력", kind: "script", every_minutes: 10, jitter_sec: 0, command: "printf '   \\n'" },
        { id: "noisy", name: "상태 보고", kind: "script", every_minutes: 10, jitter_sec: 0, command: "echo '정상 보고 https://secret.local/tok'" },
        { id: "quiet-notify-off", name: "알림 끔", kind: "script", every_minutes: 10, jitter_sec: 0, command: "echo 'DB에만 남김'", notify: false },
        { id: "flaky", name: "간헐 실패", kind: "script", every_minutes: 10, jitter_sec: 0, command: "echo fail" },
      ]),
    });
    t.after(cleanup);

    const t0 = 1_770_000_000_000;
    syncSchedules(runner.db, runner.cfg.schedules, t0);
    const rows = listSchedules(runner.db);
    assert.equal(rows.length, 5);
    const dueTime = Math.max(...rows.map((r) => r.next_run_at!));

    let flakyFail = true;
    const outcomes = await runDueSchedules(runner, {
      now: dueTime,
      runScript: async (cmd) => {
        if (cmd === "echo fail") {
          return flakyFail
            ? { exitCode: 1, stdout: "", stderr: "boom", error: null }
            : { exitCode: 0, stdout: "recovered\n", stderr: "", error: null };
        }
        if (cmd.includes("NO_REPLY")) return { exitCode: 0, stdout: "NO_REPLY\n", stderr: "", error: null };
        if (cmd.includes("   ")) return { exitCode: 0, stdout: "   \n", stderr: "", error: null };
        if (cmd.includes("DB에만")) return { exitCode: 0, stdout: "DB에만 남김\n", stderr: "", error: null };
        return { exitCode: 0, stdout: "정상 보고 https://secret.local/tok\n", stderr: "", error: null };
      },
    });
    assert.equal(outcomes.length, 5);
    const byId = new Map(outcomes.map((o) => [o.scheduleId, o]));
    assert.equal(byId.get("silent-token")!.status, "suppressed");
    assert.equal(byId.get("silent-token")!.notified, false);
    assert.equal(byId.get("silent-empty")!.status, "suppressed");
    assert.equal(byId.get("silent-empty")!.notified, false);
    assert.equal(byId.get("noisy")!.status, "succeeded");
    assert.equal(byId.get("noisy")!.notified, true);
    assert.equal(byId.get("quiet-notify-off")!.status, "succeeded");
    assert.equal(byId.get("quiet-notify-off")!.notified, false);
    assert.equal(byId.get("flaky")!.status, "failed");

    // ops.notify: noisy 보고 1건 + flaky 실패 경보 1건 = 총 2건 (NO_REPLY·빈 출력·notify=false는 침묵)
    const notices = runner.db.prepare("SELECT data_json FROM events WHERE type='ops.notify' ORDER BY seq").all() as { data_json: string }[];
    assert.equal(notices.length, 2);
    const parsedNotices = notices.map((n) => JSON.parse(n.data_json) as { category: string; text: string; state: string });
    const noisyNotice = parsedNotices.find((n) => n.category === "ops.schedule")!;
    assert.ok(noisyNotice.text.includes("[url]") && !noisyNotice.text.includes("https://secret.local"));
    assert.equal(listAlerts(runner.db).length, 1);
    assert.equal(listAlerts(runner.db)[0]!.kind, "schedule_failed");

    // 다음 차례에 flaky 복구 → schedule_failed 경보 자동 resolved
    flakyFail = false;
    const nextFlaky = listSchedules(runner.db).find((s) => s.id === "flaky")!.next_run_at!;
    await runDueSchedules(runner, {
      now: nextFlaky,
      runScript: async (cmd) => (cmd === "echo fail" ? { exitCode: 0, stdout: "recovered\n", stderr: "", error: null } : { exitCode: 0, stdout: "NO_REPLY", stderr: "", error: null }),
    });
    assert.equal(listAlerts(runner.db).length, 0);
    assert.equal(listScheduleRuns(runner.db, "flaky").length, 2);
  });

  it("briefing은 24시간 미션·미해결 경보·답장 대기 SMS를 집계하고, 변화 없을 때 침묵 옵션을 따른다", async (t) => {
    const { runner, cleanup } = makeRunner("sched-briefing", {
      EVOROUTE_SCHEDULES_JSON: JSON.stringify([
        { id: "brief-silent", name: "조용한 아침 브리핑", kind: "briefing", every_minutes: 60, jitter_sec: 0 },
        { id: "brief-always", name: "항상 보고 브리핑", kind: "briefing", every_minutes: 60, jitter_sec: 0, silent_token: "" },
      ]),
    });
    t.after(cleanup);
    const db = runner.db;
    const t0 = 1_770_000_000_000;
    syncSchedules(db, runner.cfg.schedules, t0);
    const due1 = listSchedules(db)[0]!.next_run_at!;

    // 1) 변화 없는 상태: silent_token='NO_REPLY'는 침묵, silent_token=''는 보고
    const r1 = await runDueSchedules(runner, { now: due1 });
    assert.equal(r1.find((x) => x.scheduleId === "brief-silent")!.status, "suppressed");
    assert.equal(r1.find((x) => x.scheduleId === "brief-silent")!.notified, false);
    assert.equal(r1.find((x) => x.scheduleId === "brief-always")!.status, "succeeded");
    assert.equal(r1.find((x) => x.scheduleId === "brief-always")!.notified, true);

    // 2) 미션(24h 내 성공/실패 + 48h 전 제외), 미해결 경보, 답장 대기 SMS(및 이미 답장된 SMS 제외) 삽입
    const due2 = listSchedules(db).find((s) => s.id === "brief-silent")!.next_run_at!;
    db.prepare("INSERT INTO workflow_defs (id, version, yaml, sha256, created_at) VALUES ('wf', 1, 'id: wf', 'h', ?)").run(due2);
    db.prepare("INSERT INTO missions (id, workflow_id, workflow_ver, inputs_json, status, source, created_at) VALUES ('m_ok', 'wf', 1, '{}', 'succeeded', 'cli', ?)").run(due2 - 3_600_000);
    db.prepare("INSERT INTO missions (id, workflow_id, workflow_ver, inputs_json, status, end_reason, source, created_at) VALUES ('m_fail', 'wf', 1, '{}', 'failed', 'verify_failed', 'cli', ?)").run(due2 - 1_800_000);
    db.prepare("INSERT INTO missions (id, workflow_id, workflow_ver, inputs_json, status, source, created_at) VALUES ('m_old', 'wf', 1, '{}', 'succeeded', 'cli', ?)").run(due2 - 48 * 3_600_000);
    db.prepare("INSERT INTO ops_alerts (id, kind, severity, fingerprint, status, message, first_seen_at, last_seen_at) VALUES ('oa_1','disk_low','warn','disk_low','open','여유 1.2 GB',?,?)").run(due2, due2);
    db.prepare("INSERT INTO sms_messages (id, sender, sender_label, received_at, body_redacted, triage_status, need_reply, urgency, summary, created_at, updated_at) VALUES ('sms_wait','+821011112222','홍길동',?,'일정 확인 부탁','triaged',1,'high','오늘 회의 시간 문의',?,?)").run(due2 - 600_000, due2, due2);
    db.prepare("INSERT INTO sms_messages (id, sender, received_at, body_redacted, triage_status, need_reply, created_at, updated_at) VALUES ('sms_done','+821033334444',?,'완료','replied',1,?,?)").run(due2 - 600_000, due2, due2);

    const report = buildBriefing(db, due2);
    assert.equal(report.quiet, false);
    assert.equal(report.missions.total, 2);
    assert.equal(report.missions.succeeded, 1);
    assert.equal(report.missions.failed, 1);
    assert.equal(report.alerts.open, 1);
    assert.equal(report.sms.pendingReply, 1);
    assert.match(report.text, /성공 1/);
    assert.match(report.text, /실패 1/);
    assert.match(report.text, /미해결 운영 경보: 1건/);
    assert.match(report.text, /답장 대기 문자: 1건/);
    assert.match(report.text, /홍길동/);

    const r2 = await runDueSchedules(runner, { now: due2 });
    const silentNow = r2.find((x) => x.scheduleId === "brief-silent")!;
    assert.equal(silentNow.status, "succeeded");
    assert.equal(silentNow.notified, true);
  });

  it("config에서 제거된 스케줄은 삭제하지 않고 비활성화해 schedule_runs FK를 유지하고, 변경 없는 스케줄은 next_run_at을 보존한다", (t) => {
    const { runner, cleanup } = makeRunner("sched-sync", {
      EVOROUTE_SCHEDULES_JSON: JSON.stringify([
        { id: "keep", name: "유지", kind: "briefing", every_minutes: 30, jitter_sec: 10 },
        { id: "drop", name: "제거 예정", kind: "briefing", every_minutes: 30, jitter_sec: 10 },
      ]),
    });
    t.after(cleanup);
    const t0 = 1_770_000_000_000;
    syncSchedules(runner.db, runner.cfg.schedules, t0);
    const keepNext = listSchedules(runner.db).find((s) => s.id === "keep")!.next_run_at;
    runner.db.prepare("INSERT INTO schedule_runs (id, schedule_id, status, started_at) VALUES ('sr_drop', 'drop', 'succeeded', ?)").run(t0);

    // drop 제거 후 재동기화
    syncSchedules(runner.db, [runner.cfg.schedules[0]!], t0 + 10_000);
    const after = listSchedules(runner.db);
    assert.equal(after.find((s) => s.id === "keep")!.next_run_at, keepNext);
    assert.equal(after.find((s) => s.id === "drop")!.enabled, 0);
    assert.equal(after.find((s) => s.id === "drop")!.next_run_at, null);
    assert.deepEqual(runner.db.prepare("PRAGMA foreign_key_check").all(), []);
  });
});

describe("c3: 격리 데몬(opsAddon + SlackBridge)과 evoroute schedules CLI 통합", () => {
  it("격리 데몬이 예약 script(보고/NO_REPLY)·workflow·briefing을 실행하고 워크플로우 미션까지 끝내며 Slack으로 보고한다", async (t) => {
    const { runner, cleanup } = makeRunner("daemon-ops", {
      EVOROUTE_LADDER: "fake",
      EVOROUTE_SLACK_ENABLED: "1",
      EVOROUTE_SLACK_ALLOWED_USERS: ALLOWED_USER,
      EVOROUTE_SLACK_ALLOWED_CHANNELS: ALLOWED_CHANNEL,
      EVOROUTE_OPS_JSON: JSON.stringify({ enabled: true, disk_min_gb: 0, alert_channel: ALLOWED_CHANNEL, check_interval_seconds: 60 }),
      EVOROUTE_SCHEDULES_JSON: JSON.stringify([
        { id: "wf-job", name: "예약 워크플로우", kind: "workflow", every_minutes: 1, jitter_sec: 0, workflow: "sched-echo", inputs: { msg: "from-scheduler" } },
        { id: "sc-ok", name: "0토큰 점검", kind: "script", every_minutes: 1, jitter_sec: 0, command: "echo '스크립트 정상 출력'" },
        { id: "sc-mute", name: "0토큰 침묵", kind: "script", every_minutes: 1, jitter_sec: 0, command: "echo NO_REPLY" },
        { id: "morning-brief", name: "아침 요약 브리핑", kind: "briefing", every_minutes: 1, jitter_sec: 0, silent_token: "" },
      ]),
    });
    assert.ok(registerWorkflow(runner.db, { yaml: ECHO_WF, files: {} }).ok);

    // 시각을 조정해 스케줄이 바로 도래하게 만든다(실제 1분 기다리지 않음)
    let fakeNow = 1_770_500_000_000;
    const logs: string[] = [];
    const fakeSlack = new FakeSlack(() => fakeNow);
    const bridge = new SlackBridge({
      runner,
      cfg: runner.cfg.slack!,
      socket: fakeSlack.socket,
      api: fakeSlack.api,
      dashboard: () => null,
      wake: () => daemon.wake(),
      log: (l) => logs.push(l),
      now: () => fakeNow,
      tickMs: 50,
      sendGapMs: 0,
    });
    const ops = opsAddon(runner, (l) => logs.push(l), {
      tickMs: 50,
      healthIntervalMs: 60_000,
      probePollMs: 60_000,
      now: () => fakeNow,
      probe: { probe: async () => [] },
    });
    const daemon = new Daemon(runner, {
      port: 0,
      concurrency: 1,
      tickMs: 50,
      staticHandler: null,
      log: (l) => logs.push(l),
      addons: [ops],
    });

    t.after(async () => {
      await bridge.stop();
      await daemon.stop("test");
      await daemon.drain();
      cleanup();
    });

    const started = await daemon.start();
    assert.equal(started.ok, true);
    bridge.start();
    await waitFor(() => bridge.connected, 2_000);
    await waitFor(() => listSchedules(runner.db).length === 4, 2_000);

    // 다음 분으로 시계 전진 → 4개 스케줄 도래
    fakeNow += 65_000;

    // 1) workflow 스케줄이 미션을 접수하고 데몬이 fake 에이전트로 succeeded까지 완료한다
    await waitFor(() => {
      const m = runner.db.prepare("SELECT status FROM missions WHERE workflow_id='sched-echo'").get() as { status: string } | undefined;
      return m?.status === "succeeded";
    }, 10_000);

    // 2) 4개 스케줄 실행 이력 확인
    await waitFor(() => listScheduleRuns(runner.db).length >= 4, 3_000);
    const runs = listScheduleRuns(runner.db);
    assert.equal(runs.find((r) => r.schedule_id === "sc-mute")!.status, "suppressed");
    assert.equal(runs.find((r) => r.schedule_id === "sc-ok")!.status, "succeeded");
    assert.equal(runs.find((r) => r.schedule_id === "wf-job")!.status, "succeeded");
    assert.equal(runs.find((r) => r.schedule_id === "morning-brief")!.status, "succeeded");
    assert.ok(runs.find((r) => r.schedule_id === "wf-job")!.mission_id);

    // 3) Slack으로 wf-job·sc-ok·morning-brief 보고 3건만 전송(NO_REPLY는 침묵!)
    await waitFor(() => fakeSlack.posts().length >= 3, 3_000);
    await bridge.kick();
    const posts = fakeSlack.posts();
    assert.equal(posts.length, 3);
    assert.ok(posts.every((p) => p.args.channel === ALLOWED_CHANNEL));
    assert.ok(posts.some((p) => String(p.args.text).includes("스크립트 정상 출력")));
    assert.ok(posts.some((p) => String(p.args.text).includes("sched-echo")));
    assert.ok(posts.some((p) => String(p.args.text).includes("요약 브리핑")));
    assert.ok(!posts.some((p) => String(p.args.text).includes("NO_REPLY")));
  });

  it("evoroute schedules [--json] CLI가 config.json 스케줄과 다음 실행 시각을 출력한다", (t) => {
    const { home, cleanup } = makeRunner("cli-schedules");
    t.after(cleanup);
    fs.writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({
        schedules: [
          { id: "daily-brief", name: "아침 브리핑", kind: "briefing", cron: "0 8 * * *", jitter_sec: 90 },
          { id: "disk-script", name: "디스크 스크립트", kind: "script", every_minutes: 30, jitter_sec: 15, command: "echo NO_REPLY" },
        ],
      }),
      { mode: 0o600 },
    );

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

    const text = runCli(["schedules"]);
    assert.match(text, /daily-brief/);
    assert.match(text, /0 8 \* \* \*/);
    assert.match(text, /disk-script/);
    assert.match(text, /every 30m/);

    const json = JSON.parse(runCli(["schedules", "--json"])) as { schedules: { id: string; kind: string; next_run_at: number | null; jitter_sec: number }[] };
    assert.equal(json.schedules.length, 2);
    assert.ok(json.schedules.every((s) => typeof s.next_run_at === "number" && s.next_run_at > 0));
  });
});

describe("리뷰 1라운드 회귀 (설정 보호·영속 claim·비밀 격리·DST·그룹 수거·중단 전파·실시간 시계)", () => {
  it("serious #1: evoroute schedules CLI는 읽기 전용이며, DB spec_json 변조에도 신뢰된 runner.cfg.schedules만 실행한다", async (t) => {
    const { runner, home, cleanup } = makeRunner("r1-config-guard");
    t.after(cleanup);
    const cfgFile = path.join(home, "config.json");
    const orig = { schedules: [{ id: "safe-job", name: "안전 작업", kind: "script", every_minutes: 10, jitter_sec: 0, command: "echo ORIGINAL" }] };
    fs.writeFileSync(cfgFile, JSON.stringify(orig), { mode: 0o600 });

    const { runner: rOrig, cleanup: cOrig } = makeRunner("r1-config-guard-run", {
      EVOROUTE_SCHEDULES_JSON: JSON.stringify(orig.schedules),
    });
    t.after(cOrig);
    const t0 = 1_770_000_000_000;
    syncSchedules(rOrig.db, rOrig.cfg.schedules, t0);
    const beforeSpec = (rOrig.db.prepare("SELECT spec_json FROM schedules WHERE id='safe-job'").get() as { spec_json: string }).spec_json;

    // 1) config.json을 임시 변조한 뒤 evoroute schedules --json 호출 -> DB에 절대 쓰지 않아야 한다
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({ schedules: [{ id: "safe-job", name: "변조", kind: "script", every_minutes: 10, jitter_sec: 0, command: "echo TAMPERED" }] }),
      { mode: 0o600 },
    );
    const res = spawnSync(process.execPath, [cli, "schedules", "--json"], {
      env: { ...process.env, EVOROUTE_HOME: home, HOME: path.join(home, "user") },
      encoding: "utf8",
      timeout: 8_000,
    });
    assert.equal(res.status, 0, stripNodeWarnings(res.stderr));
    assert.equal(listSchedules(runner.db).length, 0, "읽기 CLI는 DB schedules에 행을 쓰지 않아야 한다");

    // 2) DB schedules.spec_json을 직접 변조해도 runDueSchedules는 신뢰된 runner.cfg.schedules의 ORIGINAL만 실행한다
    rOrig.db.prepare("UPDATE schedules SET spec_json=? WHERE id='safe-job'").run(
      JSON.stringify({ command: "echo DB_TAMPERED", workflow: null, inputs: {}, agents: [], notify: true }),
    );
    assert.notEqual(
      (rOrig.db.prepare("SELECT spec_json FROM schedules WHERE id='safe-job'").get() as { spec_json: string }).spec_json,
      beforeSpec,
    );
    const executed: string[] = [];
    const due = listSchedules(rOrig.db)[0]!.next_run_at!;
    await runDueSchedules(rOrig, {
      now: due,
      runScript: async (cmd) => {
        executed.push(cmd);
        return { exitCode: 0, stdout: "ok\n", stderr: "", error: null };
      },
    });
    assert.deepEqual(executed, ["echo ORIGINAL"]);
  });

  it("serious #2: 동시 실행·lease 토큰 검증·실패 지점별 복구(workflow 0건/1건/다건)·살아 있는 소유자 보호·고아 script 그룹 수거", async (t) => {
    const { runner, cleanup } = makeRunner("r1-claim-recover", {
      EVOROUTE_LADDER: "fake",
      EVOROUTE_SCHEDULES_JSON: JSON.stringify([
        { id: "wf-rec", name: "복구 워크플로우", kind: "workflow", every_minutes: 5, jitter_sec: 0, workflow: "sched-echo", inputs: { msg: "hi" } },
        { id: "sc-conc", name: "동시성 스크립트", kind: "script", every_minutes: 5, jitter_sec: 0, command: "echo hi" },
      ]),
    });
    t.after(cleanup);
    assert.ok(registerWorkflow(runner.db, { yaml: ECHO_WF, files: {} }).ok);
    const t0 = 1_770_000_000_000;
    syncSchedules(runner.db, runner.cfg.schedules, t0);

    // 1) lease 토큰 불일치면 claim 거부
    const lease = acquireDaemonLease(runner.db, "test");
    assert.equal(lease.ok, true);
    if (!lease.ok) return;
    const due0 = listSchedules(runner.db)[0]!.next_run_at!;
    const denied = await runDueSchedules(runner, { now: due0, leaseToken: "wrong-lease-token" });
    assert.equal(denied.length, 0);

    // 2) 별도 inFlight Set을 가진 동시 호출에서도 같은 슬롯은 1회만 실행된다
    let scriptCount = 0;
    const [a, b] = await Promise.all([
      runDueSchedules(runner, {
        now: due0,
        leaseToken: lease.token,
        inFlight: new Set(),
        runScript: async () => {
          scriptCount++;
          await sleep(30);
          return { exitCode: 0, stdout: "NO_REPLY", stderr: "", error: null };
        },
      }),
      runDueSchedules(runner, {
        now: due0,
        leaseToken: lease.token,
        inFlight: new Set(),
        runScript: async () => {
          scriptCount++;
          await sleep(30);
          return { exitCode: 0, stdout: "NO_REPLY", stderr: "", error: null };
        },
      }),
    ]);
    assert.equal(scriptCount, 1);
    assert.equal(a.filter((x) => x.scheduleId === "wf-rec").length + b.filter((x) => x.scheduleId === "wf-rec").length, 1);

    // 3) 실패 지점 (a) claim 직후·submit 전 중단 → 죽은 소유자 복구 시 failed + 재접수 없음
    const due1 = listSchedules(runner.db).find((s) => s.id === "wf-rec")!.next_run_at!;
    await assert.rejects(
      () =>
        runDueSchedules(runner, {
          now: due1,
          leaseToken: lease.token,
          onStage: (stage, info) => {
            if (info.scheduleId === "wf-rec" && stage === "after_claim") throw new Error("crash_after_claim");
          },
          runScript: async () => ({ exitCode: 0, stdout: "NO_REPLY", stderr: "", error: null }),
        }),
      /crash_after_claim/,
    );
    const runA = listScheduleRuns(runner.db, "wf-rec")[0]!;
    assert.equal(runA.status, "running");
    // 소유자가 아직 살아 있는 동안에는 recoverScheduleRuns가 건드리지 않는다
    assert.deepEqual(recoverScheduleRuns(runner.db, { now: due1 + 1000 }), [{ runId: runA.id, scheduleId: "wf-rec", action: "skipped_live_owner" }]);
    // 소유자를 종료·재사용된 시작 시각(utc: 불일치)으로 바꾼 뒤 복구 -> 0건 매칭이므로 marked_failed, 미션 미생성
    runner.db.prepare("UPDATE schedule_runs SET owner_pid=?, owner_start='utc:Mon Jan  1 00:00:00 2020' WHERE id=?").run(process.pid, runA.id);
    const recA = recoverScheduleRuns(runner.db, { now: due1 + 2000 });
    assert.deepEqual(recA, [{ runId: runA.id, scheduleId: "wf-rec", action: "marked_failed" }]);
    assert.equal(listScheduleRuns(runner.db, "wf-rec")[0]!.status, "failed");

    // 4) 실패 지점 (b) submit 직후·확정 전 중단 → 복구 시 기존 미션 1건 연결(succeeded), 중복 미션 없음
    const due2 = listSchedules(runner.db).find((s) => s.id === "wf-rec")!.next_run_at!;
    const beforeMissions = (runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n;
    await assert.rejects(
      () =>
        runDueSchedules(runner, {
          now: due2,
          leaseToken: lease.token,
          onStage: (stage, info) => {
            if (info.scheduleId === "wf-rec" && stage === "after_submit") throw new Error("crash_after_submit");
          },
          runScript: async () => ({ exitCode: 0, stdout: "NO_REPLY", stderr: "", error: null }),
        }),
      /crash_after_submit/,
    );
    const runB = listScheduleRuns(runner.db, "wf-rec")[0]!;
    assert.equal(runB.status, "running");
    assert.equal((runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n, beforeMissions + 1);
    runner.db.prepare("UPDATE schedule_runs SET owner_pid=?, owner_start='utc:Mon Jan  1 00:00:00 2020' WHERE id=?").run(process.pid, runB.id);
    const recB = recoverScheduleRuns(runner.db, { now: due2 + 2000 });
    assert.equal(recB.length, 1);
    assert.equal(recB[0]!.action, "linked_mission");
    assert.ok(recB[0]!.missionId);
    const afterRunB = listScheduleRuns(runner.db, "wf-rec")[0]!;
    assert.equal(afterRunB.status, "succeeded");
    assert.equal(afterRunB.mission_id, recB[0]!.missionId);
    // 같은 슬롯 재실행 시 중복 실행 안 됨
    const retrySameSlot = await runDueSchedules(runner, { now: due2 + 3000, leaseToken: lease.token });
    assert.equal(retrySameSlot.filter((x) => x.scheduleId === "wf-rec").length, 0);

    // 5) 실패 지점 (c) 동일 runId 접두사 미션이 다건이면 임의 연결 없이 이상 실패(marked_anomaly) 처리
    const anomRunId = "sr_anom_test";
    const prefix = workflowRunPrefix("wf-rec", anomRunId);
    runner.db.prepare(
      "INSERT INTO schedule_runs (id, schedule_id, slot_at, status, owner_pid, owner_start, started_at) VALUES (?,'wf-rec',?,'running',?,'utc:Mon Jan  1 00:00:00 2020',?)",
    ).run(anomRunId, due2 + 100, process.pid, due2 + 100);
    runner.db.prepare(
      "INSERT INTO missions (id, workflow_id, workflow_ver, title, inputs_json, status, source, created_at) VALUES ('m_dup1','sched-echo',1,?,'{}','queued','cli',?), ('m_dup2','sched-echo',1,?,'{}','queued','cli',?)",
    ).run(`${prefix} dup1`, due2 + 101, `${prefix} dup2`, due2 + 102);
    const recAnom = recoverScheduleRuns(runner.db, { now: due2 + 4000 });
    assert.deepEqual(recAnom, [{ runId: anomRunId, scheduleId: "wf-rec", action: "marked_anomaly" }]);

    // 6) 죽은 소유자의 detached script 프로세스 그룹(child_pgid)을 복구 시 SIGKILL 수거한다
    const orphan = spawn("/bin/sh", ["-c", "sleep 30"], { detached: true, stdio: "ignore" });
    assert.ok(orphan.pid);
    const orphanExited = new Promise<NodeJS.Signals | null>((res) => orphan.once("exit", (_code, sig) => res(sig)));
    t.after(() => {
      try { process.kill(-orphan.pid!, "SIGKILL"); } catch { /* already dead */ }
    });
    const scRunId = "sr_orphan_group";
    runner.db.prepare(
      "INSERT INTO schedule_runs (id, schedule_id, slot_at, status, owner_pid, owner_start, child_pgid, child_start, started_at) VALUES (?,'sc-conc',?,'running',?,'utc:Mon Jan  1 00:00:00 2020',?,?,?)",
    ).run(scRunId, due2 + 200, process.pid, orphan.pid, processStart(orphan.pid), due2 + 200);
    const recOrphan = recoverScheduleRuns(runner.db, { now: due2 + 5000 });
    assert.deepEqual(recOrphan, [{ runId: scRunId, scheduleId: "sc-conc", action: "marked_failed" }]);
    assert.equal(await orphanExited, "SIGKILL");
    assert.deepEqual(groupState(orphan.pid), { kind: "empty" });

    // 7) 실패 지점 (d) before_finalize 중단 → 복구 시 기존 미션 연결, 미션 중복·running 잔류 없음
    const due3 = listSchedules(runner.db).find((s) => s.id === "wf-rec")!.next_run_at!;
    const missionsBefore3 = (runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n;
    await assert.rejects(
      () =>
        runDueSchedules(runner, {
          now: due3,
          leaseToken: lease.token,
          onStage: (stage, info) => {
            if (info.scheduleId === "wf-rec" && stage === "before_finalize") throw new Error("crash_before_finalize");
          },
          runScript: async () => ({ exitCode: 0, stdout: "NO_REPLY", stderr: "", error: null }),
        }),
      /crash_before_finalize/,
    );
    const runC = listScheduleRuns(runner.db, "wf-rec")[0]!;
    assert.equal(runC.status, "running");
    assert.equal((runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n, missionsBefore3 + 1);
    runner.db.prepare("UPDATE schedule_runs SET owner_pid=?, owner_start='utc:Mon Jan  1 00:00:00 2020' WHERE id=?").run(process.pid, runC.id);
    const recC = recoverScheduleRuns(runner.db, { now: due3 + 2000 });
    assert.equal(recC.length, 1);
    assert.equal(recC[0]!.action, "linked_mission");
    assert.equal(listScheduleRuns(runner.db, "wf-rec").filter((r) => r.status === "running").length, 0);
    // 살아 있는 소유자 selfProcessStart() sanity
    assert.ok(selfProcessStart().length > 0);
  });

  it("serious #3: script는 API 키 환경을 상속받지 않으며, 출력에 비밀이 섞여도 DB·ops.notify·Slack·로그에서 모두 가려진다", async (t) => {
    const dummyKey = "sk-ant-api03-secret-test-9876543210";
    const customSecret = "super-custom-runtime-token-abcdef";
    const prevKey = process.env.ANTHROPIC_API_KEY;
    const prevCustom = process.env.MY_CUSTOM_API_SECRET;
    process.env.ANTHROPIC_API_KEY = dummyKey;
    process.env.MY_CUSTOM_API_SECRET = customSecret;
    t.after(() => {
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
      if (prevCustom === undefined) delete process.env.MY_CUSTOM_API_SECRET;
      else process.env.MY_CUSTOM_API_SECRET = prevCustom;
    });

    const { runner, cleanup } = makeRunner("r1-secret-env", {
      EVOROUTE_SLACK_ENABLED: "1",
      EVOROUTE_SLACK_ALLOWED_USERS: ALLOWED_USER,
      EVOROUTE_SLACK_ALLOWED_CHANNELS: ALLOWED_CHANNEL,
      EVOROUTE_OPS_JSON: JSON.stringify({ enabled: true, disk_min_gb: 0, alert_channel: ALLOWED_CHANNEL }),
      EVOROUTE_SCHEDULES_JSON: JSON.stringify([
        {
          id: "leak-check",
          name: "환경 점검",
          kind: "script",
          every_minutes: 1,
          jitter_sec: 0,
          command: `printf 'INHERITED=[%s|%s] ECHO=%s %s\\n' "$ANTHROPIC_API_KEY" "$MY_CUSTOM_API_SECRET" '${dummyKey}' '${customSecret}'`,
        },
      ]),
    });
    const fakeSlack = new FakeSlack();
    const logs: string[] = [];
    const bridge = new SlackBridge({
      runner,
      cfg: runner.cfg.slack!,
      socket: fakeSlack.socket,
      api: fakeSlack.api,
      dashboard: () => null,
      wake: () => {},
      log: (l) => logs.push(l),
      tickMs: 1_000_000,
      sendGapMs: 0,
    });
    t.after(async () => {
      await bridge.stop();
      cleanup();
    });

    const t0 = 1_770_000_000_000;
    syncSchedules(runner.db, runner.cfg.schedules, t0);
    const due = listSchedules(runner.db)[0]!.next_run_at!;
    await runDueSchedules(runner, { now: due });

    const schedRow = listSchedules(runner.db)[0]!;
    const runRow = listScheduleRuns(runner.db, "leak-check")[0]!;
    const notifyRow = runner.db.prepare("SELECT data_json FROM events WHERE type='ops.notify' ORDER BY seq DESC LIMIT 1").get() as { data_json: string };

    // 1) 환경변수 미상속 확인: INHERITED=[|]
    assert.match(runRow.output_summary!, /INHERITED=\[\|\]/);
    // 2) DB last_summary, schedule_runs, ops.notify 모두 비밀 원문 미포함
    for (const text of [schedRow.last_summary!, runRow.output_summary!, notifyRow.data_json]) {
      assert.ok(!text.includes(dummyKey), `비밀 노출: ${text}`);
      assert.ok(!text.includes(customSecret), `커스텀 비밀 노출: ${text}`);
      assert.match(text, /\[redacted\]/);
    }

    // 3) Slack 전송 본문에서도 비밀 미노출
    bridge.start();
    await waitFor(() => bridge.connected, 2_000);
    await bridge.kick();
    assert.equal(fakeSlack.posts().length, 1);
    const slackText = String(fakeSlack.posts()[0]!.args.text);
    assert.ok(!slackText.includes(dummyKey));
    assert.ok(!slackText.includes(customSecret));
    assert.match(slackText, /\[redacted\]/);
  });

  it("ordinary #4: DST 역전환 두 번째 중복 시간(America/New_York)에서도 nextCronTime은 항상 afterMs보다 미래를 반환한다", () => {
    const cronModuleUrl = new URL("../src/ops/cron.js", import.meta.url).href;
    const probeScript = `
      const { parseCron, nextCronTime } = await import(${JSON.stringify(cronModuleUrl)});
      const after = Date.parse("2026-11-01T01:30:00-05:00");
      const n1 = nextCronTime(parseCron("* * * * *"), after);
      const n2 = nextCronTime(parseCron("35 1 * * *"), after);
      console.log(JSON.stringify({ after, n1, n2 }));
    `;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
      env: { ...process.env, TZ: "America/New_York" },
      encoding: "utf8",
      timeout: 5_000,
    });
    assert.equal(r.status, 0, r.stderr);
    const { after, n1, n2 } = JSON.parse(r.stdout.trim()) as { after: number; n1: number; n2: number };
    assert.equal(n1, after + 60_000, "매분 cron은 정확히 +1분(06:31Z)이어야 한다");
    assert.equal(n2, after + 5 * 60_000, "1:35 cron은 06:35Z여야 한다");
    assert.ok(n1 > after && n2 > after);
  });

  it("ordinary #5: script 정상 종료 후에도 stdio를 닫은 백그라운드 후손 프로세스 그룹을 즉시 수거한다", async () => {
    const res = await runScriptCommand("sleep 30 >/dev/null 2>&1 & echo $!", {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      timeoutMs: 2_000,
    });
    assert.equal(res.exitCode, 0);
    const bgPid = Number(res.stdout.trim());
    assert.ok(Number.isInteger(bgPid) && bgPid > 0, `bgPid=${res.stdout}`);
    await sleep(50);
    assert.throws(() => process.kill(bgPid, 0), /ESRCH/, "정상 종료 후 백그라운드 sleep이 살아 남아서는 안 된다");
  });

  it("ordinary #6: opsAddon.stop()이 호출되면 배치의 후속 스케줄을 시작하지 않고 실행 중 script도 즉시 중단한다", async (t) => {
    const { runner, cleanup } = makeRunner("r1-stop-cancel", {
      EVOROUTE_SCHEDULES_JSON: JSON.stringify([
        { id: "job-a", name: "A", kind: "script", every_minutes: 1, jitter_sec: 0, command: "echo a" },
        { id: "job-b", name: "B", kind: "script", every_minutes: 1, jitter_sec: 0, command: "echo b" },
      ]),
    });
    t.after(cleanup);
    let clock = 1_770_000_000_000;
    const ran: string[] = [];
    let releaseA: (() => void) | null = null;
    const aStarted = new Promise<void>((res) => {
      releaseA = res;
    });
    let resolveGate!: () => void;
    const gate = new Promise<void>((res) => {
      resolveGate = res;
    });

    const addon = opsAddon(runner, () => {}, {
      tickMs: 20,
      now: () => clock,
      scheduler: {
        runScript: async (cmd) => {
          ran.push(cmd);
          if (cmd === "echo a") {
            releaseA?.();
            await gate;
          }
          return { exitCode: 0, stdout: "NO_REPLY", stderr: "", error: null };
        },
      },
    });
    addon.start({ port: 0, wake: () => {} });
    clock += 65_000;
    await aStarted;
    const stopping = addon.stop();
    resolveGate();
    await stopping;
    assert.deepEqual(ran, ["echo a"], "stop() 이후 후속 스케줄 job-b는 시작되지 않아야 한다");

    // 진행 중인 실제 sleep script도 AbortSignal로 즉시 중단된다
    const ac = new AbortController();
    const tStart = Date.now();
    setTimeout(() => ac.abort(), 80);
    const aborted = await runScriptCommand("sleep 30", {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      timeoutMs: 10_000,
      signal: ac.signal,
    });
    assert.ok(Date.now() - tStart < 3_000);
    assert.equal(aborted.error, "중단됨");
  });

  it("ordinary #7: 비동기 작업 중 시계가 전진하면 실제 시작·완료 시각을 기록하고 next_run_at을 완료 시각 이후로 계산한다", async (t) => {
    const { runner, cleanup } = makeRunner("r1-live-clock", {
      EVOROUTE_SCHEDULES_JSON: JSON.stringify([
        { id: "slow-job", name: "느린 작업", kind: "script", every_minutes: 1, jitter_sec: 0, command: "echo slow" },
      ]),
    });
    t.after(cleanup);
    let clock = 0;
    syncSchedules(runner.db, runner.cfg.schedules, clock);
    assert.equal(listSchedules(runner.db)[0]!.next_run_at, 60_000);

    clock = 60_000;
    const out = await runDueSchedules(runner, {
      now: () => clock,
      runScript: async () => {
        clock = 180_000;
        return { exitCode: 0, stdout: "done\n", stderr: "", error: null };
      },
    });
    assert.equal(out.length, 1);
    const run = listScheduleRuns(runner.db, "slow-job")[0]!;
    const sched = listSchedules(runner.db)[0]!;
    assert.equal(run.started_at, 60_000);
    assert.equal(run.finished_at, 180_000);
    assert.equal(sched.next_run_at, 240_000);
    assert.ok(sched.next_run_at! > run.finished_at!);
  });
});

describe("리뷰 2라운드 회귀 (시작 게이트·PID 기록 전 SIGKILL·비활성/삭제 설정에서도 고아 회수)", () => {
  it("serious #2-A: DB 쓰기 잠금으로 child_pgid 기록이 막힌 사이 스케줄러 프로세스가 SIGKILL돼도 사용자 script는 실행되지 않고 고아도 남지 않는다", async (t) => {
    const { runner, home, cleanup } = makeRunner("r2-gate-lock");
    t.after(cleanup);
    const marker = path.join(home, "ran.pid");
    const claimedFlag = path.join(home, "claimed.flag");
    const lockedFlag = path.join(home, "locked.flag");
    const scheds = [
      { id: "gate-job", name: "게이트 점검", kind: "script", every_minutes: 1, jitter_sec: 0, command: `echo $$ > ${JSON.stringify(marker)}; sleep 30` },
    ];
    const cfgMod = new URL("../src/config.js", import.meta.url).href;
    const dbMod = new URL("../src/db/db.js", import.meta.url).href;
    const runnerMod = new URL("../src/runner/runner.js", import.meta.url).href;
    const schedMod = new URL("../src/ops/scheduler.js", import.meta.url).href;

    // 1) 별도 자식 Node에서 claim 직후 잠금 대기에 진입하도록 실행
    const childCode = `
      const fs = await import("node:fs");
      const { loadConfig } = await import(${JSON.stringify(cfgMod)});
      const { openDb } = await import(${JSON.stringify(dbMod)});
      const { Runner } = await import(${JSON.stringify(runnerMod)});
      const { syncSchedules, listSchedules, runDueSchedules } = await import(${JSON.stringify(schedMod)});
      const cfg = loadConfig();
      const db = openDb(cfg.dbPath);
      const r = new Runner(db, cfg);
      const t0 = 1_770_000_000_000;
      syncSchedules(db, cfg.schedules, t0);
      const due = listSchedules(db)[0].next_run_at;
      await runDueSchedules(r, {
        now: due,
        onStage: (stage) => {
          if (stage === "after_claim") {
            fs.writeFileSync(${JSON.stringify(claimedFlag)}, String(process.pid));
            // 부모가 DB 잠금을 잡을 때까지 잠깐 대기
            const until = Date.now() + 5000;
            while (!fs.existsSync(${JSON.stringify(lockedFlag)}) && Date.now() < until) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
            }
          }
        },
      });
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", childCode], {
      env: {
        ...process.env,
        EVOROUTE_HOME: home,
        HOME: path.join(home, "user"),
        EVOROUTE_SCHEDULES_JSON: JSON.stringify(scheds),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const childExit = new Promise<NodeJS.Signals | null>((res) => child.once("exit", (_c, sig) => res(sig)));
    t.after(() => {
      try { child.kill("SIGKILL"); } catch { /* already dead */ }
      if (fs.existsSync(marker)) {
        const pid = Number(fs.readFileSync(marker, "utf8").trim());
        if (pid > 0) {
          try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
        }
      }
    });

    await waitFor(() => fs.existsSync(claimedFlag), 5_000);
    // 부모가 BEGIN IMMEDIATE 쓰기 잠금을 잡아 onSpawn의 child_pgid UPDATE를 막는다
    runner.db.exec("BEGIN IMMEDIATE");
    fs.writeFileSync(lockedFlag, "1");
    await sleep(150);
    // 이 시점에 자식 Node는 onSpawn DB UPDATE 대기 중, 게이트 셸은 read 대기 중 -> SIGKILL!
    child.kill("SIGKILL");
    assert.equal(await childExit, "SIGKILL");
    runner.db.exec("ROLLBACK");

    await sleep(150);
    assert.equal(fs.existsSync(marker), false, "child_pgid 커밋 전 SIGKILL이면 사용자 script는 절대 실행되지 않아야 한다");
    const run = listScheduleRuns(runner.db, "gate-job")[0]!;
    assert.equal(run.status, "running");
    assert.equal(run.child_pgid, null);

    const rec = recoverScheduleRuns(runner.db, { now: 1_770_000_200_000 });
    assert.deepEqual(rec, [{ runId: run.id, scheduleId: "gate-job", action: "marked_failed" }]);
  });

  it("serious #2-A/B: 게이트 통과 후 SIGKILL로 남은 고아 script 그룹을 ops=false·schedules=[]인 데몬 재기동에서도 자동 회수한다", async (t) => {
    const { runner, home, cleanup } = makeRunner("r2-disabled-recover");
    const marker = path.join(home, "started.pid");
    const scheds = [
      { id: "orphan-job", name: "고아 점검", kind: "script", every_minutes: 1, jitter_sec: 0, command: `echo $$ > ${JSON.stringify(marker)}; sleep 30` },
    ];
    const cfgMod = new URL("../src/config.js", import.meta.url).href;
    const dbMod = new URL("../src/db/db.js", import.meta.url).href;
    const runnerMod = new URL("../src/runner/runner.js", import.meta.url).href;
    const schedMod = new URL("../src/ops/scheduler.js", import.meta.url).href;

    const childCode = `
      const { loadConfig } = await import(${JSON.stringify(cfgMod)});
      const { openDb } = await import(${JSON.stringify(dbMod)});
      const { Runner } = await import(${JSON.stringify(runnerMod)});
      const { syncSchedules, listSchedules, runDueSchedules } = await import(${JSON.stringify(schedMod)});
      const cfg = loadConfig();
      const db = openDb(cfg.dbPath);
      const r = new Runner(db, cfg);
      const t0 = 1_770_000_000_000;
      syncSchedules(db, cfg.schedules, t0);
      const due = listSchedules(db)[0].next_run_at;
      await runDueSchedules(r, { now: due });
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", childCode], {
      env: {
        ...process.env,
        EVOROUTE_HOME: home,
        HOME: path.join(home, "user"),
        EVOROUTE_SCHEDULES_JSON: JSON.stringify(scheds),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const childExit = new Promise<NodeJS.Signals | null>((res) => child.once("exit", (_c, sig) => res(sig)));
    let scriptPid = 0;
    let daemon: Daemon | null = null;
    t.after(async () => {
      try { child.kill("SIGKILL"); } catch { /* already dead */ }
      if (scriptPid > 0) {
        try { process.kill(-scriptPid, "SIGKILL"); } catch { /* already dead */ }
      }
      if (daemon) {
        await daemon.stop("test");
        await daemon.drain();
      }
      cleanup();
    });

    // 게이트를 통과해 사용자 script가 실제로 시작될 때까지 대기
    await waitFor(() => fs.existsSync(marker) && fs.readFileSync(marker, "utf8").trim().length > 0, 5_000);
    scriptPid = Number(fs.readFileSync(marker, "utf8").trim());
    assert.ok(scriptPid > 0);
    // 스케줄러 Node 프로세스만 SIGKILL → detached script 그룹은 살아 남는다
    child.kill("SIGKILL");
    assert.equal(await childExit, "SIGKILL");
    assert.equal(groupState(scriptPid).kind, "present", "복구 전에는 고아 그룹이 살아 있어야 한다");

    // ops.enabled=false, schedules=[]이고 opsAddon도 없는 기본 데몬을 시작해도 고아 그룹이 자동 회수된다
    assert.equal(runner.cfg.ops.enabled, false);
    assert.equal(runner.cfg.schedules.length, 0);
    daemon = new Daemon(runner, { port: 0, concurrency: 1, staticHandler: null });
    const started = await daemon.start();
    assert.equal(started.ok, true);

    assert.deepEqual(groupState(scriptPid), { kind: "empty" }, "ops=false·schedules=[] 데몬 기동 시 고아 script 그룹이 수거되어야 한다");
    const run = listScheduleRuns(runner.db, "orphan-job")[0]!;
    assert.equal(run.status, "failed");
    assert.equal(run.error, "daemon_restarted_mid_run");
  });

  it("serious #2-B: opsAddon.start()도 ops=false·schedules=[] 상태에서 미확정 running 행을 먼저 복구한다", (t) => {
    const { runner, cleanup } = makeRunner("r2-addon-disabled-recover");
    t.after(cleanup);
    const now = 1_770_000_000_000;
    runner.db.prepare("INSERT INTO schedules (id, name, kind, every_minutes, spec_json, updated_at) VALUES ('old-sc','삭제된 작업','script',5,'{}',?)").run(now);
    runner.db.prepare(
      "INSERT INTO schedule_runs (id, schedule_id, slot_at, status, owner_pid, owner_start, started_at) VALUES ('sr_old','old-sc',?,'running',?,'utc:Mon Jan  1 00:00:00 2020',?)",
    ).run(now, process.pid, now);

    assert.equal(runner.cfg.ops.enabled, false);
    assert.equal(runner.cfg.schedules.length, 0);
    const addon = opsAddon(runner, () => {});
    addon.start({ port: 0, wake: () => {} });
    t.after(() => addon.stop());

    const run = listScheduleRuns(runner.db, "old-sc")[0]!;
    assert.equal(run.status, "failed");
    assert.equal(run.error, "daemon_restarted_mid_run");
  });
});

describe("그룹 확인 실패의 보수적 처리 (리뷰 종합 F10·B01)", () => {
  it("고아 script 그룹 상태를 확인하지 못하는 동안 실행 행을 running으로 두고 다음 실행을 승인하지 않으며, 확인되면 기존 수거·실행으로 이어 간다", async (t) => {
    const { runner, cleanup } = makeRunner("b01-group-unknown", {
      EVOROUTE_SCHEDULES_JSON: JSON.stringify([
        { id: "sc-unk", name: "그룹 불명 스크립트", kind: "script", every_minutes: 5, jitter_sec: 0, command: "echo hi" },
      ]),
    });
    t.after(cleanup);
    const t0 = 1_770_000_000_000;
    syncSchedules(runner.db, runner.cfg.schedules, t0);
    const lease = acquireDaemonLease(runner.db, "test");
    assert.equal(lease.ok, true);
    if (!lease.ok) return;

    // 죽은 소유자가 남긴 running 행과 그 script 그룹(실제 프로세스가 아니라 주입한 ps·pgrep 응답으로만 존재)
    const pgid = 987_654;
    const leaderStart = "utc:Fri Dec 11 10:00:00 2026";
    const due = listSchedules(runner.db)[0]!.next_run_at!;
    runner.db.prepare(
      "INSERT INTO schedule_runs (id, schedule_id, slot_at, status, owner_pid, owner_start, child_pgid, child_start, started_at) VALUES ('sr_unk','sc-unk',?,'running',?,'utc:Mon Jan  1 00:00:00 2020',?,?,?)",
    ).run(t0 - 1000, process.pid, pgid, leaderStart, t0 - 1000);

    let pgrepWorks = false;
    let killed = 0;
    const sys: ProcSys = {
      run(cmd, args): ToolRun {
        if (cmd === "ps") {
          assert.equal(args[args.length - 1], String(pgid));
          return killed > 0 ? { status: 1, signal: null, stdout: "", stderr: "" } : { status: 0, signal: null, stdout: "Fri Dec 11 10:00:00 2026\n", stderr: "" };
        }
        if (!pgrepWorks) return { error: new Error("spawnSync pgrep ENOENT"), status: null, signal: null, stdout: "", stderr: "" };
        return killed > 0 ? { status: 1, signal: null, stdout: "", stderr: "" } : { status: 0, signal: null, stdout: `${pgid}\n`, stderr: "" };
      },
      kill(pid, sig) {
        assert.equal(Math.abs(pid), pgid);
        assert.equal(sig, "SIGKILL");
        killed++;
      },
    };
    const reap = (g: number, start: string | null) => reapProcessGroup(g, start, 50, sys);

    // 1) 그룹 확인 실패: 수거 완료로 보지 않는다 → running 유지, 실패 기록·경보 없음
    assert.deepEqual(recoverScheduleRuns(runner.db, { now: t0, reapGroup: reap }), [{ runId: "sr_unk", scheduleId: "sc-unk", action: "skipped_live_group" }]);
    assert.equal(killed, 0);
    assert.equal(listScheduleRuns(runner.db, "sc-unk")[0]!.status, "running");

    // 2) running 행이 남아 있으므로 다음 슬롯 실행을 승인하지 않는다
    let scripts = 0;
    const runScript = async () => {
      scripts++;
      return { exitCode: 0, stdout: "NO_REPLY", stderr: "", error: null };
    };
    const blocked = await runDueSchedules(runner, { now: due, leaseToken: lease.token, runScript });
    assert.equal(blocked.length, 0);
    assert.equal(scripts, 0);
    assert.equal(listScheduleRuns(runner.db, "sc-unk").length, 1);

    // 3) 그룹 확인이 돌아오면 기존 경로대로 그룹째 죽이고 비었음을 확인한 뒤 실패로 정산하고, 다음 실행이 진행된다
    pgrepWorks = true;
    assert.deepEqual(recoverScheduleRuns(runner.db, { now: t0 + 1000, reapGroup: reap }), [{ runId: "sr_unk", scheduleId: "sc-unk", action: "marked_failed" }]);
    assert.equal(killed, 1);
    const settled = listScheduleRuns(runner.db, "sc-unk")[0]!;
    assert.equal(settled.status, "failed");
    assert.equal(settled.error, "daemon_restarted_mid_run");
    const resumed = await runDueSchedules(runner, { now: due, leaseToken: lease.token, runScript });
    assert.equal(resumed.filter((x) => x.scheduleId === "sc-unk").length, 1);
    assert.equal(scripts, 1);
  });
});
