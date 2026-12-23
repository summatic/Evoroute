import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { CAPABILITIES, executeApprovedCapability, invokeCapability } from "../src/capabilities/registry.js";
import { submitMission } from "../src/daemon/queue.js";
import { openDb } from "../src/db/db.js";
import {
  SCHEMA_V1,
  SCHEMA_V2,
  SCHEMA_V3,
  SCHEMA_V4,
  SCHEMA_V5,
  SCHEMA_V6,
  SCHEMA_V7,
  SCHEMA_V8,
  SCHEMA_VERSION,
} from "../src/db/schema.js";
import { decideInteraction } from "../src/interactions/decide.js";
import { createInteraction, expireInteractions, getInteraction } from "../src/interactions/store.js";
import { TARGET_REMINDER } from "../src/interactions/types.js";
import { opsAddon } from "../src/ops/addon.js";
import { raiseAlert } from "../src/ops/alerts.js";
import { buildBriefing } from "../src/ops/briefing.js";
import { executeSchedule, listScheduleRuns, listSchedules, syncSchedules } from "../src/ops/scheduler.js";
import { route, ruleRoute, RulesOrchestrator } from "../src/orchestrator/router.js";
import {
  cancelReminder,
  createReminder,
  fireDueReminders,
  getReminder,
  listReminders,
  MAX_SNOOZE_COUNT,
  SNOOZE_15M_MS,
  SNOOZE_60M_MS,
} from "../src/reminders/store.js";
import { SlackBridge } from "../src/slack/bridge.js";
import { clampMrkdwn, escCut } from "../src/slack/format.js";
import { buildHomeView } from "../src/slack/home.js";
import {
  ACTION_PREFIX,
  BRIEFING_ACTION_PREFIX,
  HOME_REFRESH_ACTION_ID,
  HOME_REMINDER_CANCEL_PREFIX,
  renderBriefingNotice,
  renderInteractionCard,
} from "../src/slack/interactive.js";
import { SdkSlackApi, SdkSocketTransport } from "../src/slack/transport.js";
import { registerWorkflow } from "../src/workflow/registry.js";
import { makeRunner } from "./helpers.js";
import { ALLOWED_CHANNEL, ALLOWED_USER, FakeSlack } from "./slack-fake.js";

const ECHO_WF = `
id: brief-echo
version: 1
description: 브리핑 재실행 테스트 워크플로우
inputs:
  msg: { type: string, required: true }
steps:
  - id: run
    prompt: "SAY {{inputs.msg}}"
    verify: [output_nonempty]
`;

async function waitFor(fn: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitFor timeout (${timeoutMs}ms)`);
}

function slackEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    EVOROUTE_LADDER: "fake",
    EVOROUTE_SLACK_ENABLED: "1",
    EVOROUTE_SLACK_ALLOWED_USERS: ALLOWED_USER,
    EVOROUTE_SLACK_ALLOWED_CHANNELS: ALLOWED_CHANNEL,
    EVOROUTE_OPS_JSON: JSON.stringify({
      enabled: false,
      disk_min_gb: 0,
      alert_channel: ALLOWED_CHANNEL,
      check_interval_seconds: 60,
    }),
    ...extra,
  };
}

describe("c1: DB v9 reminders(schedules와 물리 분리)·1분 틱 발송·스누즈 카드·명령 실행 불가", () => {
  it("v8 DB를 열면 v9로 마이그레이션되며 기존 v8 데이터(missions·schedules·orchestrator_calls 등)를 100% 보존하고 reminders는 알림 전용 스키마만 갖는다", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-v9-mig-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, "state.db");

    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA foreign_keys=OFF");
    raw.exec(SCHEMA_V1);
    raw.exec(SCHEMA_V2);
    raw.exec(SCHEMA_V3);
    raw.exec(SCHEMA_V4);
    raw.exec(SCHEMA_V5);
    raw.exec(SCHEMA_V6);
    raw.exec(SCHEMA_V7);
    raw.exec(SCHEMA_V8);
    raw.exec("PRAGMA user_version = 8");
    const now = 1_770_000_000_000;
    raw.prepare("INSERT INTO schedules (id,name,kind,every_minutes,spec_json,updated_at) VALUES ('sc_v8','기존 스케줄','briefing',60,'{}',?)").run(now);
    raw.prepare("INSERT INTO orchestrator_calls (id,agent,model,started_at,status) VALUES ('oc_v8','fake','m1',?,'succeeded')").run(now);
    raw.prepare("INSERT INTO thread_contexts (channel,thread_ts,user,context_json,updated_at) VALUES (?,'1770000000.000001',?,'{}',?)").run(ALLOWED_CHANNEL, ALLOWED_USER, now);
    raw.close();

    const db = openDb(dbPath);
    t.after(() => db.close());

    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION);
    assert.equal(SCHEMA_VERSION, 12);
    assert.equal((db.prepare("SELECT name FROM schedules WHERE id='sc_v8'").get() as { name: string }).name, "기존 스케줄");
    assert.equal((db.prepare("SELECT status FROM orchestrator_calls WHERE id='oc_v8'").get() as { status: string }).status, "succeeded");
    assert.equal((db.prepare("SELECT count(*) AS n FROM thread_contexts").get() as { n: number }).n, 1);

    const cols = (db.prepare("PRAGMA table_info(reminders)").all() as { name: string }[]).map((c) => c.name);
    for (const expected of ["id", "channel", "thread_ts", "requested_by", "message", "fire_at", "status", "snooze_count", "interaction_id", "created_at", "updated_at"]) {
      assert.ok(cols.includes(expected), `reminders 컬럼 누락: ${expected}`);
    }
    for (const forbidden of ["command", "workflow", "spec_json", "script", "kind"]) {
      assert.ok(!cols.includes(forbidden), `reminders에 실행 관련 컬럼이 있어서는 안 됨: ${forbidden}`);
    }
  });

  it("리마인더 등록·1분 틱 발송·[완료]/[15분]/[1시간] 스누즈·상한·멱등 처리가 동작하며 schedules와 물리 분리되어 명령을 절대 실행하지 않는다", async (t) => {
    const { runner, cleanup } = makeRunner("stage3-rem-flow", slackEnv());
    let fakeNow = 1_771_000_000_000;
    const fakeSlack = new FakeSlack(() => fakeNow);
    const bridge = new SlackBridge({
      runner,
      cfg: runner.cfg.slack!,
      socket: fakeSlack.socket,
      api: fakeSlack.api,
      dashboard: () => null,
      wake: () => {},
      log: () => {},
      now: () => fakeNow,
      tickMs: 40,
      sendGapMs: 0,
    });
    const ops = opsAddon(runner, () => {}, {
      tickMs: 40,
      reminderPollMs: 40,
      now: () => fakeNow,
    });

    t.after(async () => {
      await ops.stop();
      await bridge.stop();
      cleanup();
    });

    // 명령어 주입 모양 + OTP·토큰이 섞인 리마인더 등록 → 저장 시 redactIngress 적용, schedules/missions 무변화
    const probeFile = path.join(os.tmpdir(), `evoroute-rem-pwn-${Date.now()}`);
    const rem = createReminder(
      runner.db,
      {
        channel: ALLOWED_CHANNEL,
        requestedBy: ALLOWED_USER,
        message: `$(touch ${probeFile}) 약 먹기 인증번호 654321 Bearer sk-secret-token-1234567890abcdef`,
        fireAt: fakeNow + 60_000,
      },
      fakeNow,
    );
    assert.equal(rem.status, "scheduled");
    assert.equal(rem.snooze_count, 0);
    assert.ok(!rem.message.includes("654321"), "저장 시 OTP 코드가 마스킹되어야 한다");
    assert.ok(!rem.message.includes("sk-secret-token"), "저장 시 토큰이 마스킹되어야 한다");
    assert.equal(listSchedules(runner.db).length, 0, "schedules 테이블과 물리 분리되어야 한다");
    assert.equal(listScheduleRuns(runner.db).length, 0);

    // 발송 시점 마스킹 이중 방어 검증: DB 행을 강제 변조해도 발송 시 redactIngress 재적용
    runner.db
      .prepare("UPDATE reminders SET message=? WHERE id=?")
      .run(`$(touch ${probeFile}) 약 먹기 인증번호 987654 xoxb-1111111111-2222222222-secretsecret`, rem.id);

    bridge.start();
    ops.start({ port: 0, wake: () => {}, notifyInteraction: () => void bridge.kick() });
    await waitFor(() => bridge.connected);

    // 도래 전에는 발송되지 않음
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(getReminder(runner.db, rem.id)!.status, "scheduled");
    assert.equal(fakeSlack.posts().length, 0);

    // 1분 경과 → opsAddon 틱이 원자적으로 notified 전이 + [완료] [15분] [1시간] 카드 게시
    fakeNow += 60_000;
    await waitFor(() => fakeSlack.posts().length === 1);
    await bridge.kick();

    const notified = getReminder(runner.db, rem.id)!;
    assert.equal(notified.status, "notified");
    assert.ok(notified.interaction_id);
    assert.equal(fs.existsSync(probeFile), false, "리마인더 본문의 셸 구문은 절대 실행되지 않아야 한다");
    assert.equal(listSchedules(runner.db).length, 0);
    assert.equal((runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n, 0);

    const post1 = fakeSlack.posts()[0]!;
    const cardText1 = JSON.stringify(post1.args);
    assert.ok(!cardText1.includes("987654"), "발송 시 OTP가 재마스킹되어야 한다");
    assert.ok(!cardText1.includes("xoxb-1111111111"), "발송 시 토큰이 재마스킹되어야 한다");
    const blocks1 = post1.args.blocks as { type: string; elements?: { action_id: string; text: { text: string }; value: string }[] }[];
    const actions1 = blocks1.find((b) => b.type === "actions")!.elements!;
    assert.deepEqual(actions1.map((e) => e.text.text), ["완료", "15분", "1시간"]);

    const ix1Id = notified.interaction_id!;
    const snooze15Btn = actions1.find((e) => e.action_id === `${ACTION_PREFIX}${ix1Id}:snooze_15m`)!;
    assert.ok(snooze15Btn);

    // [15분] 스누즈 클릭 → 단일 tx에서 interaction 완료 + reminders.fire_at = now+15m, status='scheduled', snooze_count=1
    const snoozeClickAt = fakeNow + 5_000;
    fakeNow = snoozeClickAt;
    await fakeSlack.blockAction(snooze15Btn.action_id, { value: snooze15Btn.value, message_ts: post1.ts });
    await bridge.kick();

    const after15 = getReminder(runner.db, rem.id)!;
    assert.equal(after15.status, "scheduled");
    assert.equal(after15.snooze_count, 1);
    assert.equal(after15.fire_at, snoozeClickAt + SNOOZE_15M_MS);
    assert.equal(after15.interaction_id, null);
    assert.equal(getInteraction(runner.db, ix1Id)!.status, "answered");
    await waitFor(() => fakeSlack.updates().length >= 1);

    // 동일 버튼 중복 클릭은 멱등(스누즈 카운트 증가 없음)
    await fakeSlack.blockAction(snooze15Btn.action_id, { value: snooze15Btn.value, message_ts: post1.ts });
    assert.equal(getReminder(runner.db, rem.id)!.snooze_count, 1);

    // 15분 뒤 재발송 → [1시간] 스누즈 클릭
    fakeNow = after15.fire_at;
    await waitFor(() => fakeSlack.posts().length === 2);
    await bridge.kick();
    const post2 = fakeSlack.posts()[1]!;
    const ix2Id = getReminder(runner.db, rem.id)!.interaction_id!;
    const actions2 = (post2.args.blocks as { type: string; elements?: { action_id: string; value: string }[] }[])
      .find((b) => b.type === "actions")!.elements!;
    const snooze60Btn = actions2.find((e) => e.action_id === `${ACTION_PREFIX}${ix2Id}:snooze_60m`)!;
    const snooze60At = fakeNow + 1_000;
    fakeNow = snooze60At;
    await fakeSlack.blockAction(snooze60Btn.action_id, { value: snooze60Btn.value, message_ts: post2.ts });
    await bridge.kick();

    const after60 = getReminder(runner.db, rem.id)!;
    assert.equal(after60.status, "scheduled");
    assert.equal(after60.snooze_count, 2);
    assert.equal(after60.fire_at, snooze60At + SNOOZE_60M_MS);

    // 스누즈 상한 도달 테스트(m4):
    // 1) 이미 snooze_count = MAX_SNOOZE_COUNT인 상태로 발송되면 카드에 [완료] 버튼만 표시된다
    runner.db.prepare("UPDATE reminders SET snooze_count=? WHERE id=?").run(MAX_SNOOZE_COUNT, rem.id);
    fakeNow = after60.fire_at;
    await waitFor(() => fakeSlack.posts().length === 3);
    await bridge.kick();
    const post3 = fakeSlack.posts()[2]!;
    const actions3 = (post3.args.blocks as { type: string; elements?: { action_id: string; text: { text: string } }[] }[])
      .find((b) => b.type === "actions")!.elements!;
    assert.deepEqual(actions3.map((e) => e.text.text), ["완료"], "스누즈 상한 도달 시 스누즈 버튼은 숨기고 [완료]만 보여야 한다");
    const ix3Id = getReminder(runner.db, rem.id)!.interaction_id!;

    // 2) 스누즈 버튼이 포함된 카드라도 백엔드에서 snooze_count >= MAX_SNOOZE_COUNT면 conflict로 롤백해 카드를 open 유지한다
    const remCap = createReminder(
      runner.db,
      { channel: ALLOWED_CHANNEL, requestedBy: ALLOWED_USER, message: "상한 백엔드 방어", fireAt: fakeNow },
      fakeNow,
    );
    const [firedCap] = fireDueReminders(runner.db, { now: fakeNow });
    assert.ok(firedCap);
    runner.db.prepare("UPDATE reminders SET snooze_count=? WHERE id=?").run(MAX_SNOOZE_COUNT, remCap.id);
    const capRes = decideInteraction(runner, {
      id: firedCap.interactionId,
      action: "snooze_15m",
      decidedBy: ALLOWED_USER,
      source: "slack",
      channel: ALLOWED_CHANNEL,
      now: fakeNow,
    });
    assert.equal(capRes.ok, false);
    if (!capRes.ok) assert.equal(capRes.code, "conflict");
    assert.equal(getInteraction(runner.db, firedCap.interactionId)!.status, "open", "스누즈 상한 거절 시 카드가 롤백되어 open을 유지해야 한다");

    // [완료] 클릭 → done 전이
    const doneRes = decideInteraction(runner, {
      id: ix3Id,
      action: "done",
      decidedBy: ALLOWED_USER,
      source: "slack",
      channel: ALLOWED_CHANNEL,
      now: fakeNow + 500,
    });
    assert.equal(doneRes.ok, true);
    assert.equal(getReminder(runner.db, rem.id)!.status, "done");

    // done 상태에서 취소·재결정은 멱등(상태 되돌아가지 않음)
    const cancelAfterDone = cancelReminder(runner.db, rem.id, { by: ALLOWED_USER, now: fakeNow + 1_000 });
    assert.equal(cancelAfterDone.ok, true);
    if (cancelAfterDone.ok) {
      assert.equal(cancelAfterDone.changed, false);
      assert.equal(cancelAfterDone.reminder.status, "done");
    }

    // canceled 리마인더에 대한 멱등 취소 및 오픈 카드 자동 닫힘 확인
    const rem2 = createReminder(
      runner.db,
      { channel: ALLOWED_CHANNEL, requestedBy: ALLOWED_USER, message: "회의 참석", fireAt: fakeNow },
      fakeNow,
    );
    const fired2 = fireDueReminders(runner.db, { now: fakeNow });
    assert.equal(fired2.length, 1);
    const c1 = cancelReminder(runner.db, rem2.id, { by: ALLOWED_USER, now: fakeNow + 10 });
    assert.equal(c1.ok, true);
    if (c1.ok) assert.equal(c1.changed, true);
    assert.equal(getReminder(runner.db, rem2.id)!.status, "canceled");
    assert.equal(getInteraction(runner.db, fired2[0]!.interactionId)!.status, "canceled");
    const c2 = cancelReminder(runner.db, rem2.id, { by: ALLOWED_USER, now: fakeNow + 20 });
    assert.equal(c2.ok, true);
    if (c2.ok) assert.equal(c2.changed, false);

    // O3: 리마인더 interaction이 7일 뒤 만료되면 reminders.status도 notified → canceled로 정리되어 활성 상한을 점유하지 않는다
    const remExp = createReminder(
      runner.db,
      { channel: ALLOWED_CHANNEL, requestedBy: ALLOWED_USER, message: "만료 테스트 알림", fireAt: fakeNow + 100 },
      fakeNow + 50,
    );
    const [firedExp] = fireDueReminders(runner.db, { now: fakeNow + 100 });
    assert.ok(firedExp);
    assert.equal(getReminder(runner.db, remExp.id)!.status, "notified");
    const expIx = getInteraction(runner.db, firedExp.interactionId)!;
    assert.ok(expIx.expires_at);
    const expiredIds = expireInteractions(runner.db, expIx.expires_at! + 1);
    assert.ok(expiredIds.includes(firedExp.interactionId));
    assert.equal(getReminder(runner.db, remExp.id)!.status, "canceled", "만료된 리마인더는 notified로 남지 않고 canceled로 정리되어야 한다");
    const expEvents = runner.db
      .prepare("SELECT count(*) AS n FROM events WHERE type='reminder.expired' AND json_extract(data_json,'$.reminderId')=?")
      .get(remExp.id) as { n: number };
    assert.equal(expEvents.n, 1);
  });

  it("리뷰 O3/m1/m6 회귀: ops.enabled=true·schedules=[]일 때 제거된 스케줄 행을 비활성화하고, local 리마인더는 Slack alertChannel로 새지 않는다", async (t) => {
    const { runner, cleanup } = makeRunner(
      "stage3-ops-sync-local-rem",
      slackEnv({
        EVOROUTE_OPS_JSON: JSON.stringify({
          enabled: true,
          disk_min_gb: 0,
          alert_channel: ALLOWED_CHANNEL,
          check_interval_seconds: 60,
        }),
      }),
    );
    let fakeNow = 1_771_500_000_000;
    const fakeSlack = new FakeSlack(() => fakeNow);
    const bridge = new SlackBridge({
      runner,
      cfg: runner.cfg.slack!,
      socket: fakeSlack.socket,
      api: fakeSlack.api,
      dashboard: () => null,
      wake: () => {},
      log: () => {},
      now: () => fakeNow,
      tickMs: 40,
      sendGapMs: 0,
    });
    const ops = opsAddon(runner, () => {}, {
      tickMs: 40,
      healthIntervalMs: 60_000,
      probePollMs: 60_000,
      reminderPollMs: 40,
      now: () => fakeNow,
      probe: { probe: async () => [] },
    });
    t.after(async () => {
      await ops.stop();
      await bridge.stop();
      cleanup();
    });

    // 이전 config에서 존재했던 스케줄 행 삽입 후 schedules=[] 상태로 opsAddon 시작
    runner.db
      .prepare("INSERT INTO schedules (id,name,kind,every_minutes,enabled,spec_json,next_run_at,updated_at) VALUES ('stale-sc','제거됨','briefing',60,1,'{}',?,?)")
      .run(fakeNow + 60_000, fakeNow);
    // local 전용 리마인더 등록 → 발송 시 alertChannel로 게시되지 않아야 함
    const localRem = createReminder(
      runner.db,
      { channel: "local", requestedBy: "local-op", message: "로컬 전용 알림", fireAt: fakeNow },
      fakeNow,
    );

    bridge.start();
    ops.start({ port: 0, wake: () => {}, notifyInteraction: () => void bridge.kick() });
    await waitFor(() => bridge.connected);
    await waitFor(() => getReminder(runner.db, localRem.id)!.status === "notified");
    await bridge.kick();

    const staleRow = runner.db.prepare("SELECT enabled, next_run_at FROM schedules WHERE id='stale-sc'").get() as {
      enabled: number;
      next_run_at: number | null;
    };
    assert.equal(staleRow.enabled, 0, "config에서 제거된 스케줄은 schedules=[]여도 enabled=0으로 정리되어야 한다");
    assert.equal(staleRow.next_run_at, null);
    assert.equal(fakeSlack.posts().length, 0, "channel='local' 리마인더는 Slack alertChannel로 게시되면 안 된다");
  });

  it("capabilities에 reminders.add/list/cancel이 등록되고 1단 0-토큰 규칙('리마인더')으로 안전하게 동작한다", async (t) => {
    const { runner, cleanup } = makeRunner("stage3-rem-cap", slackEnv());
    t.after(cleanup);

    assert.equal(CAPABILITIES.find((c) => c.name === "reminders.list")?.permission, "read");
    assert.equal(CAPABILITIES.find((c) => c.name === "reminders.add")?.permission, "write");
    assert.equal(CAPABILITIES.find((c) => c.name === "reminders.cancel")?.permission, "write");

    assert.deepEqual(ruleRoute("리마인더"), { name: "reminders.list", input: { limit: 10 } });
    assert.deepEqual(ruleRoute("리마인더 15분 뒤 우유 사기"), {
      name: "reminders.add",
      input: { delay_minutes: 15, message: "우유 사기" },
    });
    assert.deepEqual(ruleRoute("리마인더 2시간 후 배포 점검"), {
      name: "reminders.add",
      input: { delay_minutes: 120, message: "배포 점검" },
    });
    assert.deepEqual(ruleRoute("리마인더 취소 rem_000001"), {
      name: "reminders.cancel",
      input: { id: "rem_000001" },
    });

    const ctx = { runner, user: ALLOWED_USER, channel: ALLOWED_CHANNEL };
    const rAdd = await route(
      { user: ALLOWED_USER, channel: ALLOWED_CHANNEL, threadTs: "1771000000.000001", text: "리마인더 30분 뒤 인증번호 123456 확인", context: {} },
      ctx,
      new RulesOrchestrator(),
    );
    assert.equal(rAdd.usedModel, false, "1단 0-토큰 규칙은 모델을 호출하지 않아야 한다");
    assert.equal(rAdd.results[0]?.kind, "approval_required");
    const ixId = (rAdd.results[0] as { kind: "approval_required"; interactionId: string }).interactionId;
    assert.ok(!getInteraction(runner.db, ixId)!.payload.text.includes("123456"), "승인 카드에서도 OTP가 마스킹되어야 한다");

    // 승인 전에는 아직 생성되지 않음
    assert.equal(listReminders(runner.db).reminders.length, 0);

    // 승인 → 단일 tx에서 리마인더 생성
    const decided = decideInteraction(runner, {
      id: ixId,
      action: "approve",
      decidedBy: ALLOWED_USER,
      source: "slack",
      channel: ALLOWED_CHANNEL,
    });
    assert.equal(decided.ok, true);
    const listed = invokeCapability(ctx, "reminders.list", { limit: 10 });
    assert.equal(listed.kind, "result");
    const items = (listed as { kind: "result"; value: { id: string; message: string; status: string }[] }).value;
    assert.equal(items.length, 1);
    assert.equal(items[0]!.status, "scheduled");
    assert.ok(!items[0]!.message.includes("123456"));

    // 취소 역시 write 승인 게이트를 거침
    const rCancel = invokeCapability(ctx, "reminders.cancel", { id: items[0]!.id });
    assert.equal(rCancel.kind, "approval_required");
    const cancelIxId = (rCancel as { kind: "approval_required"; interactionId: string }).interactionId;
    const cancelDecided = decideInteraction(runner, {
      id: cancelIxId,
      action: "approve",
      decidedBy: ALLOWED_USER,
      source: "slack",
      channel: ALLOWED_CHANNEL,
    });
    assert.equal(cancelDecided.ok, true);
    assert.equal(getReminder(runner.db, items[0]!.id)!.status, "canceled");
    // 멱등 재실행 확인
    const replay = executeApprovedCapability(ctx, cancelIxId) as { ok: boolean; status: string };
    assert.equal(replay.ok, true);
  });
});

describe("c2: ops/briefing.ts 구조화 브리핑 원클릭 액션 버튼 및 멱등 처리", () => {
  it("실패 미션·미답장 문자·미해결 경보가 있을 때 Block Kit 3개 액션 버튼을 부착하고, 멱등 재실행·마스킹 요약·권한 검증을 통과한다", async (t) => {
    const schedules = [
      { id: "daily-brief", name: "아침 브리핑", kind: "briefing", every_minutes: 60, jitter_sec: 0, silent_token: "" },
    ];
    const { runner, cleanup } = makeRunner(
      "stage3-briefing-actions",
      slackEnv({ EVOROUTE_SCHEDULES_JSON: JSON.stringify(schedules) }),
    );
    let fakeNow = 1_772_000_000_000;
    const fakeSlack = new FakeSlack(() => fakeNow);
    const bridge = new SlackBridge({
      runner,
      cfg: runner.cfg.slack!,
      socket: fakeSlack.socket,
      api: fakeSlack.api,
      dashboard: () => null,
      wake: () => {},
      log: () => {},
      now: () => fakeNow,
      tickMs: 40,
      sendGapMs: 0,
    });
    t.after(async () => {
      await bridge.stop();
      cleanup();
    });

    assert.ok(registerWorkflow(runner.db, { yaml: ECHO_WF, files: {} }).ok);

    // 0건 조용한 브리핑에는 액션 버튼 없음
    const quietReport = buildBriefing(runner.db, fakeNow);
    assert.equal(quietReport.quiet, true);
    assert.deepEqual(quietReport.actions, []);

    // 1) 실패 미션 1건 생성
    const sub = submitMission(runner, { workflow: "brief-echo", inputs: { msg: "retry-me" }, source: "web" });
    assert.equal(sub.ok, true);
    const failedMissionId = sub.ok ? sub.missionId : "";
    runner.db
      .prepare("UPDATE missions SET status='failed', end_reason='step_failed', created_at=?, finished_at=? WHERE id=?")
      .run(fakeNow - 10_000, fakeNow - 5_000, failedMissionId);

    // 2) 미답장 문자 2건(일반 초안 + OTP 차단 문자)
    runner.db.prepare(`
      INSERT INTO sms_messages (id, sender, sender_label, received_at, body_redacted, otp_blocked, category, triage_status, need_reply, urgency, summary, draft_reply, created_at, updated_at)
      VALUES ('sms_001', '+821011112222', '홍길동', ?, '내일 점심 가능?', 0, 'personal', 'triaged', 1, 'high', '점심 약속 확인', '네, 가능합니다! Bearer sk-live-secret-1234567890', ?, ?)
    `).run(fakeNow - 3_000, fakeNow - 3_000, fakeNow - 3_000);
    runner.db.prepare(`
      INSERT INTO sms_messages (id, sender, sender_label, received_at, body_redacted, otp_blocked, category, triage_status, need_reply, urgency, summary, draft_reply, created_at, updated_at)
      VALUES ('sms_otp', '1588-0000', '은행', ?, '인증번호 778899', 1, 'otp', 'triaged', 1, 'normal', 'OTP 알림', '778899 답장', ?, ?)
    `).run(fakeNow - 2_000, fakeNow - 2_000, fakeNow - 2_000);

    // 3) 미해결 경보 1건(토큰·URL 포함)
    raiseAlert(
      runner.db,
      {
        kind: "disk_low",
        fingerprint: "disk_low:root",
        severity: "critical",
        message: "디스크 여유 1.2GB 남음 https://secret.internal/admin?token=abc Bearer sk-alert-secret-9999999999",
      },
      fakeNow - 1_000,
      60_000,
    );

    const report = buildBriefing(runner.db, fakeNow);
    assert.equal(report.quiet, false);
    assert.deepEqual(
      report.actions.map((a) => a.kind),
      ["rerun_failed", "view_sms_drafts", "view_alerts"],
    );
    assert.equal(report.actions[0]!.missionId, failedMissionId);

    // 스케줄러로 브리핑 실행 → SlackBridge 전송
    syncSchedules(runner.db, runner.cfg.schedules, fakeNow);
    const slotAt = listSchedules(runner.db)[0]!.next_run_at!;
    fakeNow = slotAt;
    const outcome = await executeSchedule(runner, runner.cfg.schedules[0]!, slotAt, { now: () => fakeNow });
    assert.equal(outcome?.status, "succeeded");
    assert.equal(outcome?.notified, true);

    bridge.start();
    await waitFor(() => bridge.connected);
    await waitFor(() => fakeSlack.posts().some((p) => String(p.args.text).includes("요약 브리핑")));
    await bridge.kick();

    const briefPost = fakeSlack.posts().find((p) => String(p.args.text).includes("요약 브리핑"))!;
    const blocks = briefPost.args.blocks as { type: string; elements?: { action_id: string; text: { text: string }; value: string }[] }[];
    assert.ok(Array.isArray(blocks) && blocks.length >= 2, "브리핑에 Block Kit 액션 블록이 붙어야 한다");
    const buttons = blocks.find((b) => b.type === "actions")!.elements!;
    assert.deepEqual(buttons.map((b) => b.text.text), ["실패 미션 재실행", "미답장 초안 보기", "경보 확인"]);

    const rerunBtn = buttons.find((b) => b.action_id.startsWith(`${BRIEFING_ACTION_PREFIX}rerun_failed:`))!;
    const smsBtn = buttons.find((b) => b.action_id === `${BRIEFING_ACTION_PREFIX}view_sms_drafts`)!;
    const alertBtn = buttons.find((b) => b.action_id === `${BRIEFING_ACTION_PREFIX}view_alerts`)!;

    // 비허용 사용자/채널 거부 검증
    await fakeSlack.blockAction(rerunBtn.action_id, { user: "U0UNAUTH9", channel: ALLOWED_CHANNEL, value: rerunBtn.value });
    await fakeSlack.blockAction(rerunBtn.action_id, { user: ALLOWED_USER, channel: "C0UNAUTH9", value: rerunBtn.value });
    assert.equal((runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n, 1, "비허용 요청은 미션을 재실행하면 안 된다");

    // [실패 미션 재실행] 비실패(succeeded/queued) 미션 ID로 위조된 버튼 클릭은 거부
    const okSub = submitMission(runner, { workflow: "brief-echo", inputs: { msg: "ok-one" }, source: "web" });
    assert.equal(okSub.ok, true);
    const okId = okSub.ok ? okSub.missionId : "";
    runner.db.prepare("UPDATE missions SET status='succeeded' WHERE id=?").run(okId);
    await fakeSlack.blockAction(`${BRIEFING_ACTION_PREFIX}rerun_failed:${okId}`, {
      value: JSON.stringify({ kind: "rerun_failed", missionId: okId, ref: "forged" }),
    });
    assert.equal((runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n, 2, "성공한 미션은 실패 재실행 버튼으로 재실행되면 안 된다");
    assert.match(String(fakeSlack.ephemerals().at(-1)!.args.text), /실패 상태 미션만/);

    // [실패 미션 재실행] 2회 연속 클릭 → 정확히 1건만 재실행(멱등!)
    const ephemBeforeRerun = fakeSlack.ephemerals().length;
    await fakeSlack.blockAction(rerunBtn.action_id, { value: rerunBtn.value, message_ts: briefPost.ts });
    await fakeSlack.blockAction(rerunBtn.action_id, { value: rerunBtn.value, message_ts: briefPost.ts });
    const allMissions = runner.db.prepare("SELECT id, status FROM missions ORDER BY created_at ASC, id ASC").all() as { id: string; status: string }[];
    assert.equal(allMissions.length, 3, "중복 클릭에도 재실행 미션은 1건만 생성되어야 한다");
    assert.equal(allMissions[2]!.status, "queued");
    const ephemReruns = fakeSlack.ephemerals().slice(ephemBeforeRerun);
    assert.equal(ephemReruns.length, 2);
    assert.match(String(ephemReruns[0]!.args.text), /재실행 접수했습니다/);
    assert.match(String(ephemReruns[1]!.args.text), /이미 재실행/);

    // [미답장 초안 보기] → 마스킹된 요약 + OTP 본문 숨김
    await fakeSlack.blockAction(smsBtn.action_id, { value: smsBtn.value, message_ts: briefPost.ts });
    const smsReplyText = String(fakeSlack.ephemerals().at(-1)!.args.text);
    assert.match(smsReplyText, /홍길동/);
    assert.match(smsReplyText, /네, 가능합니다/);
    assert.match(smsReplyText, /본문 숨김/);
    assert.ok(!smsReplyText.includes("sk-live-secret"), "초안의 토큰이 마스킹되어야 한다");
    assert.ok(!smsReplyText.includes("778899"), "OTP 차단 문자 내용이 노출되면 안 된다");

    // [경보 확인] → 마스킹된 경보 요약
    await fakeSlack.blockAction(alertBtn.action_id, { value: alertBtn.value, message_ts: briefPost.ts });
    const alertReplyText = String(fakeSlack.ephemerals().at(-1)!.args.text);
    assert.match(alertReplyText, /디스크 여유/);
    assert.ok(!alertReplyText.includes("sk-alert-secret"), "경보의 토큰이 마스킹되어야 한다");
    assert.ok(!alertReplyText.includes("secret.internal"), "경보의 URL이 마스킹되어야 한다");

    // O2/m7: &, <, > 특수문자가 대량 포함되어도 Block Kit section.text.text <= 3000자이고 HTML 엔터티가 중간 절단되지 않는다
    const noisy = "A&B <x> ".repeat(500);
    const renderedBrief = renderBriefingNotice(
      {
        category: "ops.briefing",
        state: "report",
        title: `일일 & <브리핑> ${"!".repeat(200)}`,
        text: noisy,
        briefingActions: [{ kind: "view_alerts", label: "경보 확인", count: 1 }],
      },
      fakeNow,
    );
    const briefSection = (renderedBrief.blocks![0] as { text: { text: string } }).text.text;
    assert.ok(briefSection.length <= 3_000, `브리핑 section 길이가 3000자를 초과함: ${briefSection.length}`);
    assert.ok(!/&[a-z]{0,3}…$/i.test(briefSection), "브리핑 section 끝에 잘린 HTML 엔터티가 없어야 한다");

    const bigIx = createInteraction(
      runner.db,
      {
        kind: "choice",
        targetKind: "reminder",
        targetId: "rem_big",
        payload: { title: "제목 & <태그>", text: noisy, options: [{ id: "done", label: "완료" }] },
        slackChannel: ALLOWED_CHANNEL,
      },
      fakeNow,
    ).interaction;
    const renderedCard = renderInteractionCard(bigIx, fakeNow);
    const cardSection = (renderedCard.blocks[0] as { text: { text: string } }).text.text;
    assert.ok(cardSection.length <= 3_000, `카드 section 길이가 3000자를 초과함: ${cardSection.length}`);
    assert.ok(!/&[a-z]{0,3}…$/i.test(cardSection), "카드 section 끝에 잘린 HTML 엔터티가 없어야 한다");

    assert.ok(escCut("&".repeat(1000), 100).length <= 100);
    assert.ok(!/&[a-z]{0,3}…$/i.test(escCut("&".repeat(1000), 100)));
    assert.ok(!/&[a-z]{0,3}…$/i.test(clampMrkdwn("&amp;".repeat(200), 17)));
  });
});

describe("c3: Slack App Home (app_home_opened → views.publish) 권한 격리 및 모바일 대시보드", () => {
  it("실제 SdkSocketTransport는 app_home_opened를 즉시 ack() 후 비동기 처리하고, SdkSlackApi.viewsPublish는 views.publish를 호출한다", async (t) => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      let body: Record<string, unknown> = {};
      if (init?.body instanceof URLSearchParams) {
        for (const [k, v] of init.body.entries()) body[k] = v;
      } else if (typeof init?.body === "string") {
        try {
          body = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          body = Object.fromEntries(new URLSearchParams(init.body).entries());
        }
      }
      calls.push({ url, body });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;

    const api = new SdkSlackApi("xoxb-test-token", () => {}, { fetch: mockFetch, slackApiUrl: "https://slack.test/api/" });
    await api.viewsPublish({ user_id: ALLOWED_USER, view: { type: "home", blocks: [] } });
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.url, /views\.publish$/);
    assert.equal(calls[0]!.body.user_id, ALLOWED_USER);

    // 루프백 WS로 실제 SdkSocketTransport의 app_home_opened 즉시 ack → 비동기 핸들러 순서를 검증한다
    const timeline: string[] = [];
    let activeSocket: import("node:stream").Duplex | null = null;
    const wsAccept = (key: string) =>
      createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    const wsSend = (socket: import("node:stream").Duplex, payload: unknown) => {
      const body = Buffer.from(JSON.stringify(payload), "utf8");
      const head = body.length < 126
        ? Buffer.from([0x81, body.length])
        : Buffer.from([0x81, 126, (body.length >> 8) & 0xff, body.length & 0xff]);
      socket.write(Buffer.concat([head, body]));
    };
    const server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    server.on("upgrade", (req, socket) => {
      const key = String(req.headers["sec-websocket-key"] ?? "");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`);
      activeSocket = socket;
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0]! & 0x0f;
          const masked = (buf[1]! & 0x80) !== 0;
          let len = buf[1]! & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            return;
          }
          const need = off + (masked ? 4 : 0) + len;
          if (buf.length < need) return;
          const mask = masked ? buf.subarray(off, off + 4) : null;
          const data = Buffer.from(buf.subarray(off + (masked ? 4 : 0), need));
          buf = buf.subarray(need);
          if (mask) for (let i = 0; i < data.length; i++) data[i] = data[i]! ^ mask[i % 4]!;
          if (opcode === 0x1) {
            const parsed = JSON.parse(data.toString("utf8")) as { envelope_id?: string };
            timeline.push(`ack:${parsed.envelope_id}`);
          }
        }
      });
      wsSend(socket, { type: "hello" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const wsFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${port}/ws` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    const transport = new SdkSocketTransport(
      "xapp-1-test-token",
      {
        onConnected: () => {},
        onDisconnected: () => {},
        onSlashCommand: async () => ({ response_type: "ephemeral", text: "ok" }),
        onAppHomeOpened: async (payload) => {
          await new Promise((r) => setTimeout(r, 60));
          timeline.push(`home:${payload.user}:${payload.tab ?? ""}`);
        },
        onUnsupported: () => {},
      },
      () => {},
      { fetch: wsFetch, slackApiUrl: "https://slack.test/api/" },
    );
    t.after(async () => {
      await transport.stop();
      await new Promise<void>((resolve) => {
        activeSocket?.destroy();
        server.close(() => resolve());
      });
    });

    await transport.start();
    assert.ok(activeSocket);
    wsSend(activeSocket, {
      envelope_id: "env_home_1",
      type: "events_api",
      accepts_response_payload: false,
      payload: {
        event_id: "EvHome1",
        event: { type: "app_home_opened", user: ALLOWED_USER, tab: "home" },
      },
    });
    await waitFor(() => timeline.length >= 2, 3_000);
    assert.deepEqual(timeline, ["ack:env_home_1", `home:${ALLOWED_USER}:home`]);
  });

  it("app_home_opened 시 비허용 사용자에게는 권한 없음 뷰만, 허용 사용자에게는 브리핑·대기 카드·리마인더·진행 미션을 렌더링하고 Home 버튼 클릭 후 뷰를 갱신한다", async (t) => {
    const { runner, cleanup } = makeRunner("stage3-app-home", slackEnv());
    let fakeNow = 1_773_000_000_000;
    const fakeSlack = new FakeSlack(() => fakeNow);
    const bridge = new SlackBridge({
      runner,
      cfg: runner.cfg.slack!,
      socket: fakeSlack.socket,
      api: fakeSlack.api,
      dashboard: () => null,
      wake: () => {},
      log: () => {},
      now: () => fakeNow,
      tickMs: 40,
      sendGapMs: 0,
    });
    t.after(async () => {
      await bridge.stop();
      cleanup();
    });

    assert.ok(registerWorkflow(runner.db, { yaml: ECHO_WF, files: {} }).ok);

    // 1) 진행 중 미션 1건 + 실패 미션 1건
    const activeSub = submitMission(runner, { workflow: "brief-echo", inputs: { msg: "active-work" }, source: "web" });
    assert.equal(activeSub.ok, true);
    const activeMissionId = activeSub.ok ? activeSub.missionId : "";

    const failSub = submitMission(runner, { workflow: "brief-echo", inputs: { msg: "failed-work" }, source: "web" });
    assert.equal(failSub.ok, true);
    const failMissionId = failSub.ok ? failSub.missionId : "";
    runner.db
      .prepare("UPDATE missions SET status='failed', end_reason='boom', created_at=?, finished_at=? WHERE id=?")
      .run(fakeNow - 5_000, fakeNow - 2_000, failMissionId);

    // 2) 미해결 경보 1건
    raiseAlert(
      runner.db,
      { kind: "tailscale_down", fingerprint: "ts:down", severity: "warn", message: "Tailscale 오프라인" },
      fakeNow - 1_000,
      60_000,
    );

    // 3) 대기 중 interaction 1건 (리마인더 발송 카드)
    const firedRem = createReminder(
      runner.db,
      { channel: ALLOWED_CHANNEL, requestedBy: ALLOWED_USER, message: "치과 예약 확인", fireAt: fakeNow - 1_000 },
      fakeNow - 2_000,
    );
    const [fired] = fireDueReminders(runner.db, { now: fakeNow });
    assert.ok(fired);

    // 4) 예정된 리마인더 1건
    const upcomingRem = createReminder(
      runner.db,
      { channel: ALLOWED_CHANNEL, requestedBy: ALLOWED_USER, message: "비행기 체크인 인증번호 445566", fireAt: fakeNow + 3_600_000 },
      fakeNow,
    );

    // 5) 비허용 채널에 바인딩된 카드와 slack_channel=null(로컬/웹 전용) 카드는 Home에서 제외·차단되어야 함
    createInteraction(
      runner.db,
      {
        kind: "approve",
        targetKind: "secret_test",
        targetId: "sec_1",
        payload: { title: "비허용 채널 카드", text: "비공개 내용", options: [{ id: "ok", label: "확인" }] },
        slackChannel: "C0OTHER99",
      },
      fakeNow,
    );
    const localOnlyIx = createInteraction(
      runner.db,
      {
        kind: "choice",
        targetKind: "mission_quota",
        targetId: activeMissionId,
        payload: { title: "로컬 전용 한도 카드", text: "CLI 전용", options: [{ id: "keep_waiting", label: "대기" }] },
        slackChannel: null,
        managedByNotice: true,
      },
      fakeNow,
    ).interaction;
    const localOnlyRem = createReminder(
      runner.db,
      { channel: "local", requestedBy: "local-op", message: "로컬 전용 리마인더", fireAt: fakeNow + 3_600_000 },
      fakeNow,
    );

    bridge.start();
    await waitFor(() => bridge.connected);
    await bridge.kick();

    // 비허용 사용자 app_home_opened → 권한 없음 뷰만 반환, 민감 정보 0건
    await fakeSlack.appHomeOpened("U0STRANGER");
    assert.equal(fakeSlack.publishedViews().length, 1);
    const deniedCall = fakeSlack.publishedViews()[0]!;
    assert.equal(deniedCall.args.user_id, "U0STRANGER");
    const deniedView = deniedCall.args.view as { type: string; blocks: unknown[] };
    assert.equal(deniedView.type, "home");
    const deniedJson = JSON.stringify(deniedView);
    assert.match(deniedJson, /권한 없음/);
    assert.ok(!deniedJson.includes(activeMissionId), "비허용 사용자에게 진행 미션이 노출되면 안 된다");
    assert.ok(!deniedJson.includes("치과 예약"), "비허용 사용자에게 대기 카드가 노출되면 안 된다");
    assert.ok(!deniedJson.includes("비행기 체크인"), "비허용 사용자에게 리마인더가 노출되면 안 된다");
    assert.ok(!deniedJson.includes("Tailscale"), "비허용 사용자에게 브리핑/경보가 노출되면 안 된다");

    // tab='messages' 는 불필요한 views.publish 호출 안 함
    await fakeSlack.appHomeOpened(ALLOWED_USER, { tab: "messages" });
    assert.equal(fakeSlack.publishedViews().length, 1);

    // 허용 사용자 app_home_opened → 브리핑·대기 카드·예정 리마인더·진행 미션 렌더링
    await fakeSlack.appHomeOpened(ALLOWED_USER, { tab: "home" });
    assert.equal(fakeSlack.publishedViews().length, 2);
    const homeCall = fakeSlack.publishedViews()[1]!;
    assert.equal(homeCall.args.user_id, ALLOWED_USER);
    const homeView = homeCall.args.view as { type: string; blocks: { type: string; elements?: { action_id: string; value?: string }[] }[] };
    assert.equal(homeView.type, "home");
    const homeJson = JSON.stringify(homeView);
    assert.match(homeJson, /오늘 브리핑 요약/);
    assert.match(homeJson, /Tailscale 오프라인/);
    assert.match(homeJson, /치과 예약 확인/);
    assert.match(homeJson, /비행기 체크인/);
    assert.ok(!homeJson.includes("445566"), "Home 뷰에서도 OTP는 마스킹되어야 한다");
    assert.match(homeJson, new RegExp(activeMissionId));
    assert.ok(!homeJson.includes("비허용 채널 카드"), "비허용 채널의 카드는 Home에 노출되면 안 된다");
    assert.ok(!homeJson.includes("로컬 전용 한도 카드"), "O4: slack_channel=null 로컬 전용 카드는 Home에 노출되면 안 된다");
    assert.ok(!homeJson.includes("로컬 전용 리마인더"), "로컬 전용 리마인더는 Home에 노출되면 안 된다");
    // O2: Home 뷰의 모든 section mrkdwn 블록이 3,000자 상한 이내
    for (const blk of homeView.blocks as { type: string; text?: { text?: string } }[]) {
      if (blk.type === "section" && blk.text?.text) {
        assert.ok(blk.text.text.length <= 3_000, `Home section 길이 초과: ${blk.text.text.length}`);
      }
    }

    // O4: 허용 사용자라도 slack_channel=null 로컬 전용 카드·로컬 리마인더는 Home block_actions로 결정/취소 불가
    await fakeSlack.blockAction(`${ACTION_PREFIX}${localOnlyIx.id}:keep_waiting`, {
      user: ALLOWED_USER,
      channel: "",
      view_type: "home",
      container_type: "view",
      value: JSON.stringify({ id: localOnlyIx.id, action: "keep_waiting", gen: 0 }),
    });
    assert.equal(getInteraction(runner.db, localOnlyIx.id)!.status, "open", "slack_channel=null 로컬 카드는 Home에서 결정되면 안 된다");
    await fakeSlack.blockAction(`${HOME_REMINDER_CANCEL_PREFIX}${localOnlyRem.id}`, {
      user: ALLOWED_USER,
      channel: "",
      view_type: "home",
      container_type: "view",
      value: localOnlyRem.id,
    });
    assert.equal(getReminder(runner.db, localOnlyRem.id)!.status, "scheduled", "local 리마인더는 Home에서 취소되면 안 된다");

    // O1: Home [실패 미션 재실행] — 진행 중 중복은 막되, 직전 재실행이 종료(실패)되면 다시 재실행 가능해야 한다
    const beforeHomeRerunCount = (runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n;
    const homeRerunAction = `${BRIEFING_ACTION_PREFIX}rerun_failed:${failMissionId}`;
    const homeRerunValue = JSON.stringify({ kind: "rerun_failed", missionId: failMissionId, ref: "home" });
    await fakeSlack.blockAction(homeRerunAction, {
      user: ALLOWED_USER,
      channel: "",
      view_type: "home",
      container_type: "view",
      value: homeRerunValue,
    });
    await fakeSlack.blockAction(homeRerunAction, {
      user: ALLOWED_USER,
      channel: "",
      view_type: "home",
      container_type: "view",
      value: homeRerunValue,
    });
    assert.equal(
      (runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n,
      beforeHomeRerunCount + 1,
      "진행 중(queued) 재실행이 있으면 Home 중복 클릭은 1건만 생성해야 한다",
    );
    const rerun1 = runner.db
      .prepare("SELECT id FROM missions ORDER BY created_at DESC, id DESC LIMIT 1")
      .get() as { id: string };
    // 직전 재실행이 다시 실패 종료된 뒤 Home에서 재클릭하면 영구 고착되지 않고 새로 재실행되어야 한다
    runner.db.prepare("UPDATE missions SET status='failed', finished_at=? WHERE id=?").run(fakeNow + 100, rerun1.id);
    await fakeSlack.blockAction(homeRerunAction, {
      user: ALLOWED_USER,
      channel: "",
      view_type: "home",
      container_type: "view",
      value: homeRerunValue,
    });
    assert.equal(
      (runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n,
      beforeHomeRerunCount + 2,
      "O1: 직전 재실행 종료 후 Home에서 다시 클릭하면 새 재실행이 접수되어야 한다",
    );
    const pubBeforeCardActions = fakeSlack.publishedViews().length;

    // 비허용 사용자의 Home block_actions 거부 검증
    await fakeSlack.blockAction(`${ACTION_PREFIX}${fired.interactionId}:done`, {
      user: "U0STRANGER",
      channel: "",
      view_type: "home",
      container_type: "view",
      value: JSON.stringify({ id: fired.interactionId, action: "done", gen: 0 }),
    });
    assert.equal(getReminder(runner.db, firedRem.id)!.status, "notified", "비허용 사용자의 Home 클릭은 실행되면 안 된다");

    // 허용 사용자의 Home에서 대기 카드 [완료] 클릭 → policy 통과 + DB 완료 + Home 뷰 자동 갱신
    await fakeSlack.blockAction(`${ACTION_PREFIX}${fired.interactionId}:done`, {
      user: ALLOWED_USER,
      channel: "",
      view_type: "home",
      container_type: "view",
      value: JSON.stringify({ id: fired.interactionId, action: "done", gen: 0 }),
    });
    assert.equal(getReminder(runner.db, firedRem.id)!.status, "done");
    assert.equal(getInteraction(runner.db, fired.interactionId)!.status, "answered");
    assert.equal(fakeSlack.publishedViews().length, pubBeforeCardActions + 1, "Home 버튼 처리 후 views.publish로 Home 뷰가 자동 갱신되어야 한다");
    const refreshedJson = JSON.stringify(fakeSlack.publishedViews().at(-1)!.args.view);
    assert.ok(!refreshedJson.includes("치과 예약 확인"), "완료된 카드는 갱신된 Home 대기 목록에서 사라져야 한다");

    // 허용 사용자의 Home에서 예정 리마인더 [취소] 클릭 → 취소 + Home 갱신
    await fakeSlack.blockAction(`${HOME_REMINDER_CANCEL_PREFIX}${upcomingRem.id}`, {
      user: ALLOWED_USER,
      channel: "",
      view_type: "home",
      container_type: "view",
      value: upcomingRem.id,
    });
    assert.equal(getReminder(runner.db, upcomingRem.id)!.status, "canceled");
    assert.equal(fakeSlack.publishedViews().length, pubBeforeCardActions + 2);
    assert.ok(!JSON.stringify(fakeSlack.publishedViews().at(-1)!.args.view).includes("비행기 체크인"));

    // 허용 사용자의 Home에서 [경보 확인] 클릭 → 모달(views.open) 표시 + Home 갱신
    await fakeSlack.blockAction(`${BRIEFING_ACTION_PREFIX}view_alerts`, {
      user: ALLOWED_USER,
      channel: "",
      view_type: "home",
      container_type: "view",
      value: JSON.stringify({ kind: "view_alerts", ref: "home" }),
    });
    assert.equal(fakeSlack.views().length, 1);
    assert.match(JSON.stringify(fakeSlack.views()[0]!.args.view), /Tailscale 오프라인/);
    assert.equal(fakeSlack.publishedViews().length, pubBeforeCardActions + 3);

    // 허용 사용자의 Home [새로고침] 버튼 클릭
    await fakeSlack.blockAction(HOME_REFRESH_ACTION_ID, {
      user: ALLOWED_USER,
      channel: "",
      view_type: "home",
      container_type: "view",
      value: "refresh",
    });
    assert.equal(fakeSlack.publishedViews().length, pubBeforeCardActions + 4);

    // 직접 buildHomeView 단위 확인
    const directDenied = buildHomeView(runner.db, runner.cfg.slack!, "U0OTHER");
    assert.equal(directDenied.type, "home");
    assert.match(JSON.stringify(directDenied), /권한 없음/);
  });
});
