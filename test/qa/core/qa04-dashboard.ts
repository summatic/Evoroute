import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { readToken, tokenPath } from "../../../src/daemon/auth.js";
import { call, healthStatus, openStream } from "../support/http.js";
import { missionStatus } from "../support/queries.js";
import { waitUntil, type QaSandbox } from "../support/sandbox.js";

/**
 * QA04 · 데몬과 대시보드(종합 §5). 사람 확인 H1(승인 가독성·키보드 동선)은 이 자동 검증의 몫이 아니다.
 * 실제 `evoroute daemon --port 0`을 띄우고 `evoroute dashboard`가 준 1회용 링크를 새 세션으로 연다.
 * 읽기·쓰기·SSE와 화면 새로고침 경로, 잘못된 직접 경로를 확인한 뒤 데몬을 정리하고 포트가 닫혔음을 확인한다.
 * 링크 코드·세션 키·CSRF·토큰 원문은 보고에 남기지 않는다.
 *
 * 아직 이 시나리오가 확인하지 않는 것(선행 노드가 소스에 반영하지 않은 동작이라 소스가 우선이다): 링크 유효 시간 만료와
 * 최신 응답 보장(B15). 이 시나리오는 1회 사용(두 번째 401)과 쿠키·CSRF·SSE 인증만 고정한다. B15가 들어오면 여기에 더한다.
 */

const WF = `id: qa-dash
version: 1
inputs:
  msg: { type: string, required: true }
steps:
  - id: say
    prompt: "SAY {{inputs.msg}}"
    verify: [output_nonempty]
`;

export async function qa04(sb: QaSandbox): Promise<void> {
  const wfFile = path.join(sb.root, "qa-dash.yaml");
  fs.writeFileSync(wfFile, WF);
  assert.equal(sb.cli(["workflow", "add", wfFile]).code, 0);

  // 데몬이 없으면 링크를 만들지 않는다.
  const none = sb.cli(["dashboard"]);
  assert.equal(none.code, 1);
  assert.match(none.err, /데몬이 떠 있지 않습니다/);

  const daemon = await sb.startDaemon("daemon");
  const port = daemon.port;
  assert.ok(port > 0 && port < 65536, "포트 0으로 띄워 운영체제가 정한 루프백 포트");
  const token = readToken(sb.home);
  assert.ok(token, "데몬이 토큰을 만들었다");
  sb.addSecret(token);
  assert.equal(fs.statSync(tokenPath(sb.home)).mode & 0o077, 0, "토큰 파일은 소유자 전용");
  assert.equal(await healthStatus(port), 200);

  // 1) 1회용 링크: 코드가 든 URL을 stdout으로, 장기 토큰은 URL에 넣지 않는다.
  const link = sb.cli(["dashboard"]);
  assert.equal(link.code, 0, link.err);
  const url = new URL(link.out.trim());
  sb.addSecret(url.searchParams.get("code"));
  assert.equal(url.host, `127.0.0.1:${port}`);
  assert.equal(url.pathname, "/auth");
  assert.ok(url.searchParams.get("code"));
  assert.ok(!link.out.includes(token), "장기 토큰은 URL에 넣지 않는다");

  // 2) 새 세션으로 연다: 쿠키(HttpOnly·SameSite=Strict)와 탭 보관 키를 받고, 같은 링크는 두 번 쓸 수 없다.
  const login = await call(port, "GET", `${url.pathname}${url.search}`);
  assert.equal(login.status, 200);
  const setCookie = String(login.headers["set-cookie"]?.[0] ?? "");
  for (const attr of ["HttpOnly", "SameSite=Strict", "Path=/"]) assert.ok(setCookie.includes(attr), `쿠키 속성 ${attr}`);
  assert.match(setCookie, new RegExp(`^evoroute_session_${port}=`));
  const cookie = setCookie.split(";")[0]!;
  sb.addSecret(cookie.split("=")[1]);
  const proof = /name="evoroute-session" content="([A-Za-z0-9_-]{43})"/.exec(login.text)?.[1];
  assert.ok(proof, "탭 보관 키가 응답에 있다");
  sb.addSecret(proof);
  assert.equal(login.headers["cache-control"], "no-store");
  assert.equal((await call(port, "GET", `${url.pathname}${url.search}`)).status, 401, "1회용 링크는 한 번만");
  const session = { cookie, "x-evoroute-session": proof };
  const info = await call(port, "GET", "/api/session", { headers: session });
  assert.equal(info.status, 200);
  assert.equal(info.json.kind, "session");
  const csrf = String(info.json.csrf);
  sb.addSecret(csrf);
  assert.ok(Number(info.json.expires_at) > Date.now(), "세션이 유효 시간 안이다");

  // 3) 읽기: 인증 없음·위조 쿠키는 401, 세션은 200.
  assert.equal((await call(port, "GET", "/api/missions")).status, 401);
  assert.equal((await call(port, "GET", "/api/missions", { headers: { cookie: `evoroute_session_${port}=forged` } })).status, 401);
  assert.equal((await call(port, "GET", "/api/missions", { headers: { cookie } })).status, 401, "탭 보관 키 없이 쿠키만으로는 읽지 못한다");
  const list = await call(port, "GET", "/api/missions", { headers: session });
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.missions, []);
  const wfs = await call(port, "GET", "/api/workflows", { headers: session });
  assert.ok((wfs.json.workflows as { id: string }[]).some((w) => w.id === "qa-dash"));
  const stream = await openStream(sb, port, `/api/stream?logs=0&session=${proof}`, { cookie });
  assert.equal(stream.status, 200, "쿠키와 탭 보관 키로 SSE를 연다");
  assert.equal((await openStream(sb, port, "/api/stream?logs=0", {})).status, 401, "인증 없는 SSE는 401");

  // 4) 쓰기: 세션 쓰기는 CSRF 헤더가 필요하다. 거부된 쓰기는 아무것도 바꾸지 않는다.
  const submitBody = { workflow: "qa-dash", inputs: { msg: "from-dashboard" } };
  assert.equal((await call(port, "POST", "/api/missions", { headers: session, body: submitBody })).status, 403, "CSRF 없음");
  assert.equal((await call(port, "POST", "/api/missions", { headers: { ...session, "x-evoroute-csrf": `${csrf}x` }, body: submitBody })).status, 403, "CSRF 틀림");
  assert.equal((await call(port, "POST", "/api/missions", { body: submitBody })).status, 401, "인증 없음");
  assert.equal(((await call(port, "GET", "/api/missions", { headers: session })).json.missions as unknown[]).length, 0, "거부된 쓰기는 미션을 만들지 않았다");
  const created = await call(port, "POST", "/api/missions", { headers: { ...session, "x-evoroute-csrf": csrf }, body: submitBody });
  assert.equal(created.status, 201, created.text);
  const id = String(created.json.id);

  // 5) 데몬이 미션을 실행하고, 최신 응답과 SSE가 같은 종료 상태를 보인다.
  const db = sb.db();
  await waitUntil("대시보드로 넣은 미션 성공", () => missionStatus(db, id) === "succeeded", { timeoutMs: 60_000, why: () => sb.redact(daemon.output()) });
  await waitUntil("SSE에 mission.succeeded", () => stream.text().includes('"type":"mission.succeeded"') && stream.text().includes(id), { timeoutMs: 15_000, why: () => sb.redact(stream.text()) });
  const detail = await call(port, "GET", `/api/missions/${id}`, { headers: session });
  assert.equal(detail.status, 200);
  assert.equal((detail.json.mission as { status: string } | undefined)?.status ?? detail.json.status, "succeeded");
  assert.equal(((await call(port, "GET", "/api/missions", { headers: session })).json.missions as { id: string; status: string }[]).find((m) => m.id === id)?.status, "succeeded");
  assert.ok(/event: mission\./.test(stream.text()), "SSE가 이벤트 이름을 보냈다");

  // 6) 화면 새로고침: 화면 경로는 같은 HTML(데이터 없음), 잘못된 직접 경로는 404, 잘못된 Host는 421.
  for (const p of ["/", `/m/${id}`, "/sessions", "/alerts"]) {
    const page = await call(port, "GET", p, { headers: { cookie } });
    assert.equal(page.status, 200, p);
    assert.match(String(page.headers["content-type"]), /text\/html/);
    assert.ok(!page.text.includes(id) || p.includes(id), "화면 HTML에는 데이터가 들어 있지 않다");
  }
  assert.equal((await call(port, "GET", "/no/such/page", { headers: { cookie } })).status, 404);
  assert.equal((await call(port, "GET", "/api/missions/m_nope", { headers: session })).status, 404);
  assert.equal((await call(port, "GET", "/api/no-such", { headers: session })).status, 404);
  assert.equal((await call(port, "GET", "/api/health", { headers: { host: "evil.example" } })).status, 421, "다른 Host는 거부");
  sb.note("대시보드 읽기·쓰기·SSE·새로고침", `미션 ${id} 성공, 링크 1회·CSRF 거부 확인`);

  // 7) 정리: SIGTERM으로 끝나고 포트가 닫힌다. 토큰·링크 원문은 데몬 출력에 없다.
  stream.close();
  const exit = await daemon.stop("SIGTERM");
  assert.equal(exit.code, 0, sb.redact(daemon.output()));
  assert.equal(await healthStatus(port), 0, "포트가 닫혔다");
  assert.ok(!daemon.output().includes(token), "데몬 출력에 토큰이 없다");
  assert.ok(!daemon.output().includes(url.searchParams.get("code")!), "데몬 출력에 로그인 코드가 없다");
}
