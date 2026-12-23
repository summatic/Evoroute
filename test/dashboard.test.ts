import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { ApiServer, SECURITY_HEADERS, sseName } from "../src/daemon/api.js";
import { appendEvent } from "../src/db/db.js";
import { ensurePrivateDataHome, ensureToken, readToken } from "../src/daemon/auth.js";
import { Daemon } from "../src/daemon/daemon.js";
import { createStaticHandler, loadWebFiles, webDir } from "../src/daemon/static.js";
import { LINK_TTL_MS, SESSION_TTL_MS } from "../src/daemon/web-auth.js";

import { registerWorkflow } from "../src/workflow/registry.js";
import { makeRunner, waitFor } from "./helpers.js";

/**
 * dashboard 노드
 *  c3: 읽기·쓰기 인증(토큰 헤더 또는 1회용 링크로 받은 세션 쿠키 + CSRF), 취소·다시 실행, 다른 Host·Origin 거부
 *  c1(서버 쪽): 화면이 쓰는 조회 API(시도 상세·로그 끝·세션·통계·라우팅·워크플로우)와 정적 파일·보안 헤더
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
  - id: bye
    depends_on: [greet]
    prompt: "SAY bye {{inputs.name}}"
`;

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: Record<string, unknown>;
}

function call(port: number, method: string, p: string, o: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const text = o.body === undefined ? "" : JSON.stringify(o.body);
    const r = http.request({ host: "127.0.0.1", port, method, path: p, agent: false, headers: { ...(text ? { "content-type": "application/json" } : {}), ...o.headers } }, (res) => {
      let out = "";
      res.setEncoding("utf8");
      res.on("data", (b: string) => (out += b));
      res.on("end", () => {
        let json: Record<string, unknown> = {};
        try {
          json = out ? (JSON.parse(out) as Record<string, unknown>) : {};
        } catch {
          // 텍스트 응답
        }
        resolve({ status: res.statusCode!, headers: res.headers, text: out, json });
      });
    });
    r.on("error", reject);
    r.end(text);
  });
}

/** 헤더를 그대로 보내는 요청(Host를 바꾸려고) */
function raw(port: number, head: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1");
    let buf = "";
    sock.on("data", (b) => (buf += b.toString()));
    sock.on("error", reject);
    sock.on("end", () => resolve(Number(/^HTTP\/1\.[01] (\d{3})/.exec(buf)?.[1] ?? 0)));
    sock.write(`${head.replace(/\n/g, "\r\n")}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });
}

/** SSE 첫 응답의 상태 코드만 본다 */
function streamStatus(port: number, headers: Record<string, string>, proof?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, path: "/api/stream?logs=0" + (proof ? `&session=${proof}` : ""), agent: false, headers }, (res) => {
      resolve(res.statusCode!);
      r.destroy();
    });
    r.on("error", (e) => ((e as NodeJS.ErrnoException).code === "ECONNRESET" ? undefined : reject(e)));
    r.end();
  });
}

const READ_PATHS = ["/api/missions", "/api/missions/m_x", "/api/attempts/a_x", "/api/attempts/a_x/log", "/api/sessions", "/api/stats/agents", "/api/stats", "/api/alerts", "/api/schedules", "/api/sms", "/api/routing/decisions", "/api/agents/health", "/api/workflows", "/api/workflows/hello/1", "/api/session"];

describe("c3: 대시보드 인증·취소·다시 실행", () => {
  let ctx: ReturnType<typeof makeRunner>;
  let api: ApiServer;
  let port: number;
  let token: string;
  let clock = Date.now();

  before(async () => {
    ctx = makeRunner("dash-auth", { EVOROUTE_LADDER: "fake" });
    assert.ok(registerWorkflow(ctx.runner.db, { yaml: WF, files: {} }).ok);
    token = ensureToken(ctx.home).token;
    api = new ApiServer({ runner: ctx.runner, token, version: "test", port: 0, pollMs: 50, now: () => clock, staticHandler: createStaticHandler() });
    port = await api.listen();
  });
  after(async () => {
    await api.close();
    ctx.cleanup();
  });

  const tok = () => ({ "x-evoroute-token": token });
  async function login(): Promise<{ cookie: string; proof: string; csrf: string; session: Record<string, string> }> {
    const link = await call(port, "POST", "/api/auth/link", { headers: tok() });
    assert.equal(link.status, 201);
    assert.equal(link.headers["cache-control"], "no-store");
    const url = new URL(String(link.json.url));
    const r = await call(port, "GET", `${url.pathname}${url.search}`);
    assert.equal(r.status, 200);
    assert.match(r.text, /<script type="module" src="\/auth\.js">/);
    const proof = /name="evoroute-session" content="([A-Za-z0-9_-]{43})"/.exec(r.text)?.[1];
    assert.ok(proof);
    const setCookie = String(r.headers["set-cookie"]?.[0] ?? "");
    const cookie = setCookie.split(";")[0]!;
    const session = { cookie, "x-evoroute-session": proof };
    const s = await call(port, "GET", "/api/session", { headers: session });
    assert.equal(s.status, 200);
    return { cookie, proof, csrf: String(s.json.csrf), session };
  }

  it("c3: 읽기 API·SSE는 인증 없이 401이고, 토큰 헤더나 브라우저 세션으로만 읽는다(health만 예외)", async () => {
    for (const p of READ_PATHS) {
      const r = await call(port, "GET", p);
      assert.equal(r.status, 401, `${p}: ${r.text}`);
      assert.equal(r.json.error, "unauthorized");
      const bad = await call(port, "GET", p, { headers: { "x-evoroute-token": "0".repeat(64) } });
      assert.equal(bad.status, 401, `${p} 틀린 토큰`);
      const fake = await call(port, "GET", p, { headers: { cookie: `evoroute_session_${port}=forged` } });
      assert.equal(fake.status, 401, `${p} 위조 쿠키`);
    }
    assert.equal(await streamStatus(port, {}), 401, "SSE도 인증을 요구한다");
    assert.equal(await streamStatus(port, tok()), 200);
    assert.equal((await call(port, "GET", "/api/health")).status, 200, "health는 내용 없는 생존 확인이라 열어 둔다");
    assert.equal((await call(port, "GET", "/api/missions", { headers: tok() })).status, 200);
    assert.equal((await call(port, "GET", "/api/missions", { headers: { authorization: `Bearer ${token}` } })).status, 200);
  });

  it("c3: 1회용 링크는 토큰으로만 만들고, 한 번 열면 HttpOnly·SameSite=Strict 쿠키가 되며 다시 쓰거나 만료되면 401", async () => {
    assert.equal((await call(port, "POST", "/api/auth/link")).status, 401, "토큰 없이 링크를 만들 수 없다");
    const link = await call(port, "POST", "/api/auth/link", { headers: tok() });
    assert.equal(link.status, 201);
    const url = new URL(String(link.json.url));
    assert.equal(url.host, `127.0.0.1:${port}`);
    assert.equal(url.pathname, "/auth");
    assert.ok(!String(link.json.url).includes(token), "장기 토큰은 URL에 넣지 않는다");
    const first = await call(port, "GET", `/auth${url.search}`);
    assert.equal(first.status, 200);
    const setCookie = String(first.headers["set-cookie"]?.[0]);
    assert.match(setCookie, new RegExp(`^evoroute_session_${port}=[A-Za-z0-9_-]{40,}; `));
    for (const attr of ["HttpOnly", "SameSite=Strict", "Path=/"]) assert.ok(setCookie.includes(attr), `${attr}: ${setCookie}`);
    assert.equal(first.headers["cache-control"], "no-store");
    assert.equal(first.headers["referrer-policy"], "no-referrer", "코드가 Referer로 새지 않게");
    const again = await call(port, "GET", `/auth${url.search}`);
    assert.equal(again.status, 401, "같은 코드는 두 번 쓸 수 없다");
    assert.equal(again.headers["set-cookie"], undefined);
    assert.equal((await call(port, "GET", "/auth?code=nope")).status, 401);
    assert.equal((await call(port, "GET", "/auth")).status, 401);
    assert.equal((await call(port, "POST", `/auth${url.search}`)).status, 405);

    const late = new URL(String((await call(port, "POST", "/api/auth/link", { headers: tok() })).json.url));
    clock += LINK_TTL_MS + 1;
    assert.equal((await call(port, "GET", `/auth${late.search}`)).status, 401, "60초가 지난 코드");

    const { cookie, proof, csrf, session } = await login();
    const another = await login();
    for (const p of READ_PATHS) {
      assert.equal((await call(port, "GET", p, { headers: { cookie } })).status, 401, "다른 포트로 전송된 쿠키만으로는 읽지 못한다");
      assert.equal((await call(port, "GET", p, { headers: { "x-evoroute-session": proof } })).status, 401);
    }
    assert.equal((await call(port, "GET", "/api/missions", { headers: session })).status, 200);
    assert.equal((await call(port, "GET", "/api/missions", { headers: { cookie, "x-evoroute-session": another.proof } })).status, 401);
    assert.equal((await call(port, "GET", `/api/missions?session=${proof}`, { headers: { cookie } })).status, 401, "쿼리의 키는 SSE에서만 받는다");
    assert.equal(await streamStatus(port, { cookie }), 401);
    assert.equal(await streamStatus(port, {}, proof), 401);
    assert.equal(await streamStatus(port, { cookie }, another.proof), 401);
    assert.equal(await streamStatus(port, { cookie }, proof), 200, "EventSource는 쿠키와 탭 보관 키로 인증한다");
    assert.equal((await call(port, "POST", "/api/auth/link", { headers: { ...session, "x-evoroute-csrf": csrf } })).status, 403, "세션으로는 새 링크를 만들지 않는다");
    // 다른 곳에서 같은 이름으로 심은 쿠키가 섞여도 유효한 세션 하나면 된다
    assert.equal((await call(port, "GET", "/api/missions", { headers: { ...session, cookie: `evoroute_session_${port}=junk; ${cookie}` } })).status, 200);
    // 다른 포트의 데몬 쿠키 이름은 쓰지 않는다
    const value = cookie.split("=")[1]!;
    assert.equal((await call(port, "GET", "/api/missions", { headers: { ...session, cookie: `evoroute_session_${port + 1}=${value}` } })).status, 401);
    // 세션으로 연 SSE는 세션이 만료되면 서버가 닫는다
    const open = await new Promise<{ ended: Promise<void> }>((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port, path: `/api/stream?logs=0&session=${proof}`, agent: false, headers: { cookie } }, (res) => {
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["cache-control"], "no-store, no-transform");
        res.resume();
        resolve({ ended: new Promise<void>((done) => res.on("close", () => done())) });
      });
      r.on("error", reject);
      r.end();
    });
    clock += SESSION_TTL_MS + 1;
    await open.ended;
    assert.equal((await call(port, "GET", "/api/missions", { headers: session })).status, 401, "12시간이 지난 세션");
  });

  it("c3: 쿠키로 하는 취소·다시 실행은 CSRF 헤더를 요구하고, 토큰 헤더는 그대로 받는다", async () => {
    const { session, csrf } = await login();
    const sub = await call(port, "POST", "/api/missions", { headers: tok(), body: { workflow: "hello", inputs: { name: "ann" } } });
    assert.equal(sub.status, 201);
    const id = String(sub.json.id);
    for (const p of [`/api/missions/${id}/cancel`, `/api/missions/${id}/rerun`, "/api/missions"]) {
      assert.equal((await call(port, "POST", p, { headers: session })).status, 403, `${p}: CSRF 없음`);
      assert.equal((await call(port, "POST", p, { headers: { ...session, "x-evoroute-csrf": `${csrf}x` } })).status, 403, `${p}: CSRF 틀림`);
      assert.equal((await call(port, "POST", p)).status, 401, `${p}: 인증 없음`);
    }
    assert.equal((ctx.runner.db.prepare("SELECT status FROM missions WHERE id=?").get(id) as { status: string }).status, "queued", "거부된 요청은 아무것도 바꾸지 않았다");
    // 폼(text/plain) 본문은 CSRF가 맞아도 받지 않는다
    const form = await new Promise<number>((resolve) => {
      const r = http.request({ host: "127.0.0.1", port, method: "POST", path: `/api/missions/${id}/cancel`, agent: false, headers: { ...session, "x-evoroute-csrf": csrf, "content-type": "text/plain" } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      r.end("source=web");
    });
    assert.equal(form, 415);

    const rerun = await call(port, "POST", `/api/missions/${id}/rerun`, { headers: { ...session, "x-evoroute-csrf": csrf } });
    assert.equal(rerun.status, 201, rerun.text);
    assert.equal(rerun.json.rerun_of, id);
    const newId = String(rerun.json.id);
    assert.notEqual(newId, id);
    const rows = ctx.runner.db.prepare("SELECT id, workflow_id, workflow_ver, inputs_json, source, status FROM missions WHERE id IN (?,?) ORDER BY created_at").all(id, newId) as Record<string, unknown>[];
    assert.equal(rows.length, 2);
    const [a, b] = [rows.find((r) => r.id === id)!, rows.find((r) => r.id === newId)!];
    assert.deepEqual([b.workflow_id, b.workflow_ver, b.inputs_json, b.source, b.status], [a.workflow_id, a.workflow_ver, a.inputs_json, "web", "queued"], "같은 워크플로우·버전·입력");
    const ev = ctx.runner.db.prepare("SELECT data_json FROM events WHERE mission_id=? AND type='mission.rerun'").get(newId) as { data_json: string };
    assert.deepEqual(JSON.parse(ev.data_json), { from: id });

    const cancel = await call(port, "POST", `/api/missions/${id}/cancel`, { headers: { ...session, "x-evoroute-csrf": csrf } });
    assert.equal(cancel.status, 200);
    assert.equal(cancel.json.status, "canceled");
    const byToken = await call(port, "POST", `/api/missions/${newId}/cancel`, { headers: tok() });
    assert.equal(byToken.status, 200, "토큰 헤더는 CSRF 없이 받는다");
    const rerunToken = await call(port, "POST", `/api/missions/${newId}/rerun`, { headers: tok() });
    assert.equal(rerunToken.status, 201, "끝난(취소된) 미션도 다시 실행할 수 있다");
    assert.equal((await call(port, "POST", "/api/missions/m_none/rerun", { headers: tok() })).status, 404);
    assert.equal((await call(port, "GET", `/api/missions/${id}/rerun`, { headers: tok() })).status, 405);
  });

  it("c3: one-shot 미션은 다시 실행을 409로 거부한다", async () => {
    const r = ctx.runner.db.prepare("SELECT id FROM workflow_defs WHERE id='adhoc'").get();
    if (!r) ctx.runner.db.prepare("INSERT INTO workflow_defs (id, version, yaml, sha256, created_at) VALUES ('adhoc', 1, '', '', 0)").run();
    ctx.runner.db.prepare("INSERT INTO missions (id, workflow_id, workflow_ver, inputs_json, status, source, created_at) VALUES ('m_adhoc_1','adhoc',1,'{}','succeeded','cli',?)").run(Date.now());
    const res = await call(port, "POST", "/api/missions/m_adhoc_1/rerun", { headers: tok() });
    assert.equal(res.status, 409);
    assert.equal(res.json.error, "not_rerunnable");
  });

  it("c3: 다시 실행(POST /api/missions/:id/rerun)은 시간당 상한에 도달하면 429를 반환하고 미션을 만들지 않는다", async (t) => {
    const limCtx = makeRunner("dash-rerun-429", { EVOROUTE_LADDER: "fake", EVOROUTE_MAX_MISSIONS_PER_HOUR: "1" });
    assert.ok(registerWorkflow(limCtx.runner.db, { yaml: WF, files: {} }).ok);
    const limTok = ensureToken(limCtx.home).token;
    const limApi = new ApiServer({ runner: limCtx.runner, token: limTok, version: "test", port: 0, pollMs: 50 });
    const limPort = await limApi.listen();
    t.after(async () => {
      await limApi.close();
      limCtx.cleanup();
    });
    const auth = { "x-evoroute-token": limTok };
    const first = await call(limPort, "POST", "/api/missions", { headers: auth, body: { workflow: "hello", inputs: { name: "one" } } });
    assert.equal(first.status, 201, first.text);
    const rerun = await call(limPort, "POST", `/api/missions/${String(first.json.id)}/rerun`, { headers: auth });
    assert.equal(rerun.status, 429, rerun.text);
    assert.equal(rerun.json.error, "limit");
    assert.match(String(rerun.json.message), /max_missions_per_hour/);
    assert.equal((limCtx.runner.db.prepare("SELECT count(*) AS n FROM missions").get() as { n: number }).n, 1);
  });

  it("c3: 다른 Host·다른 Origin의 취소·다시 실행·로그인은 거부한다", async () => {
    const { cookie, proof, session, csrf } = await login();
    const sub = await call(port, "POST", "/api/missions", { headers: tok(), body: { workflow: "hello", inputs: { name: "h" } } });
    const id = String(sub.json.id);
    for (const p of [`/api/missions/${id}/cancel`, `/api/missions/${id}/rerun`]) {
      for (const host of ["evil.example", `evil.example:${port}`, `127.0.0.1:${port + 1}`]) {
        assert.equal(await raw(port, `POST ${p} HTTP/1.1\nHost: ${host}\nX-Evoroute-Token: ${token}`), 421, `${p} Host ${host}`);
        assert.equal(await raw(port, `POST ${p} HTTP/1.1\nHost: ${host}\nCookie: ${cookie}\nX-Evoroute-Session: ${proof}\nX-Evoroute-CSRF: ${csrf}`), 421);
      }
      const origin = await call(port, "POST", p, { headers: { ...session, "x-evoroute-csrf": csrf, origin: "http://evil.example" } });
      assert.equal(origin.status, 403);
      assert.equal(origin.json.error, "bad_origin");
      assert.equal((await call(port, "POST", p, { headers: { ...session, "x-evoroute-csrf": csrf, origin: `http://localhost:${port}` } })).status, 403);
    }
    assert.equal(await raw(port, `GET /auth?code=x HTTP/1.1\nHost: evil.example`), 421);
    assert.equal(await raw(port, `GET /api/missions HTTP/1.1\nHost: evil.example\nX-Evoroute-Token: ${token}`), 421);
    assert.equal(await raw(port, `GET /\\example/api/missions HTTP/1.1\nHost: 127.0.0.1:${port}`), 400);
    assert.equal((ctx.runner.db.prepare("SELECT status FROM missions WHERE id=?").get(id) as { status: string }).status, "queued");
    assert.equal((ctx.runner.db.prepare("SELECT count(*) AS n FROM events WHERE type='mission.rerun' AND json_extract(data_json,'$.from')=?").get(id) as { n: number }).n, 0);
  });

  it("모든 응답(API·화면·오류)에 CSP default-src 'self'와 nosniff를 붙이고, 화면 경로는 index.html, 목록 밖 파일은 404", async () => {
    for (const p of ["/", "/m/m_1", "/sessions", "/stats", "/routing", "/workflows", "/workflows/hello/1", "/sms", "/alerts", "/app.js", "/style.css", "/views/stats.js", "/views/sms.js", "/views/alerts.js", "/api/health", "/api/missions", "/nope", "/auth"]) {
      const r = await call(port, "GET", p);
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(r.headers[k], v, `${p} ${k}`);
      assert.match(String(r.headers["content-security-policy"]), /^default-src 'self'/);
    }
    for (const spa of ["/m/m_20261207_0001", "/sms", "/alerts"]) {
      const index = await call(port, "GET", spa);
      assert.equal(index.status, 200, `${spa}: 200`);
      assert.match(String(index.headers["content-type"]), /^text\/html/);
      assert.match(index.text, /<script type="module" src="\/app\.js"><\/script>/);
    }
    for (const asset of ["/app.js", "/live.js", "/views/stats.js", "/views/sms.js", "/views/alerts.js"]) {
      const js = await call(port, "GET", asset);
      assert.equal(js.status, 200, `${asset}: 200`);
      assert.match(String(js.headers["content-type"]), /^text\/javascript/);
    }
    for (const p of ["/../package.json", "/%2e%2e/package.json", "/..%2fpackage.json", "/src/web/app.js", "/m/a/b", "/.hidden", "/README.md"]) {
      const r = await call(port, "GET", p);
      assert.ok(r.status === 404 || r.status === 400, `${p}: ${r.status}`);
    }
    assert.equal((await call(port, "POST", "/")).status, 404, "화면은 GET·HEAD만");
  });

  it("화면 파일에는 innerHTML·외부 주소·인라인 스크립트가 없다", () => {
    const files = loadWebFiles(webDir());
    assert.ok(files.has("/index.html") && files.has("/app.js"));
    for (const [name, f] of files) {
      const text = f.body.toString("utf8");
      assert.ok(!/\.innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(text), `${name}: HTML 문자열 주입`);
      assert.ok(!/https?:\/\/(?!127\.0\.0\.1|localhost|www\.w3\.org)/.test(text), `${name}: 외부 주소`);
      if (name.endsWith(".html")) {
        assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(text), `${name}: 인라인 스크립트`);
        assert.ok(!/\son[a-z]+=/.test(text), `${name}: 인라인 이벤트 처리기`);
        assert.ok(!/style=/.test(text), `${name}: 인라인 스타일`);
      }
    }
  });
});

it("EVOROUTE_HOME을 DB·로그를 만들기 전에 비공개로 열고, 이전 755 폴더도 700으로 바꾼다", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-private-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "data");
  fs.mkdirSync(home, { mode: 0o755 });
  ensurePrivateDataHome(home);
  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  const fresh = path.join(root, "fresh");
  ensurePrivateDataHome(fresh);
  assert.equal(fs.statSync(fresh).mode & 0o777, 0o700);
  fs.chmodSync(home, 0o777);
  assert.throws(() => ensurePrivateDataHome(home), /그룹·다른 사용자/);
  const link = path.join(root, "link");
  fs.symlinkSync(fresh, link);
  assert.throws(() => ensurePrivateDataHome(link));
});

describe("화면이 쓰는 조회 API(데몬이 실행한 미션)", () => {
  let ctx: ReturnType<typeof makeRunner>;
  let daemon: Daemon;
  let port: number;
  let h: Record<string, string>;
  let missionId: string;

  before(async () => {
    ctx = makeRunner("dash-views", { EVOROUTE_LADDER: "fake" });
    assert.ok(registerWorkflow(ctx.runner.db, { yaml: WF.replace('"SAY bye {{inputs.name}}"', "|\n      SLEEP 2\n      SAY bye {{inputs.name}}"), files: {} }).ok);
    daemon = new Daemon(ctx.runner, { port: 0, concurrency: 1, tickMs: 100, pollMs: 50 });
    const s = await daemon.start();
    assert.ok(s.ok);
    port = s.port;
    h = { "x-evoroute-token": readToken(ctx.home)! };
  });
  after(async () => {
    await daemon.stop("test");
    await daemon.drain();
    ctx.cleanup();
  });

  it("세션 화면은 실행 중 attempt와 attach 명령·화면 끝부분을, 끝나면 빈 목록을 준다", async () => {
    const sub = await call(port, "POST", "/api/missions", { headers: h, body: { workflow: "hello", inputs: { name: "kim" }, title: "조회 테스트" } });
    assert.equal(sub.status, 201);
    missionId = String(sub.json.id);
    let sessions: Record<string, unknown>[] = [];
    await waitFor(() => {
      void call(port, "GET", "/api/sessions", { headers: h }).then((r) => (sessions = r.json.sessions as Record<string, unknown>[]));
      return sessions.some((s) => s.step_id === "bye");
    }, 20_000);
    const s = sessions.find((x) => x.step_id === "bye")!;
    assert.equal(s.mission_id, missionId);
    assert.equal(s.agent, "fake");
    assert.equal(s.title, "조회 테스트");
    assert.match(String(s.attach), new RegExp(`^tmux -L ${ctx.runner.cfg.tmuxSocket} attach -t \\S+`));
    const health = await call(port, "GET", "/api/health");
    assert.equal(health.status, 200);
    assert.ok(!health.text.includes(missionId), "인증 없는 상태 확인은 실행 중 미션 ID를 반환하지 않는다");
    await waitFor(() => (ctx.runner.db.prepare("SELECT status FROM missions WHERE id=?").get(missionId) as { status: string }).status === "succeeded", 30_000);
    const after = await call(port, "GET", "/api/sessions", { headers: h });
    assert.deepEqual(after.json.sessions, []);
  });

  it("시도 상세는 검증·최종 출력·이벤트를, 로그 끝은 신원이 맞는 term.log의 끝과 파일 크기를 준다", async () => {
    const m = await call(port, "GET", `/api/missions/${missionId}`, { headers: h });
    const steps = m.json.steps as { step_id: string; depends_on: string[]; attempts: { id: string }[] }[];
    assert.deepEqual(steps.map((s) => [s.step_id, s.depends_on]), [["greet", []], ["bye", ["greet"]]]);
    const aid = steps[1]!.attempts[0]!.id;
    const a = await call(port, "GET", `/api/attempts/${aid}`, { headers: h });
    assert.equal(a.status, 200);
    const attempt = a.json.attempt as Record<string, unknown>;
    assert.equal(attempt.step_id, "bye");
    assert.equal(attempt.status, "succeeded");
    assert.deepEqual((a.json.verifications as { type: string; verdict: string }[]).map((v) => `${v.type}:${v.verdict}`), ["exit_code:pass"]);
    assert.match(String((a.json.final_output as { text: string }).text), /bye kim/);
    const rd = a.json.route_decision as { chosen_agent: string; decided_by: string } | null;
    assert.ok(rd, "라우터가 attempt의 라우팅 결정을 기록했다");
    assert.equal(rd.chosen_agent, "fake");
    assert.equal(rd.decided_by, "rule");
    assert.ok((a.json.events as { type: string }[]).some((e) => e.type === "attempt.running"));
    assert.ok((a.json.artifacts as { kind: string }[]).some((x) => x.kind === "final"));
    assert.equal(a.json.diff, null);
    const diff = "-이전\n+이후\n";
    ctx.runner.db.prepare("INSERT INTO artifacts (attempt_id,kind,path,inline_text,bytes,created_at) VALUES (?,'diff',?,?,?,?)")
      .run(aid, "/some/path.diff", diff, Buffer.byteLength(diff), Date.now());
    const withDiff = await call(port, "GET", `/api/attempts/${aid}`, { headers: h });
    assert.equal(withDiff.json.diff, diff);
    assert.ok(!withDiff.text.includes("/some/path.diff"));

    const log = await call(port, "GET", `/api/attempts/${aid}/log?tail=5`, { headers: h });
    assert.equal(log.status, 200);
    assert.equal(log.json.unavailable, null);
    const runDir = String(attempt.run_dir);
    const file = fs.readFileSync(path.join(runDir, "term.log"));
    assert.equal(log.json.size, file.length, "size는 파일 끝 바이트 위치");
    assert.equal(file.subarray(Number(log.json.start)).toString("utf8"), log.json.text, "start부터 끝까지가 text");
    assert.ok(String(log.json.text).split("\n").length <= 6);
    assert.equal((await call(port, "GET", `/api/attempts/${aid}/log?tail=0`, { headers: h })).status, 400);
    assert.equal((await call(port, "GET", "/api/attempts/a_none", { headers: h })).status, 404);
    assert.equal((await call(port, "GET", "/api/attempts/a_none/log", { headers: h })).status, 404);

    // 신원이 다른 파일로 바꿔치기하면 읽지 않는다
    fs.renameSync(path.join(runDir, "term.log"), path.join(runDir, "term.old"));
    fs.writeFileSync(path.join(runDir, "term.log"), "SECRET swapped\n");
    const swapped = await call(port, "GET", `/api/attempts/${aid}/log`, { headers: h });
    assert.equal(swapped.json.text, "");
    assert.match(String(swapped.json.unavailable), /열 수 없습니다/);
  });

  it("통계·라우팅·건강·워크플로우: 지금 있는 열로 채우고 route_decisions가 비면 빈 목록", async () => {
    const stats = await call(port, "GET", "/api/stats/agents", { headers: h });
    const fake = (stats.json.by_agent as Record<string, unknown>[]).find((r) => r.agent === "fake")!;
    assert.equal(fake.model, "fake-1");
    assert.equal(fake.runs, 2);
    assert.equal(fake.ok, 2);
    assert.equal(fake.success_rate, 1);
    assert.equal(fake.first, 2);
    assert.ok((stats.json.by_category as { category: string }[]).some((r) => r.category === "general"), "라우터 범주가 없으면 단계 kind");
    const future = await call(port, "GET", `/api/stats/agents?from=${Date.now() + 60_000}`, { headers: h });
    assert.deepEqual(future.json.by_agent, []);
    assert.equal((await call(port, "GET", "/api/stats/agents?from=abc", { headers: h })).status, 400);

    const initial = await call(port, "GET", "/api/routing/decisions", { headers: h });
    assert.equal((initial.json.decisions as unknown[]).length, 2, "두 단계의 라우터 결정이 기록된다");
    assert.equal((initial.json.summary as { total: number }).total, 2);
    assert.ok((initial.json.columns as string[]).includes("chosen_agent"));
    ctx.runner.db.prepare("UPDATE attempts SET route_decision_id=NULL").run();
    ctx.runner.db.prepare("DELETE FROM route_decisions").run();
    const empty = await call(port, "GET", "/api/routing/decisions", { headers: h });
    assert.deepEqual(empty.json.decisions, []);
    assert.equal((empty.json.summary as { total: number }).total, 0);
    assert.ok((empty.json.columns as string[]).includes("chosen_agent"));
    const now = Date.now();
    for (const [id, by, at] of [["rd_1", "classifier", now], ["rd_2", "fallback", now + 1]] as const) {
      ctx.runner.db.prepare("INSERT INTO route_decisions (id, mission_id, step_id, category, candidates_json, classifier_json, chosen_agent, decided_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(id, missionId, "greet", "docs", JSON.stringify([{ agent: "fake" }]), JSON.stringify({ agent: "codex" }), "fake", by, at);
    }
    const page = await call(port, "GET", "/api/routing/decisions?limit=1", { headers: h });
    const [d] = page.json.decisions as Record<string, unknown>[];
    assert.equal(d!.id, "rd_2", "최근 것부터");
    assert.deepEqual(d!.candidates, [{ agent: "fake" }], "_json 열은 객체로");
    assert.equal(page.json.next_cursor, "rd_2");
    const next = await call(port, "GET", "/api/routing/decisions?limit=1&cursor=rd_2", { headers: h });
    assert.equal((next.json.decisions as { id: string }[])[0]!.id, "rd_1");
    assert.equal((page.json.summary as { fallback_rate: number }).fallback_rate, 0.5);
    assert.equal((await call(port, "GET", "/api/routing/decisions?cursor=nope", { headers: h })).status, 400);

    ctx.runner.db.prepare("INSERT INTO agent_health (agent, model, state, cooldown_until, reason, checked_at) VALUES ('codex','*','cooldown',?,'limited',?)").run(now + 60_000, now);
    const health = await call(port, "GET", "/api/agents/health", { headers: h });
    assert.deepEqual((health.json.agents as { agent: string; state: string }[]).map((r) => [r.agent, r.state]), [["codex", "cooldown"]]);

    const wf = await call(port, "GET", "/api/workflows/hello/1", { headers: h });
    assert.equal(wf.status, 200);
    assert.match(String(wf.json.yaml), /id: hello/);
    assert.deepEqual(wf.json.steps, [{ id: "greet", depends_on: [] }, { id: "bye", depends_on: ["greet"] }]);
    assert.equal((await call(port, "GET", "/api/workflows/hello/9", { headers: h })).status, 404);

    // quota_events 중 한도 관련 kind('limited', 'limit_hit')만 limit_hits로 집계하고 'run'·'reset_seen'은 제외한다
    const insQ = ctx.runner.db.prepare("INSERT INTO quota_events (agent, model, at, kind, attempt_id, detail) VALUES (?, NULL, ?, ?, NULL, NULL)");
    insQ.run("codex", now - 5_000, "limited");
    insQ.run("codex", now - 4_000, "limit_hit");
    insQ.run("codex", now - 3_000, "run");
    insQ.run("codex", now - 2_000, "reset_seen");
    insQ.run("agy", now - 1_000, "run");
    insQ.run("claude", now - 100_000, "limited");
    const statsAfter = await call(port, "GET", `/api/stats/agents?from=${now - 10_000}`, { headers: h });
    assert.deepEqual(statsAfter.json.limit_hits, [{ agent: "codex", n: 2 }]);
  });

  it("evoroute dashboard CLI는 떠 있는 데몬에서 1회용 로그인 URL을 받아 출력하고, 데몬이 없으면 1로 종료한다", async (t) => {
    const token = readToken(ctx.home)!;
    const runDash = (home: string, userHome: string, socket: string) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const ch = spawn(process.execPath, [ctx.runner.cfg.cliPath, "dashboard"], {
          env: { ...process.env, HOME: userHome, EVOROUTE_HOME: home, EVOROUTE_TMUX_SOCKET: socket },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        ch.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
        ch.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
        ch.on("error", reject);
        ch.on("close", (status) => resolve({ status, stdout, stderr }));
      });
    const ok = await runDash(ctx.home, ctx.runner.cfg.userHome, ctx.runner.cfg.tmuxSocket);
    assert.equal(ok.status, 0, ok.stderr);
    const line = ok.stdout.trim();
    const u = new URL(line);
    assert.equal(u.host, `127.0.0.1:${port}`);
    assert.equal(u.pathname, "/auth");
    assert.ok(u.searchParams.get("code"), "1회용 code 파라미터가 있다");
    assert.ok(!line.includes(token), "장기 토큰은 URL에 넣지 않는다");
    assert.match(ok.stderr, /1회용 링크/);
    // 출력된 1회용 URL은 한 번만 로그인에 쓸 수 있다
    const redeemed = await call(port, "GET", `${u.pathname}${u.search}`);
    assert.equal(redeemed.status, 200);
    assert.match(String(redeemed.headers["set-cookie"]?.[0] ?? ""), new RegExp(`^evoroute_session_${port}=`));
    assert.equal((await call(port, "GET", `${u.pathname}${u.search}`)).status, 401);

    // 데몬이 없는 데이터 폴더에서는 1로 종료하고 안내를 출력한다
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-nodash-"));
    t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
    const fail = await runDash(empty, path.join(empty, "user"), `${ctx.runner.cfg.tmuxSocket}-none`);
    assert.equal(fail.status, 1);
    assert.match(fail.stderr, /데몬이 떠 있지 않습니다/);
  });

  it("미션 목록은 에이전트·기간으로도 거른다", async () => {
    const list = async (q: string) => ((await call(port, "GET", `/api/missions?${q}`, { headers: h })).json.missions as { id: string }[]).map((m) => m.id);
    assert.ok((await list("agent=fake")).includes(missionId));
    assert.deepEqual(await list("agent=claude"), []);
    assert.deepEqual(await list(`from=${Date.now() + 60_000}`), []);
    assert.ok((await list(`to=${Date.now() + 60_000}`)).includes(missionId));
    assert.equal((await call(port, "GET", "/api/missions?from=-1", { headers: h })).status, 400);
  });
});

describe("정적 파일 허용 목록", () => {
  it("링크·숨김 파일·모르는 확장자는 목록에 넣지 않는다", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-web-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html>");
    fs.writeFileSync(path.join(dir, "a.js"), "x");
    fs.writeFileSync(path.join(dir, ".secret.js"), "x");
    fs.writeFileSync(path.join(dir, "notes.md"), "x");
    fs.symlinkSync("/etc/hosts", path.join(dir, "hosts.css"));
    assert.deepEqual([...loadWebFiles(dir).keys()].sort(), ["/a.js", "/index.html"]);
  });
});

describe("대시보드 화면 로직(routing.js·mission.js)", () => {
  class FakeNode {
    parent: FakeEl | null = null;
    remove(): void {
      if (!this.parent) return;
      const i = this.parent.children.indexOf(this);
      if (i >= 0) this.parent.children.splice(i, 1);
      this.parent = null;
    }
    get textContent(): string {
      return "";
    }
  }
  class FakeText extends FakeNode {
    constructor(public value: string) {
      super();
    }
    override get textContent(): string {
      return this.value;
    }
  }
  class FakeEl extends FakeNode {
    readonly attrs = new Map<string, string>();
    readonly children: FakeNode[] = [];
    readonly dataset: Record<string, string> = {};
    readonly style = { setProperty: () => {} };
    hidden = false;
    disabled = false;
    title = "";
    scrollTop = 0;
    scrollHeight = 0;
    clientHeight = 0;
    constructor(readonly tagName: string) {
      super();
    }
    get firstChild(): FakeNode | null {
      return this.children[0] ?? null;
    }
    get childElementCount(): number {
      return this.children.filter((c) => c instanceof FakeEl).length;
    }
    get lastElementChild(): FakeEl | null {
      return [...this.children].reverse().find((c): c is FakeEl => c instanceof FakeEl) ?? null;
    }
    override get textContent(): string {
      return this.children.map((c) => c.textContent).join("");
    }
    override set textContent(v: string) {
      this.children.length = 0;
      if (v) this.append(new FakeText(v));
    }
    setAttribute(k: string, v: string): void {
      this.attrs.set(k, v);
    }
    getAttribute(k: string): string | null {
      return this.attrs.get(k) ?? null;
    }
    append(...nodes: FakeNode[]): void {
      for (const n of nodes) {
        n.parent = this;
        this.children.push(n);
      }
    }
    prepend(n: FakeNode): void {
      n.parent = this;
      this.children.unshift(n);
    }
    addEventListener(): void {}
    querySelector(tag: string): FakeEl | null {
      return this.findAll((el) => el.tagName === tag)[0] ?? null;
    }
    findAll(pred: (el: FakeEl) => boolean): FakeEl[] {
      const out: FakeEl[] = [];
      for (const c of this.children) {
        if (c instanceof FakeEl) {
          if (pred(c)) out.push(c);
          out.push(...c.findAll(pred));
        }
      }
      return out;
    }
  }
  function withFakeDom<T>(fn: (makeRoot: () => FakeEl) => Promise<T>): Promise<T> {
    const g = globalThis as unknown as Record<string, unknown>;
    const prevNode = g.Node;
    const prevDoc = g.document;
    const prevHist = g.history;
    g.Node = FakeNode;
    g.document = {
      createElement: (tag: string) => new FakeEl(tag),
      createElementNS: (_ns: string, tag: string) => new FakeEl(tag),
      createTextNode: (t: string) => new FakeText(t),
    };
    g.history = { replaceState: () => {} };
    return fn(() => new FakeEl("main")).finally(() => {
      g.Node = prevNode;
      g.document = prevDoc;
      g.history = prevHist;
    });
  }

  it("routing.js: unavailable 배지는 t-bad, 만료된 쿨다운은 t-ok, 활성 쿨다운은 t-wait, v5 chosen_agent: null은 muted 없음으로 렌더링한다", async () => {
    const mod = (await import(new URL("../../src/web/views/routing.js", import.meta.url).href)) as {
      render(root: unknown, ctx: unknown): Promise<{ dispose(): void }>;
    };
    await withFakeDom(async (makeRoot) => {
      const root = makeRoot();
      const now = Date.now();
      const view = await mod.render(root, {
        api: {
          get: async (url: string) => {
            if (url.startsWith("/api/routing/decisions")) {
              return {
                columns: ["id", "mission_id", "step_id", "chosen_agent", "decided_by", "reason"],
                next_cursor: null,
                summary: { total: 2, fallback_rate: 0, by_decided_by: [{ decided_by: "rule", n: 2 }] },
                decisions: [
                  { id: "rd_1", mission_id: "m_1", step_id: "s1", category: "code", difficulty: null, decided_by: "rule", chosen_agent: null, chosen_model: null, classifier: null, candidates: [{ agent: "fake" }], reason: "waiting_quota", created_at: now },
                  { id: "rd_2", mission_id: "m_1", step_id: "s2", category: "code", difficulty: null, decided_by: "rule", chosen_agent: "fake", chosen_model: "m1", classifier: null, candidates: [{ agent: "fake" }], reason: "first", created_at: now },
                ],
              };
            }
            return {
              agents: [
                { agent: "claude", model: "*", state: "ok", cooldown_until: null, reason: null, checked_at: now },
                { agent: "codex", model: "*", state: "cooldown", cooldown_until: now + 60_000, reason: "limited:1", checked_at: now },
                { agent: "agy", model: "*", state: "cooldown", cooldown_until: now - 1_000, reason: "limited:1", checked_at: now },
                { agent: "fake", model: "*", state: "unavailable", cooldown_until: null, reason: "probe_failed", checked_at: now },
              ],
              quota_events: [],
            };
          },
        },
      });
      try {
        // v5 chosen_agent: null은 agent-null 대신 muted '없음'으로 표시
        assert.equal(root.findAll((el) => (el.getAttribute("class") ?? "").includes("agent-null")).length, 0);
        const decisionRows = root.findAll((el) => el.tagName === "tbody")[0]!.findAll((el) => el.tagName === "tr");
        assert.equal(decisionRows.length, 2);
        const nullChoiceCell = decisionRows[0]!.findAll((el) => el.tagName === "td")[4]!;
        const nullChoiceSpan = nullChoiceCell.querySelector("span")!;
        assert.equal(nullChoiceSpan.getAttribute("class"), "muted");
        assert.equal(nullChoiceSpan.textContent, "없음");
        const normalChoiceCell = decisionRows[1]!.findAll((el) => el.tagName === "td")[4]!;
        assert.equal(normalChoiceCell.querySelector("span")!.getAttribute("class"), "agent agent-fake");
        assert.equal(normalChoiceCell.textContent, "fake m1");

        // 에이전트 건강 배지 색과 텍스트 검증
        const healthRows = root.findAll((el) => el.tagName === "tbody")[1]!.findAll((el) => el.tagName === "tr");
        const badges = healthRows.map((tr) => {
          const badge = tr.findAll((el) => (el.getAttribute("class") ?? "").includes("badge"))[0]!;
          return [tr.findAll((el) => el.tagName === "td")[0]!.textContent, badge.getAttribute("class"), badge.textContent];
        });
        assert.deepEqual(badges, [
          ["claude", "badge t-ok", "정상"],
          ["codex", "badge t-wait", "쿨다운"],
          ["agy", "badge t-ok", "쿨다운 끝남"],
          ["fake", "badge t-bad", "사용 불가"],
        ]);
      } finally {
        view.dispose();
      }
    });
  });

  it("mission.js: route_decision.candidates에 null 항목이 섞여도 예외 없이 안전하게 렌더링한다", async () => {
    const mod = (await import(new URL("../../src/web/views/mission.js", import.meta.url).href)) as {
      render(root: unknown, ctx: unknown): Promise<{ dispose(): void }>;
    };
    await withFakeDom(async (makeRoot) => {
      const root = makeRoot();
      const now = Date.now();
      const view = await mod.render(root, {
        params: ["m_null_cand"],
        query: new URLSearchParams(),
        toast: () => {},
        navigate: () => {},
        api: {
          get: async (url: string) => {
            if (url === "/api/missions/m_null_cand") {
              return {
                mission: { id: "m_null_cand", workflow_id: "hello", workflow_ver: 1, title: "test", status: "succeeded", end_reason: "all_steps_done", inputs: {}, source: "web", created_at: now, started_at: now, finished_at: now },
                steps: [{ step_id: "s1", kind: "general", depends_on: [], status: "succeeded", attempts_used: 1, started_at: now, finished_at: now, workspace: "/tmp/w", attempts: [{ id: "a_1", seq: 1, agent: "fake", model: null, model_resolved: "fake-1", status: "succeeded", reason: "first", started_at: now, finished_at: now }] }],
              };
            }
            if (url === "/api/attempts/a_1") {
              return {
                attempt: { id: "a_1", seq: 1, agent: "fake", model: null, model_resolved: "fake-1", status: "succeeded", reason: "first", exit_code: 0, started_at: now, finished_at: now },
                route_decision: { decided_by: "rule", category: "general", difficulty: null, chosen_agent: "fake", chosen_model: null, candidates: [null, { agent: "fake" }, { other: 1 }, "codex"], propensity: null },
                verifications: [],
                final_output: { text: "ok", bytes: 2, truncated: false },
                diff: null,
                artifacts: [],
              };
            }
            return { start: 0, size: 0, text: "", unavailable: null };
          },
        },
      });
      try {
        await new Promise((r) => setTimeout(r, 20));
        const dds = root.findAll((el) => el.tagName === "dd").map((el) => el.textContent);
        assert.ok(dds.includes('null, fake, {"other":1}, codex'), `후보 문자열이 안전하게 렌더링됐다: ${JSON.stringify(dds)}`);
      } finally {
        view.dispose();
      }
    });
  });

  it("stats.js: 전체·성능·가용성 요약 카드와 perf_success_rate null(평가 없음) 행을 안전하게 렌더링한다", async () => {
    const mod = (await import(new URL("../../src/web/views/stats.js", import.meta.url).href)) as {
      render(root: unknown, ctx: unknown): Promise<{ dispose(): void }>;
    };
    await withFakeDom(async (makeRoot) => {
      const root = makeRoot();
      const view = await mod.render(root, {
        query: new URLSearchParams("period="),
        api: {
          get: async () => ({
            summary: { runs: 6, ok: 2, success_rate: 0.333, perf_runs: 3, perf_ok: 2, perf_success_rate: 0.667, avail_failures: 3, avail_rate: 0.5 },
            by_agent: [
              { agent: "claude", model: "sonnet-4", runs: 4, ok: 2, success_rate: 0.5, limited: 1, avg_ms: 42000, first: 3, retries: 1, escalations: 0, reroutes: 0, perf_runs: 3, perf_ok: 2, perf_success_rate: 0.667, avail_failures: 1, avail_rate: 0.75 },
              { agent: "codex", model: "gpt-5", runs: 2, ok: 0, success_rate: 0, limited: 2, avg_ms: null, first: 2, retries: 0, escalations: 0, reroutes: 0, perf_runs: 0, perf_ok: 0, perf_success_rate: null, avail_failures: 2, avail_rate: 0 },
            ],
            by_category: [{ agent: "claude", category: "code", runs: 4, ok: 2, success_rate: 0.5 }],
            failures: [{ agent: "codex", fail_class: "limited", n: 2 }],
            missions: [{ status: "succeeded", n: 2 }],
            limit_hits: [{ agent: "codex", n: 2 }],
          }),
        },
      });
      try {
        const text = root.textContent;
        assert.ok(text.includes("성능 성공률 (실력)"), "성능 요약 카드");
        assert.ok(text.includes("67%"), "성능 성공률 67%");
        assert.ok(text.includes("가용성 (한도·장애 제외)"), "가용성 요약 카드");
        assert.ok(text.includes("평가 없음"), "perf_runs=0이면 평가 없음 표시");
        assert.ok(!text.includes("NaN"), "NaN이 렌더링되지 않는다");
      } finally {
        view.dispose();
      }
    });
  });

  it("sms.js: 읽기 전용(발송 버튼 없음)·OTP 원문 미노출·Slack 명령 안내·SSE 자동 새로고침", async () => {
    const mod = (await import(new URL("../../src/web/views/sms.js", import.meta.url).href)) as {
      render(root: unknown, ctx: unknown): Promise<{ onEvent(n: string, d: unknown): void; dispose(): void }>;
    };
    await withFakeDom(async (makeRoot) => {
      const root = makeRoot();
      const now = Date.now();
      let calls = 0;
      const view = await mod.render(root, {
        query: new URLSearchParams(),
        api: {
          get: async () => {
            calls++;
            return {
              counts: { need_reply: 1, pending: 0, triaged: 1, replied: 1, suppressed: 1, dismissed: 0, otp_blocked: 1, total: 3 },
              messages: [
                { id: "sms_1", sender: "+821011112222", sender_label: "김민수", received_at: now, body_redacted: "오늘 3시 미팅 가능하신가요?", otp_blocked: false, category: "work", triage_status: "triaged", need_reply: true, urgency: "high", summary: "3시 미팅 가능 여부 문의", draft_reply: "네, 3시에 가능합니다.", latest_reply: null },
                { id: "sms_otp", sender: "1588-0000", sender_label: null, received_at: now - 1000, body_redacted: null, otp_blocked: true, category: "otp", triage_status: "suppressed", need_reply: false, urgency: "low", summary: null, draft_reply: null, latest_reply: null },
              ],
            };
          },
        },
      });
      try {
        const text = root.textContent;
        assert.ok(text.includes("김민수"));
        assert.ok(text.includes("/evo sms reply sms_1 --draft"), "Slack 답장 명령 안내");
        assert.ok(text.includes("OTP 차단"), "OTP 차단 배지");
        assert.ok(text.includes("원문을 표시하지 않으며"), "OTP 원문 미노출 안내");
        // 탭 버튼 외에 발송 버튼이나 form submit이 없어야 한다
        const buttons = root.findAll((el) => el.tagName === "button");
        for (const b of buttons) assert.equal(b.getAttribute("role"), "tab", `문자 화면 버튼은 필터 탭뿐이어야 한다: ${b.textContent}`);
        assert.equal(root.findAll((el) => el.tagName === "form").length, 0);
        view.onEvent("sms.updated", { type: "sms.notify" });
        await waitFor(() => calls >= 2, 3_000);
      } finally {
        view.dispose();
      }
    });
  });

  it("alerts.js: 미해결 경보 배너·경보 목록·내장 스케줄러·ops.* SSE 자동 새로고침", async () => {
    const mod = (await import(new URL("../../src/web/views/alerts.js", import.meta.url).href)) as {
      render(root: unknown, ctx: unknown): Promise<{ onEvent(n: string, d: unknown): void; dispose(): void }>;
    };
    await withFakeDom(async (makeRoot) => {
      const root = makeRoot();
      const now = Date.now();
      let calls = 0;
      const view = await mod.render(root, {
        query: new URLSearchParams(),
        api: {
          get: async (url: string) => {
            calls++;
            if (url.startsWith("/api/alerts")) {
              return {
                counts: { open: 1, resolved: 1, critical_open: 1, warn_open: 0 },
                alerts: [
                  { id: "oa_1", kind: "disk_low", severity: "critical", fingerprint: "disk_low:/", status: "open", message: "디스크 여유 4.1 GiB", detail: { avail_gib: 4.1 }, first_seen_at: now - 600_000, last_seen_at: now, resolved_at: null },
                ],
              };
            }
            return {
              counts: { total: 1, enabled: 1, disabled: 0, failed: 0 },
              schedules: [
                { id: "morning-brief", name: "아침 브리핑", kind: "briefing", cron: "0 9 * * *", every_minutes: null, jitter_sec: 60, enabled: true, last_status: "succeeded", last_run_at: now - 3600_000, next_run_at: now + 3600_000, last_summary: "어제 미션 5건 완료", spec: { workflow: null, agents: [], notify: true, input_keys: [], has_command: false, command_name: null }, recent_runs: [{ id: "sr_1", status: "succeeded", mission_id: null, output_summary: "어제 미션 5건 완료", error: null, started_at: now - 3600_000, finished_at: now - 3595_000 }] },
              ],
            };
          },
        },
      });
      try {
        const text = root.textContent;
        assert.ok(text.includes("미해결 운영 경보 1건"));
        assert.ok(text.includes("디스크 여유 4.1 GiB"));
        assert.ok(text.includes("아침 브리핑"));
        assert.ok(text.includes("cron: 0 9 * * *"));
        const beforeCalls = calls;
        view.onEvent("ops.updated", { type: "ops.notify" });
        await waitFor(() => calls > beforeCalls, 3_000);
      } finally {
        view.dispose();
      }
    });
  });
});

describe("mission-8 dashboard-ext: 성능/가용성 분리·경보·스케줄·문자 읽기 API", () => {
  let ctx: ReturnType<typeof makeRunner>;
  let api: ApiServer;
  let port: number;
  let token: string;

  before(async () => {
    ctx = makeRunner("dash-m8-ext", { EVOROUTE_LADDER: "fake" });
    assert.ok(registerWorkflow(ctx.runner.db, { yaml: WF, files: {} }).ok);
    token = ensureToken(ctx.home).token;
    api = new ApiServer({ runner: ctx.runner, token, version: "test", port: 0, pollMs: 50, staticHandler: createStaticHandler() });
    port = await api.listen();
  });
  after(async () => {
    await api.close();
    ctx.cleanup();
  });

  async function loginSession(): Promise<{ session: Record<string, string>; csrf: string }> {
    const link = await call(port, "POST", "/api/auth/link", { headers: { authorization: `Bearer ${token}` } });
    assert.equal(link.status, 201);
    const u = new URL(String(link.json.url));
    const r = await call(port, "GET", `${u.pathname}${u.search}`);
    assert.equal(r.status, 200);
    const proof = /name="evoroute-session" content="([A-Za-z0-9_-]{43})"/.exec(r.text)?.[1];
    assert.ok(proof);
    const cookie = String(r.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
    const session = { cookie, "x-evoroute-session": proof };
    const s = await call(port, "GET", "/api/session", { headers: session });
    return { session, csrf: String(s.json.csrf) };
  }

  it("c1: /api/stats·/api/stats/agents가 성능(performance) vs 가용성(availability)을 분리 계산하고 하위 호환을 유지한다", async () => {
    const db = ctx.runner.db;
    const now = Date.now();
    const bearer = { authorization: `Bearer ${token}` };

    // 빈 기간에는 summary 비율이 모두 null
    const emptyRes = await call(port, "GET", `/api/stats?from=${now + 60_000}`, { headers: bearer });
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyRes.headers["cache-control"], "no-store");
    assert.deepEqual(emptyRes.json.summary, {
      runs: 0, ok: 0, success_rate: null, perf_runs: 0, perf_ok: 0, perf_success_rate: null, avail_failures: 0, avail_rate: null,
    });

    db.prepare("INSERT INTO missions (id, workflow_id, workflow_ver, title, inputs_json, status, source, created_at) VALUES ('m_stat','hello',1,'통계','{}','succeeded','web',?)").run(now - 20_000);
    db.prepare("INSERT INTO step_runs (mission_id, step_id, kind, depends_on, depth, status, attempts_used) VALUES ('m_stat','s1','code','[]',0,'succeeded',8)").run();
    db.prepare("INSERT INTO route_decisions (id, mission_id, step_id, category, candidates_json, chosen_agent, decided_by, outcome_class, created_at) VALUES ('rd_avail','m_stat','s1','code','[]','codex','rule','availability',?)").run(now - 10_000);
    db.prepare("INSERT INTO route_decisions (id, mission_id, step_id, category, candidates_json, chosen_agent, decided_by, outcome_class, created_at) VALUES ('rd_perf','m_stat','s1','code','[]','claude','rule','performance',?)").run(now - 10_000);

    const insA = db.prepare(`INSERT INTO attempts (id, mission_id, step_id, seq, agent, model, model_resolved, route_decision_id, reason, status, fail_class, workspace, run_dir, started_at, finished_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'/tmp','/tmp',?,?)`);
    // claude(sonnet-4): 2 ok + 1 verify_failed(성능) + 1 limited(가용성) + 1 auth_expired(가용성) -> runs=5, ok=2, perf_runs=3, perf_ok=2, avail_failures=2
    insA.run("a_c1", "m_stat", "s1", 1, "claude", "sonnet", "sonnet-4", "rd_perf", "first", "succeeded", null, now - 9_000, now - 8_000);
    insA.run("a_c2", "m_stat", "s1", 2, "claude", "sonnet", "sonnet-4", "rd_perf", "first", "succeeded", null, now - 8_000, now - 7_000);
    insA.run("a_c3", "m_stat", "s1", 3, "claude", "sonnet", "sonnet-4", "rd_perf", "retry_same", "failed", "verify_failed", now - 7_000, now - 6_000);
    insA.run("a_c4", "m_stat", "s1", 4, "claude", "sonnet", "sonnet-4", null, "first", "failed", "limited", now - 6_000, now - 5_000);
    insA.run("a_c5", "m_stat", "s1", 5, "claude", "sonnet", "sonnet-4", null, "transient_reroute", "failed", "auth_expired", now - 5_000, now - 4_000);
    // codex(gpt-5): launch(started_at NULL) + lost + exit_nonzero(rd.outcome_class='availability') -> 모두 가용성 실패 -> perf_runs=0, perf_success_rate=null
    insA.run("a_x1", "m_stat", "s1", 6, "codex", "gpt-5", "gpt-5", null, "first", "failed", "launch", null, now - 3_000);
    insA.run("a_x2", "m_stat", "s1", 7, "codex", "gpt-5", "gpt-5", null, "first", "lost", "lost", now - 3_000, now - 2_000);
    insA.run("a_x3", "m_stat", "s1", 8, "codex", "gpt-5", "gpt-5", "rd_avail", "first", "failed", "exit_nonzero", now - 2_000, now - 1_000);

    const r1 = await call(port, "GET", "/api/stats/agents", { headers: bearer });
    const r2 = await call(port, "GET", "/api/stats", { headers: bearer });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.deepEqual(r2.json, r1.json, "/api/stats와 /api/stats/agents 응답이 동일하다");

    const byAgent = r1.json.by_agent as Record<string, unknown>[];
    const claude = byAgent.find((x) => x.agent === "claude")!;
    assert.equal(claude.runs, 5);
    assert.equal(claude.ok, 2);
    assert.equal(claude.success_rate, 0.4);
    assert.equal(claude.limited, 1);
    assert.equal(claude.perf_runs, 3);
    assert.equal(claude.perf_ok, 2);
    assert.equal(claude.perf_success_rate, 0.667);
    assert.equal(claude.avail_failures, 2);
    assert.equal(claude.avail_rate, 0.6);

    const codex = byAgent.find((x) => x.agent === "codex")!;
    assert.equal(codex.runs, 3, "started_at이 NULL인 launch 실패(a_x1)도 가용성 모수에 포함된다");
    assert.equal(codex.ok, 0);
    assert.equal(codex.perf_runs, 0);
    assert.equal(codex.perf_ok, 0);
    assert.equal(codex.perf_success_rate, null, "성능 평가 모수가 0이면 null");
    assert.equal(codex.avail_failures, 3);
    assert.equal(codex.avail_rate, 0);
    assert.equal(codex.avg_ms, 1000, "avg_ms는 started_at이 있는 시도(a_x2·a_x3 각 1000ms)만으로 계산된다");

    assert.deepEqual(r1.json.summary, {
      runs: 8,
      ok: 2,
      success_rate: 0.25,
      perf_runs: 3,
      perf_ok: 2,
      perf_success_rate: 0.667,
      avail_failures: 5,
      avail_rate: 0.375,
    });
    assert.ok(Array.isArray(r1.json.by_category));
    assert.ok(Array.isArray(r1.json.failures));
    assert.ok(Array.isArray(r1.json.limit_hits));
    assert.ok(Array.isArray(r1.json.missions));
  });

  it("c1: /api/alerts·/api/schedules·/api/sms 조회·필터·인증·비밀/OTP 보호·읽기 전용 불변식", async () => {
    const db = ctx.runner.db;
    const now = Date.now();
    const bearer = { authorization: `Bearer ${token}` };
    const { session, csrf } = await loginSession();

    // ── ops_alerts 시드 (detail_json에 미마스킹 비밀·중첩 authorization·URL·여러 줄 인용 비밀 포함해 읽기 시점 재마스킹 검증) ──
    db.prepare(`INSERT INTO ops_alerts (id, kind, severity, fingerprint, status, message, detail_json, first_seen_at, last_seen_at, resolved_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      "oa_crit", "disk_low", "critical", "disk_low:/", "open", "디스크 여유 3.2 GiB (token=VERIFY_ALERT_MSG_SECRET password=\"ML_LF_FIRST\nML_LF_SECOND\")",
      JSON.stringify({ avail_gib: 3.2, api_key: "secret-alert-key-999", api_token: "VERIFY_ALERT_TOKEN", endpoint: "https://internal.example/hook", note: "password='ML_CRLF_FIRST\r\nML_CRLF_SECOND'", nested: { authorization: "Bearer VERIFY_ALERT_BEARER_SECRET" } }),
      now - 20_000, now - 1_000, null,
    );
    db.prepare(`INSERT INTO ops_alerts (id, kind, severity, fingerprint, status, message, detail_json, first_seen_at, last_seen_at, resolved_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run("oa_warn", "signin_expiring", "warn", "signin:codex", "open", "codex 인증 만료 임박", JSON.stringify({ agent: "codex" }), now - 15_000, now - 5_000, null);
    db.prepare(`INSERT INTO ops_alerts (id, kind, severity, fingerprint, status, message, detail_json, first_seen_at, last_seen_at, resolved_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run("oa_res", "tailscale_down", "warn", "ts:down", "resolved", "Tailscale 복구됨", JSON.stringify({ peer: "air" }), now - 30_000, now - 2_000, now - 2_000);

    // ── schedules + schedule_runs 시드 (다양한 커맨드·요약·오류 비밀 형태 포함: 명령 본문 비노출, 요약/오류 bare token 재마스킹) ──
    const insSched = db.prepare(`INSERT INTO schedules (id, name, kind, cron, every_minutes, jitter_sec, enabled, silent_token, spec_json, last_run_at, next_run_at, last_status, last_summary, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    insSched.run(
      "sc_1", "보안 점검 1", "script", null, 30, 45, 1, "NO_REPLY",
      JSON.stringify({ command: "MY_API_KEY=supersecretvalue123 curl -H 'Authorization: Basic dXNlcjpwYXNz' -H 'X-Api-Key: abcd1234efgh5678' https://internal.example/hook", workflow: null, inputs: { api_token: "TOP_SECRET_INPUT_VALUE" }, agents: [], notify: true }),
      now - 10_000, now + 1800_000, "succeeded", "정상 (sk-ant-secretkey1234567890 token=VERIFY_SUMMARY_SECRET)", now,
    );
    insSched.run(
      "sc_2", "보안 점검 2", "script", null, 60, 30, 1, "NO_REPLY",
      JSON.stringify({ command: "mysql -pHunter2Hunter2 -e 'SELECT 1'", workflow: null, inputs: {}, agents: [], notify: true }),
      null, now + 3600_000, null, null, now,
    );
    insSched.run(
      "sc_3", "보안 점검 3", "script", null, 60, 30, 1, "NO_REPLY",
      JSON.stringify({ command: "psql postgres://u:pw1234@h/db -c 'SELECT 1'", workflow: null, inputs: {}, agents: [], notify: true }),
      null, now + 3600_000, null, null, now,
    );
    insSched.run(
      "sc_4", "보안 점검 4", "script", null, 60, 30, 1, "NO_REPLY",
      JSON.stringify({ command: "/opt/private-dir/run.sh --pw=abc123xyz", workflow: null, inputs: {}, agents: [], notify: true }),
      null, now + 3600_000, null, null, now,
    );
    insSched.run(
      "sc_5", "보안 점검 5", "script", null, 60, 30, 1, "NO_REPLY",
      JSON.stringify({ command: "TOKEN=VERIFY_BARE_TOKEN SECRET=VERIFY_BARE_SECRET PASSWORD=VERIFY_PASSWORD echo ok", workflow: null, inputs: {}, agents: [], notify: true }),
      null, now + 3600_000, null, "password=\"FIRST_SECRET SECOND_SECRET\" token=\"ESC\\\" QUOTED_SECRET\" secret=\"ML_UNCLOSED_FIRST\nML_UNCLOSED_SECOND", now,
    );
    insSched.run(
      "sc_6", "보안 점검 6", "script", null, 60, 30, 1, "NO_REPLY",
      JSON.stringify({ command: "TOKEN=FIRST_SECRET\\ SECOND_SECRET echo ok", workflow: null, inputs: {}, agents: [], notify: true }),
      null, now + 3600_000, null, null, now,
    );
    insSched.run(
      "sc_7", "보안 점검 7", "script", null, 60, 30, 1, "NO_REPLY",
      JSON.stringify({ command: "TOKEN=\"UNCLOSED_ENV SECRET_TAIL echo ok", workflow: null, inputs: {}, agents: [], notify: true }),
      null, now + 3600_000, null, null, now,
    );
    const insRun = db.prepare(`INSERT INTO schedule_runs (id, schedule_id, slot_at, status, mission_id, output_summary, error, owner_pid, owner_start, owner_token, started_at, finished_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (let i = 1; i <= 6; i++) {
      insRun.run(
        `sr_${i}`, "sc_1", now - i * 60_000, i === 1 ? "failed" : "succeeded", null,
        `run ${i} secret=VERIFY_RUN_SUMMARY_SECRET password="FIRST_SECRET SECOND_SECRET"`,
        i === 1 ? `timeout token=VERIFY_ERROR_SECRET password='FIRST_SECRET SECOND_SECRET' api_key='ESC\\' SINGLE_SECRET'` : null,
        1234, "start", "SUPER_SECRET_LEASE_TOKEN", now - i * 60_000, now - i * 60_000 + 500,
      );
    }

    // ── sms_messages + sms_replies 시드 ──
    const insSms = db.prepare(`INSERT INTO sms_messages (id, sender, sender_label, is_from_me, received_at, body_redacted, otp_blocked, category, triage_status, need_reply, urgency, summary, draft_reply, created_at, updated_at)
      VALUES (?,?,?,0,?,?,?,?,?,?,?,?,?,?,?)`);
    insSms.run("sms_need", "+821011112222", "김민수", now - 1_000, `오늘 오후 3시 회의 가능하신가요? password="FIRST_SECRET SECOND_SECRET" token="ML_LF_FIRST\nML_LF_SECOND"`, 0, "work", "triaged", 1, "high", "오후 3시 회의 일정 문의 password='ML_CRLF_FIRST\r\nML_CRLF_SECOND'", `네, 오후 3시에 가능합니다. password='FIRST_SECRET SECOND_SECRET' secret="ML_UNCLOSED_FIRST\nML_UNCLOSED_SECOND`, now - 1_000, now - 1_000);
    insSms.run("sms_replied", "+821033334444", "박지영", now - 2_000, "자료 보내주셔서 감사합니다!", 0, "personal", "replied", 0, "normal", "자료 수령 감사 인사", null, now - 2_000, now - 2_000);
    insSms.run("sms_ad", "1544-9999", null, now - 3_000, "(광고) 특가 할인 행사", 0, "ad", "suppressed", 0, "low", null, null, now - 3_000, now - 3_000);
    insSms.run("sms_otp", "1588-1234", null, now - 4_000, "[은행] 인증번호 987654 절대 타인 노출 금지", 1, "otp", "suppressed", 0, "low", "민감 요약", "민감 초안", now - 4_000, now - 4_000);
    insSms.run("sms_long", "+821077778888", null, now - 5_000, `${"a-".repeat(4000)} Basic plan`, 0, "other", "dismissed", 0, "low", null, null, now - 5_000, now - 5_000);

    db.prepare(`INSERT INTO sms_replies (id, sms_id, idempotency_key, recipient, body, approved_by, approved_channel, status, error, created_at, updated_at, sent_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run("srp_old", "sms_replied", "k_old", "+821033334444", "이전 시도", "U_OP", "C_OPS", "failed", "imsg timeout", now - 1_900, now - 1_900, null);
    db.prepare(`INSERT INTO sms_replies (id, sms_id, idempotency_key, recipient, body, approved_by, approved_channel, status, error, created_at, updated_at, sent_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run("srp_new", "sms_replied", "k_new", "+821033334444", "천만에요!", "U_OP", "C_OPS", "sent", null, now - 1_500, now - 1_500, now - 1_400);

    // 1) 인증·헤더 검사 (미인증 401, 세션 쿠키+헤더 200, Bearer 200, no-store)
    for (const p of ["/api/alerts", "/api/schedules", "/api/sms"]) {
      assert.equal((await call(port, "GET", p)).status, 401, `${p} 미인증 401`);
      const bySess = await call(port, "GET", p, { headers: session });
      assert.equal(bySess.status, 200, `${p} 세션 200`);
      assert.equal(bySess.headers["cache-control"], "no-store");
      const byBearer = await call(port, "GET", p, { headers: bearer });
      assert.equal(byBearer.status, 200, `${p} Bearer 200`);
      assert.equal(byBearer.headers["cache-control"], "no-store");
    }

    // 2) /api/alerts 필터·정렬·detail 읽기 재마스킹·counts
    const alertsAll = await call(port, "GET", "/api/alerts", { headers: session });
    assert.deepEqual(alertsAll.json.counts, { open: 2, resolved: 1, critical_open: 1, warn_open: 1 });
    assert.deepEqual((alertsAll.json.alerts as { id: string }[]).map((a) => a.id), ["oa_crit", "oa_res", "oa_warn"], "last_seen_at DESC 정렬");
    for (const secret of ["secret-alert-key-999", "VERIFY_ALERT_TOKEN", "VERIFY_ALERT_BEARER_SECRET", "VERIFY_ALERT_MSG_SECRET", "ML_LF_FIRST", "ML_LF_SECOND", "ML_CRLF_FIRST", "ML_CRLF_SECOND", "https://internal.example"]) {
      assert.ok(!alertsAll.text.includes(secret), `경보 응답에 민감 문자열(${secret})이 노출되지 않는다`);
    }
    assert.deepEqual((alertsAll.json.alerts as Record<string, unknown>[])[0]!.detail, {
      avail_gib: 3.2,
      api_key: "[redacted]",
      api_token: "[redacted]",
      endpoint: "[url]",
      note: "password='[redacted]'",
      nested: { authorization: "[redacted]" },
    });
    assert.equal((alertsAll.json.alerts as Record<string, unknown>[])[0]!.detail_json, undefined);
    const alertsOpen = await call(port, "GET", "/api/alerts?status=open&limit=1", { headers: bearer });
    assert.deepEqual((alertsOpen.json.alerts as { id: string }[]).map((a) => a.id), ["oa_crit"]);
    assert.equal((await call(port, "GET", "/api/alerts?status=bogus", { headers: bearer })).status, 400);
    assert.equal((await call(port, "GET", "/api/alerts?limit=0", { headers: bearer })).status, 400);
    assert.equal((await call(port, "GET", "/api/alerts?limit=201", { headers: bearer })).status, 400);
    assert.equal((await call(port, "POST", "/api/alerts", { headers: { ...session, "x-evoroute-csrf": csrf }, body: {} })).status, 405);

    // 3) /api/schedules 최근 5건·명령 본문/비밀 비노출·basename만 허용·요약/오류 재마스킹
    const sched = await call(port, "GET", "/api/schedules", { headers: session });
    assert.equal(sched.status, 200);
    for (const secret of [
      "supersecretvalue123",
      "dXNlcjpwYXNz",
      "abcd1234efgh5678",
      "Hunter2Hunter2",
      "pw1234",
      "abc123xyz",
      "private-dir",
      "VERIFY_BARE_TOKEN",
      "VERIFY_BARE_SECRET",
      "VERIFY_PASSWORD",
      "VERIFY_SUMMARY_SECRET",
      "VERIFY_RUN_SUMMARY_SECRET",
      "VERIFY_ERROR_SECRET",
      "FIRST_SECRET",
      "SECOND_SECRET",
      "QUOTED_SECRET",
      "SINGLE_SECRET",
      "ML_UNCLOSED_FIRST",
      "ML_UNCLOSED_SECOND",
      "UNCLOSED_ENV",
      "SECRET_TAIL",
      "TOP_SECRET_INPUT_VALUE",
      "sk-ant-secretkey1234567890",
      "SUPER_SECRET_LEASE_TOKEN",
    ]) {
      assert.ok(!sched.text.includes(secret), `스케줄 응답에 민감 문자열(${secret})이 노출되지 않는다`);
    }
    const scList = sched.json.schedules as Record<string, unknown>[];
    assert.equal(scList.length, 7);
    const byId = new Map(scList.map((s) => [String(s.id), s]));
    const sc1 = byId.get("sc_1")!;
    assert.equal((sc1.recent_runs as unknown[]).length, 5, "최근 실행은 최대 5건");
    assert.equal(sc1.spec_json, undefined, "원문 spec_json은 내보내지 않는다");
    assert.deepEqual(sc1.spec, { workflow: null, agents: [], notify: true, input_keys: ["api_token"], has_command: true, command_name: "curl" });
    assert.equal((byId.get("sc_2")!.spec as Record<string, unknown>).command_name, "mysql");
    assert.equal((byId.get("sc_3")!.spec as Record<string, unknown>).command_name, "psql");
    assert.equal((byId.get("sc_4")!.spec as Record<string, unknown>).command_name, "run.sh");
    assert.equal((byId.get("sc_5")!.spec as Record<string, unknown>).command_name, "echo");
    assert.equal((byId.get("sc_6")!.spec as Record<string, unknown>).has_command, true);
    assert.equal((byId.get("sc_6")!.spec as Record<string, unknown>).command_name, null, "이스케이프 공백 환경변수 구문은 fail-closed(null)");
    assert.equal((byId.get("sc_7")!.spec as Record<string, unknown>).has_command, true);
    assert.equal((byId.get("sc_7")!.spec as Record<string, unknown>).command_name, null, "미닫힘 따옴표 구문은 fail-closed(null)");
    assert.equal((await call(port, "PATCH", "/api/schedules", { headers: { ...session, "x-evoroute-csrf": csrf }, body: {} })).status, 405);

    // 4) /api/sms 필터·counts·OTP 마스킹·인용 비밀 마스킹·선형 복잡도·최근 sms_replies 조인·쓰기 경로 차단
    const smsStart = performance.now();
    const smsAll = await call(port, "GET", "/api/sms", { headers: session });
    const smsMs = performance.now() - smsStart;
    assert.equal(smsAll.status, 200);
    assert.ok(smsMs < 1_000, `8000자 반복 문자열 마스킹도 선형 시간으로 빠르게 끝나야 한다 (${smsMs.toFixed(1)}ms)`);
    assert.ok(!smsAll.text.includes("987654"), "OTP 차단 행은 원문을 절대 노출하지 않는다");
    assert.ok(!smsAll.text.includes("FIRST_SECRET"), "인용된 비밀 앞 토큰이 노출되지 않는다");
    assert.ok(!smsAll.text.includes("SECOND_SECRET"), "인용된 비밀 공백 뒤 토큰이 노출되지 않는다");
    for (const mlSecret of ["ML_LF_FIRST", "ML_LF_SECOND", "ML_CRLF_FIRST", "ML_CRLF_SECOND", "ML_UNCLOSED_FIRST", "ML_UNCLOSED_SECOND"]) {
      assert.ok(!smsAll.text.includes(mlSecret), `여러 줄·미닫힘 인용 비밀(${mlSecret})이 노출되지 않는다`);
    }
    const smsCounts = smsAll.json.counts as Record<string, number>;
    assert.equal(smsCounts.need_reply, 1);
    assert.equal(smsCounts.pending, 0);
    assert.equal(smsCounts.triaged, 1);
    assert.equal(smsCounts.replied, 1);
    assert.equal(smsCounts.suppressed, 2);
    assert.equal(smsCounts.dismissed, 1);
    assert.equal(smsCounts.otp_blocked, 1);
    const smsRows = smsAll.json.messages as Record<string, unknown>[];
    const longRow = smsRows.find((m) => m.id === "sms_long")!;
    assert.ok(String(longRow.body_redacted).endsWith("Basic plan"), "평문 Basic plan은 과마스킹하지 않는다");

    // 이미 마스킹된 [redacted] 값에 닫는 대괄호가 이중('[redacted]]')으로 남지 않아야 한다
    insSms.run(
      "sms_redacted_fmt", "+821066665555", null, now - 6_000,
      "MY_SECRET_TOKEN=sk-ant-1234567890 SLACK_BOT_TOKEN=xoxb-1234567890-abcdef token: [redacted] z",
      0, "other", "dismissed", 0, "low", null, null, now - 6_000, now - 6_000,
    );
    const fmtRes = await call(port, "GET", "/api/sms?status=dismissed&limit=50", { headers: session });
    const fmtRow = (fmtRes.json.messages as Record<string, unknown>[]).find((m) => m.id === "sms_redacted_fmt")!;
    assert.equal(fmtRow.body_redacted, "MY_SECRET_TOKEN=[redacted] SLACK_BOT_TOKEN=[redacted] token: [redacted] z");
    assert.ok(!String(fmtRow.body_redacted).includes("[redacted]]"), "이중 닫는 대괄호가 생기지 않는다");

    // 'a-' 반복 8000자 본문 50건 조회가 선형 시간(합계 < 200ms)에 끝나야 한다(VIEW_URI_CRED 역추적 회귀)
    const evilBody = "a-".repeat(4000);
    for (let i = 0; i < 50; i++) {
      insSms.run(`sms_perf_${i}`, "+821000000000", null, now - 10_000 - i, evilBody, 0, "other", "dismissed", 0, "low", null, null, now - 10_000 - i, now - 10_000 - i);
    }
    const batchStart = performance.now();
    const batchRes = await call(port, "GET", "/api/sms?status=dismissed&limit=50", { headers: session });
    const batchMs = performance.now() - batchStart;
    assert.equal(batchRes.status, 200);
    assert.equal((batchRes.json.messages as unknown[]).length, 50);
    assert.ok(batchMs < 200, `8000자 문자 50건 마스킹 합계는 200ms 미만이어야 한다 (${batchMs.toFixed(1)}ms)`);
    db.prepare("DELETE FROM sms_messages WHERE id='sms_redacted_fmt' OR id LIKE 'sms_perf_%'").run();
    const otpRow = smsRows.find((m) => m.id === "sms_otp")!;
    assert.equal(otpRow.otp_blocked, true);
    assert.equal(otpRow.body_redacted, null);
    assert.equal(otpRow.summary, null);
    assert.equal(otpRow.draft_reply, null);

    const repliedRow = smsRows.find((m) => m.id === "sms_replied")!;
    assert.deepEqual(repliedRow.latest_reply, { id: "srp_new", status: "sent", approved_by: "U_OP", sent_at: now - 1_400, error: null });

    const smsNeed = await call(port, "GET", "/api/sms?status=need_reply", { headers: bearer });
    assert.deepEqual((smsNeed.json.messages as { id: string }[]).map((m) => m.id), ["sms_need"]);
    const smsSup = await call(port, "GET", "/api/sms?status=suppressed&limit=1", { headers: bearer });
    assert.equal((smsSup.json.messages as unknown[]).length, 1);
    assert.equal((await call(port, "GET", "/api/sms?status=bad", { headers: bearer })).status, 400);
    assert.equal((await call(port, "GET", "/api/sms?limit=999", { headers: bearer })).status, 400);

    // 읽기 전용 불변식: 대시보드에 발송(쓰기) 경로 없음 + 브리지 Bearer-only 유지
    assert.equal((await call(port, "POST", "/api/sms", { headers: { ...session, "x-evoroute-csrf": csrf }, body: {} })).status, 405);
    assert.equal((await call(port, "POST", "/api/sms/reply", { headers: { ...session, "x-evoroute-csrf": csrf }, body: { id: "sms_need" } })).status, 404);
    assert.equal((await call(port, "POST", "/api/sms/reply", { headers: bearer, body: { id: "sms_need" } })).status, 404);
    assert.equal((await call(port, "GET", "/api/sms/outbox", { headers: session })).status, 403, "브리지 outbox는 대시보드 세션으로 열리지 않는다");
    assert.equal((await call(port, "POST", "/api/sms/ingest", { headers: { ...session, "x-evoroute-csrf": csrf }, body: { messages: [] } })).status, 403, "브리지 ingest는 대시보드 세션으로 열리지 않는다");

    // Host·Origin 방어
    assert.equal(await raw(port, `GET /api/sms HTTP/1.1\nHost: evil.example\nAuthorization: Bearer ${token}`), 421);
    assert.equal((await call(port, "GET", "/api/alerts", { headers: { ...session, origin: "http://evil.example" } })).status, 403);

    // SSE 이벤트 매핑 및 sms.updated·ops.updated 신호 전용(data: null) 페이로드 화이트리스트 확인
    assert.equal(sseName("sms.notify"), "sms.updated");
    assert.equal(sseName("sms.triage"), "sms.updated");
    assert.equal(sseName("ops.notify"), "ops.updated");
    assert.equal(sseName("ops.probe"), "ops.updated");
    assert.equal(sseName("schedule.ran"), "ops.updated");
    assert.equal(sseName("daemon.noise"), null);

    const beforeSeq = (db.prepare("SELECT coalesce(max(seq),0) AS n FROM events").get() as { n: number }).n;
    appendEvent(db, { type: "mission.started", source: "engine", missionId: "m_stat", data: { stepCount: 1 } });
    appendEvent(db, { type: "sms.notify", source: "daemon", data: { smsId: "sms_need", text: "SSE_SECRET_SMS_DRAFT_BODY" } });
    appendEvent(db, { type: "ops.notify", source: "ops", data: { alertId: "oa_crit", text: "SSE_SECRET_OPS_DETAIL" } });
    appendEvent(db, { type: "schedule.ran", source: "ops", data: { scheduleId: "sc_1", output: "SSE_SECRET_SCHED_OUT" } });
    appendEvent(db, { type: "daemon.noise", source: "daemon", data: { secret: "IGNORED_NOISE" } });

    const sseText = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const r = http.request({ host: "127.0.0.1", port, path: `/api/stream?logs=0&after=${beforeSeq}`, agent: false, headers: bearer }, (res) => {
        assert.equal(res.statusCode, 200);
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buf += chunk;
          if (buf.includes("schedule.ran")) {
            r.destroy();
            resolve(buf);
          }
        });
      });
      r.on("error", (e) => ((e as NodeJS.ErrnoException).code === "ECONNRESET" ? undefined : reject(e)));
      r.end();
    });
    assert.ok(!sseText.includes("SSE_SECRET_SMS_DRAFT_BODY"), "sms.updated SSE는 본문·초안을 싣지 않는다");
    assert.ok(!sseText.includes("SSE_SECRET_OPS_DETAIL"), "ops.updated SSE는 운영 알림 본문을 싣지 않는다");
    assert.ok(!sseText.includes("SSE_SECRET_SCHED_OUT"), "schedule.* SSE는 실행 출력을 싣지 않는다");
    assert.ok(!sseText.includes("IGNORED_NOISE"), "화이트리스트 밖 이벤트는 스트림으로 보내지 않는다");
    const frames = sseText.split("\n\n").filter((f) => f.includes("event: "));
    const parsed = frames.map((f) => ({
      event: /^event: (.+)$/m.exec(f)?.[1],
      payload: JSON.parse(/^data: (.+)$/m.exec(f)![1]!) as Record<string, unknown>,
    }));
    assert.deepEqual(parsed.map((x) => [x.event, x.payload.type, x.payload.data, "truncated" in x.payload]), [
      ["mission.updated", "mission.started", { stepCount: 1 }, false],
      ["sms.updated", "sms.notify", null, false],
      ["ops.updated", "ops.notify", null, false],
      ["ops.updated", "schedule.ran", null, false],
    ]);
  });
});
