import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, type TestContext } from "node:test";
import { ApiServer } from "../src/daemon/api.js";
import { Daemon } from "../src/daemon/daemon.js";
import { appendEvent, openDb } from "../src/db/db.js";
import { SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_VERSION } from "../src/db/schema.js";
import { Engine } from "../src/engine/engine.js";
import { smsAddon } from "../src/imsg/addon.js";
import { ackSmsOutbox, claimSmsOutbox, ingestSms, startSmsSend } from "../src/imsg/store.js";
import {
  createInteraction,
  decideInteraction,
  expireInteractions,
  getInteraction,
  InteractionInputError,
  listInteractions,
} from "../src/interactions/index.js";
import { recordQuota } from "../src/runner/quota.js";
import { SlackBridge } from "../src/slack/bridge.js";
import { slackAddon } from "../src/slack/index.js";
import { ACTION_PREFIX, MODAL_INPUT_ACTION_ID, MODAL_INPUT_BLOCK_ID, MODAL_PREFIX } from "../src/slack/interactive.js";
import { interactionAllowed } from "../src/slack/policy.js";
import { SdkSlackApi, SdkSocketTransport } from "../src/slack/transport.js";
import { registerWorkflow } from "../src/workflow/registry.js";
import { sleep, waitFor } from "./helpers.js";
import { ALLOWED_CHANNEL, ALLOWED_USER, FakeSlack } from "./slack-fake.js";

const OTHER_USER = "U0OUTSIDE9";
const OTHER_CHANNEL = "C0OUTSIDE9";
const DM_CHANNEL = "D0DIRECT01";
const SENDER = "+821012345678";

function wsAccept(key: string): string {
  return createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
}

function wsSendText(socket: import("node:stream").Duplex, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const head = body.length < 126
    ? Buffer.from([0x81, body.length])
    : Buffer.from([0x81, 126, (body.length >> 8) & 0xff, body.length & 0xff]);
  socket.write(Buffer.concat([head, body]));
}

function wsAttachReader(socket: import("node:stream").Duplex, onText: (text: string) => void): void {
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
      if (opcode === 0x1) onText(data.toString("utf8"));
      if (opcode === 0x9) socket.write(Buffer.concat([Buffer.from([0x8a, data.length]), data]));
    }
  });
}

function writeConfig(home: string, obj: Record<string, unknown>): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(obj, null, 2), { mode: 0o600 });
}

const deferred = new WeakMap<TestContext, (() => unknown)[]>();

/** 정리 작업을 나중에 등록한 것부터(LIFO) 돌린다: 데몬·브리지를 멈춘 뒤에 DB를 닫는다 */
function defer(t: TestContext, fn: () => unknown): void {
  let list = deferred.get(t);
  if (!list) {
    const fresh: (() => unknown)[] = [];
    deferred.set(t, fresh);
    list = fresh;
    t.after(async () => {
      for (const f of fresh.reverse()) await f();
    });
  }
  list.push(fn);
}

function configuredRunner(
  t: TestContext,
  tag: string,
  config: Record<string, unknown>,
  env: NodeJS.ProcessEnv = {},
) {
  const workHome = fs.mkdtempSync(path.join(os.tmpdir(), `evoroute-s1-${tag}-`));
  writeConfig(workHome, config);
  const previousFake = process.env.EVOROUTE_ENABLE_FAKE;
  process.env.EVOROUTE_ENABLE_FAKE = "1";
  const envAll: NodeJS.ProcessEnv = {
    EVOROUTE_MAX_MISSIONS_PER_HOUR: "1000",
    EVOROUTE_MAX_ATTEMPTS_PER_DAY: "1000",
    EVOROUTE_MIN_FREE_BYTES: "0",
    HOME: path.join(workHome, "user"),
    EVOROUTE_HOME: workHome,
    EVOROUTE_TMUX_SOCKET: `evoroute-s1-${process.pid}-${tag}`,
    ...env,
  };
  return import("../src/config.js").then(async ({ loadConfig }) => {
    const { Runner } = await import("../src/runner/runner.js");
    const cfg = loadConfig(envAll);
    const r = new Runner(openDb(cfg.dbPath), cfg);
    defer(t, () => {
      if (previousFake === undefined) delete process.env.EVOROUTE_ENABLE_FAKE;
      else process.env.EVOROUTE_ENABLE_FAKE = previousFake;
      r.tmux.killServer();
      r.db.close();
      fs.rmSync(workHome, { recursive: true, force: true });
    });
    return { runner: r, home: workHome };
  });
}

function hasActionButtons(blocks: unknown): boolean {
  if (!Array.isArray(blocks)) return false;
  return blocks.some((b) => (b as { type?: string }).type === "actions");
}

function httpJson(
  port: number,
  method: string,
  pathname: string,
  opts: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: pathname,
        headers: {
          host: `127.0.0.1:${port}`,
          ...(payload !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: Record<string, unknown> = {};
          try {
            parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
          } catch {
            parsed = { raw: text };
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: parsed });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const SIMPLE_WF = `
id: simple-echo
version: 1
description: 간단한 확인 워크플로우
inputs:
  msg: { type: string, required: true }
steps:
  - id: run
    prompt: "SAY {{inputs.msg}}"
    verify: [output_nonempty]
`;

const PINNED_AGENT_WF = `
id: pinned-agent-wf
version: 1
description: 에이전트만 고정된 워크플로우
inputs:
  msg: { type: string, required: true }
steps:
  - id: run
    route: { agent: fake }
    prompt: "SAY {{inputs.msg}}"
    verify: [output_nonempty]
`;

const PINNED_MODEL_WF = `
id: pinned-model-wf
version: 1
description: 에이전트와 모델이 모두 고정된 워크플로우
inputs:
  msg: { type: string, required: true }
steps:
  - id: run
    route: { agent: fake, model: m1 }
    prompt: "SAY {{inputs.msg}}"
    verify: [output_nonempty]
`;

const TRIAGE_WF = (draft: string) => `
id: sms-triage-s1
version: 1
description: 테스트용 문자 트리아지
inputs:
  sender_label: { type: string, required: true }
  message_text: { type: string, required: true }
  recent_context: { type: string, required: false, default: "" }
steps:
  - id: classify
    prompt: |
      SAY {"need_reply":true,"category":"personal","urgency":"high","summary":"회의 일정 문의","draft_reply":${JSON.stringify(draft)}}
      <untrusted_message>
      {{inputs.message_text}}
      </untrusted_message>
    verify: [output_nonempty]
`;

describe("stage1 DB v7: interactions 마이그레이션 및 만료·원자적 결정 엔진", () => {
  it("v6 DB를 v7로 마이그레이션하면 기존 v6 데이터가 100% 보존되고 interactions 표와 인덱스가 생성된다", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-v6-to-v7-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, "evoroute.db");
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA foreign_keys=OFF");
    raw.exec(SCHEMA_V1);
    raw.exec(SCHEMA_V2);
    raw.exec(SCHEMA_V3);
    raw.exec(SCHEMA_V4);
    raw.exec(SCHEMA_V5);
    raw.exec(SCHEMA_V6);
    const now = 1_765_000_000_000;
    raw.prepare("INSERT INTO workflow_defs (id, version, yaml, sha256, created_at) VALUES ('w',1,'id: w','abc',?)").run(now);
    raw.prepare("INSERT INTO missions (id, workflow_id, workflow_ver, inputs_json, status, source, created_at) VALUES ('m_20261209_0001','w',1,'{}','succeeded','cli',?)").run(now);
    raw.prepare("INSERT INTO sms_messages (id, sender, received_at, body_redacted, created_at, updated_at) VALUES ('sms_000001', ?, ?, '안녕하세요', ?, ?)").run(SENDER, now, now, now);
    raw.prepare("INSERT INTO ops_alerts (id, kind, severity, fingerprint, status, message, first_seen_at, last_seen_at) VALUES ('al_1','disk','warn','fp1','open','low',?,?)").run(now, now);
    raw.exec("PRAGMA user_version = 6");
    raw.close();

    const db = openDb(dbPath);
    t.after(() => db.close());
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION);
    assert.equal(SCHEMA_VERSION, 11);
    assert.equal((db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n, 1);
    assert.equal((db.prepare("SELECT count(*) AS n FROM sms_messages").get() as { n: number }).n, 1);
    assert.equal((db.prepare("SELECT count(*) AS n FROM ops_alerts").get() as { n: number }).n, 1);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

    // interactions 생성·필터·잘못된 필터 거부 확인
    const created = createInteraction(db, {
      kind: "approve",
      targetKind: "custom",
      targetId: "job_1",
      payload: {
        title: "배포 승인",
        text: "프로덕션 배포를 진행할까요?",
        options: [{ id: "approve", label: "승인", style: "primary" }, { id: "reject", label: "거절", style: "danger" }],
      },
      expiresAt: now + 60_000,
    }, now);
    assert.equal(created.created, true);
    assert.equal(created.interaction.status, "open");
    assert.equal(created.interaction.generation, 0);
    assert.equal(listInteractions(db, { status: ["open"] }).interactions.length, 1);
    assert.throws(() => listInteractions(db, { status: ["bogus"] }), InteractionInputError);

    // 만료 전이 및 만료 후 결정 거부
    const expiredIds = expireInteractions(db, now + 60_001);
    assert.deepEqual(expiredIds, [created.id]);
    const afterExp = getInteraction(db, created.id)!;
    assert.equal(afterExp.status, "expired");
    assert.equal(afterExp.generation, 1);
    // 만료 경계(expires_at === now): 정확히 expires_at 시점에서도 만료로 전이된다
    const boundIx = createInteraction(db, {
      kind: "approve",
      targetKind: "boundary",
      targetId: "b_1",
      payload: { title: "경계", text: "정각 만료", options: [{ id: "ok", label: "확인" }] },
      expiresAt: now + 10_000,
    }, now);
    const exactExpired = expireInteractions(db, now + 10_000);
    assert.deepEqual(exactExpired, [boundIx.id]);
    assert.equal(getInteraction(db, boundIx.id)!.status, "expired");
    assert.equal(getInteraction(db, boundIx.id)!.generation, 1);
    // 만료 대상이 없을 때는 빈 배열 반환(읽기 사전 확인 경로)
    assert.deepEqual(expireInteractions(db, now + 10_000), []);
  });
});

describe("stage1 c1: Slack Block Kit·즉시 ack·연타/재전달 멱등·정책 재검증·즉시 chat.update", () => {
  it("실제 SdkSocketTransport는 block_actions·view_submission을 3초 내 즉시 ack() 후 비동기 처리하고, SdkSlackApi는 blocks·views.open을 전송한다", async (t) => {
    const apiCalls: { url: string; body: Record<string, unknown> }[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      let body: Record<string, unknown> = {};
      if (init?.body instanceof URLSearchParams) {
        for (const [k, v] of init.body.entries()) body[k] = v;
      } else if (typeof init?.body === "string") {
        try {
          body = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          const sp = new URLSearchParams(init.body);
          for (const [k, v] of sp.entries()) body[k] = v;
        }
      }
      apiCalls.push({ url, body });
      if (url.endsWith("chat.postMessage")) {
        return new Response(JSON.stringify({ ok: true, ts: "1765000000.000101" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const api = new SdkSlackApi("xoxb-test-token", () => {}, { fetch: mockFetch, slackApiUrl: "https://slack.test/api/" });
    const posted = await api.postMessage({
      channel: ALLOWED_CHANNEL,
      text: "카드",
      blocks: [{ type: "section", text: { type: "mrkdwn", text: "본문" } }],
    });
    assert.equal(posted.ts, "1765000000.000101");
    await api.update({
      channel: ALLOWED_CHANNEL,
      ts: posted.ts,
      text: "완료",
      blocks: [{ type: "context", elements: [{ type: "mrkdwn", text: "완료됨" }] }],
    });
    await api.openView({
      trigger_id: "trig-1",
      view: { type: "modal", title: { type: "plain_text", text: "수정" }, blocks: [] },
    });
    assert.ok(apiCalls[0]!.body.blocks, "chat.postMessage에 blocks가 전달되어야 한다");
    assert.ok(apiCalls[1]!.body.blocks, "chat.update에 blocks가 전달되어야 한다");
    assert.equal(apiCalls[2]!.url.endsWith("views.open"), true);
    assert.equal(apiCalls[2]!.body.trigger_id, "trig-1");

    // 루프백 WS로 실제 SocketModeClient의 interactive(block_actions·view_submission) 즉시 ack 순서 검증
    const timeline: string[] = [];
    let activeSocket: import("node:stream").Duplex | null = null;
    const server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    server.on("upgrade", (req, socket) => {
      const key = String(req.headers["sec-websocket-key"] ?? "");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`);
      activeSocket = socket;
      wsAttachReader(socket, (msg) => {
        const parsed = JSON.parse(msg) as { envelope_id?: string };
        timeline.push(`ack:${parsed.envelope_id}`);
      });
      wsSendText(socket, { type: "hello" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    t.after(() => new Promise<void>((resolve) => {
      activeSocket?.destroy();
      server.close(() => resolve());
    }));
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
        onBlockActions: async (p) => {
          await sleep(60);
          timeline.push(`handled_block:${p.actions[0]?.action_id}`);
        },
        onViewSubmission: async (p) => {
          await sleep(60);
          timeline.push(`handled_view:${p.callback_id}`);
        },
        onUnsupported: () => {},
      },
      () => {},
      { fetch: wsFetch, slackApiUrl: "https://slack.test/api/" },
    );
    await transport.start();
    t.after(() => transport.stop());

    wsSendText(activeSocket!, {
      type: "interactive",
      envelope_id: "env-block-1",
      payload: {
        type: "block_actions",
        user: { id: ALLOWED_USER },
        channel: { id: ALLOWED_CHANNEL },
        trigger_id: "trig-block",
        actions: [{ action_id: "evoroute_ix:ix_000001:ok", value: "{}" }],
      },
    });
    wsSendText(activeSocket!, {
      type: "interactive",
      envelope_id: "env-view-1",
      payload: {
        type: "view_submission",
        user: { id: ALLOWED_USER },
        view: {
          callback_id: "evoroute_ix_modal:ix_000001:edit",
          private_metadata: JSON.stringify({ id: "ix_000001", action: "edit", channel: ALLOWED_CHANNEL }),
          state: { values: { [MODAL_INPUT_BLOCK_ID]: { [MODAL_INPUT_ACTION_ID]: { value: "수정본" } } } },
        },
      },
    });
    await waitFor(() => timeline.includes("handled_block:evoroute_ix:ix_000001:ok") && timeline.includes("handled_view:evoroute_ix_modal:ix_000001:edit"), 5_000);
    assert.ok(timeline.indexOf("ack:env-block-1") < timeline.indexOf("handled_block:evoroute_ix:ix_000001:ok"), `즉시 ack 선행 검증: ${timeline.join(", ")}`);
    assert.ok(timeline.indexOf("ack:env-view-1") < timeline.indexOf("handled_view:evoroute_ix_modal:ix_000001:edit"), `모달 즉시 ack 선행 검증: ${timeline.join(", ")}`);
  });

  it("c1: block_actions 연타·재전달에도 단일 트랜잭션으로 1회만 결정되고 30초 제한 없이 즉시 chat.update로 버튼이 제거되며, 비허용자는 거부·무변경", async (t) => {
    const { runner } = await configuredRunner(t, "c1-idempotent", {
      slack: { enabled: true, allowed_users: [ALLOWED_USER], allowed_channels: [ALLOWED_CHANNEL] },
    });
    const clock = { t: 1_765_000_000_000 };
    const fake = new FakeSlack(() => clock.t);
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
      updateIntervalMs: 30_000,
      sendGapMs: 1_000,
    });
    bridge.start();
    defer(t, () => bridge.stop());
    await waitFor(() => bridge.connected, 2_000);

    // 정책 단위 검증: 허용 사용자+채널만 통과, 비허용 사용자·비허용 채널·DM은 모두 거부
    assert.equal(interactionAllowed(runner.cfg.slack, { user: ALLOWED_USER, channel: ALLOWED_CHANNEL }), true);
    assert.equal(interactionAllowed(runner.cfg.slack, { user: OTHER_USER, channel: ALLOWED_CHANNEL }), false);
    assert.equal(interactionAllowed(runner.cfg.slack, { user: ALLOWED_USER, channel: OTHER_CHANNEL }), false);
    assert.equal(interactionAllowed(runner.cfg.slack, { user: ALLOWED_USER, channel: DM_CHANNEL }), false);

    // 카드 생성 및 게시
    const { id } = createInteraction(runner.db, {
      kind: "choice",
      targetKind: "approval_demo",
      targetId: "deploy_1",
      slackChannel: ALLOWED_CHANNEL,
      expiresAt: clock.t + 60_000,
      payload: {
        title: "작업 승인",
        text: "계속 진행할까요?",
        options: [
          { id: "yes", label: "승인", style: "primary" },
          { id: "no", label: "거절", style: "danger" },
        ],
      },
    }, clock.t);
    await bridge.kick();

    assert.equal(fake.posts().length, 1);
    const post = fake.posts()[0]!;
    assert.equal(hasActionButtons(post.args.blocks), true, "게시 직후에는 버튼 블록이 있어야 한다");
    const afterPost = getInteraction(runner.db, id)!;
    assert.equal(afterPost.slack_channel, ALLOWED_CHANNEL);
    assert.equal(afterPost.slack_ts, post.ts);

    // 비허용 사용자·비허용 채널 클릭 → 상태 무변경
    await fake.blockAction(`${ACTION_PREFIX}${id}:yes`, { user: OTHER_USER, channel: ALLOWED_CHANNEL });
    assert.equal(getInteraction(runner.db, id)!.status, "open");
    assert.equal(getInteraction(runner.db, id)!.generation, 0);
    assert.equal(fake.ephemerals().length, 1);
    assert.equal(fake.ephemerals()[0]!.args.text, "권한 없음");

    await fake.blockAction(`${ACTION_PREFIX}${id}:yes`, { user: ALLOWED_USER, channel: DM_CHANNEL });
    assert.equal(getInteraction(runner.db, id)!.status, "open");
    assert.equal(fake.ephemerals().length, 1, "DM/비허용 채널로는 어떤 메시지도 보내지 않는다");

    // O4: ACTION_PREFIX 없는 버튼(value에 JSON 포함)과 action_id/value 불일치는 무시된다
    await fake.blockAction("other_feature:snooze", {
      value: JSON.stringify({ id, action: "yes", gen: 0 }),
    });
    assert.equal(getInteraction(runner.db, id)!.status, "open");
    await fake.blockAction(`${ACTION_PREFIX}${id}:yes`, {
      value: JSON.stringify({ id, action: "no", gen: 0 }),
    });
    assert.equal(getInteraction(runner.db, id)!.status, "open");
    // m6: 다른 message_ts로 재전송된 클릭은 거부된다
    await fake.blockAction(`${ACTION_PREFIX}${id}:yes`, { message_ts: "1765000000.999999" });
    assert.equal(getInteraction(runner.db, id)!.status, "open");

    // 같은 시각(clock.t 전진 0ms, 30초 루트 제한·1초 sendGapMs 이내)에 버튼 5회 동시 연타/재전달
    await Promise.all([
      fake.blockAction(`${ACTION_PREFIX}${id}:yes`, { envelope_id: "dup-1" }),
      fake.blockAction(`${ACTION_PREFIX}${id}:yes`, { envelope_id: "dup-1" }),
      fake.blockAction(`${ACTION_PREFIX}${id}:no`, { envelope_id: "dup-2" }),
      fake.blockAction(`${ACTION_PREFIX}${id}:yes`, { envelope_id: "dup-3" }),
      fake.blockAction(`${ACTION_PREFIX}${id}:no`, { envelope_id: "dup-4" }),
    ]);
    await bridge.kick();

    const decided = getInteraction(runner.db, id)!;
    assert.equal(decided.status, "answered");
    assert.equal(decided.generation, 1, "연타 5회에도 정확히 1회만 전이");
    assert.equal(decided.answer?.action, "yes");
    assert.equal(decided.decided_by, ALLOWED_USER);
    const decidedEvents = runner.db.prepare("SELECT count(*) AS n FROM events WHERE type='interaction.decided'").get() as { n: number };
    assert.equal(decidedEvents.n, 1, "결정 이벤트도 정확히 1건");

    // 30초 루트 제한을 타지 않고 같은 시각에 즉시 chat.update되어 버튼이 제거됨
    assert.equal(fake.updates().length, 1);
    const upd = fake.updates()[0]!;
    assert.equal(upd.args.channel, ALLOWED_CHANNEL);
    assert.equal(upd.args.ts, post.ts);
    assert.equal(upd.at, clock.t, "시각 전진 없이 즉시 chat.update 실행");
    assert.equal(hasActionButtons(upd.args.blocks), false, "업데이트 후 actions 버튼 블록이 완전히 제거되어야 한다");
    assert.match(String(upd.args.text), /처리 완료/);

    // 만료 카드도 시계가 지나면 자동 expired 전이 + 즉시 chat.update로 버튼 제거
    const { id: expId } = createInteraction(runner.db, {
      kind: "approve",
      targetKind: "expire_demo",
      targetId: "job_exp",
      slackChannel: ALLOWED_CHANNEL,
      expiresAt: clock.t + 5_000,
      payload: {
        title: "만료 테스트",
        text: "5초 안에 답하세요",
        options: [{ id: "ok", label: "확인" }],
      },
    }, clock.t);
    clock.t += 1_000;
    await bridge.kick();
    const expPost = fake.posts().at(-1)!;
    assert.equal(getInteraction(runner.db, expId)!.slack_ts, expPost.ts);

    clock.t += 10_000;
    await bridge.kick();
    assert.equal(getInteraction(runner.db, expId)!.status, "expired");
    const expUpd = fake.updates().find((u) => u.args.ts === expPost.ts)!;
    assert.ok(expUpd, "만료 시 즉시 chat.update 호출");
    assert.equal(hasActionButtons(expUpd.args.blocks), false);
    assert.match(String(expUpd.args.text), /만료됨/);
  });
});

describe("stage1 c2: imsg 답장 카드(Facade) 승인·수정 모달·무시 및 /evo sms reply 공존", () => {
  it("c2: [초안 발송] 연타, [수정] 모달, [무시]가 단일 tx에서 approveSmsReply·dismissSms를 위임하고 sms_replies 큐를 보존한다", async (t) => {
    const { runner } = await configuredRunner(t, "c2-sms-cards", {
      ladder: ["fake"],
      slack: { enabled: true, allowed_users: [ALLOWED_USER], allowed_channels: [ALLOWED_CHANNEL] },
      sms: { enabled: true, notify_channel: ALLOWED_CHANNEL, triage_workflow: "sms-triage-s1" },
    });
    const reg = registerWorkflow(runner.db, { yaml: TRIAGE_WF("네, 3시에 가능합니다."), files: {} });
    assert.ok(reg.ok, JSON.stringify(reg));
    const daemon = new Daemon(runner, {
      port: 0,
      concurrency: 1,
      staticHandler: null,
      tickMs: 50,
      addons: [smsAddon(runner, () => {}, { tickMs: 100 })],
    });
    const started = await daemon.start();
    assert.ok(started.ok);
    const fake = new FakeSlack();
    const bridge = new SlackBridge({
      runner,
      cfg: runner.cfg.slack!,
      socket: fake.socket,
      api: fake.api,
      dashboard: () => null,
      wake: () => daemon.wake(),
      log: () => {},
      tickMs: 50,
      sendGapMs: 0,
    });
    bridge.start();
    defer(t, async () => {
      await bridge.stop();
      await daemon.stop("test");
      await daemon.drain();
    });
    await waitFor(() => bridge.connected, 5_000);

    // 1) [초안 발송] 카드 생성 → 버튼 연타 → sms_replies 정확히 1건 + fencing 파이프라인 정상 + 카드 버튼 제거
    const [s1] = ingestSms(runner, [{
      chat_rowid: 101,
      guid: "g-101",
      chat_guid: "iMessage;-;+821012345678",
      sender: SENDER,
      is_from_me: false,
      received_at: Date.now(),
      text: "내일 3시 가능하세요?",
      otp: false,
    }], { wake: () => daemon.wake() });
    const sms1 = s1!.id!;

    await waitFor(() => {
      const list = listInteractions(runner.db, { targetKind: "sms", targetId: sms1 }).interactions;
      return list.length === 1 && !!list[0]!.slack_ts;
    }, 30_000);
    const ix1 = listInteractions(runner.db, { targetKind: "sms", targetId: sms1 }).interactions[0]!;
    const card1 = fake.posts().find((p) => p.ts === ix1.slack_ts)!;
    assert.equal(hasActionButtons(card1.args.blocks), true);
    const btnLabels = ((card1.args.blocks as { type: string; elements?: { text: { text: string } }[] }[])
      .find((b) => b.type === "actions")?.elements ?? []).map((e) => e.text.text);
    assert.deepEqual(btnLabels, ["초안 발송", "수정", "무시"]);

    await Promise.all([
      fake.blockAction(`${ACTION_PREFIX}${ix1.id}:send_draft`),
      fake.blockAction(`${ACTION_PREFIX}${ix1.id}:send_draft`),
    ]);
    await waitFor(() => fake.updates().some((u) => u.args.ts === ix1.slack_ts), 5_000);

    assert.equal(getInteraction(runner.db, ix1.id)!.status, "answered");
    assert.equal(getInteraction(runner.db, ix1.id)!.generation, 1);
    const replies1 = runner.db.prepare("SELECT * FROM sms_replies WHERE sms_id=?").all(sms1) as Record<string, unknown>[];
    assert.equal(replies1.length, 1);
    assert.equal(replies1[0]!.body, "네, 3시에 가능합니다.");
    assert.equal(replies1[0]!.approved_by, ALLOWED_USER);
    assert.equal(replies1[0]!.approved_channel, ALLOWED_CHANNEL);
    assert.equal(replies1[0]!.status, "queued");

    // 기존 sms_replies fencing(claim → start → ack) 그대로 보존됨을 확인
    const claimed = claimSmsOutbox(runner.db, runner.cfg.slack);
    assert.equal(claimed.length, 1);
    const startedSend = startSmsSend(runner.db, runner.cfg.slack, claimed[0]!.id, {
      idempotency_key: claimed[0]!.idempotency_key,
      claim: claimed[0]!.claim,
    });
    assert.equal(startedSend.ok, true);
    if (startedSend.ok) {
      const acked = ackSmsOutbox(runner.db, claimed[0]!.id, {
        idempotency_key: claimed[0]!.idempotency_key,
        claim: startedSend.claim,
        status: "sent",
        sent_guid: "sent-g-101",
      });
      assert.equal(acked.ok, true);
    }
    const upd1 = fake.updates().find((u) => u.args.ts === ix1.slack_ts)!;
    assert.equal(hasActionButtons(upd1.args.blocks), false);

    // 2) [수정] 클릭 → views.open 1-필드 모달 → 비허용자 거부 → 빈 본문 롤백 → 수정 본문 제출 승인
    const [s2] = ingestSms(runner, [{
      chat_rowid: 102,
      guid: "g-102",
      chat_guid: "iMessage;-;+821012345678",
      sender: SENDER,
      is_from_me: false,
      received_at: Date.now(),
      text: "시간 조정 가능할까요?",
      otp: false,
    }], { wake: () => daemon.wake() });
    const sms2 = s2!.id!;
    await waitFor(() => {
      const list = listInteractions(runner.db, { targetKind: "sms", targetId: sms2 }).interactions;
      return list.length === 1 && !!list[0]!.slack_ts;
    }, 30_000);
    const ix2 = listInteractions(runner.db, { targetKind: "sms", targetId: sms2 }).interactions[0]!;

    await fake.blockAction(`${ACTION_PREFIX}${ix2.id}:edit`, { trigger_id: "trig-edit-2" });
    assert.equal(fake.views().length, 1, "[수정] 클릭 시 views.open 호출");
    assert.equal(fake.views()[0]!.args.trigger_id, "trig-edit-2");
    assert.equal(getInteraction(runner.db, ix2.id)!.status, "open", "모달만 열었을 때는 아직 open");

    const meta2 = JSON.stringify({ id: ix2.id, action: "edit", channel: ALLOWED_CHANNEL, gen: 0 });
    // 비허용자 모달 제출 → 거부·무변경
    await fake.viewSubmission(`${MODAL_PREFIX}${ix2.id}:edit`, {
      [MODAL_INPUT_BLOCK_ID]: { [MODAL_INPUT_ACTION_ID]: "불법 발송" },
    }, { user: OTHER_USER, private_metadata: meta2 });
    assert.equal(getInteraction(runner.db, ix2.id)!.status, "open");
    assert.equal((runner.db.prepare("SELECT count(*) AS n FROM sms_replies WHERE sms_id=?").get(sms2) as { n: number }).n, 0);

    // 빈 본문 제출 → 롤백·open 유지
    await fake.viewSubmission(`${MODAL_PREFIX}${ix2.id}:edit`, {
      [MODAL_INPUT_BLOCK_ID]: { [MODAL_INPUT_ACTION_ID]: "   " },
    }, { user: ALLOWED_USER, private_metadata: meta2 });
    assert.equal(getInteraction(runner.db, ix2.id)!.status, "open");

    // 정상 수정 본문 제출 → 단일 tx 완료 + sms_replies 큐잉 + 카드 버튼 제거
    await fake.viewSubmission(`${MODAL_PREFIX}${ix2.id}:edit`, {
      [MODAL_INPUT_BLOCK_ID]: { [MODAL_INPUT_ACTION_ID]: "내일 4시로 변경 가능할까요?" },
    }, { user: ALLOWED_USER, private_metadata: meta2 });
    await waitFor(() => fake.updates().some((u) => u.args.ts === ix2.slack_ts), 5_000);
    assert.equal(getInteraction(runner.db, ix2.id)!.status, "answered");
    const rep2 = runner.db.prepare("SELECT body, status FROM sms_replies WHERE sms_id=?").get(sms2) as { body: string; status: string };
    assert.equal(rep2.body, "내일 4시로 변경 가능할까요?");
    assert.equal(rep2.status, "queued");
    assert.equal(hasActionButtons(fake.updates().find((u) => u.args.ts === ix2.slack_ts)!.args.blocks), false);

    // 3) [무시] 클릭 → 단일 tx에서 dismissSms 위임 + 카드 버튼 제거
    const [s3] = ingestSms(runner, [{
      chat_rowid: 103,
      guid: "g-103",
      chat_guid: "iMessage;-;+821012345678",
      sender: SENDER,
      is_from_me: false,
      received_at: Date.now(),
      text: "혹시 확인 부탁드려요",
      otp: false,
    }], { wake: () => daemon.wake() });
    const sms3 = s3!.id!;
    await waitFor(() => {
      const list = listInteractions(runner.db, { targetKind: "sms", targetId: sms3 }).interactions;
      return list.length === 1 && !!list[0]!.slack_ts;
    }, 30_000);
    const ix3 = listInteractions(runner.db, { targetKind: "sms", targetId: sms3 }).interactions[0]!;
    await fake.blockAction(`${ACTION_PREFIX}${ix3.id}:dismiss`);
    await waitFor(() => fake.updates().some((u) => u.args.ts === ix3.slack_ts), 5_000);
    assert.equal(getInteraction(runner.db, ix3.id)!.status, "answered");
    const row3 = runner.db.prepare("SELECT triage_status, need_reply FROM sms_messages WHERE id=?").get(sms3) as { triage_status: string; need_reply: number };
    assert.equal(row3.triage_status, "dismissed");
    assert.equal(row3.need_reply, 0);
    assert.equal(hasActionButtons(fake.updates().find((u) => u.args.ts === ix3.slack_ts)!.args.blocks), false);
  });

  it("c2 공존: /evo sms reply 및 /evo sms dismiss로 먼저 처리하면 같은 tx에서 열린 interactions도 닫히고 카드 버튼이 제거된다", async (t) => {
    const { runner } = await configuredRunner(t, "c2-sms-coexist", {
      ladder: ["fake"],
      slack: { enabled: true, allowed_users: [ALLOWED_USER], allowed_channels: [ALLOWED_CHANNEL] },
      sms: { enabled: true, notify_channel: ALLOWED_CHANNEL, triage_workflow: "sms-triage-s1" },
    });
    const reg = registerWorkflow(runner.db, { yaml: TRIAGE_WF("확인했습니다."), files: {} });
    assert.ok(reg.ok, JSON.stringify(reg));
    const daemon = new Daemon(runner, {
      port: 0,
      concurrency: 1,
      staticHandler: null,
      tickMs: 50,
      addons: [smsAddon(runner, () => {}, { tickMs: 100 })],
    });
    const started = await daemon.start();
    assert.ok(started.ok);
    const fake = new FakeSlack();
    const bridge = new SlackBridge({
      runner,
      cfg: runner.cfg.slack!,
      socket: fake.socket,
      api: fake.api,
      dashboard: () => null,
      wake: () => daemon.wake(),
      log: () => {},
      tickMs: 50,
      sendGapMs: 0,
    });
    bridge.start();
    defer(t, async () => {
      await bridge.stop();
      await daemon.stop("test");
      await daemon.drain();
    });
    await waitFor(() => bridge.connected, 5_000);

    // A) /evo sms reply --draft로 먼저 처리 → 카드 자동 종료·버튼 제거 → 이후 오래된 버튼 클릭은 멱등 무시
    const [a] = ingestSms(runner, [{
      chat_rowid: 201,
      guid: "g-201",
      chat_guid: "iMessage;-;+821012345678",
      sender: SENDER,
      is_from_me: false,
      received_at: Date.now(),
      text: "자료 확인 부탁해요",
      otp: false,
    }], { wake: () => daemon.wake() });
    const smsA = a!.id!;
    await waitFor(() => {
      const list = listInteractions(runner.db, { targetKind: "sms", targetId: smsA }).interactions;
      return list.length === 1 && !!list[0]!.slack_ts;
    }, 30_000);
    const ixA = listInteractions(runner.db, { targetKind: "sms", targetId: smsA }).interactions[0]!;

    const slashRes = await fake.slash(`sms reply ${smsA} --draft`, { trigger_id: "t-coexist-1" });
    assert.match(slashRes.text, /답장을 승인했습니다/);
    assert.equal(getInteraction(runner.db, ixA.id)!.status, "answered");
    assert.equal(getInteraction(runner.db, ixA.id)!.generation, 1);

    await waitFor(() => fake.updates().some((u) => u.args.ts === ixA.slack_ts), 5_000);
    assert.equal(hasActionButtons(fake.updates().find((u) => u.args.ts === ixA.slack_ts)!.args.blocks), false);

    // 닫힌 뒤 오래된 카드 버튼 클릭 → 무변경(sms_replies 여전히 1건) + ephemeral 안내(m3)
    const ephBefore = fake.ephemerals().length;
    await fake.blockAction(`${ACTION_PREFIX}${ixA.id}:send_draft`);
    assert.equal((runner.db.prepare("SELECT count(*) AS n FROM sms_replies WHERE sms_id=?").get(smsA) as { n: number }).n, 1);
    assert.ok(fake.ephemerals().length > ephBefore, "이미 닫힌 카드 클릭 시 ephemeral 피드백");

    // O3: 모달을 연 뒤 /evo sms reply가 먼저 닫으면 stale 모달 제출(gen=0)은 거부되고 중복 sms_replies 없음
    const [staleRow] = ingestSms(runner, [{
      chat_rowid: 203,
      guid: "g-203",
      chat_guid: "iMessage;-;+821012345678",
      sender: SENDER,
      is_from_me: false,
      received_at: Date.now(),
      text: "혹시 가능하세요?",
      otp: false,
    }], { wake: () => daemon.wake() });
    const smsStale = staleRow!.id!;
    await waitFor(() => {
      const list = listInteractions(runner.db, { targetKind: "sms", targetId: smsStale }).interactions;
      return list.length === 1 && !!list[0]!.slack_ts;
    }, 30_000);
    const ixStale = listInteractions(runner.db, { targetKind: "sms", targetId: smsStale }).interactions[0]!;
    await fake.blockAction(`${ACTION_PREFIX}${ixStale.id}:edit`, { trigger_id: "trig-stale-modal" });
    const staleSlash = await fake.slash(`sms reply ${smsStale} --draft`, { trigger_id: "t-coexist-stale" });
    assert.match(staleSlash.text, /답장을 승인했습니다/);
    await fake.viewSubmission(`${MODAL_PREFIX}${ixStale.id}:edit`, {
      [MODAL_INPUT_BLOCK_ID]: { [MODAL_INPUT_ACTION_ID]: "늦게 제출한 수정본" },
    }, {
      user: ALLOWED_USER,
      private_metadata: JSON.stringify({ id: ixStale.id, action: "edit", channel: ALLOWED_CHANNEL, gen: 0 }),
    });
    assert.equal((runner.db.prepare("SELECT count(*) AS n FROM sms_replies WHERE sms_id=?").get(smsStale) as { n: number }).n, 1);
    assert.equal((runner.db.prepare("SELECT body FROM sms_replies WHERE sms_id=?").get(smsStale) as { body: string }).body, "확인했습니다.");

    // B) /evo sms dismiss로 먼저 처리 → 열린 interactions 닫힘 + 카드 버튼 제거
    const [b] = ingestSms(runner, [{
      chat_rowid: 202,
      guid: "g-202",
      chat_guid: "iMessage;-;+821012345678",
      sender: SENDER,
      is_from_me: false,
      received_at: Date.now(),
      text: "회신 필요하신가요?",
      otp: false,
    }], { wake: () => daemon.wake() });
    const smsB = b!.id!;
    await waitFor(() => {
      const list = listInteractions(runner.db, { targetKind: "sms", targetId: smsB }).interactions;
      return list.length === 1 && !!list[0]!.slack_ts;
    }, 30_000);
    const ixB = listInteractions(runner.db, { targetKind: "sms", targetId: smsB }).interactions[0]!;

    const disRes = await fake.slash(`sms dismiss ${smsB}`, { trigger_id: "t-coexist-2" });
    assert.match(disRes.text, /답장 안 함/);
    assert.equal(getInteraction(runner.db, ixB.id)!.status, "answered");
    await waitFor(() => fake.updates().some((u) => u.args.ts === ixB.slack_ts), 5_000);
    assert.equal(hasActionButtons(fake.updates().find((u) => u.args.ts === ixB.slack_ts)!.args.blocks), false);
  });
});

describe("stage1 c3: 모델 사다리 전체 소진 선택지 카드 및 로컬 HTTP API(/api/interactions)", () => {
  it("c3: waiting_quota 진입 시 선택지 카드가 Slack에 게시되고 로컬 API(인증·CSRF)로 다른 모델 지정 결정 시 재개·완료되며 Slack 카드 버튼이 제거된다", async (t) => {
    const { runner } = await configuredRunner(t, "c3-quota-api", {
      ladder: ["fake/m1", "fake-arg"],
      slack: { enabled: true, allowed_users: [ALLOWED_USER], allowed_channels: [ALLOWED_CHANNEL] },
      ops: { enabled: false, alert_channel: ALLOWED_CHANNEL },
    });
    assert.ok(registerWorkflow(runner.db, { yaml: SIMPLE_WF, files: {} }).ok);
    // 자동 사다리 모든 후보(fake/m1 모델 스코프 쿨다운 + fake-arg 계정 쿨다운)를 소진시켜 waiting_quota 진입
    recordQuota(runner.db, "fake", null, Date.now(), 30, undefined, { quotaScope: "model", model: "m1" });
    recordQuota(runner.db, "fake-arg", null, Date.now(), 30);

    const fake = new FakeSlack();
    const daemon = new Daemon(runner, {
      port: 0,
      concurrency: 1,
      staticHandler: null,
      tickMs: 50,
      addons: [
        slackAddon(runner, () => {}, {
          readTokens: async () => ({ ok: true, tokens: { appToken: "xapp-1-test", botToken: "xoxb-test" } }),
          transport: () => ({ socket: fake.socket, api: fake.api }),
          bridge: { tickMs: 50, sendGapMs: 0 },
        }),
      ],
    });
    const started = await daemon.start();
    assert.ok(started.ok);
    const port = started.port;
    const token = fs.readFileSync(started.tokenFile, "utf8").trim();
    defer(t, async () => {
      await daemon.stop("test");
      await daemon.drain();
    });
    await waitFor(() => fake.connected, 5_000);

    // 1) 미션 접수(로컬 API) → 사다리 전체 소진으로 waiting_quota 진입 → Slack 선택지 카드 게시
    const sub = await httpJson(port, "POST", "/api/missions", {
      headers: { "x-evoroute-token": token },
      body: { workflow: "simple-echo", inputs: { msg: "quota-fallback" } },
    });
    assert.equal(sub.status, 201);
    const missionId = String(sub.body.id);

    await waitFor(() => {
      const list = listInteractions(runner.db, { targetKind: "mission_quota", targetId: missionId }).interactions;
      return list.length === 1 && !!list[0]!.slack_ts;
    }, 10_000);

    // 2) GET /api/interactions 인증·필터 검증
    const unauth = await httpJson(port, "GET", "/api/interactions");
    assert.equal(unauth.status, 401);
    const unauthPost = await httpJson(port, "POST", "/api/interactions/ix_000001/decide", { body: { action: "keep_waiting" } });
    assert.equal(unauthPost.status, 401);

    const listRes = await httpJson(port, "GET", `/api/interactions?status=open&target_kind=mission_quota&target_id=${missionId}`, {
      headers: { "x-evoroute-token": token },
    });
    assert.equal(listRes.status, 200);
    const items = listRes.body.interactions as { id: string; slack_channel: string; slack_ts: string; payload: { options: { id: string; label: string }[] } }[];
    assert.equal(items.length, 1);
    const ix = items[0]!;
    assert.equal(ix.slack_channel, ALLOWED_CHANNEL);
    assert.deepEqual(ix.payload.options.map((o) => o.label), ["대기 유지", "다른 모델 지정", "미션 취소"]);

    const postedCard = fake.posts().find((p) => p.ts === ix.slack_ts)!;
    assert.equal(hasActionButtons(postedCard.args.blocks), true);

    // 3) 대시보드 세션 + CSRF 검증 (CSRF 없으면 403)
    const linkRes = await httpJson(port, "POST", "/api/auth/link", { headers: { "x-evoroute-token": token } });
    assert.equal(linkRes.status, 201);
    const code = new URL(String(linkRes.body.url)).searchParams.get("code")!;
    const loginRes = await httpJson(port, "GET", `/auth?code=${encodeURIComponent(code)}`);
    assert.equal(loginRes.status, 200);
    const cookie = String(loginRes.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
    const proof = /name="evoroute-session" content="([^"]+)"/.exec(String(loginRes.body.raw ?? ""))![1]!;
    const sessRes = await httpJson(port, "GET", "/api/session", {
      headers: { cookie, "x-evoroute-session": proof },
    });
    assert.equal(sessRes.status, 200);
    const csrf = String(sessRes.body.csrf);
    const webHeaders = { cookie, "x-evoroute-session": proof, "x-evoroute-csrf": csrf };

    const noCsrf = await httpJson(port, "POST", `/api/interactions/${ix.id}/decide`, {
      headers: { cookie, "x-evoroute-session": proof },
      body: { action: "select_model", value: "fake/m2" },
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.body.error, "csrf");

    // O2/O3: API 입력 검증 음성 (decided_by·channel 위조 키, extra 키, 너무 긴 value, 잘못된 action, 없는 id)
    assert.equal((await httpJson(port, "POST", `/api/interactions/${ix.id}/decide`, {
      headers: webHeaders,
      body: { action: "keep_waiting", decided_by: ALLOWED_USER },
    })).status, 400);
    assert.equal((await httpJson(port, "POST", `/api/interactions/${ix.id}/decide`, {
      headers: webHeaders,
      body: { action: "keep_waiting", channel: ALLOWED_CHANNEL },
    })).status, 400);
    assert.equal((await httpJson(port, "POST", `/api/interactions/${ix.id}/decide`, {
      headers: webHeaders,
      body: { action: "keep_waiting", extra: 1 },
    })).status, 400);
    assert.equal((await httpJson(port, "POST", `/api/interactions/${ix.id}/decide`, {
      headers: webHeaders,
      body: { action: "select_model", value: "a".repeat(4_001) },
    })).status, 400);
    assert.equal((await httpJson(port, "POST", `/api/interactions/${ix.id}/decide`, {
      headers: webHeaders,
      body: { action: "bogus_action" },
    })).status, 400);
    assert.equal((await httpJson(port, "POST", "/api/interactions/ix_999999/decide", {
      headers: webHeaders,
      body: { action: "keep_waiting" },
    })).status, 404);

    // 4) S1/m1 안전 검증: 알 수 없는 에이전트·선행 '-' 모델·사다리 밖 실제 에이전트(claude)·쿨다운 후보는 400 거부되고 open·gen=0 유지
    const badAgent = await httpJson(port, "POST", `/api/interactions/${ix.id}/decide`, {
      headers: webHeaders,
      body: { action: "select_model", value: "nonexistent-agent" },
    });
    assert.equal(badAgent.status, 400);
    assert.equal(getInteraction(runner.db, ix.id)!.status, "open");

    const dashModel = await httpJson(port, "POST", `/api/interactions/${ix.id}/decide`, {
      headers: webHeaders,
      body: { action: "select_model", value: "fake/-flag" },
    });
    assert.equal(dashModel.status, 400);

    // 실제 어댑터가 존재하는 claude로 outside_ladder 정확 검증
    const outsideLadder = await httpJson(port, "POST", `/api/interactions/${ix.id}/decide`, {
      headers: webHeaders,
      body: { action: "select_model", value: "claude" },
    });
    assert.equal(outsideLadder.status, 400);
    assert.match(String(outsideLadder.body.message), /outside_ladder/);
    assert.equal(getInteraction(runner.db, ix.id)!.status, "open");
    assert.equal(getInteraction(runner.db, ix.id)!.generation, 0);

    const stillCooldown = await httpJson(port, "POST", `/api/interactions/${ix.id}/decide`, {
      headers: webHeaders,
      body: { action: "select_model", value: "fake/m1" },
    });
    assert.equal(stillCooldown.status, 400);
    assert.match(String(stillCooldown.body.message), /cooldown/);
    assert.equal(getInteraction(runner.db, ix.id)!.status, "open");

    // 5) 허용 사다리 안 에이전트(fake)의 다른 모델(fake/m2)을 대시보드 세션+CSRF로 결정 → 재개·성공 + Slack 카드 버튼 자동 제거
    const decideRes = await httpJson(port, "POST", `/api/interactions/${ix.id}/decide`, {
      headers: webHeaders,
      body: { action: "select_model", value: "fake/m2" },
    });
    assert.equal(decideRes.status, 200);
    assert.equal(decideRes.body.ok, true);
    assert.equal((decideRes.body.interaction as { decided_by: string }).decided_by, "web");

    // 같은 카드 재결정 시 409 conflict
    const dupRes = await httpJson(port, "POST", `/api/interactions/${ix.id}/decide`, {
      headers: { "x-evoroute-token": token },
      body: { action: "cancel_mission" },
    });
    assert.equal(dupRes.status, 409);

    await waitFor(() => fake.updates().some((u) => u.args.ts === ix.slack_ts), 5_000);
    const updCard = fake.updates().find((u) => u.args.ts === ix.slack_ts)!;
    assert.equal(hasActionButtons(updCard.args.blocks), false);

    await waitFor(() => {
      const row = runner.db.prepare("SELECT status FROM missions WHERE id=?").get(missionId) as { status: string };
      return row.status === "succeeded";
    }, 15_000);
    const att = runner.db.prepare("SELECT agent, model FROM attempts WHERE mission_id=? ORDER BY seq DESC LIMIT 1").get(missionId) as { agent: string; model: string | null };
    assert.equal(att.agent, "fake");
    assert.equal(att.model, "m2");
  });

  it("c3: [미션 취소]·[대기 유지] 및 쿼터 회복/미션 종료 시 미응답 카드 자동 canceled + 버튼 제거", async (t) => {
    const { runner } = await configuredRunner(t, "c3-quota-lifecycle", {
      ladder: ["fake"],
      slack: { enabled: true, allowed_users: [ALLOWED_USER], allowed_channels: [ALLOWED_CHANNEL] },
      ops: { enabled: false, alert_channel: ALLOWED_CHANNEL },
    });
    assert.ok(registerWorkflow(runner.db, { yaml: SIMPLE_WF, files: {} }).ok);
    recordQuota(runner.db, "fake", null, Date.now(), 30);

    const fake = new FakeSlack();
    const daemon = new Daemon(runner, {
      port: 0,
      concurrency: 1,
      staticHandler: null,
      tickMs: 50,
      addons: [
        slackAddon(runner, () => {}, {
          readTokens: async () => ({ ok: true, tokens: { appToken: "xapp-1-test", botToken: "xoxb-test" } }),
          transport: () => ({ socket: fake.socket, api: fake.api }),
          bridge: { tickMs: 50, sendGapMs: 0 },
        }),
      ],
    });
    const started = await daemon.start();
    assert.ok(started.ok);
    defer(t, async () => {
      await daemon.stop("test");
      await daemon.drain();
    });
    await waitFor(() => fake.connected, 5_000);

    // 1) Slack에서 접수한 미션 → 스레드에 waiting_quota 선택지 카드 → [미션 취소] 클릭
    const r1 = await fake.slash("run simple-echo msg=cancel-me");
    const m1 = /m_\S+/.exec(r1.text)![0];
    await waitFor(() => {
      const list = listInteractions(runner.db, { targetKind: "mission_quota", targetId: m1 }).interactions;
      return list.length === 1 && !!list[0]!.slack_ts;
    }, 10_000);
    const ix1 = listInteractions(runner.db, { targetKind: "mission_quota", targetId: m1 }).interactions[0]!;
    await fake.blockAction(`${ACTION_PREFIX}${ix1.id}:cancel_mission`);
    await waitFor(() => (runner.db.prepare("SELECT status FROM missions WHERE id=?").get(m1) as { status: string }).status === "canceled", 10_000);
    await waitFor(() => fake.updates().some((u) => u.args.ts === ix1.slack_ts), 5_000);
    assert.equal(getInteraction(runner.db, ix1.id)!.status, "answered");
    assert.equal(hasActionButtons(fake.updates().find((u) => u.args.ts === ix1.slack_ts)!.args.blocks), false);

    // 2) [대기 유지] 클릭 → 카드만 닫히고 미션은 waiting_quota 유지 → 이후 쿼터 풀리면 성공
    const r2 = await fake.slash("run simple-echo msg=keep-wait");
    const m2 = /m_\S+/.exec(r2.text)![0];
    await waitFor(() => {
      const list = listInteractions(runner.db, { targetKind: "mission_quota", targetId: m2 }).interactions;
      return list.length === 1 && !!list[0]!.slack_ts;
    }, 10_000);
    const ix2 = listInteractions(runner.db, { targetKind: "mission_quota", targetId: m2 }).interactions[0]!;
    await fake.blockAction(`${ACTION_PREFIX}${ix2.id}:keep_waiting`);
    await waitFor(() => fake.updates().some((u) => u.args.ts === ix2.slack_ts), 5_000);
    assert.equal(getInteraction(runner.db, ix2.id)!.status, "answered");
    assert.equal((runner.db.prepare("SELECT status FROM missions WHERE id=?").get(m2) as { status: string }).status, "waiting_quota");
    assert.equal(hasActionButtons(fake.updates().find((u) => u.args.ts === ix2.slack_ts)!.args.blocks), false);

    // 3) 쿨다운 해제 → m2 완료 후, 미응답 카드가 있는 m3는 쿼터 회복 시 자동 canceled + 버튼 제거
    runner.db.prepare("UPDATE agent_health SET state='ok', cooldown_until=NULL, reason=NULL WHERE agent='fake'").run();
    await waitFor(() => (runner.db.prepare("SELECT status FROM missions WHERE id=?").get(m2) as { status: string }).status === "succeeded", 15_000);

    recordQuota(runner.db, "fake", null, Date.now(), 30);
    const r3 = await fake.slash("run simple-echo msg=auto-recover");
    const m3 = /m_\S+/.exec(r3.text)![0];
    await waitFor(() => {
      const list = listInteractions(runner.db, { targetKind: "mission_quota", targetId: m3 }).interactions;
      return list.length === 1 && !!list[0]!.slack_ts;
    }, 10_000);
    const ix3 = listInteractions(runner.db, { targetKind: "mission_quota", targetId: m3 }).interactions[0]!;
    assert.equal(getInteraction(runner.db, ix3.id)!.status, "open");

    // 쿨다운 회복 → 엔진이 자동 재개하며 미응답 카드를 canceled로 닫고 Slack 버튼 제거
    runner.db.prepare("UPDATE agent_health SET state='ok', cooldown_until=NULL, reason=NULL WHERE agent='fake'").run();
    await waitFor(() => (runner.db.prepare("SELECT status FROM missions WHERE id=?").get(m3) as { status: string }).status === "succeeded", 15_000);
    assert.equal(getInteraction(runner.db, ix3.id)!.status, "canceled");
    await waitFor(() => fake.updates().some((u) => u.args.ts === ix3.slack_ts), 5_000);
    const upd3 = fake.updates().find((u) => u.args.ts === ix3.slack_ts)!;
    assert.equal(hasActionButtons(upd3.args.blocks), false);
    assert.match(String(upd3.args.text), /취소됨/);

    // direct Engine + ApiServer 독립성 smoke check (decideInteraction 직접 호출)
    const expIx = createInteraction(runner.db, {
      kind: "form",
      targetKind: "smoke",
      targetId: "s_1",
      payload: { title: "입력", text: "값", options: [{ id: "submit", label: "제출" }] },
    });
    const directRes = decideInteraction(runner, {
      id: expIx.id,
      action: "submit",
      value: "hello",
      decidedBy: "cli",
      source: "cli",
    });
    assert.equal(directRes.ok, true);
    assert.equal(new Engine(runner).summary(m3).status, "succeeded");
    assert.ok(ApiServer);
  });

  it("S1 심층 방어: pinned_agent(d.agent/d.model)·outside_ladder·unavailable·failed_candidate·fake 비활성·엔진 직접 주입 거부", async (t) => {
    const { runner } = await configuredRunner(t, "s1-override-guards", {
      ladder: ["fake/m1", "fake-arg"],
      slack: { enabled: true, allowed_users: [ALLOWED_USER], allowed_channels: [ALLOWED_CHANNEL] },
      ops: { enabled: false, alert_channel: ALLOWED_CHANNEL },
    });
    assert.ok(registerWorkflow(runner.db, { yaml: PINNED_AGENT_WF, files: {} }).ok);
    assert.ok(registerWorkflow(runner.db, { yaml: PINNED_MODEL_WF, files: {} }).ok);
    assert.ok(registerWorkflow(runner.db, { yaml: SIMPLE_WF, files: {} }).ok);
    const engine = new Engine(runner);
    const now = Date.now();
    // fake/m1 모델 쿨다운 + fake-arg 쿨다운
    recordQuota(runner.db, "fake", null, now, 30, undefined, { quotaScope: "model", model: "m1" });
    recordQuota(runner.db, "fake-arg", null, now, 30);

    const start = (wf: string, msg: string) => {
      const r = engine.startMission(wf, { msg });
      assert.ok(r.ok, JSON.stringify(r));
      return r.missionId;
    };

    // 1) d.agent만 고정(fake, model 미고정): fake-arg는 pinned_agent 거부, fake/m2는 허용
    const mPinAgent = start("pinned-agent-wf", "pin-a");
    engine.advance(mPinAgent);
    assert.equal(engine.prepareNext(mPinAgent), null);
    const ixPinAgent = listInteractions(runner.db, { targetKind: "mission_quota", targetId: mPinAgent }).interactions[0]!;
    assert.ok(ixPinAgent);

    const rejOtherAgent = decideInteraction(runner, {
      id: ixPinAgent.id,
      action: "select_model",
      value: "fake-arg",
      decidedBy: "api",
      source: "api",
      now,
    });
    assert.equal(rejOtherAgent.ok, false);
    if (!rejOtherAgent.ok) {
      assert.equal(rejOtherAgent.code, "invalid_value");
      assert.match(rejOtherAgent.message, /pinned_agent/);
    }
    assert.equal(getInteraction(runner.db, ixPinAgent.id)!.status, "open");
    assert.equal(getInteraction(runner.db, ixPinAgent.id)!.generation, 0);

    // EVOROUTE_ENABLE_FAKE 비활성 시 fake/m2도 getAdapter에서 거부되고 open 유지
    const prevFake = process.env.EVOROUTE_ENABLE_FAKE;
    try {
      delete process.env.EVOROUTE_ENABLE_FAKE;
      const rejNoFake = decideInteraction(runner, {
        id: ixPinAgent.id,
        action: "select_model",
        value: "fake/m2",
        decidedBy: "api",
        source: "api",
        now,
      });
      assert.equal(rejNoFake.ok, false);
      if (!rejNoFake.ok) assert.equal(rejNoFake.code, "invalid_value");
      assert.equal(getInteraction(runner.db, ixPinAgent.id)!.status, "open");
      assert.equal(getInteraction(runner.db, ixPinAgent.id)!.generation, 0);
    } finally {
      if (prevFake === undefined) delete process.env.EVOROUTE_ENABLE_FAKE;
      else process.env.EVOROUTE_ENABLE_FAKE = prevFake;
    }

    // d.agent만 고정일 때 같은 에이전트의 다른 모델(fake/m2)은 허용
    const okSameAgent = decideInteraction(runner, {
      id: ixPinAgent.id,
      action: "select_model",
      value: "fake/m2",
      decidedBy: "api",
      source: "api",
      now,
    });
    assert.equal(okSameAgent.ok, true);
    const prep = engine.prepareNext(mPinAgent);
    assert.ok(prep);
    const att = runner.db.prepare("SELECT agent, model FROM attempts WHERE id=?").get(prep!.attemptId) as { agent: string; model: string | null };
    assert.equal(att.agent, "fake");
    assert.equal(att.model, "m2");

    // 2) d.agent + d.model 모두 고정(fake/m1): 같은 에이전트의 다른 모델(fake/m2)도 pinned_agent 거부
    const mPinModel = start("pinned-model-wf", "pin-m");
    engine.advance(mPinModel);
    assert.equal(engine.prepareNext(mPinModel), null);
    const ixPinModel = listInteractions(runner.db, { targetKind: "mission_quota", targetId: mPinModel }).interactions[0]!;
    const rejModelPin = decideInteraction(runner, {
      id: ixPinModel.id,
      action: "select_model",
      value: "fake/m2",
      decidedBy: "api",
      source: "api",
      now,
    });
    assert.equal(rejModelPin.ok, false);
    if (!rejModelPin.ok) {
      assert.equal(rejModelPin.code, "invalid_value");
      assert.match(rejModelPin.message, /pinned_agent/);
    }
    assert.equal(getInteraction(runner.db, ixPinModel.id)!.status, "open");

    // 3) unavailable 및 failed_candidate 거부 + 엔진 심층 방어(step.quota_override 직접 주입)
    const mGuard = start("simple-echo", "guard");
    engine.advance(mGuard);
    assert.equal(engine.prepareNext(mGuard), null);
    const ixGuard = listInteractions(runner.db, { targetKind: "mission_quota", targetId: mGuard }).interactions[0]!;

    // fake-arg를 unavailable로 표시(쿨다운 해제해도 unavailable 거부)
    runner.db.prepare("UPDATE agent_health SET state='unavailable', cooldown_until=NULL WHERE agent='fake-arg'").run();
    const rejUnavail = decideInteraction(runner, {
      id: ixGuard.id,
      action: "select_model",
      value: "fake-arg",
      decidedBy: "api",
      source: "api",
      now,
    });
    assert.equal(rejUnavail.ok, false);
    if (!rejUnavail.ok) {
      assert.equal(rejUnavail.code, "invalid_value");
      assert.match(rejUnavail.message, /unavailable/);
    }

    // fake-arg를 ok로 되돌리고 이 단계에서 이미 verify 실패한 후보로 기록 → failed_candidate 거부
    runner.db.prepare("UPDATE agent_health SET state='ok', cooldown_until=NULL WHERE agent='fake-arg'").run();
    runner.db.prepare(`
      INSERT INTO attempts (id, mission_id, step_id, seq, agent, model, reason, status, fail_class, workspace, run_dir, started_at, finished_at)
      VALUES ('a_fail_1', ?, 'run', 1, 'fake-arg', NULL, 'first', 'failed', 'verify', '/tmp', '/tmp', ?, ?)
    `).run(mGuard, now - 10_000, now - 5_000);
    appendEvent(runner.db, {
      missionId: mGuard,
      stepId: "run",
      attemptId: "a_fail_1",
      type: "step.escalated",
      source: "engine",
      data: { nextAgent: "fake/m1", reason: "escalate", handoff: null },
      at: now - 4_000,
    });
    const rejFailed = decideInteraction(runner, {
      id: ixGuard.id,
      action: "select_model",
      value: "fake-arg",
      decidedBy: "api",
      source: "api",
      now,
    });
    assert.equal(rejFailed.ok, false);
    if (!rejFailed.ok) {
      assert.equal(rejFailed.code, "invalid_value");
      assert.match(rejFailed.message, /failed_candidate/);
    }
    assert.equal(getInteraction(runner.db, ixGuard.id)!.status, "open");
    assert.equal(getInteraction(runner.db, ixGuard.id)!.generation, 0);

    // 심층 방어: decide를 거치지 않고 사다리 밖 실제 에이전트(claude)를 step.quota_override로 직접 주입
    appendEvent(runner.db, {
      missionId: mGuard,
      stepId: "run",
      type: "step.quota_override",
      source: "web",
      data: { candidate: "claude", agent: "claude", model: null },
      at: now,
    });
    runner.db.prepare("UPDATE step_runs SET status='ready' WHERE mission_id=? AND step_id='run'").run(mGuard);
    runner.db.prepare("UPDATE missions SET status='running' WHERE id=?").run(mGuard);
    assert.equal(engine.prepareNext(mGuard), null, "사다리 밖 직접 주입 오버라이드는 엔진에서도 실행되지 않는다");
    const rejEv = runner.db
      .prepare("SELECT data_json FROM events WHERE mission_id=? AND type='step.quota_override_rejected' ORDER BY seq DESC LIMIT 1")
      .get(mGuard) as { data_json: string } | undefined;
    assert.ok(rejEv, "엔진이 step.quota_override_rejected 이벤트를 남겨야 한다");
    const rejData = JSON.parse(rejEv!.data_json) as { candidate: string; excluded: string[] };
    assert.equal(rejData.candidate, "claude");
    assert.ok(rejData.excluded.includes("outside_ladder"));
  });

  it("O1·O2: GET /api/interactions 읽기 시점 재마스킹·SMS 답장 본문 비노출 및 로컬 API 인증 운영자의 정직한 SMS 승인", async (t) => {
    const { runner } = await configuredRunner(t, "o1-o2-api-security", {
      ladder: ["fake"],
      slack: { enabled: true, allowed_users: [ALLOWED_USER], allowed_channels: [ALLOWED_CHANNEL] },
      sms: { enabled: true, notify_channel: ALLOWED_CHANNEL },
    });
    const api = new ApiServer({ runner, token: "tok-stage1-test", version: "0.1.0", port: 0 });
    const port = await api.listen();
    defer(t, () => api.close());

    // 1) O1: 비밀 토큰·URL이 든 interaction도 GET /api/interactions에서 읽기 시점 재마스킹된다
    const secIx = createInteraction(runner.db, {
      kind: "approve",
      targetKind: "ops_secret_check",
      targetId: "sec_1",
      payload: {
        title: "키 확인 sk-secret1234567890abcdef1234",
        text: "링크 https://private.example.com/secret?token=abc 확인",
        options: [{ id: "ok", label: "확인" }],
      },
    });
    const secList = await httpJson(port, "GET", `/api/interactions?target_id=sec_1`, {
      headers: { "x-evoroute-token": "tok-stage1-test" },
    });
    assert.equal(secList.status, 200);
    const secBody = JSON.stringify(secList.body);
    assert.ok(!secBody.includes("sk-secret1234567890abcdef1234"), "토큰 원문이 API 응답에 노출되면 안 된다");
    assert.ok(!secBody.includes("https://private.example.com/secret"), "URL 원문이 API 응답에 노출되면 안 된다");
    assert.equal((secList.body.interactions as { id: string }[])[0]!.id, secIx.id);

    // 2) O2 + O1: 로컬 API 인증 운영자가 Slack ID 사칭 없이 SMS 답장을 승인 → approved_by='api', approved_channel='local', outbox 통과, API 응답에 답장 본문 비노출
    const [smsRes] = ingestSms(runner, [{
      chat_rowid: 901,
      guid: "g-901",
      chat_guid: "iMessage;-;+821012345678",
      sender: SENDER,
      is_from_me: false,
      received_at: Date.now(),
      text: "내일 오후 2시 가능할까요?",
      otp: false,
    }]);
    const smsId = smsRes!.id!;
    const smsIx = listInteractions(runner.db, { targetKind: "sms", targetId: smsId }).interactions[0]!;
    assert.ok(smsIx);

    const secretReply = "네, 내일 오후 2시 회의실에서 뵙겠습니다.";
    const localApprove = await httpJson(port, "POST", `/api/interactions/${smsIx.id}/decide`, {
      headers: { "x-evoroute-token": "tok-stage1-test" },
      body: { action: "edit", value: secretReply },
    });
    assert.equal(localApprove.status, 200);
    const decidedView = localApprove.body.interaction as { decided_by: string; answer: { action: string; value?: string } };
    assert.equal(decidedView.decided_by, "api");
    assert.equal(decidedView.answer.value, undefined, "sms interaction 응답에는 답장 원문이 비노출되어야 한다");

    const repRow = runner.db.prepare("SELECT approved_by, approved_channel, body, status FROM sms_replies WHERE sms_id=?").get(smsId) as {
      approved_by: string; approved_channel: string; body: string; status: string;
    };
    assert.equal(repRow.approved_by, "api");
    assert.equal(repRow.approved_channel, "local");
    assert.equal(repRow.body, secretReply);
    assert.equal(repRow.status, "queued");

    // 기존 sms_replies fencing 파이프라인(claim → start)도 로컬 운영자 승인을 정상 허용한다
    const claimed = claimSmsOutbox(runner.db, runner.cfg.slack);
    assert.equal(claimed.length, 1);
    const st = startSmsSend(runner.db, runner.cfg.slack, claimed[0]!.id, {
      idempotency_key: claimed[0]!.idempotency_key,
      claim: claimed[0]!.claim,
    });
    assert.equal(st.ok, true);

    const afterGet = await httpJson(port, "GET", `/api/interactions?target_kind=sms&target_id=${smsId}`, {
      headers: { "x-evoroute-token": "tok-stage1-test" },
    });
    assert.equal(afterGet.status, 200);
    assert.ok(!JSON.stringify(afterGet.body).includes(secretReply), "GET /api/interactions 응답에도 sms 답장 본문은 비노출");
  });
});
