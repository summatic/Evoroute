import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { invokeCapability } from "../src/capabilities/registry.js";
import { appendEvent, openDb, type Db } from "../src/db/db.js";
import { GoogleWritePoller, newGoogleWriteState, processApprovedGoogleWrites, type GoogleWriteOptions } from "../src/google/write.js";
import { LEGACY_SETTLE_MS, recoverStaleGoogleWrites, STALE_STARTED_MIN_MS } from "../src/google/write-store.js";
import { decideInteraction } from "../src/interactions/decide.js";
import type { Runner } from "../src/runner/runner.js";
import { makeRunner } from "./helpers.js";

/**
 * mission-12 B08: 승인된 Google 쓰기의 건별 실행권(claim)·결과 불명·안내 계약.
 * 가짜 토큰 서버와 가짜 Calendar/Gmail 엔드포인트만 쓴다. accepted는 가짜 Google이 실제로 처리(발송)한 수다.
 */

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}
const TOKEN = { access_token: "access-secret", expires_in: 3600 };
const vaultGet = async (_service: string, account: string) =>
  ({ ok: true as const, value: ({ "client-id": "client", "client-secret": "secret", "refresh-token": "refresh" } as Record<string, string>)[account] ?? "" });

interface FakeGoogle {
  fetch: typeof fetch;
  stats: { tokenPosts: number; writes: number; accepted: number };
}

/** token: n번째 토큰 요청의 응답(던지면 네트워크 오류). write: n번째 쓰기 요청의 응답. accept()는 가짜 Google이 처리했음을 센다. */
function fakeGoogle(o: {
  token?: (n: number) => Response | Promise<Response>;
  write?: (n: number, accept: () => void, init?: RequestInit) => Response | Promise<Response>;
} = {}): FakeGoogle {
  const stats = { tokenPosts: 0, writes: 0, accepted: 0 };
  const accept = () => { stats.accepted++; };
  return {
    stats,
    fetch: async (input, init) => {
      if (String(input) === "https://oauth2.googleapis.com/token") {
        stats.tokenPosts++;
        return o.token ? o.token(stats.tokenPosts) : json(TOKEN);
      }
      stats.writes++;
      if (o.write) return o.write(stats.writes, accept, init);
      accept();
      return json({ id: `msg-${stats.writes}` });
    },
  };
}

function approveMail(runner: Runner, subject: string, slack: { channel: string; ts: string; user?: string } | null = { channel: "C123", ts: "1234567890.000001" }): string {
  const p = invokeCapability({ runner, user: "operator", channel: "local", localApproval: true }, "gmail.send", { to: "team@example.com", subject, body: "본문" });
  assert.equal(p.kind, "approval_required");
  if (p.kind !== "approval_required") throw Error("approval expected");
  assert.equal(decideInteraction(runner, { id: p.interactionId, action: "approve", decidedBy: "operator", source: "web" }).ok, true);
  if (slack) {
    runner.db.prepare("UPDATE interactions SET slack_channel=?, slack_ts=?, decided_by=? WHERE id=?")
      .run(slack.channel, slack.ts, slack.user ?? "operator", p.interactionId);
  }
  return p.interactionId;
}

interface EffectRow { status: string; attempt: number; owner: string | null; code: string | null; receipt_id: string | null; notified_at: number | null }
function effect(db: Db, id: string): EffectRow | undefined {
  return db.prepare("SELECT status, attempt, owner, code, receipt_id, notified_at FROM approved_effects WHERE interaction_id=?").get(id) as EffectRow | undefined;
}
function eventCount(db: Db, type: string, id?: string): number {
  return (db.prepare(`SELECT count(*) AS n FROM events WHERE type=? ${id ? "AND json_extract(data_json,'$.interactionId')=?" : ""}`)
    .get(...(id ? [type, id] : [type])) as { n: number }).n;
}
function finishedEvents(db: Db, id: string): unknown[] {
  return (db.prepare("SELECT data_json FROM events WHERE type='google.write.finished' AND json_extract(data_json,'$.interactionId')=? ORDER BY seq")
    .all(id) as { data_json: string }[]).map((r) => JSON.parse(r.data_json));
}
function mentions(db: Db): { channel: string; user: string; threadTs: string; text: string }[] {
  return (db.prepare("SELECT data_json FROM events WHERE type='slack.pending' AND json_extract(data_json,'$.kind')='mention' ORDER BY seq")
    .all() as { data_json: string }[]).map((r) => JSON.parse(r.data_json));
}
const isUnknownNotice = (text: string) => text.includes("알 수 없") && text.includes("직접 확인") && !text.includes("실패");

describe("Google 쓰기 건별 실행권과 결과 불명 (B08)", () => {
  it("두 폴러가 같은 DB를 보아도 토큰을 확보한 뒤 실행권을 잡은 한 실행자만 보내고 안내는 한 번이다", async () => {
    const { runner, cleanup } = makeRunner("gw-two-pollers", { EVOROUTE_GOOGLE_ENABLED: "1" });
    const other = openDb(runner.cfg.dbPath);
    try {
      const id = approveMail(runner, "동시");
      // 두 실행자가 모두 같은 대기 건을 읽고 토큰을 요청할 때까지 토큰 응답을 붙잡아 둔다(claim 경쟁을 강제한다).
      // 한쪽이 토큰 전에 포기하는 회귀라면 기다림을 2초 뒤 풀어 멈추지 않고 아래 단언에서 실패하게 한다.
      let release!: () => void;
      const bothAsked = new Promise<void>((r) => { release = r; });
      const guard = setTimeout(() => release(), 2_000);
      bothAsked.then(() => clearTimeout(guard), () => undefined);
      let asked = 0;
      const google = fakeGoogle({ token: async () => { if (++asked === 2) release(); await bothAsked; return json(TOKEN); } });
      const [a, b] = await Promise.all([
        processApprovedGoogleWrites(runner.db, { fetch: google.fetch, get: vaultGet, state: newGoogleWriteState("poller-a") }),
        processApprovedGoogleWrites(other, { fetch: google.fetch, get: vaultGet, state: newGoogleWriteState("poller-b") }),
      ]);
      assert.equal(google.stats.tokenPosts, 2, "두 실행자 모두 토큰을 확보한 뒤 claim을 다퉜다");
      assert.equal(a + b, 1);
      assert.deepEqual([google.stats.writes, google.stats.accepted], [1, 1]);
      const row = effect(runner.db, id)!;
      assert.equal(row.status, "succeeded");
      assert.equal(row.attempt, 1);
      assert.ok(row.owner === "poller-a" || row.owner === "poller-b");
      assert.equal(row.receipt_id, "msg-1");
      assert.ok(row.notified_at !== null);
      assert.equal(eventCount(runner.db, "google.write.started", id), 1);
      assert.deepEqual(finishedEvents(runner.db, id), [{ interactionId: id, status: "sent" }]);
      assert.equal(mentions(runner.db).length, 1);
      assert.match(mentions(runner.db)[0]!.text, /전송 완료/);
      // 이후 처리도 다시 보내지 않는다.
      await processApprovedGoogleWrites(other, { fetch: google.fetch, get: vaultGet });
      await processApprovedGoogleWrites(runner.db, { fetch: google.fetch, get: vaultGet });
      assert.equal(google.stats.writes, 1);
      assert.equal(mentions(runner.db).length, 1);
    } finally { other.close(); cleanup(); }
  });

  it("승인 전·거절·승인 없는 실행 이벤트는 행도 Google 쓰기도 만들지 않는다", async () => {
    const { runner, cleanup } = makeRunner("gw-unapproved", { EVOROUTE_GOOGLE_ENABLED: "1" });
    try {
      const ctx = { runner, user: "operator", channel: "local", localApproval: true };
      const pending = invokeCapability(ctx, "gmail.send", { to: "team@example.com", subject: "대기", body: "본문" });
      const denied = invokeCapability(ctx, "gmail.send", { to: "team@example.com", subject: "거절", body: "본문" });
      if (pending.kind !== "approval_required" || denied.kind !== "approval_required") throw Error("approval expected");
      assert.equal(decideInteraction(runner, { id: denied.interactionId, action: "deny", decidedBy: "operator", source: "web" }).ok, true);
      // 승인 없이 실행 이벤트만 있는 건(위조·옛 오류)도 보내지 않는다.
      for (const id of [pending.interactionId, denied.interactionId]) {
        appendEvent(runner.db, { type: "capability.executed", source: "daemon", data: { interactionId: id, name: "gmail.send", result: { queued: true } } });
      }
      const google = fakeGoogle();
      for (let i = 0; i < 3; i++) assert.equal(await processApprovedGoogleWrites(runner.db, { fetch: google.fetch, get: vaultGet }), 0);
      assert.deepEqual([google.stats.tokenPosts, google.stats.writes], [0, 0]);
      assert.equal((runner.db.prepare("SELECT count(*) AS n FROM approved_effects").get() as { n: number }).n, 0);
      assert.equal(eventCount(runner.db, "google.write.started"), 0);
      assert.equal(decideInteraction(runner, { id: pending.interactionId, action: "approve", decidedBy: "operator", source: "web" }).ok, true);
      assert.equal(await processApprovedGoogleWrites(runner.db, { fetch: google.fetch, get: vaultGet }), 1);
      assert.deepEqual([google.stats.writes, google.stats.accepted], [1, 1]);
      assert.equal(effect(runner.db, denied.interactionId), undefined);
    } finally { cleanup(); }
  });

  it("응답 유실·시간 초과·2xx 본문 파싱 실패·게이트웨이 오류는 불명으로 저장·안내하고 다시 보내지 않는다; 4xx는 확정 실패다", async () => {
    const cases: { name: string; code: string; status: "unknown" | "failed"; write: (n: number, accept: () => void, init?: RequestInit) => Response | Promise<Response> }[] = [
      { name: "응답 유실", status: "unknown", code: "response_lost", write: (_n, accept) => { accept(); throw new TypeError("socket hang up"); } },
      { name: "시간 초과", status: "unknown", code: "response_lost", write: async (_n, accept, init) => {
        accept();
        await delay(1_000, undefined, { signal: init?.signal ?? undefined });
        return json({ id: "late-response" });
      } },
      { name: "2xx 본문 파싱 실패", status: "unknown", code: "unreadable_response", write: (_n, accept) => { accept(); return new Response("{\"id\":", { status: 200 }); } },
      { name: "504", status: "unknown", code: "gateway_error", write: (_n, accept) => { accept(); return json({ error: "timeout" }, 504); } },
      { name: "400", status: "failed", code: "http_error", write: () => json({ error: { message: "private-mail-body" } }, 400) },
    ];
    for (const c of cases) {
      const { runner, cleanup } = makeRunner("gw-unknown", { EVOROUTE_GOOGLE_ENABLED: "1" });
      try {
        const id = approveMail(runner, c.name);
        const google = fakeGoogle({ write: c.write });
        let time = 5_000_000;
        const lines: string[] = [];
        const options: GoogleWriteOptions = { fetch: google.fetch, get: vaultGet, timeoutMs: 30, now: () => time, log: (l) => lines.push(l) };
        assert.equal(await processApprovedGoogleWrites(runner.db, options), 1, c.name);
        const row = effect(runner.db, id)!;
        assert.deepEqual([row.status, row.code, row.attempt], [c.status, c.code, 1], c.name);
        assert.deepEqual(finishedEvents(runner.db, id), [{ interactionId: id, status: c.status, code: c.code }], c.name);
        const notices = mentions(runner.db);
        assert.equal(notices.length, 1, c.name);
        assert.equal(notices[0]!.user, "operator");
        assert.equal(notices[0]!.threadTs, "1234567890.000001");
        if (c.status === "unknown") assert.ok(isUnknownNotice(notices[0]!.text), `${c.name}: ${notices[0]!.text}`);
        else assert.ok(notices[0]!.text.includes("실패") && !notices[0]!.text.includes("알 수 없") && !notices[0]!.text.includes("private-mail-body"), c.name);
        // 시간이 지나고 처리가 거듭돼도(멈춘 started 회수 기준을 넘겨도) 자동 재발송·중복 안내가 없다.
        for (const step of [1_000, STALE_STARTED_MIN_MS, 24 * 60 * 60_000]) {
          time += step;
          assert.equal(await processApprovedGoogleWrites(runner.db, options), 0, c.name);
        }
        assert.deepEqual([google.stats.writes, google.stats.tokenPosts], [1, 1], c.name);
        assert.equal(mentions(runner.db).length, 1, c.name);
        assert.equal(effect(runner.db, id)!.status, c.status, c.name);
        assert.ok(!lines.join("\n").includes("private-mail-body"));
      } finally { cleanup(); }
    }
  });

  it("완료 기록 실패는 다시 보내지 않고 같은 실행권으로 기록만 다시 해 한 번만 안내한다", async () => {
    const { runner, cleanup } = makeRunner("gw-record-fail", { EVOROUTE_GOOGLE_ENABLED: "1" });
    try {
      const id = approveMail(runner, "기록 실패");
      const google = fakeGoogle();
      let time = 7_000_000;
      const lines: string[] = [];
      const poller = new GoogleWritePoller(runner.db, { fetch: google.fetch, get: vaultGet, now: () => time, log: (l) => lines.push(l),
        state: newGoogleWriteState("poller-record") });
      runner.db.exec(`CREATE TEMP TRIGGER fail_settle BEFORE UPDATE OF status ON approved_effects WHEN NEW.status <> 'started'
        BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
      poller.tick(); await poller.drain();
      assert.deepEqual([google.stats.writes, google.stats.accepted], [1, 1]);
      let row = effect(runner.db, id)!;
      assert.deepEqual([row.status, row.owner, row.attempt], ["started", "poller-record", 1], "기록 실패 뒤에도 실행권을 쥔 started로 남아 아무도 다시 보내지 않는다");
      assert.equal(eventCount(runner.db, "google.write.finished"), 0);
      assert.equal(mentions(runner.db).length, 0);
      assert.equal(lines.length, 1);
      assert.match(lines[0]!, /기록하지 못했습니다.*30초 후 재시도/);
      // 백오프 동안은 기록도 다시 하지 않는다.
      time += 29_999;
      poller.tick(); await poller.drain();
      assert.equal(lines.length, 1);
      runner.db.exec("DROP TRIGGER temp.fail_settle");
      time += 1;
      poller.tick(); await poller.drain();
      row = effect(runner.db, id)!;
      assert.deepEqual([row.status, row.receipt_id, row.attempt], ["succeeded", "msg-1", 1]);
      assert.deepEqual(finishedEvents(runner.db, id), [{ interactionId: id, status: "sent" }]);
      assert.equal(mentions(runner.db).length, 1);
      for (let i = 0; i < 3; i++) { time += STALE_STARTED_MIN_MS; poller.tick(); await poller.drain(); }
      assert.deepEqual([google.stats.writes, google.stats.accepted], [1, 1]);
      assert.equal(mentions(runner.db).length, 1);
    } finally { cleanup(); }
  });

  it("결과를 기록하지 못한 채 실행자가 사라지면 다른 실행자는 다시 보내지 않고 기준 시간 뒤 불명으로 한 번 안내한다", async () => {
    const { runner, cleanup } = makeRunner("gw-record-crash", { EVOROUTE_GOOGLE_ENABLED: "1" });
    try {
      const id = approveMail(runner, "중단");
      const google = fakeGoogle();
      let time = 9_000_000;
      runner.db.exec(`CREATE TEMP TRIGGER fail_settle BEFORE UPDATE OF status ON approved_effects WHEN NEW.status <> 'started'
        BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
      assert.equal(await processApprovedGoogleWrites(runner.db, { fetch: google.fetch, get: vaultGet, now: () => time, state: newGoogleWriteState("crashed") }), 0);
      runner.db.exec("DROP TRIGGER temp.fail_settle");
      assert.equal(effect(runner.db, id)!.status, "started");
      // 기록 못 한 결과는 사라진 실행자의 메모리에만 있었다. 새 실행자는 started 건을 잡지 않는다.
      const lines: string[] = [];
      const fresh = new GoogleWritePoller(runner.db, { fetch: google.fetch, get: vaultGet, now: () => time, log: (l) => lines.push(l) });
      time += STALE_STARTED_MIN_MS - 1;
      fresh.tick(); await fresh.drain();
      assert.equal(effect(runner.db, id)!.status, "started");
      assert.equal(mentions(runner.db).length, 0);
      time += 2;
      fresh.tick(); await fresh.drain();
      const row = effect(runner.db, id)!;
      assert.deepEqual([row.status, row.code, row.owner, row.attempt], ["unknown", "started_without_result", "crashed", 1]);
      assert.ok(row.notified_at !== null);
      assert.deepEqual(finishedEvents(runner.db, id), [{ interactionId: id, status: "unknown", code: "started_without_result" }]);
      const notices = mentions(runner.db);
      assert.equal(notices.length, 1);
      assert.ok(isUnknownNotice(notices[0]!.text));
      assert.ok(lines.some((l) => l.includes("결과 불명으로 표시")));
      for (let i = 0; i < 3; i++) { time += 60_000; fresh.tick(); await fresh.drain(); }
      assert.deepEqual([google.stats.writes, google.stats.accepted], [1, 1]);
      assert.equal(mentions(runner.db).length, 1);
    } finally { cleanup(); }
  });

  it("전송 중 실행권을 잃은 실행자는 결과·이벤트·안내를 남기지 않는다", async () => {
    const { runner, cleanup } = makeRunner("gw-lost-claim", { EVOROUTE_GOOGLE_ENABLED: "1" });
    const other = openDb(runner.cfg.dbPath);
    try {
      const id = approveMail(runner, "실행권");
      let time = 11_000_000;
      const google = fakeGoogle({ write: (_n, accept) => {
        accept();
        // 다른 실행자가 이 건을 멈춘 started로 보고 불명으로 회수한 상황(예: 이 실행자가 오래 멈춤).
        assert.deepEqual(recoverStaleGoogleWrites(other, time + 1, time), [id]);
        return json({ id: "msg-late" });
      } });
      const lines: string[] = [];
      assert.equal(await processApprovedGoogleWrites(runner.db, { fetch: google.fetch, get: vaultGet, now: () => time, log: (l) => lines.push(l) }), 0);
      const row = effect(runner.db, id)!;
      assert.deepEqual([row.status, row.code, row.receipt_id], ["unknown", "started_without_result", null], "늦게 끝난 실행자가 회수된 결과를 덮어쓰지 않는다");
      assert.deepEqual(finishedEvents(runner.db, id), [{ interactionId: id, status: "unknown", code: "started_without_result" }]);
      assert.ok(lines.some((l) => l.includes("실행권을 잃어")));
      assert.ok(!mentions(runner.db).some((m) => m.text.includes("전송 완료")));
      // 불명 안내는 다음 처리에서 정확히 한 번 나간다.
      await processApprovedGoogleWrites(runner.db, { fetch: google.fetch, get: vaultGet, now: () => time });
      await processApprovedGoogleWrites(other, { fetch: google.fetch, get: vaultGet, now: () => time });
      const notices = mentions(runner.db);
      assert.equal(notices.length, 1);
      assert.ok(isUnknownNotice(notices[0]!.text));
      assert.equal(google.stats.writes, 1);
    } finally { other.close(); cleanup(); }
  });

  it("401은 결과를 남기지 않고 실행권을 반납해 백오프한 뒤 한 번만 보내며, 토큰 실패는 실행권을 잡지 않는다", async () => {
    const { runner, cleanup } = makeRunner("gw-401", { EVOROUTE_GOOGLE_ENABLED: "1" });
    try {
      const id = approveMail(runner, "인증");
      let time = 13_000_000;
      const lines: string[] = [];
      let mode: "token-down" | "401-then-token-down" | "401-twice" | "ok" = "token-down";
      let tokensInMode = 0;
      const setMode = (next: typeof mode) => { mode = next; tokensInMode = 0; };
      const google = fakeGoogle({
        token: () => {
          tokensInMode++;
          if (mode === "token-down") throw new TypeError("connect ECONNREFUSED");
          // 발송 전 토큰은 주고, 401 뒤 갱신에서 네트워크가 끊긴다.
          if (mode === "401-then-token-down" && tokensInMode > 1) throw new TypeError("connect ECONNREFUSED");
          return json(TOKEN);
        },
        write: (n, accept) => {
          if (mode !== "ok") return json({ error: { code: 401 } }, 401);
          accept();
          return json({ id: `msg-${n}` });
        },
      });
      const poller = new GoogleWritePoller(runner.db, { fetch: google.fetch, get: vaultGet, now: () => time, log: (l) => lines.push(l),
        state: newGoogleWriteState("poller-401") });
      // 1) 토큰 확보 실패: 실행권을 잡지 않는다(started·attempt 없음).
      poller.tick(); await poller.drain();
      assert.deepEqual([effect(runner.db, id)!.status, effect(runner.db, id)!.attempt, effect(runner.db, id)!.owner], ["queued", 0, null]);
      assert.equal(eventCount(runner.db, "google.write.started"), 0);
      assert.equal(google.stats.writes, 0);
      assert.match(lines.at(-1)!, /발송 전 실패 \(unavailable\); 30초 후 재시도/);
      // 2) 401 뒤 토큰 갱신 실패: Google은 처리하지 않았다 → 반납(queued)하고 백오프한다. 결과·안내 없음.
      setMode("401-then-token-down");
      time += 30_000;
      poller.tick(); await poller.drain();
      let row = effect(runner.db, id)!;
      assert.deepEqual([row.status, row.attempt, row.owner, row.code], ["queued", 1, "poller-401", "unavailable"]);
      assert.deepEqual([google.stats.writes, google.stats.accepted], [1, 0]);
      assert.equal(eventCount(runner.db, "google.write.released", id), 1);
      assert.equal(eventCount(runner.db, "google.write.finished"), 0);
      assert.equal(mentions(runner.db).length, 0);
      assert.match(lines.at(-1)!, /인증 거절해 보내지 않았습니다 \(unavailable\); 60초 후 재시도/);
      // 백오프 동안은 다시 보내지 않는다.
      time += 59_999;
      poller.tick(); await poller.drain();
      assert.equal(google.stats.writes, 1);
      // 3) 새 토큰으로도 401: 역시 반납, 지연은 계속 늘어난다.
      setMode("401-twice");
      time += 1;
      poller.tick(); await poller.drain();
      row = effect(runner.db, id)!;
      assert.deepEqual([row.status, row.attempt, row.code], ["queued", 2, "unauthorized"]);
      assert.deepEqual([google.stats.writes, google.stats.accepted], [3, 0]);
      assert.match(lines.at(-1)!, /\(unauthorized\); 120초 후 재시도/);
      // 4) 복구: 한 번만 처리되고 결과·안내가 한 번 남는다.
      setMode("ok");
      time += 120_000;
      poller.tick(); await poller.drain();
      row = effect(runner.db, id)!;
      assert.deepEqual([row.status, row.attempt, row.receipt_id], ["succeeded", 3, "msg-4"]);
      assert.deepEqual([google.stats.writes, google.stats.accepted], [4, 1]);
      assert.deepEqual(finishedEvents(runner.db, id), [{ interactionId: id, status: "sent" }]);
      assert.equal(mentions(runner.db).length, 1);
      poller.tick(); await poller.drain();
      assert.equal(google.stats.accepted, 1);
    } finally { cleanup(); }
  });

  const retries: { name: string; status: "succeeded" | "unknown" | "failed" | "queued"; code: string | null; respond: (accept: () => void) => Response }[] = [
    { name: "200", status: "succeeded", code: null, respond: (accept) => { accept(); return json({ id: "msg-retry" }); } },
    { name: "끊김", status: "unknown", code: "response_lost", respond: (accept) => { accept(); throw new TypeError("socket hang up"); } },
    { name: "2xx 파싱 실패", status: "unknown", code: "unreadable_response", respond: (accept) => { accept(); return new Response("<html>", { status: 200 }); } },
    { name: "504", status: "unknown", code: "gateway_error", respond: (accept) => { accept(); return json({ error: "timeout" }, 504); } },
    { name: "500", status: "failed", code: "http_error", respond: () => json({ error: "backend" }, 500) },
    { name: "401", status: "queued", code: "unauthorized", respond: () => json({ error: "unauthorized" }, 401) },
  ];
  for (const r of retries) {
    it(`401 뒤 새 토큰으로 재시도한 결과가 ${r.name}이면 ${r.status} 상태로 저장한다`, async () => {
      const { runner, cleanup } = makeRunner("gw-401-retry", { EVOROUTE_GOOGLE_ENABLED: "1" });
      try {
        const id = approveMail(runner, `401 뒤 ${r.name}`);
        const authorization: (string | null)[] = [];
        const google = fakeGoogle({
          token: (n) => json({ ...TOKEN, access_token: `token-${n}` }),
          write: (n, accept, init) => {
            authorization.push(new Headers(init?.headers).get("authorization"));
            return n === 1 ? json({ error: "expired" }, 401) : r.respond(accept);
          },
        });
        let time = 15_000_000;
        const options: GoogleWriteOptions = { fetch: google.fetch, get: vaultGet, now: () => time };
        await processApprovedGoogleWrites(runner.db, options);
        assert.deepEqual([google.stats.writes, google.stats.tokenPosts], [2, 2], `${r.name}: 401 뒤 토큰을 한 번 갱신해 한 번 더 보냈다`);
        assert.deepEqual(authorization, ["Bearer token-1", "Bearer token-2"]);
        assert.equal(google.stats.accepted, r.status === "succeeded" || r.status === "unknown" ? 1 : 0);
        const row = effect(runner.db, id)!;
        assert.deepEqual([row.status, row.code, row.attempt], [r.status, r.code, 1], r.name);
        assert.equal(row.receipt_id, r.status === "succeeded" ? "msg-retry" : null);
        if (r.status === "queued") {
          assert.equal(eventCount(runner.db, "google.write.released", id), 1, r.name);
          assert.equal(eventCount(runner.db, "google.write.finished", id), 0, r.name);
          assert.equal(mentions(runner.db).length, 0, r.name);
          return;
        }
        assert.equal(eventCount(runner.db, "google.write.released", id), 0, r.name);
        assert.deepEqual(finishedEvents(runner.db, id),
          [{ interactionId: id, status: r.status === "succeeded" ? "sent" : r.status, ...(r.code ? { code: r.code } : {}) }], r.name);
        const notices = mentions(runner.db);
        assert.equal(notices.length, 1, r.name);
        if (r.status === "unknown") assert.ok(isUnknownNotice(notices[0]!.text), r.name);
        // 종결된 건은 시간이 지나도 다시 보내지 않는다.
        time += STALE_STARTED_MIN_MS + 60_000;
        assert.equal(await processApprovedGoogleWrites(runner.db, options), 0);
        assert.equal(google.stats.writes, 2, r.name);
        assert.equal(mentions(runner.db).length, 1, r.name);
      } finally { cleanup(); }
    });
  }

  it("토큰을 기다리는 사이 옛 실행자가 시작한 건은 claim 트랜잭션의 정산으로 불명이 되어 보내지 않는다", async () => {
    const { runner, cleanup } = makeRunner("gw-legacy-race", { EVOROUTE_GOOGLE_ENABLED: "1" });
    try {
      const id = approveMail(runner, "옛 실행자");
      const google = fakeGoogle({ token: () => {
        // 옛 코드(b07 이전 write.ts)는 approved_effects를 모르고 events에만 시작을 남긴 뒤 보낸다.
        appendEvent(runner.db, { type: "google.write.started", source: "daemon", data: { interactionId: id, name: "gmail.send" } });
        return json(TOKEN);
      } });
      assert.equal(await processApprovedGoogleWrites(runner.db, { fetch: google.fetch, get: vaultGet }), 0);
      assert.equal(google.stats.tokenPosts, 1);
      assert.equal(google.stats.writes, 0);
      const row = effect(runner.db, id)!;
      assert.deepEqual([row.status, row.owner, row.code], ["unknown", null, "started_without_result"]);
    } finally { cleanup(); }
  });

  it("옛 기록에서 옮긴 불명 건은 유예 뒤 승인자별로 묶어 건당 한 번만 안내하고, 유예 중 결과가 남으면 불명 안내를 하지 않는다", async () => {
    const { runner, cleanup } = makeRunner("gw-legacy-notice", { EVOROUTE_GOOGLE_ENABLED: "1" });
    try {
      const base = Date.now();
      const legacyStart = (id: string, at: number) =>
        appendEvent(runner.db, { type: "google.write.started", source: "daemon", data: { interactionId: id, name: "gmail.send" }, at });
      const ts = (n: number) => `1234567890.${String(n).padStart(6, "0")}`;
      // operator: 오래된 4건(묶음) + 최근 1건(건별)
      const old = [1, 2, 3, 4].map((n) => approveMail(runner, `오래된 ${n}`, { channel: "C123", ts: ts(n) }));
      const recent = approveMail(runner, "최근", { channel: "C123", ts: ts(5) });
      // third: 최근 4건(건별 상한 3을 넘어 묶음)
      const many = [6, 7, 8, 9].map((n) => approveMail(runner, `많음 ${n}`, { channel: "C777", ts: ts(n), user: "third" }));
      // Slack 대상이 없는 로컬 승인 1건
      const local = approveMail(runner, "로컬", null);
      // 유예 중에 옛 실행자가 결과를 남기는 건
      const late = approveMail(runner, "늦은 결과", { channel: "C123", ts: ts(10) });
      for (const id of old) legacyStart(id, base - 3 * 24 * 60 * 60_000);
      for (const id of [recent, ...many, local, late]) legacyStart(id, base - 60 * 60_000);

      const google = fakeGoogle();
      const lines: string[] = [];
      let offset = 0;
      const options: GoogleWriteOptions = { fetch: google.fetch, get: vaultGet, now: () => Date.now() + offset, log: (l) => lines.push(l) };
      // 첫 기동: 정산이 시작만 남은 건을 불명으로 옮기지만, 유예 중이라 안내하지 않는다.
      await processApprovedGoogleWrites(runner.db, options);
      for (const id of [...old, recent, ...many, local, late]) assert.equal(effect(runner.db, id)!.status, "unknown");
      assert.equal(mentions(runner.db).length, 0);
      // 유예 중 옛 실행자가 결과를 남긴다(그 안내는 옛 코드가 보냈다).
      appendEvent(runner.db, { type: "google.write.finished", source: "daemon", data: { interactionId: late, status: "sent" } });
      offset = LEGACY_SETTLE_MS + 60_000;
      await processApprovedGoogleWrites(runner.db, options);
      const lateRow = effect(runner.db, late)!;
      assert.equal(lateRow.status, "succeeded");
      assert.ok(lateRow.notified_at !== null);

      const notices = mentions(runner.db);
      assert.equal(notices.length, 3, notices.map((n) => n.text).join("\n"));
      assert.ok(notices.every((n) => isUnknownNotice(n.text)));
      assert.ok(!notices.some((n) => n.text.includes(late)));
      const single = notices.find((n) => n.text.includes(recent))!;
      assert.equal(single.threadTs, ts(5));
      assert.ok(!old.some((id) => single.text.includes(id)));
      const operatorBundle = notices.find((n) => n.user === "operator" && n !== single)!;
      assert.ok(old.every((id) => operatorBundle.text.includes(id)));
      assert.match(operatorBundle.text, /4건/);
      const thirdBundle = notices.find((n) => n.user === "third")!;
      assert.equal(thirdBundle.channel, "C777");
      assert.ok(many.every((id) => thirdBundle.text.includes(id)));
      assert.ok(lines.some((l) => l.includes("1건은 Slack 안내 대상이 없습니다")));
      for (const id of [...old, recent, ...many, local]) assert.ok(effect(runner.db, id)!.notified_at !== null);
      // 다시 처리해도 안내는 늘지 않고, 불명 건은 다시 보내지 않는다.
      offset += 24 * 60 * 60_000;
      await processApprovedGoogleWrites(runner.db, options);
      assert.equal(mentions(runner.db).length, 3);
      assert.deepEqual([google.stats.tokenPosts, google.stats.writes], [0, 0]);
    } finally { cleanup(); }
  });
});
