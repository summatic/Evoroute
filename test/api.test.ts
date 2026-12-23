import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { ApiServer, SSE_WRITE_BUDGET } from "../src/daemon/api.js";
import { ensureToken, readToken, tokenMatches, tokenPath } from "../src/daemon/auth.js";
import { Daemon } from "../src/daemon/daemon.js";
import { type FileIdent, type LogChunk, LogFollower, type LogSource } from "../src/daemon/log-tail.js";
import { createTermLog } from "../src/runner/runner.js";
import { appendEvent, openDb } from "../src/db/db.js";
import { registerWorkflow } from "../src/workflow/registry.js";
import { makeRunner, waitFor } from "./helpers.js";

/** c2: 로컬 API의 Host 검사, 쓰기 토큰(600), 접수·취소·조회, SSE 이어받기. 모두 임시 EVOROUTE_HOME과 임의 포트. */

const WF = `
id: hello
version: 1
description: 인사
inputs:
  name: { type: string, required: true, description: 이름 }
  loud: { type: boolean, default: false }
steps:
  - id: greet
    prompt: "SAY hi {{inputs.name}}"
    verify: [output_nonempty]
`;

interface Raw {
  status: number;
  headers: string;
  body: string;
}

/** 헤더를 그대로 보내는 HTTP/1.1 요청(Host 누락·중복·absolute-form을 만들 수 있게). */
function raw(port: number, head: string, body = ""): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1");
    let buf = "";
    sock.on("data", (b) => (buf += b.toString()));
    sock.on("error", reject);
    sock.on("end", () => {
      const [h, ...rest] = buf.split("\r\n\r\n");
      resolve({ status: Number(/^HTTP\/1\.[01] (\d{3})/.exec(h ?? "")?.[1] ?? 0), headers: h ?? "", body: rest.join("\r\n\r\n") });
    });
    sock.write(`${head.replace(/\n/g, "\r\n")}\r\nConnection: close\r\n${body ? `Content-Length: ${Buffer.byteLength(body)}\r\n` : ""}\r\n${body}`);
  });
}

/**
 * 읽기 API도 인증을 요구한다(dashboard 노드). 테스트의 GET·SSE는 인증 헤더를 따로 주지 않으면 이 토큰을 붙인다.
 * 쓰기(POST)는 토큰 요구 자체를 검사하므로 붙이지 않는다.
 */
let authToken = "x".repeat(64);
const hasAuth = (h: Record<string, string> = {}) => Object.keys(h).some((k) => ["x-evoroute-token", "authorization", "cookie"].includes(k.toLowerCase()));

function req(port: number, method: string, p: string, o: { headers?: Record<string, string>; body?: unknown } = {}): Promise<{ status: number; json: Record<string, unknown> }> {
  if (method === "GET" && !hasAuth(o.headers)) o = { ...o, headers: { ...o.headers, "x-evoroute-token": authToken } };
  return new Promise((resolve, reject) => {
    const text = o.body === undefined ? "" : typeof o.body === "string" ? o.body : JSON.stringify(o.body);
    const r = http.request({ host: "127.0.0.1", port, method, path: p, agent: false, headers: { ...(text ? { "content-type": "application/json" } : {}), ...o.headers } }, (res) => {
      let out = "";
      res.on("data", (b: Buffer) => (out += b.toString()));
      res.on("end", () => resolve({ status: res.statusCode!, json: out ? (JSON.parse(out) as Record<string, unknown>) : {} }));
    });
    r.on("error", reject);
    r.end(text);
  });
}

interface SseEvent {
  id?: string;
  event?: string;
  data?: string;
}

/** 작은 SSE 클라이언트: 받은 이벤트·주석을 모은다. */
function sse(port: number, p: string, headers: Record<string, string> = {}) {
  if (!hasAuth(headers)) headers = { ...headers, "x-evoroute-token": authToken };
  const events: SseEvent[] = [];
  const comments: string[] = [];
  let status = 0;
  let buf = "";
  const r = http.request({ host: "127.0.0.1", port, path: p, agent: false, headers }, (res) => {
    status = res.statusCode!;
    res.setEncoding("utf8"); // TCP 조각 경계에 걸친 글자를 깨뜨리지 않게 스트림으로 디코딩한다
    res.on("data", (b: string) => {
      buf += b;
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev: SseEvent = {};
        for (const line of block.split("\n")) {
          if (line.startsWith(":")) comments.push(line.slice(1).trim());
          else if (line.startsWith("id: ")) ev.id = line.slice(4);
          else if (line.startsWith("event: ")) ev.event = line.slice(7);
          else if (line.startsWith("data: ")) ev.data = line.slice(6);
        }
        if (ev.data !== undefined) events.push(ev);
      }
    });
  });
  r.on("error", () => {});
  r.end();
  return {
    events,
    comments,
    status: () => status,
    close: () => r.destroy(),
    /** 마지막으로 받은 id(브라우저의 lastEventId: data 없는 id 블록도 포함) */
    lastId: () => {
      const all = [...events].reverse().find((e) => e.id !== undefined)?.id;
      return all;
    },
  };
}

describe("c2: 로컬 HTTP API", () => {
  let ctx: ReturnType<typeof makeRunner>;
  let api: ApiServer;
  let port: number;
  let token: string;

  before(async () => {
    ctx = makeRunner("api", { EVOROUTE_LADDER: "fake", EVOROUTE_SLACK_ALLOWED_USERS: "U0TEST9", EVOROUTE_SLACK_ALLOWED_CHANNELS: "C0TEST9" });
    assert.ok(registerWorkflow(ctx.runner.db, { yaml: WF, files: {} }).ok);
    token = ensureToken(ctx.home).token;
    authToken = token;
    // 스케줄러 없이 API만: 접수한 미션은 queued로 남는다
    api = new ApiServer({ runner: ctx.runner, token, version: "test", port: 0, keepaliveMs: 200, pollMs: 50 });
    port = await api.listen();
  });
  after(async () => {
    await api.close();
    ctx.cleanup();
  });

  it("c2: Host가 127.0.0.1:<port>·localhost:<port>가 아니면 거부한다(누락·중복·다른 포트·absolute-form·다른 Origin)", async () => {
    assert.equal((await raw(port, `GET /api/health HTTP/1.1\nHost: 127.0.0.1:${port}`)).status, 200);
    assert.equal((await raw(port, `GET /api/health HTTP/1.1\nHost: LOCALHOST:${port}`)).status, 200);
    for (const host of ["evil.example", `evil.example:${port}`, `127.0.0.1:${port + 1}`, "127.0.0.1", `localhost.:${port}`, `127.0.0.1:${port}.evil.example`, `[::1]:${port}`]) {
      const r = await raw(port, `GET /api/health HTTP/1.1\nHost: ${host}`);
      assert.equal(r.status, 421, `Host ${host}: ${r.headers}`);
      assert.match(r.body, /bad_host/);
    }
    const none = await raw(port, "GET /api/health HTTP/1.0");
    assert.equal(none.status, 421, "Host 없음");
    const dup = await raw(port, `GET /api/health HTTP/1.1\nHost: 127.0.0.1:${port}\nHost: evil.example`);
    assert.ok(dup.status >= 400 && dup.status < 500, `Host 중복: ${dup.status}`);
    const absolute = await raw(port, `GET http://evil.example/api/health HTTP/1.1\nHost: 127.0.0.1:${port}`);
    assert.equal(absolute.status, 400);
    const slashes = await raw(port, `GET //evil.example/api/health HTTP/1.1\nHost: 127.0.0.1:${port}`);
    assert.equal(slashes.status, 400);
    const origin = await req(port, "POST", "/api/missions", { headers: { "x-evoroute-token": token, origin: "http://evil.example" }, body: { workflow: "hello", inputs: { name: "x" } } });
    assert.equal(origin.status, 403);
    const sameOrigin = await req(port, "GET", "/api/health", { headers: { host: `localhost:${port}`, origin: `http://localhost:${port}` } });
    assert.equal(sameOrigin.status, 200);
  });

  it("c2: 토큰 파일은 600이고 쓰기 요청은 토큰을 요구한다(상수 시간 비교)", async () => {
    const st = fs.statSync(tokenPath(ctx.home));
    assert.equal(st.mode & 0o777, 0o600);
    assert.equal(readToken(ctx.home), token);
    assert.match(token, /^[0-9a-f]{64}$/);
    const body = { workflow: "hello", inputs: { name: "x" } };
    assert.equal((await req(port, "POST", "/api/missions", { body })).status, 401);
    assert.equal((await req(port, "POST", "/api/missions", { body, headers: { "x-evoroute-token": token.slice(0, -1) + (token.endsWith("0") ? "1" : "0") } })).status, 401);
    assert.equal((await req(port, "POST", "/api/missions", { body, headers: { "x-evoroute-token": "" } })).status, 401);
    assert.equal((await req(port, "POST", "/api/missions/m_1/cancel", {})).status, 401);
    const textPlain = await req(port, "POST", "/api/missions", { body: JSON.stringify(body), headers: { "x-evoroute-token": token, "content-type": "text/plain" } });
    assert.equal(textPlain.status, 415, "폼 같은 단순 요청 형식은 받지 않는다");
    const bearer = await req(port, "POST", "/api/missions", { body, headers: { authorization: `Bearer ${token}` } });
    assert.equal(bearer.status, 201);
    assert.equal(tokenMatches(token, token), true);
    assert.equal(tokenMatches(token, `${token}x`), false);
    assert.equal(tokenMatches(token, undefined), false);
  });

  it("c2: POST /api/missions는 queued로 접수하고 GET 목록·상세가 보이며, 잘못된 입력은 422, 상한은 429와 사유", async () => {
    const h = { "x-evoroute-token": token };
    const ok = await req(port, "POST", "/api/missions", { headers: h, body: { workflow: "hello", inputs: { name: "ann", loud: true }, source: "slack", slack: { channel: "C0TEST9", thread_ts: "9.9", user: "U0TEST9" } } });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.status, "queued");
    const id = String(ok.json.id);
    const one = await req(port, "GET", `/api/missions/${id}`);
    assert.equal(one.status, 200);
    const m = one.json.mission as Record<string, unknown>;
    assert.equal(m.status, "queued");
    assert.equal(m.source, "slack");
    assert.equal(m.slack_thread_ts, "9.9");
    assert.deepEqual(m.inputs, { name: "ann", loud: "true" });
    assert.equal("runner_token" in m, false);
    assert.ok(Number(m.queue_position) >= 1);
    const steps = one.json.steps as { step_id: string; status: string; attempts: unknown[] }[];
    assert.deepEqual(steps.map((s) => [s.step_id, s.status, s.attempts.length]), [["greet", "pending", 0]]);

    const list = await req(port, "GET", "/api/missions?status=queued&limit=1");
    assert.equal(list.status, 200);
    const page = list.json.missions as { id: string; status: string }[];
    assert.equal(page.length, 1);
    assert.equal(page[0]!.id, id, "최근 것부터");
    assert.ok(list.json.next_cursor);
    const next = await req(port, "GET", `/api/missions?status=queued&limit=1&cursor=${String(list.json.next_cursor)}`);
    assert.notEqual((next.json.missions as { id: string }[])[0]!.id, id);
    assert.equal((await req(port, "GET", "/api/missions?limit=0")).status, 400);
    assert.equal((await req(port, "GET", "/api/missions/m_19990101_0001")).status, 404);

    const bad = await req(port, "POST", "/api/missions", { headers: h, body: { workflow: "hello", inputs: {} } });
    assert.equal(bad.status, 422);
    assert.deepEqual(bad.json.errors, ["inputs.name: 필수 입력이 없습니다 (name=<값>)"]);
    const badSlack = await req(port, "POST", "/api/missions", { headers: h, body: { workflow: "hello", inputs: { name: "ann" }, source: "slack", slack: { channel: "C0FORBIDDEN", user: "U0TEST9" } } });
    assert.equal(badSlack.status, 422);
    assert.match(String(badSlack.json.message), /허용 목록/);
    assert.equal((await req(port, "POST", "/api/missions", { headers: h, body: { workflow: "hello", extra: 1 } })).status, 400);
    assert.equal((await req(port, "POST", "/api/missions", { headers: h, body: "{nope" })).status, 400);

    const saved = ctx.runner.cfg.limits.max_missions_per_hour;
    ctx.runner.cfg.limits.max_missions_per_hour = 1;
    try {
      const limited = await req(port, "POST", "/api/missions", { headers: h, body: { workflow: "hello", inputs: { name: "z" } } });
      assert.equal(limited.status, 429);
      assert.equal(limited.json.error, "limit");
      assert.match(String(limited.json.message), /max_missions_per_hour/);
    } finally {
      ctx.runner.cfg.limits.max_missions_per_hour = saved;
    }
  });

  it("POST hold와 release는 거듭 보내도 되고, 끝난 미션은 409, 없는 미션은 404", async () => {
    const h = { "x-evoroute-token": token };
    const s = await req(port, "POST", "/api/missions", { headers: h, body: { workflow: "hello", inputs: { name: "c" } } });
    const id = String(s.json.id);
    for (const [action, held] of [["hold", true], ["hold", true], ["release", false], ["release", false]] as const) {
      const r = await req(port, "POST", `/api/missions/${id}/${action}`, { headers: h });
      assert.deepEqual([r.status, r.json], [200, { id, status: "queued", held }]);
      const m = (await req(port, "GET", `/api/missions/${id}`, { headers: h })).json.mission as { held_at: number | null };
      assert.equal(m.held_at !== null, held);
    }
    await req(port, "POST", `/api/missions/${id}/cancel`, { headers: h });
    assert.equal((await req(port, "POST", `/api/missions/${id}/hold`, { headers: h })).status, 409);
    assert.equal((await req(port, "POST", "/api/missions/m_19990101_0001/hold", { headers: h })).status, 404);
  });

  it("c2: POST cancel은 queued를 canceled로 닫고, 끝난 미션은 409, 없는 미션은 404", async () => {
    const h = { "x-evoroute-token": token };
    const s = await req(port, "POST", "/api/missions", { headers: h, body: { workflow: "hello", inputs: { name: "c" } } });
    const id = String(s.json.id);
    const c = await req(port, "POST", `/api/missions/${id}/cancel`, { headers: h });
    assert.deepEqual([c.status, c.json], [200, { id, status: "canceled" }]);
    const m = await req(port, "GET", `/api/missions/${id}`);
    assert.equal((m.json.mission as { status: string }).status, "canceled");
    assert.equal((await req(port, "POST", `/api/missions/${id}/cancel`, { headers: h })).status, 409);
    assert.equal((await req(port, "POST", "/api/missions/m_19990101_0001/cancel", { headers: h })).status, 404);
    assert.equal((await req(port, "GET", `/api/missions/${id}/cancel`)).status, 405);
  });

  it("GET /api/workflows는 등록된 워크플로우의 id·version·inputs를 돌려주고 /api/health는 인증 없이 버전과 대기열 길이를 준다", async () => {
    const w = await req(port, "GET", "/api/workflows");
    assert.equal(w.status, 200);
    const [hello] = w.json.workflows as { id: string; version: number; latest: boolean; description: string; inputs: unknown[]; steps: unknown[] }[];
    assert.equal(hello!.id, "hello");
    assert.equal(hello!.version, 1);
    assert.equal(hello!.latest, true);
    assert.equal(hello!.description, "인사");
    assert.deepEqual(hello!.inputs, [
      { name: "name", type: "string", required: true, default: null, description: "이름" },
      { name: "loud", type: "boolean", required: false, default: false, description: null },
    ]);
    assert.deepEqual(hello!.steps, [{ id: "greet", depends_on: [] }]);
    const health = await req(port, "GET", "/api/health");
    assert.equal(health.json.version, "test");
    assert.equal(typeof (health.json.queue as { queued: number }).queued, "number");
    assert.equal((await req(port, "GET", "/api/nope")).status, 404);
    assert.equal((await req(port, "GET", "/")).status, 404, "화면은 dashboard 노드가 staticHandler로 붙인다");
  });

  it("c2: SSE는 events.seq를 id로 보내고, Last-Event-ID로 다시 붙으면 그 다음부터 빠짐·겹침 없이 이어 보내며 keepalive를 보낸다", async () => {
    const h = { "x-evoroute-token": token };
    const first = sse(port, "/api/stream?logs=0");
    await waitFor(() => first.status() === 200, 5_000);
    const s1 = await req(port, "POST", "/api/missions", { headers: h, body: { workflow: "hello", inputs: { name: "s1" } } });
    const id1 = String(s1.json.id);
    await waitFor(() => first.events.some((e) => e.event === "mission.updated" && JSON.parse(e.data!).type === "mission.queued" && JSON.parse(e.data!).mission_id === id1), 5_000);
    await waitFor(() => first.comments.includes("keepalive"), 5_000);
    const seen1 = first.events.map((e) => Number(e.id));
    const created = first.events.find((e) => JSON.parse(e.data!).type === "mission.created")!;
    assert.equal(created.event, "mission.updated");
    assert.equal(JSON.parse(created.data!).seq, Number(created.id), "이벤트 ID는 events.seq");
    assert.ok(first.events.some((e) => e.event === "step.updated" && JSON.parse(e.data!).type === "step.pending"));
    const last = first.lastId()!;
    first.close();

    // 끊긴 사이에 일어난 일
    await req(port, "POST", `/api/missions/${id1}/cancel`, { headers: h });
    const s2 = await req(port, "POST", "/api/missions", { headers: h, body: { workflow: "hello", inputs: { name: "s2" } } });
    const id2 = String(s2.json.id);

    const second = sse(port, "/api/stream?logs=0", { "last-event-id": last });
    await waitFor(() => second.events.some((e) => JSON.parse(e.data!).type === "mission.queued" && JSON.parse(e.data!).mission_id === id2), 5_000);
    const got = second.events.map((e) => Number(e.id));
    const expected = (ctx.runner.db.prepare("SELECT seq, type FROM events WHERE seq > ? ORDER BY seq").all(Number(last)) as { seq: number; type: string }[])
      .filter((r) => /^(mission|step|verify|workspace|attempt|agent)\./.test(r.type)).map((r) => r.seq);
    assert.deepEqual(got.slice(0, expected.length), expected, "Last-Event-ID 다음 이벤트를 순서대로 빠짐없이");
    assert.equal(new Set(got).size, got.length, "겹침 없음");
    assert.ok(got.every((n) => !seen1.includes(n)), "이미 받은 이벤트를 다시 보내지 않는다");
    assert.ok(second.events.some((e) => JSON.parse(e.data!).type === "mission.canceled" && JSON.parse(e.data!).mission_id === id1), "끊긴 사이의 취소도 받는다");
    second.close();

    const bad = await req(port, "GET", "/api/stream", { headers: { "last-event-id": "abc" } });
    assert.equal(bad.status, 400);
    // 쿼리 after=도 같은 뜻(Last-Event-ID를 못 보내는 클라이언트용)
    const third = sse(port, `/api/stream?logs=0&after=${last}`);
    await waitFor(() => third.events.length >= expected.length, 5_000);
    assert.deepEqual(third.events.slice(0, expected.length).map((e) => Number(e.id)), expected);
    third.close();
  });
});

describe("c2: 데몬 안의 API(실행·취소·토큰 파일)", () => {
  it("데몬이 실행한 미션의 상세에 단계·attempt·검증·라우팅 이력이 보이고, SSE로 attempt.state와 log.append가 온다", async (t) => {
    const ctx = makeRunner("api-daemon", { EVOROUTE_LADDER: "fake-arg,fake" });
    assert.ok(registerWorkflow(ctx.runner.db, { yaml: WF.replace('"SAY hi {{inputs.name}}"', "|\n      SLEEP 1\n      SAY hi {{inputs.name}}"), files: {} }).ok);
    ctx.runner.db.prepare("INSERT INTO agent_health (agent,state,checked_at) VALUES ('fake-arg','unavailable',?)").run(Date.now());
    const daemon = new Daemon(ctx.runner, { port: 0, concurrency: 1, tickMs: 100, pollMs: 50 });
    t.after(async () => {
      await daemon.stop("test");
      await daemon.drain();
      ctx.cleanup();
    });
    const started = await daemon.start();
    assert.ok(started.ok);
    const port = started.port;
    const token = readToken(ctx.home)!;
    authToken = token;
    assert.equal(fs.statSync(tokenPath(ctx.home)).mode & 0o777, 0o600, "데몬이 처음 시작할 때 600으로 만든다");
    const stream = sse(port, "/api/stream");
    await waitFor(() => stream.status() === 200, 5_000);
    const s = await req(port, "POST", "/api/missions", { headers: { "x-evoroute-token": token }, body: { workflow: "hello", inputs: { name: "d" } } });
    assert.equal(s.status, 201);
    const id = String(s.json.id);
    await waitFor(() => (ctx.runner.db.prepare("SELECT status FROM missions WHERE id=?").get(id) as { status: string }).status === "succeeded", 20_000);
    const detail = await req(port, "GET", `/api/missions/${id}`);
    const [step] = detail.json.steps as { status: string; attempts: { status: string; route_decision_id: string; verifications: { type: string; verdict: string }[] }[] }[];
    assert.equal(step!.status, "succeeded");
    assert.equal(step!.attempts[0]!.status, "succeeded");
    assert.deepEqual(step!.attempts[0]!.verifications.map((v) => `${v.type}:${v.verdict}`), ["exit_code:pass", "output_nonempty:pass"]);
    const [decision] = detail.json.route_decisions as { id: string; chosen_agent: string; decided_by: string; reason: string; candidates: { agent: string; excluded: string[] }[] }[];
    assert.deepEqual([decision!.id, decision!.chosen_agent, decision!.decided_by, decision!.reason],
      [step!.attempts[0]!.route_decision_id, "fake", "rule", "first"]);
    assert.deepEqual(decision!.candidates.map((c) => [c.agent, c.excluded]), [["fake-arg", ["unavailable"]], ["fake", []]]);
    const shown = spawnSync(process.execPath, [ctx.runner.cfg.cliPath, "show", id], {
      encoding: "utf8", env: { ...process.env, EVOROUTE_HOME: ctx.home, HOME: ctx.runner.cfg.userHome },
    });
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, /라우팅 .* rule\/first → fake/);
    assert.match(shown.stdout, /fake-arg: unavailable/);
    await waitFor(() => stream.events.some((e) => e.event === "mission.updated" && JSON.parse(e.data!).type === "mission.succeeded"), 5_000);
    assert.ok(stream.events.some((e) => e.event === "attempt.state" && JSON.parse(e.data!).type === "attempt.running"));
    assert.ok(stream.events.some((e) => e.event === "log.append" && e.id === undefined && JSON.parse(e.data!).mission_id === id), "term.log 증분은 id 없이 보낸다");
    const health = await req(port, "GET", "/api/health");
    assert.equal(health.json.pid, process.pid);
    stream.close();
  });

  it("넓은 권한의 토큰 파일은 새 토큰으로 바꾸고, 심볼릭 링크면 데몬을 시작하지 않는다", async (t) => {
    const ctx = makeRunner("api-perm");
    t.after(() => ctx.cleanup());
    const file = tokenPath(ctx.home);
    fs.writeFileSync(file, `${"a".repeat(64)}\n`, { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    const r = ensureToken(ctx.home);
    assert.equal(r.rotated, true);
    assert.notEqual(r.token, "a".repeat(64));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(ensureToken(ctx.home), { token: r.token, created: false, rotated: false }, "다시 시작해도 같은 토큰");

    fs.rmSync(file);
    const target = path.join(ctx.home, "elsewhere");
    fs.writeFileSync(target, `${"b".repeat(64)}\n`, { mode: 0o600 });
    fs.symlinkSync(target, file);
    const daemon = new Daemon(ctx.runner, { port: 0, concurrency: 1 });
    await assert.rejects(daemon.start(), /심볼릭 링크/);
    assert.equal((ctx.runner.db.prepare("SELECT count(*) AS n FROM daemon_lease").get() as { n: number }).n, 0, "실패하면 데몬 실행권을 놓는다");
  });

  it("동시에 여러 번 만들어도 토큰은 하나로 정해진다", () => {
    const ctx = makeRunner("api-race");
    try {
      const tokens = new Set(Array.from({ length: 5 }, () => ensureToken(ctx.home).token));
      assert.equal(tokens.size, 1);
      assert.deepEqual(fs.readdirSync(ctx.home).filter((f) => f.endsWith(".tmp")), [], "임시 파일을 남기지 않는다");
    } finally {
      ctx.cleanup();
    }
  });
});

describe("SSE 로그·배압(리뷰 daemon 1라운드 막음 5·6·7)", () => {
  before(() => {
    authToken = "x".repeat(64); // 이 묶음의 ApiServer들이 쓰는 토큰
  });
  function logDir(t: import("node:test").TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-logtail-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const runs = path.join(root, "runs");
    const dir = path.join(runs, "m_1", "1", "a_1");
    fs.mkdirSync(dir, { recursive: true });
    return { root, runs, dir, file: path.join(dir, "term.log") };
  }

  type Entry = { file: string; collected: boolean; ident?: FileIdent | null };
  /** 실행기가 term.log를 만들 때 남기는 신원(createTermLog와 같음) */
  function identOf(file: string): FileIdent {
    const st = fs.statSync(file, { bigint: true });
    return { dev: String(st.dev), ino: String(st.ino), birth: String(st.birthtimeNs) };
  }

  function source(map: Record<string, Entry>, running: string[] = []): LogSource {
    const ident = (id: string) => (map[id]!.ident === undefined ? identOf(map[id]!.file) : map[id]!.ident!);
    return {
      running: () => running.map((id) => ({ id, mission_id: "m_1", file: map[id]!.file, ident: ident(id) })),
      collected: (id) => map[id]?.collected ?? true,
      lookup: (id) => (map[id] ? { mission_id: "m_1", file: map[id]!.file, ident: ident(id) } : undefined),
    };
  }

  /** 조각을 offset 순서대로 이어 붙이며 빈틈·겹침이 없는지 확인한다. */
  function joined(chunks: LogChunk[], from = 0): { text: string; bytes: number } {
    let at = from;
    let text = "";
    for (const c of chunks) {
      assert.equal(c.offset, at, "앞 조각의 offset+bytes에서 이어진다");
      assert.equal(Buffer.byteLength(c.text), c.bytes, "bytes는 보낸 텍스트의 UTF-8 길이");
      at += c.bytes;
      text += c.text;
    }
    return { text, bytes: at - from };
  }

  it("한글이 읽기 경계에 걸쳐도 offset은 0부터 빈틈 없이 이어지고 글자가 깨지지 않는다", (t) => {
    const { runs, file } = logDir(t);
    const body = `${"x".repeat(16_383)}한글${"y".repeat(10)}`;
    fs.writeFileSync(file, body);
    const map = { a_1: { file, collected: false } };
    const f = new LogFollower(source(map));
    f.started("a_1");
    const B = 16_384 * 6 + 512; // 첫 원시 읽기가 16,384바이트가 되는 예산
    const first = f.pump(B);
    assert.equal(first[0]!.offset, 0);
    assert.equal(first[0]!.bytes, 16_383, "덜 읽은 글자 앞에서 자른다");
    const all = [...first, ...f.pump(B), ...f.pump(B)];
    assert.equal(joined(all).text, body);
    f.close();
  });

  it("연결 시점에 로그 끝의 UTF-8 글자가 덜 쓰였으면 완성된 뒤 그 글자부터 보낸다", (t) => {
    const { file } = logDir(t);
    const letter = Buffer.from("한");
    fs.writeFileSync(file, Buffer.concat([Buffer.from("a\n"), letter.subarray(0, 1)]));
    const f = new LogFollower(source({ a_1: { file, collected: false } }, ["a_1"]));
    t.after(() => f.close());
    assert.deepEqual(f.pump(), []);
    fs.appendFileSync(file, letter.subarray(1));
    assert.deepEqual(joined(f.pump(), 2), { text: "한", bytes: 3 });
  });

  it("수거 직전에 16KiB를 넘게 붙은 바이트도 파일 끝까지 다 보낸 뒤에야 추적을 놓는다", (t) => {
    const { runs, file } = logDir(t);
    fs.writeFileSync(file, "start\n");
    const map = { a_1: { file, collected: false } };
    const f = new LogFollower(source(map, ["a_1"])); // 연결 때 이미 돌던 attempt: 지금 끝부터
    assert.deepEqual(f.pump(), []);
    fs.appendFileSync(file, "가".repeat(13_334)); // 40,002바이트
    map.a_1.collected = true;
    const chunks: LogChunk[] = [];
    for (let i = 0; i < 100 && f.tracked().length; i++) chunks.push(...f.pump(16_384));
    assert.deepEqual(f.tracked(), [], "끝까지 보낸 뒤 놓는다");
    const r = joined(chunks, 6);
    assert.equal(r.bytes, 40_002);
    assert.equal(r.text, "가".repeat(13_334));
  });

  it("실행기가 만든 파일과 신원이 다르면(링크·FIFO·상위 폴더 바꿔치기·신원 기록 없음) 열지 않고 멈추지도 않는다(2라운드 막음 5)", (t) => {
    const { root, runs, file } = logDir(t);
    const secret = path.join(root, "secret.txt");
    fs.writeFileSync(secret, "secret");
    const made = (id: string) => {
      const dir = path.join(runs, "m_1", "1", id);
      fs.mkdirSync(dir, { recursive: true });
      const f = path.join(dir, "term.log");
      return { dir, f, ident: createTermLog(f) };
    };
    // a_1: 실행기가 만든 term.log를 링크로 바꿔치기
    const a1 = { file, ident: createTermLog(file) };
    fs.rmSync(file);
    fs.symlinkSync(secret, file);
    // a_2: 상위 폴더(attempt 폴더)를 runs 밖을 가리키는 링크로 바꿔치기. 마지막 요소는 일반 파일이라 O_NOFOLLOW로는 못 막는다
    const a2 = made("a_2");
    const outsideDir = path.join(root, "elsewhere");
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(outsideDir, "term.log"), "outside");
    fs.rmSync(a2.dir, { recursive: true });
    fs.symlinkSync(outsideDir, a2.dir);
    // a_3: FIFO로 바꿔치기(열 때 멈추면 안 된다)
    const a3 = made("a_3");
    fs.rmSync(a3.f);
    assert.equal(spawnSync("mkfifo", [a3.f]).status, 0);
    // a_4: 신원 기록이 없는 이전 attempt
    const a4 = made("a_4");
    fs.writeFileSync(a4.f, "legacy");
    const map: Record<string, Entry> = {
      a_1: { file, collected: false, ident: a1.ident },
      a_2: { file: a2.f, collected: false, ident: a2.ident },
      a_3: { file: a3.f, collected: false, ident: a3.ident },
      a_4: { file: a4.f, collected: false, ident: null },
    };
    // a_6: 같은 dev·ino라도 생성 시각이 다르면(지운 뒤 inode 번호 재사용) 다른 파일로 본다
    const a6 = made("a_6");
    map.a_6 = { file: a6.f, collected: false, ident: { ...a6.ident, birth: String(BigInt(a6.ident.birth) - 1_000_000_000n) } };
    const f = new LogFollower(source(map));
    for (const id of Object.keys(map)) f.started(id);
    assert.deepEqual(f.pump(), []);
    assert.deepEqual(f.tracked(), [], "열 수 없는 파일은 추적하지 않는다");
    // 바꿔치기가 없으면 같은 방식으로 만든 파일은 읽는다
    const ok = made("a_5");
    fs.appendFileSync(ok.f, "hello");
    const g = new LogFollower(source({ a_5: { file: ok.f, collected: true, ident: ok.ident } }));
    g.started("a_5");
    assert.equal(g.pump().map((c) => c.text).join(""), "hello");
  });

  it("한 번의 쓰기는 1 MiB 예산을 넘지 않고, 큰 이벤트는 seq·이름을 지킨 채 truncated로 오며, 끊긴 뒤 Last-Event-ID로 빈틈 없이 이어받는다(2라운드 막음 6)", async (t) => {
    const ctx = makeRunner("api-budget", { EVOROUTE_LADDER: "fake" });
    const api = new ApiServer({ runner: ctx.runner, token: "x".repeat(64), version: "test", port: 0, pollMs: 20 });
    const port = await api.listen();
    // SSE 응답의 write 한 번 크기를 잰다(서버와 테스트가 같은 프로세스)
    const original = http.ServerResponse.prototype.write;
    let maxWrite = 0;
    http.ServerResponse.prototype.write = function (this: http.ServerResponse, chunk: unknown, ...rest: unknown[]) {
      if (this.req?.url?.startsWith("/api/stream")) {
        maxWrite = Math.max(maxWrite, typeof chunk === "string" ? Buffer.byteLength(chunk) : (chunk as Buffer).length);
      }
      return (original as (...a: unknown[]) => boolean).call(this, chunk, ...rest);
    } as typeof original;
    t.after(async () => {
      http.ServerResponse.prototype.write = original;
      await api.close();
      ctx.cleanup();
    });
    const db = ctx.runner.db;
    const base = (db.prepare("SELECT coalesce(max(seq),0) AS n FROM events").get() as { n: number }).n;
    const pad = "p".repeat(50_000);
    db.exec("BEGIN IMMEDIATE");
    for (let i = 0; i < 128; i++) appendEvent(db, { type: "mission.bulk", source: "engine", data: { i, pad } });
    appendEvent(db, { type: "mission.huge", source: "engine", data: { pad: "h".repeat(2 * 1024 * 1024) } });
    for (let i = 0; i < 10; i++) appendEvent(db, { type: "mission.tail", source: "engine", data: { i } });
    db.exec("COMMIT");
    const total = 139;

    const first = sse(port, `/api/stream?logs=0&after=${base}`);
    await waitFor(() => first.events.some((e) => Number(e.id) === base + total), 15_000);
    first.close();
    const got = first.events.map((e) => Number(e.id));
    assert.deepEqual(got, Array.from({ length: total }, (_, i) => base + 1 + i), "순서대로 빈틈·겹침 없이");
    // 60번째까지 받고 끊긴 클라이언트가 Last-Event-ID로 다시 붙는다
    const resumeFrom = base + 60;
    const second = sse(port, "/api/stream?logs=0", { "last-event-id": String(resumeFrom) });
    await waitFor(() => second.events.some((e) => Number(e.id) === base + total), 15_000);
    second.close();
    const rest = second.events.map((e) => Number(e.id));
    assert.deepEqual(rest, Array.from({ length: total - 60 }, (_, i) => resumeFrom + 1 + i), "Last-Event-ID 다음부터 빈틈·겹침 없이");
    const huge = [...first.events, ...second.events].find((e) => JSON.parse(e.data!).type === "mission.huge")!;
    const body = JSON.parse(huge.data!) as { seq: number; data: unknown; truncated?: boolean; data_bytes?: number };
    assert.equal(huge.event, "mission.updated");
    assert.equal(body.seq, base + 129);
    assert.equal(body.data, null);
    assert.equal(body.truncated, true);
    assert.ok(body.data_bytes! > 2 * 1024 * 1024);
    assert.ok(maxWrite > 0 && maxWrite <= SSE_WRITE_BUDGET, `한 번의 쓰기 ${maxWrite}바이트`);
  });

  for (const [n, size] of [[3, 600_000], [12, 300_000]] as const) {
    it(`연결 뒤 수거된 attempt 로그 ${n}개가 쌓여도 모든 로그가 한 예산을 나눠 써 한 번의 쓰기는 1 MiB 이하이고, 모든 바이트가 순서대로 빠짐없이 온다(3라운드 막음 1)`, async (t) => {
      const ctx = makeRunner(`api-logs-${n}`, { EVOROUTE_LADDER: "fake" });
      const api = new ApiServer({ runner: ctx.runner, token: "x".repeat(64), version: "test", port: 0, pollMs: 20 });
      const port = await api.listen();
      const original = http.ServerResponse.prototype.write;
      let maxWrite = 0;
      http.ServerResponse.prototype.write = function (this: http.ServerResponse, chunk: unknown, ...rest: unknown[]) {
        if (this.req?.url?.startsWith("/api/stream")) maxWrite = Math.max(maxWrite, typeof chunk === "string" ? Buffer.byteLength(chunk) : (chunk as Buffer).length);
        return (original as (...a: unknown[]) => boolean).call(this, chunk, ...rest);
      } as typeof original;
      t.after(async () => {
        http.ServerResponse.prototype.write = original;
        await api.close();
        ctx.cleanup();
      });
      assert.ok(registerWorkflow(ctx.runner.db, { yaml: WF, files: {} }).ok);
      const db = ctx.runner.db;
      const now = Date.now();
      db.prepare("INSERT INTO workflow_defs (id, version, yaml, sha256, created_at) SELECT 'adhoc',1,'id: adhoc','x',? WHERE NOT EXISTS (SELECT 1 FROM workflow_defs WHERE id='adhoc')").run(now);
      db.prepare(`INSERT INTO missions (id, workflow_id, workflow_ver, inputs_json, status, source, created_at, started_at)
        VALUES ('m_20261207_0900','adhoc',1,'{}','running','cli',?,?)`).run(now, now);
      db.prepare("INSERT INTO step_runs (mission_id, step_id, kind, depends_on, depth, status) VALUES ('m_20261207_0900','main','general','[]',0,'running')").run();
      const stream = sse(port, "/api/stream");
      await waitFor(() => stream.status() === 200, 5_000);
      // 제어 문자(이스케이프 6배)·한글(3바이트)·ASCII가 섞인 로그
      const unit = "가나다 \u001b[0m\u0001 line ok\n";
      const expected = new Map<string, string>();
      for (let i = 0; i < n; i++) {
        const id = `a_9${String(i).padStart(5, "0")}`;
        const runDir = path.join(ctx.home, "runs", "m_20261207_0900", "0", id);
        fs.mkdirSync(runDir, { recursive: true });
        const term = path.join(runDir, "term.log");
        const ident = createTermLog(term);
        const body = unit.repeat(Math.ceil(size / Buffer.byteLength(unit)));
        fs.appendFileSync(term, body);
        expected.set(id, body);
        db.exec("BEGIN IMMEDIATE");
        db.prepare(`INSERT INTO attempts (id, mission_id, step_id, seq, agent, reason, status, workspace, run_dir, collected_at)
          VALUES (?,'m_20261207_0900','main',?,'fake','initial','succeeded','/tmp/w',?,?)`).run(id, i + 1, runDir, now);
        appendEvent(db, { missionId: "m_20261207_0900", stepId: "main", attemptId: id, type: "attempt.launching", source: "engine", data: { termLog: ident } });
        appendEvent(db, { missionId: "m_20261207_0900", stepId: "main", attemptId: id, type: "attempt.running", source: "process" });
        db.exec("COMMIT");
      }
      const received = () => {
        const per = new Map<string, LogChunk[]>();
        for (const e of stream.events.filter((x) => x.event === "log.append")) {
          const c = JSON.parse(e.data!) as LogChunk;
          per.set(c.attempt_id, [...(per.get(c.attempt_id) ?? []), c]);
        }
        return per;
      };
      const total = [...expected.values()].reduce((sum, b) => sum + Buffer.byteLength(b), 0);
      await waitFor(() => [...received().values()].flat().reduce((sum, c) => sum + c.bytes, 0) >= total, 30_000);
      assert.equal(stream.status(), 200);
      const per = received();
      for (const [id, body] of expected) {
        const r = joined(per.get(id) ?? []);
        assert.equal(r.bytes, Buffer.byteLength(body), `${id}의 모든 바이트`);
        assert.equal(r.text, body);
      }
      assert.ok(maxWrite > 0 && maxWrite <= SSE_WRITE_BUDGET, `한 번의 쓰기 ${maxWrite}바이트`);
      stream.close();
    });
  }

  it("읽지 않는 SSE 클라이언트는 버퍼를 쌓지 않고 drain 제한 시간 뒤 끊으며, 다른 연결의 롤백은 빈틈·겹침을 만들지 않는다", async (t) => {
    const ctx = makeRunner("api-slow", { EVOROUTE_LADDER: "fake" });
    const api = new ApiServer({ runner: ctx.runner, token: "x".repeat(64), version: "test", port: 0, keepaliveMs: 20, pollMs: 20, drainTimeoutMs: 300 });
    const port = await api.listen();
    t.after(async () => {
      await api.close();
      ctx.cleanup();
    });
    const streams = () => (api as unknown as { streams: Set<unknown> }).streams.size;

    // 1) 롤백: 별도 연결에서 쓴 뒤 롤백한 seq는 보낸 적이 없고, 다음 커밋이 그 번호를 다시 써도 순서대로 한 번씩 온다
    const reader = sse(port, "/api/stream?logs=0&after=0");
    await waitFor(() => reader.status() === 200, 5_000);
    const other = openDb(ctx.runner.cfg.dbPath);
    other.exec("BEGIN IMMEDIATE");
    appendEvent(other, { type: "mission.rolled_back", source: "engine" });
    other.exec("ROLLBACK");
    for (let i = 0; i < 3; i++) {
      other.exec("BEGIN IMMEDIATE");
      appendEvent(other, { type: "mission.committed", source: "engine", data: { i } });
      other.exec("COMMIT");
    }
    other.close();
    await waitFor(() => reader.events.filter((e) => JSON.parse(e.data!).type === "mission.committed").length === 3, 5_000);
    const ids = reader.events.map((e) => Number(e.id));
    const expected = (ctx.runner.db.prepare("SELECT seq FROM events ORDER BY seq").all() as { seq: number }[]).map((r) => r.seq);
    assert.deepEqual(ids, expected);
    assert.ok(!reader.events.some((e) => JSON.parse(e.data!).type === "mission.rolled_back"));
    reader.close();
    await waitFor(() => streams() === 0, 5_000);

    // 2) 읽지 않는 클라이언트: 소켓을 멈추고 큰 이벤트를 쏟아 넣는다
    const sock = net.connect(port, "127.0.0.1");
    await new Promise<void>((resolve) => sock.once("connect", () => resolve()));
    sock.write(`GET /api/stream?logs=0 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Evoroute-Token: ${authToken}\r\n\r\n`);
    await waitFor(() => streams() === 1, 5_000);
    sock.pause();
    const big = "z".repeat(8_000);
    ctx.runner.db.exec("BEGIN IMMEDIATE");
    for (let i = 0; i < 3_000; i++) appendEvent(ctx.runner.db, { type: "mission.noise", source: "engine", data: { big } });
    ctx.runner.db.exec("COMMIT");
    await waitFor(() => streams() === 0, 10_000);
    sock.destroy();
  });
});
