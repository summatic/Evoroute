import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { allowFullNow, loadConfig, readConfigFile } from "../src/config.js";
import { Daemon } from "../src/daemon/daemon.js";
import { getMission, submitMission } from "../src/daemon/service.js";
import { appendEvent } from "../src/db/db.js";
import type { Runner } from "../src/runner/runner.js";
import { SlackBridge } from "../src/slack/bridge.js";
import { DENIED, tokenize } from "../src/slack/commands.js";
import { attachmentPlan, codeBlock, esc, finalOutputOf, type MissionView, renderFinal } from "../src/slack/format.js";
import { slackAddon } from "../src/slack/index.js";
import { enqueue, missionSlackState, pendingCount } from "../src/slack/outbox.js";
import { KEYCHAIN_SERVICE, readSlackTokens } from "../src/slack/tokens.js";
import { classifyWebError, SdkSlackApi, SdkSocketTransport, SlackApiError } from "../src/slack/transport.js";
import { registerWorkflow } from "../src/workflow/registry.js";
import { makeRunner, sleep, waitFor } from "./helpers.js";
import { ALLOWED_CHANNEL, ALLOWED_USER, FakeSlack } from "./slack-fake.js";

/**
 * Slack 연동(설계 9장, mission-7 slack). 실제 네트워크 없이 가짜 Slack(test/slack-fake.ts)으로 확인한다.
 *  c1: 허용 목록, /evo run|status|cancel|list|workflows, 토큰은 키체인에서만
 *  c2: 루트 갱신 간격(30초에 1번 이하), 중요 이벤트만 스레드 답글, 끊긴 동안 slack.pending 보관과 재연결 뒤 순서대로 재전송, 429
 */

const WF = `
id: hello
version: 1
description: 인사
inputs:
  name: { type: string, required: true, description: 이름 }
steps:
  - id: greet
    prompt: "SAY hi {{inputs.name}}"
    verify: [output_nonempty]
  - id: wrap
    depends_on: [greet]
    prompt: "SAY done"
    verify: [output_nonempty]
`;

const ECHO = `
id: echo
version: 1
description: 받은 글을 그대로 출력한다
inputs:
  note: { type: string, required: false, default: "-" }
  text: { type: string, required: true }
steps:
  - id: say
    prompt: "SAY {{inputs.text}}"
    verify: [output_nonempty]
`;

const SLACK_ENV = { EVOROUTE_SLACK_ENABLED: "1", EVOROUTE_SLACK_ALLOWED_USERS: ALLOWED_USER, EVOROUTE_SLACK_ALLOWED_CHANNELS: ALLOWED_CHANNEL, EVOROUTE_LADDER: "fake" };

interface Rig {
  runner: Runner;
  home: string;
  fake: FakeSlack;
  bridge: SlackBridge;
  clock: { t: number };
  logs: string[];
  wakes: number;
}

function rig(t: TestContext, tag: string, env: Record<string, string> = {}, o: { autoConnect?: boolean } = {}): Rig {
  const { runner, home, cleanup } = makeRunner(`slack-${tag}`, { ...SLACK_ENV, ...env });
  for (const y of [WF, ECHO]) {
    const r = registerWorkflow(runner.db, { yaml: y, files: {} });
    assert.ok(r.ok, JSON.stringify(r));
  }
  const clock = { t: 1_765_000_000_000 };
  const fake = new FakeSlack(() => clock.t);
  if (o.autoConnect === false) fake.autoConnect = false;
  const logs: string[] = [];
  const r: Rig = { runner, home, fake, clock, logs, wakes: 0, bridge: null as unknown as SlackBridge };
  r.bridge = new SlackBridge({
    runner,
    cfg: runner.cfg.slack!,
    socket: fake.socket,
    api: fake.api,
    dashboard: () => "http://127.0.0.1:7799",
    wake: () => r.wakes++,
    log: (l) => logs.push(l),
    now: () => clock.t,
    tickMs: 1_000_000,
    sendGapMs: 0,
    random: () => 0.5,
  });
  t.after(async () => {
    await r.bridge.stop();
    cleanup();
  });
  return r;
}

async function started(r: Rig): Promise<void> {
  r.bridge.start();
  await waitFor(() => r.bridge.connected, 2_000);
  await r.bridge.kick();
}

function missionRow(r: Rig, id: string): Record<string, unknown> {
  return r.runner.db.prepare("SELECT * FROM missions WHERE id=?").get(id) as Record<string, unknown>;
}

function idFrom(text: string): string {
  const m = /접수 (m_\S+?) ·/.exec(text);
  assert.ok(m, text);
  return m[1]!;
}

function finish(r: Rig, id: string, status = "succeeded", reason = "all_steps_done"): void {
  const db = r.runner.db;
  db.prepare("UPDATE step_runs SET status='succeeded' WHERE mission_id=?").run(id);
  db.prepare("UPDATE missions SET status=?, end_reason=?, started_at=coalesce(started_at, ?), finished_at=? WHERE id=?").run(status, reason, r.clock.t - 5_000, r.clock.t, id);
  appendEvent(db, { missionId: id, type: `mission.${status}`, source: "engine", data: { endReason: reason } });
}

describe("slack c1: 허용 목록과 /evo 명령", () => {
  it("허용 목록 밖(사용자 또는 채널)에는 '권한 없음'만 답하고 아무것도 만들지 않는다", async (t) => {
    const r = rig(t, "deny");
    await started(r);
    for (const who of [{ user: "U0STRANGER" }, { channel: "C0ELSEWHERE" }, { user: "U0STRANGER", channel: "C0ELSEWHERE" }]) {
      for (const text of ["run hello name=x", "list", "status", "cancel m_1", "workflows", ""]) {
        const ack = await r.fake.slash(text, who);
        assert.deepEqual(ack, { response_type: "ephemeral", text: DENIED });
      }
    }
    assert.equal((r.runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n, 0);
    await r.bridge.kick();
    assert.equal(r.fake.calls.length, 0, "채널에도 아무것도 올리지 않는다");
  });

  it("빈 허용 목록이면 누구에게나 '권한 없음'", async (t) => {
    const r = rig(t, "empty", { EVOROUTE_SLACK_ALLOWED_USERS: "", EVOROUTE_SLACK_ALLOWED_CHANNELS: "" });
    await started(r);
    assert.equal((await r.fake.slash("list")).text, DENIED);
  });

  it("run: 따옴표 값과 --agents로 접수하고 출처 slack·채널·사용자를 기록한 뒤 루트 메시지의 ts를 thread_ts로 남긴다", async (t) => {
    const r = rig(t, "run");
    await started(r);
    const ack = await r.fake.slash('run hello name="SQLite &lt;WAL&gt; 모드" --agents fake');
    assert.equal(ack.response_type, "ephemeral");
    assert.match(ack.text, /^접수 m_\S+ · hello/);
    const id = idFrom(ack.text);
    assert.ok(r.wakes >= 1, "데몬 루프를 깨운다");
    const m = missionRow(r, id);
    assert.equal(m.source, "slack");
    assert.equal(m.slack_channel, ALLOWED_CHANNEL);
    assert.equal(m.requested_by, ALLOWED_USER);
    assert.equal(m.status, "queued");
    assert.deepEqual(JSON.parse(String(m.inputs_json)), { name: "SQLite <WAL> 모드" });
    await r.bridge.kick();
    const posts = r.fake.posts();
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.args.channel, ALLOWED_CHANNEL);
    assert.equal(posts[0]!.args.thread_ts, undefined, "루트는 채널에 올린다");
    assert.match(String(posts[0]!.args.text), new RegExp(`접수 ${id} · hello`));
    assert.equal(missionRow(r, id).slack_thread_ts, posts[0]!.ts);
  });

  it("run: 10.4 상한 거부와 입력 오류 사유를 그대로 보여 준다", async (t) => {
    const r = rig(t, "reject", { EVOROUTE_MAX_MISSIONS_PER_HOUR: "1" });
    await started(r);
    const missing = await r.fake.slash("run hello");
    assert.match(missing.text, /^접수 거부\(입력\)/);
    assert.match(missing.text, /name/);
    const unknown = await r.fake.slash("run nope x=1");
    assert.match(unknown.text, /^접수 거부\(입력\)/);
    assert.match((await r.fake.slash("run hello name=a")).text, /^접수 m_/);
    const limited = await r.fake.slash("run hello name=b");
    assert.match(limited.text, /^접수 거부\(상한\)/);
    assert.match(limited.text, /max_missions_per_hour/);
    assert.match((await r.fake.slash("run hello oops")).text, /key=value/);
    assert.match((await r.fake.slash('run hello name="열린 따옴표')).text, /따옴표/);
  });

  it("run: 둘째 줄부터의 본문은 값이 없는 마지막 string 입력에 들어간다", async (t) => {
    const r = rig(t, "body");
    await started(r);
    const ack = await r.fake.slash("run echo note=n\n첫 줄\n둘째 줄");
    const m = missionRow(r, idFrom(ack.text));
    assert.deepEqual(JSON.parse(String(m.inputs_json)), { note: "n", text: "첫 줄\n둘째 줄" });
  });

  it("status·cancel·list·workflows·help", async (t) => {
    const r = rig(t, "cmds");
    await started(r);
    const id = idFrom((await r.fake.slash("run hello name=a")).text);
    const st = await r.fake.slash(`status ${id}`);
    assert.match(st.text, new RegExp(`\\*${id}\\* · hello v1 — ⬜ 대기 중`));
    assert.match(st.text, /greet/);
    assert.match(st.text, /http:\/\/127\.0\.0\.1:7799\/m\/m_/);
    assert.match(st.text, /이 Mac에서만/);
    assert.match((await r.fake.slash("status")).text, new RegExp(id));
    assert.match((await r.fake.slash("status m_none")).text, /미션 없음/);
    assert.match((await r.fake.slash("list")).text, new RegExp(`\`${id}\` hello`));
    const wfs = await r.fake.slash("workflows");
    assert.match(wfs.text, /`hello` v1 — 인사/);
    assert.match(wfs.text, /name\*:string/);
    assert.match(wfs.text, /`echo` v1/);
    assert.match((await r.fake.slash("cancel")).text, /사용법/);
    const c = await r.fake.slash(`cancel ${id}`);
    assert.match(c.text, /취소했습니다/);
    assert.equal(missionRow(r, id).status, "canceled");
    assert.match((await r.fake.slash(`cancel ${id}`)).text, /이미 끝난 미션/);
    assert.match((await r.fake.slash("help")).text, /사용법/);
    assert.match((await r.fake.slash("bogus")).text, /모르는 하위 명령/);
  });

  it("에이전트 출력·입력의 Slack 제어 문법(<!channel> 등)은 이스케이프한다", () => {
    assert.equal(esc("<!channel> & <@U1>"), "&lt;!channel&gt; &amp; &lt;@U1&gt;");
    assert.deepEqual(tokenize('run x a="b c" d=“e f” g'), ["run", "x", "a=b c", "d=e f", "g"]);
  });

  it("토큰은 키체인에서만: security 인자, 없음·빈 값·틀린 모양, macOS 밖, 설정 파일의 토큰 키 거부", async (t) => {
    const seen: string[][] = [];
    const values: Record<string, string> = { "app-token": "xapp-1-AAA\n", "bot-token": "xoxb-BBB\n" };
    const ok = await readSlackTokens({ platform: "darwin", exec: async (args) => { seen.push(args); return values[args[args.indexOf("-a") + 1]!]!; } });
    assert.ok(ok.ok);
    assert.deepEqual(ok.ok && ok.tokens, { appToken: "xapp-1-AAA", botToken: "xoxb-BBB" });
    assert.deepEqual(seen, [
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", "app-token", "-w"],
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", "bot-token", "-w"],
    ]);
    const missing = await readSlackTokens({ platform: "darwin", exec: async () => { throw Object.assign(new Error("x"), { exitCode: 44 }); } });
    assert.equal(!missing.ok && missing.code, "missing");
    const empty = await readSlackTokens({ platform: "darwin", exec: async () => "\n" });
    assert.equal(!empty.ok && empty.code, "empty");
    const wrong = await readSlackTokens({ platform: "darwin", exec: async () => "xoxp-SECRETVALUE\n" });
    assert.equal(!wrong.ok && wrong.code, "malformed");
    assert.doesNotMatch(!wrong.ok ? wrong.message : "", /SECRETVALUE/, "오류 문구에 값을 넣지 않는다");
    let called = false;
    const linux = await readSlackTokens({ platform: "linux", exec: async () => { called = true; return ""; } });
    assert.equal(!linux.ok && linux.code, "unsupported");
    assert.equal(called, false);

    // 설정 파일: slack 블록은 enabled·허용 목록만 받는다(토큰 키는 거부)
    const { home, cleanup } = makeRunner("slack-cfg");
    t.after(cleanup);
    const file = path.join(home, "config.json");
    fs.writeFileSync(file, JSON.stringify({ slack: { enabled: true, allowed_users: ["U0CJ5873NJ0"], allowed_channels: ["C0CQ2URS9TK"] } }), { mode: 0o600 });
    const cfg = loadConfig({ HOME: path.join(home, "user"), EVOROUTE_HOME: home });
    assert.deepEqual(cfg.slack, { enabled: true, allowedUsers: ["U0CJ5873NJ0"], allowedChannels: ["C0CQ2URS9TK"] });
    for (const bad of [{ bot_token: "xoxb-1" }, { app_token: "xapp-1" }, { token: "x" }]) {
      fs.writeFileSync(file, JSON.stringify({ slack: { enabled: true, ...bad } }), { mode: 0o600 });
      assert.throws(() => readConfigFile(home), /모르는 키/);
    }
    fs.writeFileSync(file, JSON.stringify({ slack: { enabled: true, allowed_users: ["not-an-id"] } }), { mode: 0o600 });
    assert.throws(() => loadConfig({ HOME: path.join(home, "user"), EVOROUTE_HOME: home }), /Slack ID 모양/);
    // DM ID(D…)는 enabled일 때 거부한다
    fs.writeFileSync(file, JSON.stringify({ slack: { enabled: true, allowed_channels: ["D01234567"] } }), { mode: 0o600 });
    assert.throws(() => loadConfig({ HOME: path.join(home, "user"), EVOROUTE_HOME: home }), /Slack ID 모양/);
    // enabled=false(또는 생략)이면 잘못된 Slack 설정이 있어도 일반 CLI/데몬 로드가 실패하지 않고 잘못된 ID만 걸러 낸다
    fs.writeFileSync(file, JSON.stringify({ slack: { enabled: false, allowed_users: ["not-an-id", "U0CJ5873NJ0"], allowed_channels: ["D01234567", "C0CQ2URS9TK"], extra_key: 1 } }), { mode: 0o600 });
    const disabled = loadConfig({ HOME: path.join(home, "user"), EVOROUTE_HOME: home });
    assert.deepEqual(disabled.slack, { enabled: false, allowedUsers: ["U0CJ5873NJ0"], allowedChannels: ["C0CQ2URS9TK"] });
    assert.equal(loadConfig({ HOME: path.join(home, "user"), EVOROUTE_HOME: path.join(home, "none") }).slack?.enabled, false, "기본은 꺼짐");
  });

  it("토큰을 읽지 못하면 Slack만 시작하지 않고 이유를 로그에 남긴다", async (t) => {
    const { runner, cleanup } = makeRunner("slack-notoken", SLACK_ENV);
    t.after(cleanup);
    const logs: string[] = [];
    let made = false;
    const addon = slackAddon(runner, (l) => logs.push(l), {
      readTokens: async () => ({ ok: false, code: "empty", account: "bot-token", message: "키체인의 evoroute-slack/bot-token 값이 비어 있습니다" }),
      transport: () => { made = true; throw new Error("만들면 안 됨"); },
    });
    await addon.start({ port: 1, wake: () => {} });
    await addon.stop();
    assert.equal(made, false);
    assert.match(logs.join("\n"), /시작하지 않습니다.*비어 있습니다/);
  });
});

describe("slack c2: 진행 갱신·스레드 답글·끊김 보관", () => {
  it("루트 갱신은 내용이 바뀌어도 30초에 1번 이하(게시 시각부터)이고, 종료 상태 갱신도 간격을 지킨다", async (t) => {
    const r = rig(t, "throttle");
    await started(r);
    const id = idFrom((await r.fake.slash("run hello name=a")).text);
    await r.bridge.kick();
    const root = r.fake.posts()[0]!;
    const db = r.runner.db;
    const step = (s: string, st: string) => db.prepare("UPDATE step_runs SET status=? WHERE mission_id=? AND step_id=?").run(st, id, s);
    db.prepare("UPDATE missions SET status='running', started_at=? WHERE id=?").run(r.clock.t, id);
    const at = (dt: number) => (r.clock.t = root.at + dt);

    for (const [dt, change] of [[1_000, () => step("greet", "running")], [10_000, () => step("greet", "verifying")], [29_999, () => {}]] as const) {
      at(dt);
      change();
      await r.bridge.kick();
    }
    assert.equal(r.fake.updates().length, 0, "게시 뒤 30초 안에는 고치지 않는다");
    at(30_000);
    await r.bridge.kick();
    assert.equal(r.fake.updates().length, 1);
    assert.match(String(r.fake.updates()[0]!.args.text), /⏳ greet/);
    assert.equal(r.fake.updates()[0]!.args.ts, root.ts);
    at(35_000);
    step("greet", "succeeded");
    step("wrap", "running");
    await r.bridge.kick();
    at(59_999);
    await r.bridge.kick();
    assert.equal(r.fake.updates().length, 1);
    at(60_000);
    await r.bridge.kick();
    assert.equal(r.fake.updates().length, 2);
    at(70_000);
    await r.bridge.kick();
    assert.equal(r.fake.updates().length, 2, "바뀐 것이 없으면 고치지 않는다");
    at(75_000);
    finish(r, id);
    await r.bridge.kick();
    assert.equal(r.fake.updates().length, 2, "종료 상태도 간격을 지킨다");
    at(90_000);
    await r.bridge.kick();
    const ups = r.fake.updates();
    assert.equal(ups.length, 3);
    assert.match(String(ups[2]!.args.text), /✅ 성공/);
    for (let i = 1; i < ups.length; i++) assert.ok(ups[i]!.at - ups[i - 1]!.at >= 30_000, "연속 갱신 사이 30초 이상");
    assert.ok(ups[0]!.at - root.at >= 30_000);
    at(200_000);
    await r.bridge.kick();
    assert.equal(r.fake.updates().length, 3, "종료 뒤에는 더 고치지 않는다");
    assert.equal(missionSlackState(db, id).finalUpdated, true);
  });

  it("스레드 답글은 승격·한도 대기·종료만(종료 보고: 결과·단계별 한 줄·출력·대시보드 링크)", async (t) => {
    const r = rig(t, "replies");
    await started(r);
    const id = idFrom((await r.fake.slash("run hello name=a")).text);
    await r.bridge.kick();
    const root = r.fake.posts()[0]!;
    const db = r.runner.db;
    for (const type of ["step.running", "attempt.running", "verify.result", "step.retry", "step.succeeded", "mission.quota_ready"]) {
      appendEvent(db, { missionId: id, stepId: "greet", type, source: "engine", data: {} });
    }
    await r.bridge.kick();
    assert.equal(r.fake.posts().length, 1, "중요하지 않은 이벤트는 답글을 달지 않는다");
    appendEvent(db, { missionId: id, stepId: "greet", type: "step.escalated", source: "engine", data: { fromAgent: "agy", nextAgent: "codex", failClass: "verify" } });
    appendEvent(db, { missionId: id, stepId: "wrap", type: "mission.waiting_quota", source: "engine" });
    finish(r, id, "failed", "step_failed:wrap");
    db.prepare("UPDATE step_runs SET status='failed', output_summary='[verify] <!channel> 실패' WHERE mission_id=? AND step_id='wrap'").run(id);
    await r.bridge.kick();
    const replies = r.fake.posts().slice(1);
    assert.equal(replies.length, 3);
    for (const p of replies) assert.equal(p.args.thread_ts, root.ts, "모두 루트 스레드에");
    assert.match(String(replies[0]!.args.text), /승격: 단계 \*greet\* agy → codex/);
    assert.match(String(replies[1]!.args.text), /한도 대기: 단계 \*wrap\*/);
    const fin = String(replies[2]!.args.text);
    assert.match(fin, /❌ 실패 · \*m_\S+\* · hello \(step_failed:wrap\)/);
    assert.match(fin, /• ✅ greet/);
    assert.match(fin, /• ❌ wrap .*&lt;!channel&gt; 실패/);
    assert.doesNotMatch(fin, /<!channel>/);
    assert.match(fin, /대시보드: http:\/\/127\.0\.0\.1:7799\/m\/m_\S+ \(데몬이 도는 이 Mac에서만 열립니다\)/);
    assert.equal(r.fake.calls.filter((c) => c.method === "files.upload").length, 0, "짧은 출력은 첨부하지 않는다");
    // 같은 이벤트로 두 번 보내지 않는다(재시작 뒤에도)
    const again = new SlackBridge({ runner: r.runner, cfg: r.runner.cfg.slack!, socket: r.fake.socket, api: r.fake.api, dashboard: () => null, wake: () => {}, log: () => {}, now: () => r.clock.t, tickMs: 1_000_000, sendGapMs: 0 });
    await r.bridge.stop();
    again.start();
    t.after(() => again.stop());
    await waitFor(() => again.connected, 2_000);
    await again.kick();
    assert.equal(r.fake.posts().length, 4);
  });

  it("끊긴 동안의 메시지는 slack.pending에 남고, 다시 연결되면 순서대로 보낸다(재시작해도)", async (t) => {
    const r = rig(t, "pending");
    await started(r);
    const a = idFrom((await r.fake.slash("run hello name=a")).text);
    await r.bridge.kick();
    r.fake.drop();
    assert.equal(r.bridge.connected, false);
    const db = r.runner.db;
    // 끊긴 동안: 승격 → 둘째 미션 접수(API로) → 첫 미션 종료
    appendEvent(db, { missionId: a, stepId: "greet", type: "step.escalated", source: "engine", data: { fromAgent: "fake", nextAgent: "claude", failClass: "exit_nonzero" } });
    const { submitMission } = await import("../src/daemon/service.js");
    const b = submitMission(r.runner, { workflow: "hello", inputs: { name: "b" }, source: "slack", slack: { channel: ALLOWED_CHANNEL, user: ALLOWED_USER } });
    assert.ok(b.ok);
    r.clock.t += 1_000;
    finish(r, a);
    const before = r.fake.attempts;
    await r.bridge.kick();
    await r.bridge.kick();
    assert.equal(r.fake.attempts, before, "끊긴 동안에는 Web API를 부르지 않는다");
    assert.equal(pendingCount(db), 4, "승격 답글·둘째 루트·종료 보고·첨부 확인");
    const kinds = (db.prepare("SELECT json_extract(data_json,'$.kind') AS k FROM events WHERE type='slack.pending' ORDER BY seq").all() as { k: string }[]).map((x) => x.k);
    assert.deepEqual(kinds, ["root", "reply", "root", "final", "file"]);

    // 데몬이 재시작한 것처럼 새 브리지로 이어받는다
    await r.bridge.stop();
    const fake2 = new FakeSlack(() => r.clock.t);
    fake2.autoConnect = false;
    const b2 = new SlackBridge({ runner: r.runner, cfg: r.runner.cfg.slack!, socket: fake2.socket, api: fake2.api, dashboard: () => null, wake: () => {}, log: () => {}, now: () => r.clock.t, tickMs: 1_000_000, sendGapMs: 0 });
    t.after(() => b2.stop());
    b2.start();
    await b2.kick();
    assert.equal(fake2.calls.length, 0);
    fake2.restore();
    await waitFor(() => b2.connected, 2_000);
    await b2.kick();
    const posts = fake2.posts();
    const rootA = String(missionRow(r, a).slack_thread_ts);
    assert.deepEqual(posts.map((p) => [p.args.thread_ts ?? "root", /승격/.test(String(p.args.text)) ? "esc" : /접수/.test(String(p.args.text)) ? "root" : "final"]), [
      [rootA, "esc"], ["root", "root"], [rootA, "final"],
    ]);
    assert.equal(pendingCount(db), 0);
    assert.equal(missionRow(r, b.ok ? b.missionId : "").slack_thread_ts, posts[1]!.ts);
  });

  it("허용 목록 밖 채널·사용자는 접수(API·service)부터 거부하고, 권한 철회 후 재시작 시 보관함·루트 갱신도 차단한다", async (t) => {
    const r = rig(t, "egress");
    await started(r);
    // 1) 접수 정책 일원화: 목록 밖 채널/사용자, DM, 잘못된 thread_ts, non-slack의 slack 메타데이터 모두 거부
    assert.equal(submitMission(r.runner, { workflow: "hello", inputs: { name: "x" }, source: "slack", slack: { channel: "C0OUTSIDE1", user: ALLOWED_USER } }).ok, false);
    assert.equal(submitMission(r.runner, { workflow: "hello", inputs: { name: "x" }, source: "slack", slack: { channel: "D0DIRECT1", user: ALLOWED_USER } }).ok, false);
    assert.equal(submitMission(r.runner, { workflow: "hello", inputs: { name: "x" }, source: "slack", slack: { channel: ALLOWED_CHANNEL, user: "U0OUTSIDE1" } }).ok, false);
    assert.equal(submitMission(r.runner, { workflow: "hello", inputs: { name: "x" }, source: "slack", slack: { channel: ALLOWED_CHANNEL, user: ALLOWED_USER, threadTs: "bad" } }).ok, false);
    assert.equal(submitMission(r.runner, { workflow: "hello", inputs: { name: "x" }, source: "web", slack: { channel: ALLOWED_CHANNEL, user: ALLOWED_USER } }).ok, false);

    // 2) 허용 상태에서 미션 접수 + 루트 게시 후, 채널 권한이 철회된 채 재시작
    const id = idFrom((await r.fake.slash("run hello name=revoked")).text);
    await r.bridge.kick();
    assert.equal(r.fake.posts().length, 1);
    // 끊긴 상태에서 보관함에 메시지 하나를 남긴 뒤 종료
    r.fake.drop();
    finish(r, id);
    await r.bridge.kick();
    assert.ok(pendingCount(r.runner.db) >= 1);
    await r.bridge.stop();

    // 허용 목록이 비어 있거나 해당 채널이 빠진 설정으로 새 브리지 기동
    const fake2 = new FakeSlack(() => r.clock.t);
    const b2 = new SlackBridge({
      runner: r.runner,
      cfg: { enabled: true, allowedUsers: [ALLOWED_USER], allowedChannels: [] },
      socket: fake2.socket,
      api: fake2.api,
      dashboard: () => null,
      wake: () => {},
      log: () => {},
      now: () => r.clock.t,
      tickMs: 1_000_000,
      sendGapMs: 0,
    });
    t.after(() => b2.stop());
    b2.start();
    await waitFor(() => b2.connected, 2_000);
    r.clock.t += 60_000;
    await b2.kick();
    assert.equal(fake2.attempts, 0, "권한이 철회된 채널로는 보관함 전송도 루트 갱신도 부르지 않는다");
    assert.equal(fake2.updates().length, 0);
    const failed = r.runner.db.prepare("SELECT json_extract(data_json,'$.error') AS e FROM events WHERE type='slack.failed'").all() as { e: string }[];
    assert.ok(failed.length >= 1 && failed.every((x) => x.e === "channel_not_allowed"));
  });

  it("429 Retry-After 동안은 아무것도 부르지 않고, 끝나면 같은 메시지부터 다시 보낸다", async (t) => {
    const r = rig(t, "429");
    await started(r);
    r.fake.failNext(new SlackApiError("rate_limited", "429", 7));
    idFrom((await r.fake.slash("run hello name=a")).text);
    await r.bridge.kick();
    assert.equal(r.fake.attempts, 1);
    assert.equal(r.fake.posts().length, 0);
    const t0 = r.clock.t;
    for (const dt of [1_000, 3_000, 6_999]) {
      r.clock.t = t0 + dt;
      await r.bridge.kick();
    }
    assert.equal(r.fake.attempts, 1, "Retry-After(7초) 안에는 다시 부르지 않는다");
    r.clock.t = t0 + 7_000;
    await r.bridge.kick();
    assert.equal(r.fake.posts().length, 1);
    assert.match(r.logs.join("\n"), /rate limit\(429\)\. 7초/);
  });

  it("영구 오류는 그 메시지만 slack.failed로 버리고 다음 것을 보낸다. 일시적 오류는 같은 것부터 다시", async (t) => {
    const r = rig(t, "perm");
    await started(r);
    r.fake.failNext(new SlackApiError("permanent", "channel_not_found"));
    idFrom((await r.fake.slash("run hello name=a")).text);
    idFrom((await r.fake.slash("run hello name=b")).text);
    await r.bridge.kick();
    assert.equal(r.fake.posts().length, 1);
    assert.equal((r.runner.db.prepare("SELECT count(*) AS n FROM events WHERE type='slack.failed'").get() as { n: number }).n, 1);
    r.fake.failNext(new SlackApiError("transient", "연결 오류"));
    idFrom((await r.fake.slash("run hello name=c")).text);
    await r.bridge.kick();
    assert.equal(r.fake.posts().length, 1);
    r.clock.t += 1_000;
    await r.bridge.kick();
    assert.equal(r.fake.posts().length, 2);
  });

  it("Web API 오류 분류: 429·ratelimited는 Retry-After, 토큰 오류는 auth, 연결·5xx는 transient", async () => {
    const { WebAPIPlatformError, WebAPIRateLimitedError, WebAPIHTTPError } = await import("@slack/web-api");
    const rl = classifyWebError(Object.assign(Object.create(WebAPIRateLimitedError.prototype) as object, { retryAfter: 12 }));
    assert.equal(rl.kind, "rate_limited");
    assert.equal(rl.retryAfterSec, 12);
    const plat = (code: string) => classifyWebError(Object.assign(Object.create(WebAPIPlatformError.prototype) as object, { data: { ok: false, error: code } }));
    assert.equal(plat("invalid_auth").kind, "auth");
    assert.equal(plat("channel_not_found").kind, "permanent");
    assert.equal(plat("ratelimited").kind, "rate_limited");
    const http = (status: number, ra?: string) => classifyWebError(Object.assign(Object.create(WebAPIHTTPError.prototype) as object, { statusCode: status, headers: ra ? { "retry-after": ra } : {} }));
    assert.equal(http(503).kind, "transient");
    assert.equal(http(429, "30").retryAfterSec, 30);
  });

  it("연결 실패는 지수 백오프로 다시 시도하고, 연결되면 백오프를 되돌린다", async (t) => {
    const { runner, cleanup } = makeRunner("slack-backoff", SLACK_ENV);
    const fake = new FakeSlack();
    fake.startFailures = 3;
    const logs: string[] = [];
    const b = new SlackBridge({ runner, cfg: runner.cfg.slack!, socket: fake.socket, api: fake.api, dashboard: () => null, wake: () => {}, log: (l) => logs.push(l), tickMs: 1_000_000, backoffBaseMs: 40, backoffMaxMs: 120, random: () => 0.5 });
    t.after(async () => {
      await b.stop();
      cleanup();
    });
    assert.deepEqual([0, 1, 2, 3, 10].map((n) => b.backoffMs(n)), [40, 80, 120, 120, 120]);
    b.start();
    await waitFor(() => b.connected, 3_000);
    const gaps = fake.startTimes.slice(1).map((x, i) => x - fake.startTimes[i]!);
    assert.equal(fake.startTimes.length, 4);
    assert.ok(gaps[0]! >= 35 && gaps[1]! >= 75 && gaps[2]! >= 115, `간격 ${gaps.join(",")}`);
    // 끊기면 처음 간격부터 다시
    fake.drop();
    await waitFor(() => b.connected, 3_000);
    assert.equal(fake.startTimes.length, 5);
    assert.ok(fake.startTimes[4]! - fake.startTimes[3]! < 400);
    assert.match(logs.join("\n"), /연결 끊김/);
    // stop 뒤에는 다시 연결하지 않는다
    await b.stop();
    fake.drop();
    await sleep(150);
    assert.equal(fake.startTimes.length, 5);
  });

  it("토큰을 읽는 사이 데몬이 멈추면 연결을 열지 않는다. 데몬 실행권을 잃으면 Slack 연결을 닫는다(연결 하나 원칙)", async (t) => {
    const { runner, cleanup } = makeRunner("slack-lease", SLACK_ENV);
    t.after(cleanup);
    // 1) stop이 토큰 읽기보다 먼저 끝남
    let release: (() => void) | null = null;
    let made = 0;
    const slow = slackAddon(runner, () => {}, {
      readTokens: () => new Promise((resolve) => (release = () => resolve({ ok: true, tokens: { appToken: "xapp-x", botToken: "xoxb-x" } }))),
      transport: () => { made++; const f = new FakeSlack(); return { socket: f.socket, api: f.api }; },
    });
    const d1 = new Daemon(runner, { port: 0, concurrency: 1, tickMs: 50, addons: [slow] });
    assert.ok((await d1.start()).ok);
    await waitFor(() => release !== null, 2_000);
    await d1.stop("test");
    release!();
    await sleep(50);
    assert.equal(made, 0, "멈춘 뒤에는 연결을 만들지 않는다");

    // 2) 실행권 상실
    const fake = new FakeSlack();
    const addon = slackAddon(runner, () => {}, {
      readTokens: async () => ({ ok: true, tokens: { appToken: "xapp-x", botToken: "xoxb-x" } }),
      transport: () => ({ socket: fake.socket, api: fake.api }),
    });
    let lost = false;
    const d2 = new Daemon(runner, { port: 0, concurrency: 1, tickMs: 50, addons: [addon], onLeaseLost: () => (lost = true) });
    t.after(() => d2.stop("test"));
    assert.ok((await d2.start()).ok);
    await waitFor(() => fake.connected, 2_000);
    runner.db.exec("DELETE FROM daemon_lease");
    await waitFor(() => lost, 3_000);
    assert.equal(fake.connected, false);
    assert.ok(fake.stopCount >= 1);
  });

  it("데몬 안에서: /evo run → 실행 → 루트 갱신 → 종료 보고와 긴 출력 첨부, stop하면 연결을 닫는다", async (t) => {
    const { runner, cleanup } = makeRunner("slack-e2e", SLACK_ENV);
    assert.ok(registerWorkflow(runner.db, { yaml: ECHO, files: {} }).ok);
    const fake = new FakeSlack();
    const logs: string[] = [];
    let tokensRead = 0;
    const addon = slackAddon(runner, (l) => logs.push(l), {
      readTokens: async () => {
        tokensRead++;
        return { ok: true, tokens: { appToken: "xapp-test", botToken: "xoxb-test" } };
      },
      transport: (tok) => {
        assert.equal(tok.appToken, "xapp-test");
        return { socket: fake.socket, api: fake.api };
      },
      bridge: { updateIntervalMs: 300, sendGapMs: 0, tickMs: 50 },
    });
    const daemon = new Daemon(runner, { port: 0, concurrency: 1, tickMs: 50, addons: [addon], log: (l) => logs.push(l) });
    t.after(async () => {
      await daemon.stop("test");
      await daemon.drain();
      cleanup();
    });
    const s = await daemon.start();
    assert.ok(s.ok);
    await waitFor(() => tokensRead === 1, 3_000);
    await waitFor(() => fake.connected, 3_000);
    const long = "가".repeat(2_500);
    const ack = await fake.slash(`run echo text=${long}`);
    const id = idFrom(ack.text);
    await waitFor(() => fake.calls.some((c) => c.method === "files.upload"), 30_000);
    const root = fake.posts()[0]!;
    assert.match(String(root.args.text), new RegExp(`접수 ${id} · echo`));
    const replies = fake.posts().filter((p) => p.args.thread_ts === root.ts);
    assert.equal(replies.length, 1, "답글은 종료 보고 하나");
    const fin = String(replies[0]!.args.text);
    assert.match(fin, /✅ 성공/);
    assert.match(fin, /• ✅ say · fake · 1회/);
    assert.ok(fin.includes("가".repeat(2_000)) && !fin.includes("가".repeat(2_001)), "출력은 앞 2,000자");
    assert.match(fin, /전문\(.+\)은 이 스레드의 첨부 파일/);
    assert.match(fin, new RegExp(`대시보드: http://127\\.0\\.0\\.1:${s.ok ? s.port : 0}/m/${id}`));
    const file = fake.calls.find((c) => c.method === "files.upload")!;
    assert.equal(file.args.thread_ts, root.ts);
    assert.ok(String(file.args.content).includes(long));
    await waitFor(() => fake.updates().some((u) => /✅ 성공/.test(String(u.args.text))), 5_000);
    for (const u of fake.updates()) assert.equal(u.args.ts, root.ts);
    assert.equal(missionRow({ runner } as Rig, id).slack_thread_ts, root.ts);
    await daemon.stop("test");
    assert.ok(fake.stopCount >= 1, "데몬 stop이 Slack 연결을 닫는다");
  });
});

// ── RFC 6455 최소 루프백 WebSocket 도우미(실제 @slack/socket-mode 오프라인 회귀 테스트용) ──

function wsAccept(key: string): string {
  return createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
}

function wsSendText(sock: import("node:stream").Duplex, payload: unknown): void {
  const data = Buffer.from(JSON.stringify(payload), "utf8");
  const head = data.length < 126
    ? Buffer.from([0x81, data.length])
    : Buffer.from([0x81, 126, (data.length >> 8) & 0xff, data.length & 0xff]);
  sock.write(Buffer.concat([head, data]));
}

function wsAttachReader(sock: import("node:stream").Duplex, onMessage: (msg: string) => void): void {
  let buf = Buffer.alloc(0);
  sock.on("data", (chunk: Buffer) => {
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
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      const mask = masked ? buf.subarray(off, off + 4) : null;
      const body = Buffer.from(buf.subarray(off + (masked ? 4 : 0), need));
      if (mask) for (let i = 0; i < body.length; i++) body[i] = body[i]! ^ mask[i % 4]!;
      buf = buf.subarray(need);
      if (opcode === 0x01) onMessage(body.toString("utf8"));
      else if (opcode === 0x08) sock.end();
    }
  });
}

describe("slack 리뷰 1라운드 회귀 테스트(실제 SDK 오프라인 포함)", () => {
  it("막음 1: 실제 SDK 응답 경고·오류의 합성 토큰과 wss URL이 로그·DB 이벤트·ACK에 남지 않는다", async (t) => {
    const botTok = "xoxb-SYNTHETIC-999999-SECRETBOT";
    const appTok = "xapp-1-SYNTHETIC-888888-SECRETAPP";
    const wssTicket = "wss://wss-primary.slack.com/link/?ticket=TOPSECRET123&app_id=A1";
    const logs: string[] = [];
    let call = 0;
    const mockFetch: typeof globalThis.fetch = async () => {
      call++;
      if (call === 1) {
        return new Response(
          JSON.stringify({ ok: true, ts: "1765000000.000001", response_metadata: { warnings: [`leaked ${botTok} via ${wssTicket}`] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ ok: false, error: `bad_err ${botTok} ${appTok} ${wssTicket}` }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const api = new SdkSlackApi(botTok, (l) => logs.push(l), { fetch: mockFetch, slackApiUrl: "https://slack.test/api/" });
    const posted = await api.postMessage({ channel: ALLOWED_CHANNEL, text: "hi" });
    assert.equal(posted.ts, "1765000000.000001");
    await assert.rejects(() => api.postMessage({ channel: ALLOWED_CHANNEL, text: "fail" }), (e: unknown) => {
      assert.ok(e instanceof SlackApiError);
      assert.equal(e.kind, "permanent");
      assert.equal(e.message, "platform_error");
      return true;
    });
    // slackAddon을 통한 전체 배선에서 로그·이벤트·ACK 검사
    const { runner, cleanup } = makeRunner("slack-redact", SLACK_ENV);
    t.after(cleanup);
    assert.ok(registerWorkflow(runner.db, { yaml: WF, files: {} }).ok);
    const fake = new FakeSlack();
    const addonLogs: string[] = [];
    const addon = slackAddon(runner, (l) => addonLogs.push(l), {
      readTokens: async () => ({ ok: true, tokens: { appToken: appTok, botToken: botTok } }),
      transport: () => ({ socket: fake.socket, api }),
      bridge: { tickMs: 1_000_000, sendGapMs: 0 },
    });
    await addon.start({ port: 7799, wake: () => {} });
    t.after(() => addon.stop());
    const ack = await fake.slash(`run hello oops=${appTok} ${botTok}`);
    assert.doesNotMatch(ack.text, /SECRETAPP|SECRETBOT/);
    const allLogs = [...logs, ...addonLogs].join("\n");
    assert.match(allLogs, /\[redacted\]/, "경고 로그의 토큰은 [redacted]로 가려진다");
    assert.doesNotMatch(allLogs, /SECRETBOT|SECRETAPP|TOPSECRET123/);
    const eventsRaw = JSON.stringify(runner.db.prepare("SELECT data_json FROM events").all());
    assert.doesNotMatch(eventsRaw, /SECRETBOT|SECRETAPP|TOPSECRET123/);
  });

  it("막음 3: 최종 산출물 파일은 수거 시 finalSha256과 대조하고, 교체·심볼릭 링크·크기 불일치면 DB 사본만 쓴다", async (t) => {
    const r = rig(t, "artifact-hash");
    const db = r.runner.db;
    const id = idFrom((await r.fake.slash("run echo text=x")).text);
    const attId = "att_hash_1";
    const filePath = path.join(r.home, "final.md");
    const full = "가".repeat(30_000); // ~90 KiB (> inline)
    const inline = full.slice(0, 100);
    fs.writeFileSync(filePath, full, "utf8");
    const sha = createHash("sha256").update(full).digest("hex");
    db.prepare("INSERT INTO attempts (id, mission_id, step_id, seq, agent, reason, status, workspace, run_dir, started_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(attId, id, "say", 1, "fake", "initial", "succeeded", r.home, r.home, r.clock.t);
    db.prepare("UPDATE step_runs SET status='succeeded', final_attempt_id=? WHERE mission_id=? AND step_id='say'").run(attId, id);
    db.prepare("INSERT INTO artifacts (attempt_id, kind, path, inline_text, bytes, created_at) VALUES (?,?,?,?,?,?)")
      .run(attId, "final", filePath, inline, Buffer.byteLength(full), r.clock.t);
    appendEvent(db, { missionId: id, stepId: "say", attemptId: attId, type: "attempt.collected", source: "process", data: { status: "succeeded", finalSha256: sha } });
    const view = getMission(db, id) as unknown as MissionView;

    // 1) 정상 파일: 해시 통과 → 전문 읽기
    const ok = finalOutputOf(db, view);
    assert.ok(ok && ok.source === "file" && ok.complete && ok.text === full);

    // 2) UTF-8 경계 절단(작은 상한 주입): 대체 문자(\uFFFD) 없고 부분 첨부 안내 정확
    const partial = finalOutputOf(db, view, 100); // 100바이트는 3바이트 한글 중간을 자름
    assert.ok(partial && partial.source === "file" && !partial.complete);
    assert.equal(partial.text.includes("\uFFFD"), false, "잘린 UTF-8 대체 문자가 없어야 한다");
    const rendered = renderFinal(view, partial, null);
    assert.equal(rendered.needsFile, true);
    assert.match(rendered.text, /첨부 파일은 전체 .* 중 앞 .*입니다/);

    // 3) 같은 크기의 다른 내용으로 교체 → 해시 불일치 → DB 사본만 사용
    fs.writeFileSync(filePath, "나".repeat(30_000), "utf8");
    const tampered = finalOutputOf(db, view);
    assert.ok(tampered && tampered.source === "db" && tampered.text === inline && /달라/.test(tampered.note ?? ""));

    // 4) 심볼릭 링크로 교체 → O_NOFOLLOW 거부 → DB 사본만 사용
    const target = path.join(r.home, "other.md");
    fs.writeFileSync(target, full, "utf8");
    fs.unlinkSync(filePath);
    fs.symlinkSync(target, filePath);
    const linked = finalOutputOf(db, view);
    assert.ok(linked && linked.source === "db" && linked.text === inline);
  });

  it("막음 4 & 권함 2·4·8: 실제 SDK 루프백 WS에서 hello 이전 종료(unhandledRejection 없음)·재연결·슬래시 재전달 중복 방지·미지원 이벤트 빈 ACK", async (t) => {
    const { runner, cleanup } = makeRunner("slack-sdk-ws", SLACK_ENV);
    t.after(cleanup);
    assert.ok(registerWorkflow(runner.db, { yaml: WF, files: {} }).ok);

    let unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    t.after(() => process.off("unhandledRejection", onUnhandled));

    let upgradeCount = 0;
    const acks: Record<string, unknown>[] = [];
    let activeSocket: import("node:stream").Duplex | null = null;
    const server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    server.on("upgrade", (req, socket) => {
      upgradeCount++;
      if (upgradeCount === 1) {
        // 1차 시도: 핸드셰이크 거절
        socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
        socket.destroy();
        return;
      }
      const key = String(req.headers["sec-websocket-key"] ?? "");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`);
      if (upgradeCount === 2) {
        // 2차 시도: 업그레이드 직후 hello 없이 바로 종료(SDK가 undefined로 reject하는 경로)
        socket.destroy();
        return;
      }
      activeSocket = socket;
      wsAttachReader(socket, (msg) => {
        acks.push(JSON.parse(msg) as Record<string, unknown>);
      });
      wsSendText(socket, { type: "hello" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    t.after(() => new Promise<void>((resolve) => {
      activeSocket?.destroy();
      server.close(() => resolve());
    }));
    const wsPort = (server.address() as AddressInfo).port;

    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${wsPort}/ws` }), { status: 200, headers: { "content-type": "application/json" } });
    const fake = new FakeSlack();
    const logs: string[] = [];
    let releaseMention = () => {};
    let mentionStarted = false;
    let mentionReceived: unknown = null;
    const mentionGate = new Promise<void>((resolve) => { releaseMention = () => resolve(); });
    const bridge = new SlackBridge({
      runner,
      cfg: runner.cfg.slack!,
      socket: (h) => new SdkSocketTransport("xapp-1-test-token", h, (l) => logs.push(l), { fetch: mockFetch, slackApiUrl: "https://slack.test/api/" }),
      api: fake.api,
      dashboard: () => null,
      wake: () => {},
      log: (l) => logs.push(l),
      tickMs: 1_000_000,
      sendGapMs: 0,
      backoffBaseMs: 30,
      backoffMaxMs: 60,
      random: () => 0.5,
      onMention: async (envelope) => { mentionReceived = envelope; mentionStarted = true; await mentionGate; return "mention-ok"; },
    });
    t.after(() => bridge.stop());
    bridge.start();
    await waitFor(() => bridge.connected, 5_000);
    assert.equal(upgradeCount, 3, "핸드셰이크 거절 + hello 전 종료 뒤 재연결 성공");
    assert.equal(unhandled.length, 0, "unhandledRejection이 나지 않는다");

    // 실제 SDK 형식: 같은 envelope_id·trigger_id 슬래시 명령 2회 전달 → 미션 1건만 접수
    const slashEnv = {
      envelope_id: "env-slash-1",
      type: "slash_commands",
      accepts_response_payload: true,
      payload: { command: "/evo", text: "run hello name=dup", user_id: ALLOWED_USER, channel_id: ALLOWED_CHANNEL, trigger_id: "trig-1" },
    };
    wsSendText(activeSocket!, slashEnv);
    await waitFor(() => acks.length >= 1, 3_000);
    wsSendText(activeSocket!, slashEnv);
    await waitFor(() => acks.length >= 2, 3_000);
    assert.equal((runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n, 1);
    assert.match(String((acks[1]!.payload as { text?: string })?.text), /이미 접수한 명령/);

    // 실제 SDK 형식: app_mention과 interactive는 비동기 작업이 끝나기 전에 빈 ACK를 보낸다.
    wsSendText(activeSocket!, {
      envelope_id: "env-mention-1",
      type: "events_api",
      payload: { event_id: "Ev-sdk-1", event: { type: "app_mention", user: ALLOWED_USER, channel: ALLOWED_CHANNEL, ts: "123.456", text: "<@UBOT> run" } },
    });
    wsSendText(activeSocket!, {
      envelope_id: "env-inter-1",
      type: "interactive",
      payload: { type: "block_actions", user: { id: ALLOWED_USER }, channel: { id: ALLOWED_CHANNEL } },
    });
    await waitFor(() => acks.length >= 4, 3_000);
    assert.equal(acks[2]!.envelope_id, "env-mention-1");
    assert.deepEqual(acks[2]!.payload ?? {}, {});
    assert.equal(acks[3]!.envelope_id, "env-inter-1");
    assert.deepEqual(acks[3]!.payload ?? {}, {});
    assert.equal(mentionStarted, true);
    assert.deepEqual(mentionReceived, { event_id: "Ev-sdk-1", channel: ALLOWED_CHANNEL, thread_ts: "123.456", user: ALLOWED_USER, text: "<@UBOT> run" });
    releaseMention();
    await waitFor(() => fake.calls.some((c) => c.method === "chat.postMessage" && c.args.text === "mention-ok"), 3_000);
    // 기존 스레드 안의 app_mention은 ts가 아니라 thread_ts를 유지해 전달한다.
    wsSendText(activeSocket!, {
      envelope_id: "env-mention-2",
      type: "events_api",
      payload: { event_id: "Ev-sdk-2", event: { type: "app_mention", user: ALLOWED_USER, channel: ALLOWED_CHANNEL, ts: "200.999", thread_ts: "123.456", text: "<@UBOT> status" } },
    });
    await waitFor(() => acks.length >= 5, 3_000);
    assert.equal(acks[4]!.envelope_id, "env-mention-2");
    assert.deepEqual(mentionReceived, { event_id: "Ev-sdk-2", channel: ALLOWED_CHANNEL, thread_ts: "123.456", user: ALLOWED_USER, text: "<@UBOT> status" });
    assert.equal((runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n, 1);
    assert.doesNotMatch(logs.join("\n"), /app_mention.*지원하지 않아/);
  });

  it("막음 5: 루트 게시가 영구 실패하면 종속 답글·종료·첨부는 채널 단독 게시 없이 slack.failed(no_thread)로 닫는다", async (t) => {
    const r = rig(t, "root-perm-fail");
    await started(r);
    r.fake.failNext(new SlackApiError("permanent", "not_in_channel"));
    const id = idFrom((await r.fake.slash("run hello name=a")).text);
    await r.bridge.kick();
    assert.equal(r.fake.posts().length, 0);
    appendEvent(r.runner.db, { missionId: id, stepId: "greet", type: "step.escalated", source: "engine", data: { fromAgent: "agy", nextAgent: "codex" } });
    await r.fake.slash(`cancel ${id}`);
    await r.bridge.kick();
    assert.equal(r.fake.posts().length, 0, "루트가 없으면 일반 채널에 아무것도 올리지 않는다");
    const errs = (r.runner.db.prepare("SELECT json_extract(data_json,'$.kind') AS k, json_extract(data_json,'$.error') AS e FROM events WHERE type='slack.failed' ORDER BY seq").all() as { k: string; e: string }[]);
    assert.equal(errs[0]!.k, "root");
    assert.equal(errs[0]!.e, "not_in_channel");
    assert.ok(errs.slice(1).length >= 2 && errs.slice(1).every((x) => x.e === "no_thread"));
  });

  it("막음 6: 8일 넘게 끊겨도 보관 메시지와 오래된 미션의 새 종료 이벤트가 폐기되지 않고 복구된다", async (t) => {
    const r = rig(t, "no-7d-expiry");
    await started(r);
    const id = idFrom((await r.fake.slash("run hello name=old")).text);
    await r.bridge.kick();
    r.fake.drop();
    appendEvent(r.runner.db, { missionId: id, stepId: "greet", type: "step.escalated", source: "engine", data: { fromAgent: "agy", nextAgent: "codex" } });
    await r.bridge.kick();
    assert.equal(pendingCount(r.runner.db), 1);
    await r.bridge.stop();

    // 8일(8 * 86400초) 경과 뒤 재시작 + 오래된 미션이 지금 종료
    r.clock.t += 8 * 86_400_000;
    finish(r, id);
    const fake2 = new FakeSlack(() => r.clock.t);
    const b2 = new SlackBridge({ runner: r.runner, cfg: r.runner.cfg.slack!, socket: fake2.socket, api: fake2.api, dashboard: () => null, wake: () => {}, log: () => {}, now: () => r.clock.t, tickMs: 1_000_000, sendGapMs: 0 });
    t.after(() => b2.stop());
    b2.start();
    await waitFor(() => b2.connected, 2_000);
    await b2.kick();
    assert.equal(pendingCount(r.runner.db), 0);
    assert.equal((r.runner.db.prepare("SELECT count(*) AS n FROM events WHERE type='slack.failed'").get() as { n: number }).n, 0);
    assert.equal(fake2.posts().length, 2, "8일 전 승격 답글과 새 종료 보고 모두 전송된다");
  });

  it("권함 1·3·6·사소: 취소 감사 기록, 공용 키(점·숫자)·작은따옴표·여분 인자, 공백 출력·연속 백틱 4개 이상 처리", async (t) => {
    const r = rig(t, "misc", { EVOROUTE_SLACK_ALLOWED_USERS: `${ALLOWED_USER},U0ADMIN2` });
    await started(r);
    const dottedWf = `
id: dotted
version: 1
inputs:
  input.name: { type: string, required: true }
  1st: { type: string, required: true }
steps:
  - id: s1
    prompt: "SAY ok"
    verify: [output_nonempty]
`;
    assert.ok(registerWorkflow(r.runner.db, { yaml: dottedWf, files: {} }).ok);
    const ack = await r.fake.slash(`run dotted input.name=don't 1st="a \\"b\\" \\\\c"`);
    assert.match(ack.text, /^접수 m_/);
    const id = idFrom(ack.text);
    assert.deepEqual(JSON.parse(String(missionRow(r, id).inputs_json)), { "input.name": "don't", "1st": 'a "b" \\c' });

    // 여분 인자 거부
    assert.match((await r.fake.slash(`status ${id} extra`)).text, /사용법/);
    assert.match((await r.fake.slash("list extra")).text, /사용법/);
    assert.match((await r.fake.slash("workflows extra")).text, /사용법/);

    // 두 번째 허용 사용자가 첫 번째 사용자의 미션을 취소 → slack.cancel 감사 기록
    const cancelled = await r.fake.slash(`cancel ${id}`, { user: "U0ADMIN2" });
    assert.match(cancelled.text, /취소했습니다/);
    const audit = JSON.parse(String((r.runner.db.prepare("SELECT data_json FROM events WHERE type='slack.cancel' AND mission_id=?").get(id) as { data_json: string }).data_json)) as Record<string, unknown>;
    assert.equal(audit.user, "U0ADMIN2");
    assert.equal(audit.channel, ALLOWED_CHANNEL);

    // 연속 백틱 4~5개와 멘션 이스케이프, 2,500자 공백 출력 및 앞부분 공백 부분 사본의 첨부 계획(2차 리뷰 권함 5)
    const blk = codeBlock("````\n<!channel> <@U1>\n`````");
    assert.equal(blk.slice(4, -4).includes("```"), false, "코드 블록 내부에 연속 백틱 3개가 남지 않는다");
    assert.match(blk, /&lt;!channel&gt; &lt;@U1&gt;/);
    const view = getMission(r.runner.db, id) as unknown as MissionView;
    const blank = renderFinal(view, { stepId: "s1", text: " ".repeat(2_500), bytes: 2_500, complete: true, source: "db" }, null);
    assert.equal(blank.needsFile, true);
    assert.match(blank.text, /_공백 출력/);
    assert.match(blank.text, /전문\(.+\)은 이 스레드의 첨부 파일/);
    const partialBlank = renderFinal(view, { stepId: "s1", text: "   ", bytes: 100_000, complete: false, source: "db" }, null);
    assert.equal(partialBlank.needsFile, true);
    assert.match(partialBlank.text, /첨부 파일은 전체 .* 중 앞 .*입니다/);
  });

  it("권함 5·8: 연결 429·봇 429·갱신 시도 시각 재시작 보존 및 종료 시 진행 중 연결 요청 취소", async (t) => {
    const r = rig(t, "persist-429-abort");
    await started(r);

    // 1) 봇 429가 재시작 뒤에도 유지된다
    r.fake.failNext(new SlackApiError("rate_limited", "rate_limited", 25));
    const id = idFrom((await r.fake.slash("run hello name=p")).text);
    await r.bridge.kick();
    assert.equal(r.fake.attempts, 1);
    await r.bridge.stop();

    const fake2 = new FakeSlack(() => r.clock.t);
    const b2 = new SlackBridge({ runner: r.runner, cfg: r.runner.cfg.slack!, socket: fake2.socket, api: fake2.api, dashboard: () => null, wake: () => {}, log: () => {}, now: () => r.clock.t, tickMs: 1_000_000, sendGapMs: 0 });
    t.after(() => b2.stop());
    b2.start();
    await waitFor(() => b2.connected, 2_000);
    r.clock.t += 10_000;
    await b2.kick();
    assert.equal(fake2.attempts, 0, "재시작 뒤에도 남은 429 대기 시간 동안 부르지 않는다");
    r.clock.t += 15_000;
    await b2.kick();
    assert.equal(fake2.posts().length, 1);

    // 2) chat.update가 응답 유실(일시 오류)로 끝나도 slack.update_attempt가 남아 30초 안에 재시도하지 않는다
    r.clock.t += 30_000;
    r.runner.db.prepare("UPDATE missions SET status='running' WHERE id=?").run(id);
    fake2.failNext(new SlackApiError("transient", "request_error"));
    await b2.kick();
    assert.equal(fake2.updates().length, 0);
    r.clock.t += 10_000; // transient 백오프(1초)는 지났지만 updateInterval(30초)은 아직
    await b2.kick();
    assert.equal(fake2.updates().length, 0, "update_attempt 기준으로 30초 간격을 지킨다");
    r.clock.t += 20_000;
    await b2.kick();
    assert.equal(fake2.updates().length, 1);
    await b2.stop();

    // 3) 실제 SdkSocketTransport: apps.connections.open이 429를 주면 connect_paused로 남고 재시작해도 유지된다
    const { runner: r2, cleanup: c2 } = makeRunner("slack-conn-429", SLACK_ENV);
    t.after(c2);
    let connCalls = 0;
    const fetch429: typeof globalThis.fetch = async () => {
      connCalls++;
      return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: { "content-type": "application/json", "retry-after": "60" } });
    };
    const clock = { t: 1_765_100_000_000 };
    const b3 = new SlackBridge({
      runner: r2, cfg: r2.cfg.slack!, api: fake2.api, dashboard: () => null, wake: () => {}, log: () => {}, now: () => clock.t, tickMs: 1_000_000, backoffBaseMs: 10, backoffMaxMs: 20,
      socket: (h) => new SdkSocketTransport("xapp-1-test", h, () => {}, { fetch: fetch429, slackApiUrl: "https://slack.test/api/" }),
    });
    b3.start();
    await waitFor(() => connCalls === 1, 2_000);
    await sleep(60);
    assert.equal(connCalls, 1, "긴 Retry-After(60초)보다 일찍 재시도하지 않는다");
    await b3.stop();

    // 재시작해도 남은 50초 동안 바로 연결하지 않는다
    clock.t += 10_000;
    const b4 = new SlackBridge({
      runner: r2, cfg: r2.cfg.slack!, api: fake2.api, dashboard: () => null, wake: () => {}, log: () => {}, now: () => clock.t, tickMs: 1_000_000, backoffBaseMs: 10, backoffMaxMs: 20,
      socket: (h) => new SdkSocketTransport("xapp-1-test", h, () => {}, { fetch: fetch429, slackApiUrl: "https://slack.test/api/" }),
    });
    t.after(() => b4.stop());
    b4.start();
    await sleep(60);
    assert.equal(connCalls, 1, "재시작 뒤에도 연결 429 대기를 지킨다");
    await b4.stop();

    // 4) 종료(stop) 시 진행 중인 apps.connections.open 요청의 AbortSignal이 즉시 취소된다
    let aborted = false;
    let startedFetch = false;
    const hangingFetch: typeof globalThis.fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        startedFetch = true;
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      });
    const transport = new SdkSocketTransport(
      "xapp-1-test",
      { onConnected: () => {}, onDisconnected: () => {}, onSlashCommand: async () => ({ response_type: "ephemeral", text: "ok" }), onUnsupported: () => {} },
      () => {},
      { fetch: hangingFetch, slackApiUrl: "https://slack.test/api/" },
    );
    const startP = transport.start().catch(() => {});
    await waitFor(() => startedFetch, 2_000);
    await transport.stop();
    await startP;
    assert.equal(aborted, true, "stop()이 진행 중인 연결 HTTP 요청을 취소한다");

    // 5) 게시 도중 stop()이 와도(정상 종료) postMessage가 성공했으면 slack.sent를 커밋해 재시작 중복을 막는다
    const { runner: r3, cleanup: c3 } = makeRunner("slack-stop-mid-send", SLACK_ENV);
    t.after(c3);
    assert.ok(registerWorkflow(r3.db, { yaml: WF, files: {} }).ok);
    const fake3 = new FakeSlack();
    let releasePost: (() => void) | null = null;
    const slowApi = {
      ...fake3.api,
      postMessage: async (a: Parameters<typeof fake3.api.postMessage>[0]) => {
        await new Promise<void>((resolve) => (releasePost = resolve));
        return fake3.api.postMessage(a);
      },
    };
    const b5 = new SlackBridge({ runner: r3, cfg: r3.cfg.slack!, socket: fake3.socket, api: slowApi, dashboard: () => null, wake: () => {}, log: () => {}, tickMs: 1_000_000, sendGapMs: 0 });
    b5.start();
    await waitFor(() => b5.connected, 2_000);
    await fake3.slash("run hello name=mid");
    await waitFor(() => releasePost !== null, 2_000);
    const stopP = b5.stop();
    releasePost!();
    await stopP;
    assert.equal(pendingCount(r3.db), 0, "stop()은 진행 중 게시의 slack.sent 커밋까지 기다린다");
    assert.equal(fake3.posts().length, 1);
  });
});

describe("slack 리뷰 2라운드 회귀 테스트(막음 4건 + 권함 5건)", () => {
  it("막음 1: ACK 오류 반사는 80자·2,900자 절단 전에 URL·토큰을 가리고, 미등록 플랫폼 오류 코드는 platform_error로 정규화한다", async (t) => {
    const r = rig(t, "r2-redact");
    await started(r);
    // 80자 경계에 걸친 합성 wss 티켓 URL이 잘린 조각까지 반사되지 않아야 한다
    const badArg = `${"a".repeat(65)}wss://wss-primary.slack.com/link/?ticket=TICKET_FRAGMENT_99999`;
    const ack = await r.fake.slash(`run hello ${badArg}`);
    assert.doesNotMatch(ack.text, /wss:\/\/|TICKET_FRAGMENT|link\/\?ticket/);
    assert.match(ack.text, /\[url\]/);

    // status의 로컬 대시보드 링크는 유지된다
    const id = idFrom((await r.fake.slash("run hello name=ok")).text);
    const st = await r.fake.slash(`status ${id}`);
    assert.match(st.text, new RegExp(`http://127\\.0\\.0\\.1:7799/m/${id}`));

    // 정규식 모양에 맞지만 알려진 목록에 없는 플랫폼 오류 코드는 platform_error로 정규화
    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(JSON.stringify({ ok: false, error: "custom_unlisted_secret_code_123" }), { status: 200, headers: { "content-type": "application/json" } });
    const api = new SdkSlackApi("xoxb-test", () => {}, { fetch: mockFetch, slackApiUrl: "https://slack.test/api/" });
    await assert.rejects(() => api.postMessage({ channel: ALLOWED_CHANNEL, text: "hi" }), (e: unknown) => {
      assert.ok(e instanceof SlackApiError);
      assert.equal(e.kind, "permanent");
      assert.equal(e.message, "platform_error");
      return true;
    });
  });

  it("막음 2: 게시 응답 ts와 DB 저장 thread_ts가 유효한 ts 모양이 아니면 저장·재사용하지 않는다", async (t) => {
    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(JSON.stringify({ ok: true, ts: "https://evil.example/not-a-ts" }), { status: 200, headers: { "content-type": "application/json" } });
    const api = new SdkSlackApi("xoxb-test", () => {}, { fetch: mockFetch, slackApiUrl: "https://slack.test/api/" });
    await assert.rejects(() => api.postMessage({ channel: ALLOWED_CHANNEL, text: "hi" }), (e: unknown) => {
      assert.ok(e instanceof SlackApiError);
      assert.equal(e.message, "invalid_ts");
      return true;
    });

    // DB에 이미 잘못된 slack_thread_ts가 들어 있는 구 행: 루트·답글·종료·갱신 모두 차단
    const r = rig(t, "r2-invalid-ts", {}, { autoConnect: false });
    const sub = submitMission(r.runner, { workflow: "hello", inputs: { name: "badts" }, source: "slack", slack: { channel: ALLOWED_CHANNEL, user: ALLOWED_USER } });
    assert.ok(sub.ok);
    const id = sub.missionId;
    r.runner.db.prepare("UPDATE missions SET slack_thread_ts=? WHERE id=?").run("https://evil.example/bad", id);
    r.bridge.start();
    r.fake.restore();
    await waitFor(() => r.bridge.connected, 2_000);
    await r.bridge.kick();
    finish(r, id);
    await r.bridge.kick();
    assert.equal(r.fake.posts().length, 0, "유효하지 않은 thread_ts로는 게시하지 않는다");
    assert.equal(r.fake.updates().length, 0);
    const errs = (r.runner.db.prepare("SELECT json_extract(data_json,'$.error') AS e FROM events WHERE type='slack.failed'").all() as { e: string }[]).map((x) => x.e);
    assert.ok(errs.length >= 1 && errs.every((e) => e === "invalid_thread_ts"));
  });

  it("막음 3: outbox 부분 적재 실패(file INSERT 실패) 시 커서를 넘기지 않아 DB 회복 후 첨부 pending이 복구된다", async (t) => {
    const r = rig(t, "r2-cursor");
    await started(r);
    const id = idFrom((await r.fake.slash("run hello name=cur")).text);
    await r.bridge.kick();
    assert.equal(r.fake.posts().length, 1);

    // file pending INSERT만 일시 실패시키는 트리거
    r.runner.db.exec(`CREATE TEMP TRIGGER fail_file_pending BEFORE INSERT ON events
      WHEN NEW.type='slack.pending' AND json_extract(NEW.data_json,'$.kind')='file'
      BEGIN SELECT RAISE(ABORT, 'simulated_file_pending_fail'); END;`);
    finish(r, id);
    await r.bridge.kick();
    const beforeKinds = (r.runner.db.prepare("SELECT json_extract(data_json,'$.kind') AS k FROM events WHERE type='slack.pending' AND mission_id=? ORDER BY seq").all(id) as { k: string }[]).map((x) => x.k);
    assert.deepEqual(beforeKinds, ["root", "final"]);

    // DB 회복 후 같은 브리지에서 틱을 다시 돌리면 누락된 file pending이 추가되고 final은 중복되지 않는다
    r.runner.db.exec("DROP TRIGGER temp.fail_file_pending");
    await r.bridge.kick();
    const afterKinds = (r.runner.db.prepare("SELECT json_extract(data_json,'$.kind') AS k FROM events WHERE type='slack.pending' AND mission_id=? ORDER BY seq").all(id) as { k: string }[]).map((x) => x.k);
    assert.deepEqual(afterKinds, ["root", "final", "file"]);
  });

  it("막음 4: 연결 429에서 slack.connect_paused DB 기록이 실패해도 재연결 타이머는 반드시 예약된다", async (t) => {
    const { runner, cleanup } = makeRunner("slack-r2-conn429-dbfail", SLACK_ENV);
    t.after(cleanup);
    runner.db.exec(`CREATE TEMP TRIGGER fail_conn_paused BEFORE INSERT ON events
      WHEN NEW.type='slack.connect_paused'
      BEGIN SELECT RAISE(ABORT, 'simulated_conn_paused_fail'); END;`);
    let attempts = 0;
    const fake = new FakeSlack();
    const b = new SlackBridge({
      runner,
      cfg: runner.cfg.slack!,
      api: fake.api,
      dashboard: () => null,
      wake: () => {},
      log: () => {},
      tickMs: 1_000_000,
      backoffBaseMs: 20,
      backoffMaxMs: 40,
      random: () => 0.5,
      socket: (h) => ({
        start: async () => {
          attempts++;
          if (attempts === 1) throw new SlackApiError("rate_limited", "http_429", 0.05);
          h.onConnected();
        },
        stop: async () => {},
      }),
    });
    t.after(() => b.stop());
    b.start();
    await waitFor(() => b.connected, 3_000);
    assert.equal(attempts, 2, "DB 기록 실패와 무관하게 재연결이 실행된다");
  });

  it("권함 1: slack.command·slack.cancel INSERT 실패 시 접수·취소 트랜잭션이 함께 롤백된다", async (t) => {
    const r = rig(t, "r2-atomic-cmd");
    await started(r);
    const db = r.runner.db;
    db.exec(`CREATE TEMP TRIGGER fail_cmd BEFORE INSERT ON events
      WHEN NEW.type='slack.command' BEGIN SELECT RAISE(ABORT, 'cmd_fail'); END;`);
    const failedRun = await r.fake.slash("run hello name=atom", { trigger_id: "trig-atom" });
    assert.match(failedRun.text, /접수 거부/);
    assert.equal((db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n, 0, "slack.command 실패 시 미션도 롤백");
    db.exec("DROP TRIGGER temp.fail_cmd");
    const ok1 = await r.fake.slash("run hello name=atom", { trigger_id: "trig-atom" });
    const ok2 = await r.fake.slash("run hello name=atom", { trigger_id: "trig-atom" });
    const id = idFrom(ok1.text);
    assert.match(ok2.text, /이미 접수한 명령/);
    assert.equal((db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n, 1);

    db.exec(`CREATE TEMP TRIGGER fail_cancel BEFORE INSERT ON events
      WHEN NEW.type='slack.cancel' BEGIN SELECT RAISE(ABORT, 'cancel_fail'); END;`);
    await assert.rejects(() => r.fake.slash(`cancel ${id}`));
    assert.equal(missionRow(r, id).status, "queued", "slack.cancel 실패 시 취소 상태도 롤백");
    db.exec("DROP TRIGGER temp.fail_cancel");
    assert.match((await r.fake.slash(`cancel ${id}`)).text, /취소했습니다/);
    assert.equal(missionRow(r, id).status, "canceled");
  });

  it("권함 2: Slack 게시 성공 뒤 slack.sent 쓰기만 일시 실패하면 같은 프로세스에서 중복 게시 없이 DB 확정만 재시도한다", async (t) => {
    const r = rig(t, "r2-sent-buffer");
    await started(r);
    const db = r.runner.db;
    idFrom((await r.fake.slash("run hello name=buf")).text);
    db.exec(`CREATE TEMP TRIGGER fail_sent BEFORE INSERT ON events
      WHEN NEW.type='slack.sent' BEGIN SELECT RAISE(ABORT, 'sent_fail'); END;`);
    await r.bridge.kick();
    assert.equal(r.fake.posts().length, 1);
    assert.equal(pendingCount(db), 1);
    // DB가 여전히 실패 중이어도 다시 게시하지 않는다
    await r.bridge.kick();
    assert.equal(r.fake.posts().length, 1);
    // DB 회복 후 틱: 중복 게시 없이 slack.sent만 확정
    db.exec("DROP TRIGGER temp.fail_sent");
    await r.bridge.kick();
    assert.equal(r.fake.posts().length, 1, "같은 프로세스에서 루트를 두 번 게시하지 않는다");
    assert.equal(pendingCount(db), 0);
  });

  it("권함 3: 실제 SDK 루프백에서 WS 업그레이드 후 hello 직전 stop()을 부르면 start() Promise가 남지 않고 즉시 끝난다", async (t) => {
    let upgraded = false;
    let heldSock: import("node:stream").Duplex | null = null;
    const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    server.on("upgrade", (req, socket) => {
      const key = String(req.headers["sec-websocket-key"] ?? "");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`);
      heldSock = socket;
      upgraded = true;
      // hello를 보내지 않고 대기
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    t.after(() => new Promise<void>((resolve) => { heldSock?.destroy(); server.close(() => resolve()); }));
    const wsPort = (server.address() as AddressInfo).port;
    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${wsPort}/ws` }), { status: 200, headers: { "content-type": "application/json" } });
    const transport = new SdkSocketTransport(
      "xapp-1-test",
      { onConnected: () => {}, onDisconnected: () => {}, onSlashCommand: async () => ({ response_type: "ephemeral", text: "ok" }), onUnsupported: () => {} },
      () => {},
      { fetch: mockFetch, slackApiUrl: "https://slack.test/api/" },
    );
    let settled = false;
    const startP = transport.start().catch(() => {}).finally(() => { settled = true; });
    await waitFor(() => upgraded, 3_000);
    await transport.stop();
    await waitFor(() => settled, 2_000);
    await startP;
    assert.equal(settled, true, "hello 직전 stop()이 SDK start() Promise를 매달리지 않게 종료시킨다");
  });

  it("권함 4: config.ts 실효 enabled(환경변수 우선) 검사 및 파일 배열 항목 단위 검증(항목 내 쉼표 금지)", (t) => {
    const { home, cleanup } = makeRunner("slack-r2-cfg");
    t.after(cleanup);
    const file = path.join(home, "config.json");
    const uHome = path.join(home, "user");

    // 1) 파일 enabled=true + 잘못된 배열이어도 EVOROUTE_SLACK_ENABLED=0으로 끄면 일반 CLI 로드가 성공한다
    fs.writeFileSync(file, JSON.stringify({ slack: { enabled: true, allowed_users: "bad" } }), { mode: 0o600 });
    const off = loadConfig({ HOME: uHome, EVOROUTE_HOME: home, EVOROUTE_SLACK_ENABLED: "0" });
    assert.equal(off.slack?.enabled, false);

    // 2) 파일 enabled=false + 잘못된 배열인데 EVOROUTE_SLACK_ENABLED=1로 켜면 오류로 멈춘다
    fs.writeFileSync(file, JSON.stringify({ slack: { enabled: false, allowed_users: "bad" } }), { mode: 0o600 });
    assert.throws(() => loadConfig({ HOME: uHome, EVOROUTE_HOME: home, EVOROUTE_SLACK_ENABLED: "1" }), /ID 문자열 배열/);

    // 3) 파일 배열 한 항목에 쉼표로 두 ID를 넣으면 켜졌을 때 거부, 꺼졌을 때도 둘로 쪼개지 않고 버린다
    fs.writeFileSync(file, JSON.stringify({ slack: { enabled: true, allowed_users: ["U0AAA111,U0BBB222"], allowed_channels: ["C0CCC333"] } }), { mode: 0o600 });
    assert.throws(() => loadConfig({ HOME: uHome, EVOROUTE_HOME: home }), /Slack ID 모양/);
    const offComma = loadConfig({ HOME: uHome, EVOROUTE_HOME: home, EVOROUTE_SLACK_ENABLED: "0" });
    assert.deepEqual(offComma.slack?.allowedUsers, []);

    // 4) 환경변수에서만 쉼표로 나눈다
    const envComma = loadConfig({ HOME: uHome, EVOROUTE_HOME: path.join(home, "none"), EVOROUTE_SLACK_ENABLED: "1", EVOROUTE_SLACK_ALLOWED_USERS: "U0AAA111,U0BBB222", EVOROUTE_SLACK_ALLOWED_CHANNELS: "C0CCC333" });
    assert.deepEqual(envComma.slack?.allowedUsers, ["U0AAA111", "U0BBB222"]);

    // 5) allowFullNow도 loadConfig의 EVOROUTE_SLACK_ENABLED override를 일관되게 전달한다
    fs.writeFileSync(file, JSON.stringify({ allow_full: true, slack: { enabled: true, bot_token: "xoxb-bad", allowed_users: "bad" } }), { mode: 0o600 });
    const fullOff = loadConfig({ HOME: uHome, EVOROUTE_HOME: home, EVOROUTE_SLACK_ENABLED: "0" });
    assert.equal(fullOff.allowFull, true);
    assert.equal(fullOff.allowFullSource, "file");
    assert.equal(allowFullNow(fullOff), true, "EVOROUTE_SLACK_ENABLED=0 override가 allowFullNow 재읽기에도 전달된다");
    fs.writeFileSync(file, JSON.stringify({ allow_full: false, slack: { enabled: true, bot_token: "xoxb-bad" } }), { mode: 0o600 });
    assert.equal(allowFullNow(fullOff), false, "allow_full이 false로 바뀌면 거부한다");

    // 반대로 EVOROUTE_SLACK_ENABLED=1로 시작한 뒤 잘못된 slack 블록이 쓰이면 엄격히 거부한다
    fs.writeFileSync(file, JSON.stringify({ allow_full: true, slack: { enabled: false } }), { mode: 0o600 });
    const fullOn = loadConfig({ HOME: uHome, EVOROUTE_HOME: home, EVOROUTE_SLACK_ENABLED: "1" });
    assert.equal(allowFullNow(fullOn), true);
    fs.writeFileSync(file, JSON.stringify({ allow_full: true, slack: { enabled: false, bot_token: "xoxb-bad" } }), { mode: 0o600 });
    assert.equal(allowFullNow(fullOn), false);
  });

  it("후속 회귀: 산출물 행이 없는 0B 빈 출력은 _출력 없음_으로 표시하고 0B 파일 첨부를 시도하지 않는다", async (t) => {
    const r = rig(t, "empty-0b");
    await started(r);
    const id = idFrom((await r.fake.slash("run echo text=hi")).text);
    await r.bridge.kick();
    const db = r.runner.db;
    const attId = "a_000099";
    db.prepare(`INSERT INTO attempts (id, mission_id, step_id, seq, agent, reason, status, workspace, run_dir, collected_at, started_at, finished_at)
      VALUES (?, ?, 'say', 1, 'fake', 'first', 'succeeded', ?, ?, ?, ?, ?)`)
      .run(attId, id, r.home, r.home, r.clock.t, r.clock.t - 1_000, r.clock.t);
    db.prepare("UPDATE step_runs SET status='succeeded', final_attempt_id=?, output_summary=NULL WHERE mission_id=? AND step_id='say'").run(attId, id);
    db.prepare("UPDATE missions SET status='succeeded', end_reason='all_steps_done', started_at=?, finished_at=? WHERE id=?").run(r.clock.t - 1_000, r.clock.t, id);
    appendEvent(db, { missionId: id, type: "mission.succeeded", source: "engine", data: { endReason: "all_steps_done" } });

    const view = getMission(db, id) as unknown as MissionView;
    const out = finalOutputOf(db, view);
    assert.deepEqual(out, { stepId: "say", text: "", bytes: 0, complete: false, source: "db" });
    assert.deepEqual(attachmentPlan(out), { needsFile: false, notice: null });
    const rendered = renderFinal(view, out, null);
    assert.equal(rendered.needsFile, false);
    assert.match(rendered.text, /_출력 없음_/);
    assert.doesNotMatch(rendered.text, /_공백 출력|첨부 파일은 전체 0B/);

    // 실제 브리지 종료 전송에서도 0B uploadFile을 호출하지 않고 no_attachment로 건너뛴다
    await r.bridge.kick();
    assert.equal(r.fake.calls.filter((c) => c.method === "files.upload").length, 0);
    const posts = r.fake.posts();
    assert.equal(posts.length, 2, "루트 + 종료 보고만 게시");
    assert.match(String(posts[1]!.args.text), /_출력 없음_/);
    assert.doesNotMatch(String(posts[1]!.args.text), /_공백 출력|0B/);
  });
});
