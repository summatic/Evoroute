import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import { executeApprovedCapability, invokeCapability } from "../src/capabilities/registry.js";
import { collectGoogleBriefing } from "../src/google/briefing.js";
import { collectTodayCalendar } from "../src/google/calendar.js";
import { BILLING_QUERY, collectBillingMail } from "../src/google/gmail.js";
import { GoogleError, GoogleOAuth } from "../src/google/oauth.js";
import { GoogleWritePoller, processApprovedGoogleWrites } from "../src/google/write.js";
import { getInteraction } from "../src/interactions/store.js";
import { decideInteraction } from "../src/interactions/decide.js";
import { buildBriefing } from "../src/ops/briefing.js";
import { raiseAlert } from "../src/ops/alerts.js";
import { executeSchedule, syncSchedules } from "../src/ops/scheduler.js";
import { makeRunner } from "./helpers.js";

function mockVault(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries({ "client-id": "client", "client-secret": "secret", "refresh-token": "refresh", ...initial }));
  return {
    values,
    get: async (_service: string, account: string) => values.has(account)
      ? { ok: true as const, value: values.get(account)! } : { ok: false as const, code: "missing" as const, message: "missing" },
    set: async (_service: string, account: string, value: string) => { values.set(account, value); return { ok: true as const }; },
  };
}
function json(data: unknown, status = 200): Response { return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }); }
const token = { access_token: "access-secret", expires_in: 3600 };

describe("stage4 Google bridges", () => {
  it("Google 설정은 기본 비활성이고 config.json과 환경변수에서 명시적으로 켠다", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-google-config-"));
    try {
      assert.equal(loadConfig({ HOME: home, EVOROUTE_HOME: home }).googleEnabled, false);
      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ google: { enabled: true } }));
      assert.equal(loadConfig({ HOME: home, EVOROUTE_HOME: home }).googleEnabled, true);
      assert.equal(loadConfig({ HOME: home, EVOROUTE_HOME: home, EVOROUTE_GOOGLE_ENABLED: "0" }).googleEnabled, false);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  it("refresh-token 갱신은 vault만 읽고 캐시하며 invalid_grant는 즉시 치명 경보 후 재시도하지 않는다", async () => {
    const { runner, cleanup } = makeRunner("google-oauth");
    try {
      const vault = mockVault();
      const calls: string[] = [];
      const fetcher: typeof fetch = async (input) => { calls.push(String(input)); return json(token); };
      const oauth = new GoogleOAuth({ db: runner.db, get: vault.get, fetch: fetcher });
      assert.equal(await oauth.token(), "access-secret");
      assert.equal(await oauth.token(), "access-secret");
      assert.equal(calls.length, 1);
      assert.equal(runner.db.prepare("SELECT count(*) AS n FROM ops_alerts").get()?.n, 0);
      const badCalls: string[] = [];
      const bad = new GoogleOAuth({ db: runner.db, get: vault.get,
        fetch: async (input) => { badCalls.push(String(input)); return json({ error: "invalid_grant", error_description: "refresh-secret" }, 400); } });
      await assert.rejects(bad.token(), (e: unknown) => e instanceof GoogleError && e.code === "invalid_grant" && e.message === "invalid_grant");
      await assert.rejects(bad.token(), (e: unknown) => e instanceof GoogleError && e.code === "invalid_grant");
      const restartedClient = new GoogleOAuth({ db: runner.db, get: vault.get,
        fetch: async () => { throw Error("must not retry"); } });
      await assert.rejects(restartedClient.token(), (e: unknown) => e instanceof GoogleError && e.code === "invalid_grant");
      assert.equal(badCalls.length, 1);
      const alert = runner.db.prepare("SELECT severity,message FROM ops_alerts WHERE fingerprint='google_auth:invalid_grant'").get() as { severity: string; message: string };
      assert.equal(alert.severity, "critical");
      assert.ok(!JSON.stringify(alert).includes("refresh-secret"));
    } finally { cleanup(); }
  });

  it("API 401은 액세스 토큰을 한 번 갱신하고 재시도한다", async () => {
    const { runner, cleanup } = makeRunner("google-401");
    try {
      let refreshes = 0;
      let requests = 0;
      const oauth = new GoogleOAuth({ db: runner.db, get: mockVault().get, fetch: async (input) => {
        if (String(input).endsWith("/token")) { refreshes++; return json(token); }
        requests++;
        return requests === 1 ? json({ error: "expired" }, 401) : json({ items: [] });
      } });
      assert.deepEqual(await oauth.request("https://www.googleapis.com/calendar/v3/calendars/primary/events"), { items: [] });
      assert.equal(refreshes, 2);
      assert.equal(requests, 2);
    } finally { cleanup(); }
  });

  it("재인증 뒤 성공한 토큰 갱신은 이전 치명 경보를 해제한다", async () => {
    const { runner, cleanup } = makeRunner("google-recovered");
    try {
      raiseAlert(runner.db, { kind: "google_auth", fingerprint: "google_auth:invalid_grant", severity: "critical", message: "재인증 필요" }, Date.now(), 60_000);
      const oauth = new GoogleOAuth({ db: runner.db, get: mockVault().get, fetch: async () => json(token) });
      assert.equal(await oauth.token(), "access-secret");
      assert.equal((runner.db.prepare("SELECT status FROM ops_alerts WHERE fingerprint='google_auth:invalid_grant'").get() as { status: string }).status, "resolved");
    } finally { cleanup(); }
  });

  it("4xx/5xx, timeout, malformed JSON, oversized response are coded errors without secret text", async () => {
    const { runner, cleanup } = makeRunner("google-errors");
    try {
      const vault = mockVault();
      for (const [fetcher, code] of [
        [async () => json({ error: "token-secret" }, 403), "http_error"],
        [async () => json({ error: "server-secret" }, 500), "http_error"],
        [async () => { throw new Error("refresh-secret timeout"); }, "unavailable"],
        [async () => new Response("{bad", { status: 200 }), "invalid_response"],
        [async () => new Response("x".repeat(300_000), { status: 200 }), "too_large"],
      ] as const) {
        const oauth = new GoogleOAuth({ db: runner.db, get: vault.get, fetch: fetcher as typeof fetch });
        await assert.rejects(oauth.token(), (e: unknown) => e instanceof GoogleError && e.code === code && !/secret/.test(e.message));
      }
      for (const [apiResponse, code] of [[json({ error: "mail-body-secret" }, 500), "http_error"], [new Response("not-json"), "invalid_response"]] as const) {
        const oauth = new GoogleOAuth({ db: runner.db, get: vault.get,
          fetch: async (input) => String(input).endsWith("/token") ? json(token) : apiResponse });
        await assert.rejects(oauth.request("https://gmail.googleapis.com/gmail/v1/users/me/profile"),
          (e: unknown) => e instanceof GoogleError && e.code === code && !/secret/.test(e.message));
      }
    } finally { cleanup(); }
  });

  it("Calendar와 Gmail historyId 증분/구독·결제 검색은 OTP, 토큰, URL을 제거한 뒤 0-토큰 브리핑에만 담는다", async () => {
    const { runner, cleanup } = makeRunner("google-read");
    try {
      const vault = mockVault({ "gmail-history-id": "100" });
      const urls: string[] = [];
      const fetcher: typeof fetch = async (input, init) => {
        const url = String(input); urls.push(url);
        if (url.endsWith("/token")) return json(token);
        if (url.includes("calendar/v3")) return json({ items: [
          { id: "evt1", start: { dateTime: "2026-12-10T09:00:00+09:00" }, summary: "팀 회의", description: "https://private.example/token" },
          { id: "evt2", start: { date: "2026-12-10" }, summary: "인증번호 123456", description: "OTP" },
        ] });
        if (url.includes("/history?")) return json({ historyId: "120", history: [{ messagesAdded: [{ message: { id: "m1" } }] }] });
        if (url.includes("/messages?")) return json({ messages: [{ id: "m2" }] });
        if (url.includes("/messages/m1")) return json({ snippet: "결제 인증번호 654321", payload: { headers: [{ name: "Subject", value: "OTP 654321" }] } });
        if (url.includes("/messages/m2")) return json({ snippet: "https://billing.example/pay Bearer abcdef123456", payload: { headers: [{ name: "Subject", value: "월간 구독 영수증" }] } });
        throw new Error(`unexpected ${url} ${init?.method ?? "GET"}`);
      };
      const oauth = new GoogleOAuth({ db: runner.db, get: vault.get, set: vault.set, fetch: fetcher });
      const calendar = await collectTodayCalendar(oauth, new Date("2026-12-10T09:00:00+09:00").getTime());
      const billing = await collectBillingMail(oauth);
      assert.equal(calendar.length, 1);
      assert.equal(billing.items.length, 1);
      assert.equal(vault.values.get("gmail-history-id"), "120");
      assert.ok(urls.some((u) => u.includes("startHistoryId=100")));
      assert.ok(urls.some((u) => u.includes("/messages?") && new URL(u).searchParams.get("q") === BILLING_QUERY));
      const report = buildBriefing(runner.db, Date.now(), 24, { calendar, billing: billing.items });
      assert.ok(report.text.includes("오늘 일정: 2건"));
      assert.ok(report.text.includes("구독·결제 메일: 1건"));
      assert.ok(report.text.includes("<untrusted_google_mail>"));
      assert.ok(!/123456|654321|private\.example|billing\.example|abcdef123456/.test(JSON.stringify(report)));
      assert.equal(report.quiet, false);
      const disabled = buildBriefing(runner.db);
      assert.equal(disabled.google, undefined);
      const broken = await collectGoogleBriefing(runner.db, Date.now(), { get: vault.get, fetch: async () => { throw Error("offline"); } });
      assert.deepEqual(broken, {});
    } finally { cleanup(); }
  });

  it("만료된 Gmail history 커서(404)는 profile 커서로 복구하고 같은 검색 결과를 사용한다", async () => {
    const { runner, cleanup } = makeRunner("google-history-expired");
    try {
      const vault = mockVault({ "gmail-history-id": "100" });
      const calls: string[] = [];
      const oauth = new GoogleOAuth({ db: runner.db, get: vault.get, set: vault.set, fetch: async (input) => {
        const url = String(input); calls.push(url);
        if (url.endsWith("/token")) return json(token);
        if (url.includes("/history?")) return json({ error: "expired secret" }, 404);
        if (url.endsWith("/profile")) return json({ historyId: "200" });
        if (url.includes("/messages?")) return json({ messages: [{ id: "invoice1" }] });
        if (url.includes("/messages/invoice1")) return json({ snippet: "결제 완료", payload: { headers: [{ name: "Subject", value: "영수증" }] } });
        throw Error("unexpected request");
      } });
      const result = await collectBillingMail(oauth);
      assert.equal(result.items.length, 1);
      assert.equal(result.historyId, "200");
      assert.equal(vault.values.get("gmail-history-id"), "200");
      assert.ok(calls.some((url) => url.includes("startHistoryId=100")));
      assert.ok(calls.some((url) => url.includes("/messages?")));
      assert.ok(calls.some((url) => url.endsWith("/profile")));
    } finally { cleanup(); }
  });

  it("커서 없는 초기 동기화는 profile을 저장하고, 다음 수집에서 중복 메일을 숨기며 history 페이지를 모두 읽는다", async () => {
    const { runner, cleanup } = makeRunner("google-history-initial");
    try {
      const vault = mockVault();
      const calls: string[] = [];
      const oauth = new GoogleOAuth({ db: runner.db, get: vault.get, set: vault.set, fetch: async (input) => {
        const url = String(input); calls.push(url);
        if (url.endsWith("/token")) return json(token);
        if (url.endsWith("/profile")) return json({ historyId: "300" });
        if (url.includes("/history?")) return url.includes("pageToken=next")
          ? json({ historyId: "320", history: [{ messagesAdded: [{ message: { id: "invoice3" } }] }] })
          : json({ historyId: "320", nextPageToken: "next", history: [{ messagesAdded: [{ message: { id: "invoice2" } }] }] });
        if (url.includes("/messages?")) return json({ messages: [{ id: "invoice1" }] });
        if (url.includes("/messages/")) return json({ snippet: "결제 완료", payload: { headers: [{ name: "Subject", value: "영수증" }] } });
        throw Error("unexpected request");
      } });
      assert.deepEqual((await collectBillingMail(oauth)).items.map((item) => item.id), ["invoice1"]);
      assert.equal(vault.values.get("gmail-history-id"), "300");
      assert.ok(calls.some((url) => url.endsWith("/profile")));
      assert.deepEqual((await collectBillingMail(oauth)).items.map((item) => item.id), ["invoice2", "invoice3"]);
      assert.equal(vault.values.get("gmail-history-id"), "320");
      assert.ok(calls.some((url) => url.includes("pageToken=next")));
      assert.deepEqual((await collectBillingMail(oauth)).items, []);
    } finally { cleanup(); }
  });

  it("캘린더 제외 항목과 다음 페이지를 브리핑 건수에 반영한다", async () => {
    const { runner, cleanup } = makeRunner("google-calendar-overflow");
    try {
      const oauth = new GoogleOAuth({ db: runner.db, get: mockVault().get, fetch: async (input) => String(input).endsWith("/token")
        ? json(token) : json({ nextPageToken: "more", items: [
          { id: "a", summary: "회의", start: { date: "2026-12-10" } },
          { id: "b", summary: "OTP 123456", start: { date: "2026-12-10" } },
        ] }) });
      const calendar = await collectTodayCalendar(oauth, Date.parse("2026-12-10T09:00:00+09:00"));
      assert.equal(calendar.length, 1);
      assert.ok(buildBriefing(runner.db, Date.now(), 24, { calendar }).text.includes("오늘 일정: 2건 이상"));
    } finally { cleanup(); }
  });

  it("Gmail 후보가 20건을 넘으면 검색 결과를 먼저 싣고 남은 history를 다음 수집에서 회수한다", async () => {
    const { runner, cleanup } = makeRunner("google-gmail-overflow");
    try {
      const vault = mockVault({ "gmail-history-id": "100" });
      const historyIds = Array.from({ length: 22 }, (_, i) => `history${i + 1}`);
      const oauth = new GoogleOAuth({ db: runner.db, get: vault.get, set: vault.set, fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/token")) return json(token);
        if (url.includes("/history?")) return json({ historyId: "120", history: [{ messagesAdded: historyIds.map((id) => ({ message: { id } })) }] });
        if (url.includes("/messages?")) return json({ messages: [{ id: "searchpay" }] });
        if (url.includes("/messages/")) return json({ snippet: "결제 완료", payload: { headers: [{ name: "Subject", value: "영수증" }] } });
        throw Error(`unexpected ${url}`);
      } });
      const first = await collectBillingMail(oauth);
      assert.equal(first.items.length, 20);
      assert.equal(first.items[0]?.id, "searchpay");
      assert.equal(first.items.totalMinimum, 23);
      assert.ok(buildBriefing(runner.db, Date.now(), 24, { billing: first.items }).text.includes("구독·결제 메일: 23건 이상"));
      assert.equal(vault.values.get("gmail-history-id"), "100");
      const second = await collectBillingMail(oauth);
      assert.deepEqual(second.items.map((item) => item.id), historyIds.slice(19));
      assert.equal(vault.values.get("gmail-history-id"), "120");
    } finally { cleanup(); }
  });

  it("Google 수집 설정 오류와 5xx는 비밀 없이 운영 로그에 남긴다", async () => {
    const { runner, cleanup } = makeRunner("google-logs");
    try {
      const lines: string[] = [];
      await collectGoogleBriefing(runner.db, Date.now(), { get: mockVault().get, fetch: async (input) =>
        String(input).endsWith("/token") ? json(token) : json({ error: "private-mail-body" }, 503), log: (line) => lines.push(line) });
      assert.equal(lines.length, 2);
      assert.ok(lines.every((line) => line.includes("http_error HTTP 503") && !line.includes("private-mail-body")));
      lines.length = 0;
      const missing = mockVault(); missing.values.delete("client-secret");
      await collectGoogleBriefing(runner.db, Date.now(), { get: missing.get, log: (line) => lines.push(line) });
      assert.ok(lines.every((line) => line.includes("missing_secret") && !line.includes("secret=")));
    } finally { cleanup(); }
  });

  it("예약된 아침 브리핑은 Google 섹션을 합치고 장애 시 기존 본문을 보낸다", async () => {
    const schedules = [{ id: "morning", name: "아침 브리핑", kind: "briefing", every_minutes: 60, jitter_sec: 0, silent_token: "" }];
    const { runner, cleanup } = makeRunner("google-schedule", { EVOROUTE_GOOGLE_ENABLED: "1", EVOROUTE_SCHEDULES_JSON: JSON.stringify(schedules) });
    try {
      const now = Date.now() + 3_600_000;
      syncSchedules(runner.db, runner.cfg.schedules, now);
      const slot = (runner.db.prepare("SELECT next_run_at FROM schedules WHERE id='morning'").get() as { next_run_at: number }).next_run_at;
      const result = await executeSchedule(runner, runner.cfg.schedules[0]!, slot, { now: slot,
        collectGoogle: async () => ({ calendar: [{ id: "e", start: "09:00", summary: "팀 회의", description: "" }], billing: [] }) });
      assert.equal(result?.status, "succeeded");
      assert.ok((result?.outputSummary ?? "").includes("오늘 일정"));
      const nextSlot = (runner.db.prepare("SELECT next_run_at FROM schedules WHERE id='morning'").get() as { next_run_at: number }).next_run_at;
      const fallback = await executeSchedule(runner, runner.cfg.schedules[0]!, nextSlot, { now: nextSlot,
        collectGoogle: async () => { throw Error("offline mail body secret"); } });
      assert.equal(fallback?.status, "succeeded");
      assert.ok(!(fallback?.outputSummary ?? "").includes("secret"));
    } finally { cleanup(); }
  });

  it("calendar.create와 gmail.send는 approve 카드 이전에는 HTTP 쓰기 0건, 거절/미승인도 0건, 승인 뒤 한 번만 실행", async () => {
    const { runner, cleanup } = makeRunner("google-write", { EVOROUTE_GOOGLE_ENABLED: "1" });
    try {
      const ctx = { runner, user: "operator", channel: "local", localApproval: true };
      const calendar = invokeCapability(ctx, "calendar.create", { summary: "회의", start: "2026-12-10T09:00:00+09:00", end: "2026-12-10T10:00:00+09:00" });
      const mail = invokeCapability(ctx, "gmail.send", { to: "team@example.com", subject: "영수증", body: "내용" });
      assert.equal(calendar.kind, "approval_required");
      assert.equal(mail.kind, "approval_required");
      if (calendar.kind !== "approval_required" || mail.kind !== "approval_required") return;
      assert.equal(getInteraction(runner.db, calendar.interactionId)?.kind, "approve");
      assert.equal(getInteraction(runner.db, mail.interactionId)?.kind, "approve");
      assert.throws(() => executeApprovedCapability(ctx, calendar.interactionId), /승인되지 않은/);
      const vault = mockVault();
      let writes = 0;
      const fetcher: typeof fetch = async (input) => { if (String(input).endsWith("/token")) return json(token); writes++; return json({ id: "sent" }); };
      assert.equal(await processApprovedGoogleWrites(runner.db, { fetch: fetcher, get: vault.get }), 0);
      assert.equal(writes, 0);
      const denied = decideInteraction(runner, { id: mail.interactionId, action: "deny", decidedBy: "operator", source: "web" });
      assert.equal(denied.ok, true);
      assert.equal(await processApprovedGoogleWrites(runner.db, { fetch: fetcher, get: vault.get }), 0);
      const approved = decideInteraction(runner, { id: calendar.interactionId, action: "approve", decidedBy: "operator", source: "web" });
      assert.equal(approved.ok, true);
      assert.equal(writes, 0);
      assert.equal(await processApprovedGoogleWrites(runner.db, { fetch: fetcher, get: vault.get }), 1);
      assert.equal(writes, 1);
      assert.equal(await processApprovedGoogleWrites(runner.db, { fetch: fetcher, get: vault.get }), 0);
      assert.equal(vault.values.get("refresh-token"), "refresh");
      const anotherMail = invokeCapability(ctx, "gmail.send", { to: "team@example.com", subject: "알림", body: "본문" });
      assert.equal(anotherMail.kind, "approval_required");
      if (anotherMail.kind !== "approval_required") return;
      assert.equal(decideInteraction(runner, { id: anotherMail.interactionId, action: "approve", decidedBy: "operator", source: "web" }).ok, true);
      assert.equal(await processApprovedGoogleWrites(runner.db, { fetch: fetcher, get: vault.get }), 1);
      assert.equal(writes, 2);
    } finally { cleanup(); }
  });

  it("승인된 메일의 MIME raw는 한국어 제목과 본문을 RFC 형식으로 인코딩한다", async () => {
    const { runner, cleanup } = makeRunner("google-mime", { EVOROUTE_GOOGLE_ENABLED: "1" });
    try {
      const ctx = { runner, user: "operator", channel: "local", localApproval: true };
      const proposal = invokeCapability(ctx, "gmail.send", { to: "team@example.com", subject: "회의 안내", body: "안녕하세요. 회의는 오후입니다." });
      assert.equal(proposal.kind, "approval_required");
      if (proposal.kind !== "approval_required") return;
      assert.equal(decideInteraction(runner, { id: proposal.interactionId, action: "approve", decidedBy: "operator", source: "web" }).ok, true);
      let mime = "";
      const vault = mockVault();
      await processApprovedGoogleWrites(runner.db, { get: vault.get, fetch: async (input, init) => {
        if (String(input).endsWith("/token")) return json(token);
        assert.equal(init?.method, "POST");
        const raw = (JSON.parse(String(init?.body)) as { raw: string }).raw;
        mime = Buffer.from(raw, "base64url").toString("utf8");
        return json({ id: "sent" });
      } });
      assert.match(mime, /MIME-Version: 1\.0\r\n/);
      assert.match(mime, /Content-Type: text\/plain; charset=UTF-8\r\n/);
      const subject = mime.match(/Subject: =\?UTF-8\?B\?([^?]+)\?=/)?.[1];
      assert.equal(Buffer.from(subject ?? "", "base64").toString("utf8"), "회의 안내");
      assert.equal(Buffer.from(mime.split("\r\n\r\n")[1] ?? "", "base64").toString("utf8"), "안녕하세요. 회의는 오후입니다.");
    } finally { cleanup(); }
  });

  it("발송 전 비밀 누락과 invalid_grant는 승인된 쓰기를 소진하지 않는다", async () => {
    const { runner, cleanup } = makeRunner("google-preflight", { EVOROUTE_GOOGLE_ENABLED: "1" });
    try {
      const ctx = { runner, user: "operator", channel: "local", localApproval: true };
      const ids: string[] = [];
      for (const subject of ["첫째", "둘째"]) {
        const p = invokeCapability(ctx, "gmail.send", { to: "team@example.com", subject, body: "본문" });
        assert.equal(p.kind, "approval_required");
        if (p.kind !== "approval_required") return;
        ids.push(p.interactionId);
        assert.equal(decideInteraction(runner, { id: p.interactionId, action: "approve", decidedBy: "operator", source: "web" }).ok, true);
      }
      let posts = 0;
      const failedVault = mockVault(); failedVault.values.delete("client-secret");
      assert.equal(await processApprovedGoogleWrites(runner.db, { get: failedVault.get, fetch: async () => { posts++; return json(token); } }), 0);
      assert.equal(posts, 0);
      assert.equal((runner.db.prepare("SELECT count(*) AS n FROM events WHERE type='google.write.started'").get() as { n: number }).n, 0);
      const vault = mockVault();
      const invalid = async () => json({ error: "invalid_grant" }, 400);
      assert.equal(await processApprovedGoogleWrites(runner.db, { get: vault.get, fetch: invalid }), 0);
      assert.equal(await processApprovedGoogleWrites(runner.db, { get: vault.get, fetch: invalid }), 0);
      assert.equal((runner.db.prepare("SELECT count(*) AS n FROM events WHERE type='google.write.finished'").get() as { n: number }).n, 0);
      assert.equal(ids.length, 2);
    } finally { cleanup(); }
  });

  it("발송 전 missing_secret가 해결되면 동일 승인 건을 한 번만 보낸다", async () => {
    const recovered = makeRunner("google-preflight-retry", { EVOROUTE_GOOGLE_ENABLED: "1" });
    try {
      const ctx = { runner: recovered.runner, user: "operator", channel: "local", localApproval: true };
      const p = invokeCapability(ctx, "gmail.send", { to: "team@example.com", subject: "복구", body: "본문" });
      assert.equal(p.kind, "approval_required");
      if (p.kind !== "approval_required") return;
      decideInteraction(recovered.runner, { id: p.interactionId, action: "approve", decidedBy: "operator", source: "web" });
      let posts = 0;
      const missing = mockVault(); missing.values.delete("refresh-token");
      assert.equal(await processApprovedGoogleWrites(recovered.runner.db, { get: missing.get, fetch: async () => { posts++; return json(token); } }), 0);
      assert.equal(posts, 0);
      assert.equal(await processApprovedGoogleWrites(recovered.runner.db, { get: mockVault().get, fetch: async (input) => {
        if (!String(input).endsWith("/token")) posts++;
        return String(input).endsWith("/token") ? json(token) : json({ id: "sent" });
      } }), 1);
      assert.equal(posts, 1);
      assert.equal(await processApprovedGoogleWrites(recovered.runner.db, { get: mockVault().get, fetch: async () => { posts++; return json(token); } }), 0);
      assert.equal(posts, 1);
    } finally { recovered.cleanup(); }
  });

  it("Google 쓰기 폴러는 발송 전 실패를 백오프하고 틱을 막지 않으며 복구 뒤 지연을 초기화한다", async () => {
    const { runner, cleanup } = makeRunner("google-write-backoff", { EVOROUTE_GOOGLE_ENABLED: "1" });
    try {
      const ctx = { runner, user: "operator", channel: "local", localApproval: true };
      const approve = (subject: string) => {
        const p = invokeCapability(ctx, "gmail.send", { to: "team@example.com", subject, body: "본문" });
        assert.equal(p.kind, "approval_required");
        if (p.kind !== "approval_required") throw Error("approval expected");
        assert.equal(decideInteraction(runner, { id: p.interactionId, action: "approve", decidedBy: "operator", source: "web" }).ok, true);
      };
      approve("첫째");
      let time = 1_000;
      let vaultCalls = 0;
      let tokenPosts = 0;
      let sends = 0;
      let tokenReady = false;
      const lines: string[] = [];
      const vault = mockVault();
      const poller = new GoogleWritePoller(runner.db, {
        now: () => time,
        log: (line) => lines.push(line),
        get: async (service, account) => { vaultCalls++; return vault.get(service, account); },
        fetch: async (input) => {
          if (String(input).endsWith("/token")) { tokenPosts++; return tokenReady ? json(token) : json({ error: "invalid_client" }, 400); }
          sends++; return json({ id: "sent" });
        },
      });
      poller.tick(); // A pending token POST must not hold up the caller's tick.
      await poller.drain();
      assert.deepEqual([vaultCalls, tokenPosts, sends, lines.length], [3, 1, 0, 1]);
      for (let i = 0; i < 50; i++) { time += 500; poller.tick(); }
      await poller.drain();
      assert.deepEqual([vaultCalls, tokenPosts, sends, lines.length], [3, 1, 0, 1]);
      time = 31_000;
      poller.tick(); await poller.drain();
      assert.deepEqual([vaultCalls, tokenPosts, sends, lines.length], [6, 2, 0, 2]);
      time = 90_999;
      poller.tick(); await poller.drain();
      assert.deepEqual([vaultCalls, tokenPosts, sends, lines.length], [6, 2, 0, 2]);
      tokenReady = true;
      time = 91_000;
      poller.tick(); await poller.drain();
      assert.deepEqual([vaultCalls, tokenPosts, sends, lines.length], [9, 3, 1, 2]);
      poller.tick(); await poller.drain();
      assert.equal(sends, 1);
      approve("둘째");
      tokenReady = false;
      poller.tick(); await poller.drain();
      assert.equal(tokenPosts, 4);
      time += 29_999;
      poller.tick(); await poller.drain();
      assert.equal(tokenPosts, 4);
      time++;
      tokenReady = true;
      poller.tick(); await poller.drain();
      assert.equal(sends, 2);
      poller.tick(); await poller.drain();
      assert.equal(sends, 2);
      assert.equal(lines.length, 3);
      assert.equal((runner.db.prepare("SELECT count(*) AS n FROM events WHERE type='google.write.started'").get() as { n: number }).n, 2);
    } finally { cleanup(); }
  });

  it("짧은 수명의 사전 확보 토큰도 started 뒤 다시 갱신하지 않는다", async () => {
    const { runner, cleanup } = makeRunner("google-short-token", { EVOROUTE_GOOGLE_ENABLED: "1" });
    try {
      const ctx = { runner, user: "operator", channel: "local", localApproval: true };
      const p = invokeCapability(ctx, "gmail.send", { to: "team@example.com", subject: "안내", body: "본문" });
      assert.equal(p.kind, "approval_required");
      if (p.kind !== "approval_required") return;
      decideInteraction(runner, { id: p.interactionId, action: "approve", decidedBy: "operator", source: "web" });
      let refreshes = 0;
      let posts = 0;
      assert.equal(await processApprovedGoogleWrites(runner.db, { get: mockVault().get, fetch: async (input) => {
        if (String(input).endsWith("/token")) { refreshes++; return json({ ...token, expires_in: 1 }); }
        posts++; return json({ id: "sent" });
      } }), 1);
      assert.equal(refreshes, 1);
      assert.equal(posts, 1);
    } finally { cleanup(); }
  });

  it("Google POST 실패는 재전송하지 않고 승인자에게 실패 안내를 큐에 남긴다", async () => {
    const { runner, cleanup } = makeRunner("google-send-fail", { EVOROUTE_GOOGLE_ENABLED: "1" });
    try {
      const ctx = { runner, user: "operator", channel: "local", localApproval: true };
      const p = invokeCapability(ctx, "gmail.send", { to: "team@example.com", subject: "안내", body: "본문" });
      assert.equal(p.kind, "approval_required");
      if (p.kind !== "approval_required") return;
      decideInteraction(runner, { id: p.interactionId, action: "approve", decidedBy: "operator", source: "web" });
      runner.db.prepare("UPDATE interactions SET slack_channel='C123', slack_ts='1234567890.123456' WHERE id=?").run(p.interactionId);
      let posts = 0;
      const fetcher: typeof fetch = async (input) => {
        if (String(input).endsWith("/token")) return json(token);
        posts++;
        return json({ error: "private-mail-body" }, 503);
      };
      assert.equal(await processApprovedGoogleWrites(runner.db, { get: mockVault().get, fetch: fetcher }), 1);
      assert.equal(await processApprovedGoogleWrites(runner.db, { get: mockVault().get, fetch: fetcher }), 0);
      assert.equal(posts, 1);
      const finished = runner.db.prepare("SELECT data_json FROM events WHERE type='google.write.finished'").get() as { data_json: string };
      assert.deepEqual(JSON.parse(finished.data_json), { interactionId: p.interactionId, status: "failed", code: "http_error" });
      const notice = runner.db.prepare("SELECT data_json FROM events WHERE type='slack.pending' AND json_extract(data_json,'$.kind')='mention'").get() as { data_json: string };
      const data = JSON.parse(notice.data_json) as { user: string; text: string };
      assert.equal(data.user, "operator");
      assert.ok(data.text.includes("실패") && !data.text.includes("private-mail-body"));
    } finally { cleanup(); }
  });

  it("승인 후 입력 변조와 잘못된 수신자·CRLF는 Google POST 전에 거절한다", async () => {
    const { runner, cleanup } = makeRunner("google-tamper", { EVOROUTE_GOOGLE_ENABLED: "1" });
    try {
      const ctx = { runner, user: "operator", channel: "local", localApproval: true };
      for (const to of ["a@b.com,z", "Foo<evil@x.com>"]) {
        assert.throws(() => invokeCapability(ctx, "gmail.send", { to, subject: "제목", body: "본문" }), /형식 오류/);
      }
      assert.throws(() => invokeCapability(ctx, "gmail.send", { to: "a@b.com", subject: "ok\r\nBcc: evil@x.com", body: "본문" }), /형식 오류/);
      const p = invokeCapability(ctx, "gmail.send", { to: "a@b.com", subject: "제목", body: "본문" });
      assert.equal(p.kind, "approval_required");
      if (p.kind !== "approval_required") return;
      decideInteraction(runner, { id: p.interactionId, action: "approve", decidedBy: "operator", source: "web" });
      const row = runner.db.prepare("SELECT payload_json FROM interactions WHERE id=?").get(p.interactionId) as { payload_json: string };
      const payload = JSON.parse(row.payload_json) as { meta: { input: { subject: string } } };
      payload.meta.input.subject = "변조";
      runner.db.prepare("UPDATE interactions SET payload_json=? WHERE id=?").run(JSON.stringify(payload), p.interactionId);
      let calls = 0;
      assert.equal(await processApprovedGoogleWrites(runner.db, { get: mockVault().get, fetch: async () => { calls++; return json(token); } }), 1);
      assert.equal(calls, 0);
      assert.equal((runner.db.prepare("SELECT json_extract(data_json,'$.code') AS code FROM events WHERE type='google.write.finished'").get() as { code: string }).code, "invalid_approved_input");
    } finally { cleanup(); }
  });
});
