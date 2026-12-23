import http from "node:http";
import type { AddressInfo } from "node:net";
import { REAL_AGENTS } from "../adapters/index.js";
import type { Db } from "../db/db.js";
import { probeAvailability } from "../doctor.js";
import { decideInteraction } from "../interactions/decide.js";
import { deleteUserSchedule, saveUserSchedule, type UserScheduleResult } from "../ops/user-schedules.js";
import { runFile } from "../runner/files.js";
import type { Runner } from "../runner/runner.js";
import { tokenMatches } from "./auth.js";
import { type FileIdent, LogFollower, logFrame } from "./log-tail.js";
import { type SubmitRequest } from "./queue.js";
import {
  ackSmsOutbox, claimSmsOutbox, getMission, ingestSms, InteractionInputError, listInteractions, listMissions, listWorkflowDefs, parseIngestBody, QueryError, queueStats, requestCancel, setHold, sanitizeInteractionForApi, SmsInputError, startSmsSend, submitMission,
} from "./service.js";
import { agentHealth, agentStats, attemptLogTail, getAttempt, getWorkflowDef, listAlerts, listRouteDecisions, listSchedules, listSessions, listSmsMessages, rerunMission } from "./views.js";
import { WebAuth, type WebSession } from "./web-auth.js";

/**
 * 로컬 HTTP API(설계 8.2). node:http만 쓴다.
 *
 * 경계
 *  - 127.0.0.1에만 바인드한다.
 *  - Host 헤더는 정확히 `127.0.0.1:<port>` 또는 `localhost:<port>` 하나여야 한다(DNS 리바인딩 차단). 중복 Host,
 *    absolute-form 요청 대상(`GET http://…`), 다른 Origin(브라우저가 보내는 교차 출처)은 거부한다.
 *  - /api/health를 뺀 모든 /api/ 요청(읽기·쓰기·SSE)은 인증을 요구한다(dashboard 노드 결정: 같은 Mac의 다른 OS 사용자가
 *    미션 입력·출력·로그를 읽지 못하게). 방법은 둘이다.
 *      (a) 토큰 헤더(`X-Evoroute-Token` 또는 `Authorization: Bearer`): CLI·스크립트. 상수 시간 비교.
 *      (b) 대시보드 세션: 1회용 링크로 받은 쿠키와 브라우저 출처별 보관 키를 함께 검사한다.
 *          세션으로 하는 쓰기는 `X-Evoroute-CSRF` 헤더도 검사한다.
 *    쓰기 본문은 application/json만 받는다.
 *  - 모든 응답에 CSP(default-src 'self')·X-Content-Type-Options: nosniff·Referrer-Policy: no-referrer·X-Frame-Options: DENY.
 *  - 문자 브리지 API(`/api/sms/ingest`·`/api/sms/outbox`·`/api/sms/outbox/:id/start`·`/api/sms/outbox/:id/result`, mission-8
 *    imsg-bridge)는 Authorization: Bearer 토큰으로만 받고(X-Evoroute-Token·대시보드 세션은 403) sms.enabled일 때만 연다(꺼져 있으면
 *    409). 별도 imsg-bridge 프로세스가 부른다. start·result는 claim 세대 표가 지금 것일 때만 받는다(오래된 시도는 409).
 *
 * `/api/`·`/auth` 밖의 경로는 staticHandler(대시보드 화면, static.ts)에 넘기고, 없으면 404.
 */

export interface ApiOptions {
  runner: Runner;
  token: string;
  version: string;
  /** 0이면 임의 포트(테스트) */
  port: number;
  keepaliveMs?: number;
  pollMs?: number;
  /** SSE drain 제한 시간(테스트용) */
  drainTimeoutMs?: number;
  /** 접수가 들어오면 데몬 루프를 깨운다 */
  onSubmitted?: () => void;
  /** interactions 결정 시 Slack 카드 갱신 등을 즉시 깨운다 */
  onInteractionChanged?: () => void;
  /** 대시보드가 정적 파일을 붙일 자리. 처리했으면 true. */
  staticHandler?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => boolean | Promise<boolean>;
  /** /api/health에 덧붙일 값(데몬 pid 등) */
  health?: () => Record<string, unknown>;
  /** 대시보드 세션 시계(테스트용) */
  now?: () => number;
}

/** 모든 응답에 붙이는 보안 헤더 */
export const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};

type Auth = { kind: "token" } | { kind: "session"; session: WebSession };

const BIND_HOST = "127.0.0.1";
const MAX_BODY = 64 * 1024;
const MAX_STREAMS = 64;
const EVENT_BATCH = 500;
/** SSE 소켓 버퍼 상한과 drain 제한 시간: 넘으면 연결을 닫는다(클라이언트는 Last-Event-ID로 다시 붙는다). */
export const SSE_MAX_BUFFER = 4 * 1024 * 1024;
export const SSE_DRAIN_TIMEOUT_MS = 30_000;
/**
 * 한 번의 쓰기(틱) 바이트 예산(리뷰 daemon 2라운드 막음 6). 이벤트는 SSE_EVENT_BUDGET까지 담고, 남은 예산을 로그에 준다.
 * DB에서도 행 크기를 먼저 보고 예산만큼만 읽는다. 그보다 큰 이벤트 하나는 data 없이 truncated로 보낸다.
 */
export const SSE_WRITE_BUDGET = 1024 * 1024;
const SSE_EVENT_BUDGET = 768 * 1024;
export const SSE_EVENT_MAX = 256 * 1024;


class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export class ApiServer {
  readonly server: http.Server;
  private readonly db: Db;
  private allowedHosts = new Set<string>();
  private readonly streams = new Set<() => void>();
  private boundPort = 0;
  private webAuth: WebAuth | null = null;

  constructor(private readonly o: ApiOptions) {
    this.db = o.runner.db;
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((e: unknown) => this.fail(res, e));
    });
    // 느린 클라이언트가 헤더를 끝없이 끌지 못하게 한다. SSE는 응답이 길 뿐 요청은 짧다.
    this.server.headersTimeout = 10_000;
    this.server.requestTimeout = 30_000;
  }

  get port(): number {
    return this.boundPort;
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (e: Error) => reject(e);
      this.server.once("error", onError);
      this.server.listen(this.o.port, BIND_HOST, () => {
        this.server.off("error", onError);
        this.boundPort = (this.server.address() as AddressInfo).port;
        this.allowedHosts = new Set([`127.0.0.1:${this.boundPort}`, `localhost:${this.boundPort}`]);
        this.webAuth = new WebAuth(this.boundPort, this.o.now);
        resolve(this.boundPort);
      });
    });
  }

  /** 새 연결을 받지 않고, 열린 SSE를 끊고, 남은 연결을 닫는다. */
  close(): Promise<void> {
    for (const end of [...this.streams]) end();
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    const url = this.checkBoundary(req);
    const p = url.pathname;
    const method = req.method ?? "GET";
    if (p === "/auth") return this.only(method, "GET", () => this.login(res, url));
    if (!p.startsWith("/api/")) {
      if (this.o.staticHandler && (await this.o.staticHandler(req, res, url))) return;
      throw new HttpError(404, "not_found", "없는 경로입니다");
    }
    if (p === "/api/health") return this.only(method, "GET", () => this.health(res));
    const auth = this.authenticate(req, url);
    // 쿠키로 하는 쓰기는 CSRF 값을 함께 요구한다(토큰 헤더는 브라우저가 알아서 붙이지 않으므로 그 자체로 CSRF에 안전하다)
    if (method !== "GET" && method !== "HEAD" && auth.kind === "session" && !this.webAuth!.csrfMatches(auth.session, req.headers["x-evoroute-csrf"])) {
      throw new HttpError(403, "csrf", "쓰기 요청에는 X-Evoroute-CSRF 헤더가 필요합니다");
    }
    const q = url.searchParams;
    const m = (re: RegExp) => re.exec(p);
    let r: RegExpExecArray | null;
    if (p === "/api/session") return this.only(method, "GET", () => send(res, 200, auth.kind === "session" ? { kind: "session", csrf: auth.session.csrf, expires_at: auth.session.expiresAt } : { kind: "token" }));
    if (p === "/api/auth/link") return this.only(method, "POST", () => this.issueLink(res, auth));
    if (p === "/api/stream") {
      // 쿠키 세션으로 연 스트림은 세션이 끝나면(만료) 닫는다. 토큰 헤더는 데몬이 도는 동안 바뀌지 않는다.
      const cookie = req.headers.cookie;
      const valid = auth.kind === "session" ? () => this.webAuth!.fromCookie(cookie) === auth.session : () => true;
      return this.only(method, "GET", () => this.stream(req, res, url, valid));
    }
    if (p === "/api/workflows") return this.only(method, "GET", () => send(res, 200, { workflows: listWorkflowDefs(this.db, { latestOnly: q.get("all") !== "1" }) }));
    if (p === "/api/missions") {
      if (method === "GET") return this.list(res, url);
      if (method === "POST") return this.submit(req, res);
      throw new HttpError(405, "method_not_allowed", "GET 또는 POST만 받습니다");
    }
    if ((r = m(/^\/api\/missions\/([^/]+)\/cancel$/))) { const id = decodeId(r[1]!); return this.only(method, "POST", () => this.cancel(req, res, id)); }
    if ((r = m(/^\/api\/missions\/([^/]+)\/(hold|release)$/))) { const id = decodeId(r[1]!); const held = r[2] === "hold"; return this.only(method, "POST", () => this.hold(req, res, id, held)); }
    if ((r = m(/^\/api\/missions\/([^/]+)\/rerun$/))) { const id = decodeId(r[1]!); return this.only(method, "POST", () => this.rerun(req, res, id)); }
    if ((r = m(/^\/api\/missions\/([^/]+)$/))) { const id = decodeId(r[1]!); return this.only(method, "GET", () => this.mission(res, id)); }
    if ((r = m(/^\/api\/attempts\/([^/]+)\/log$/))) {
      const id = decodeId(r[1]!);
      return this.only(method, "GET", () => {
        const lines = q.get("tail") === null ? 500 : Number(q.get("tail"));
        if (!Number.isInteger(lines) || lines < 1) throw new HttpError(400, "bad_tail", "tail은 양의 정수입니다");
        const t = attemptLogTail(this.db, id, lines);
        if (!t) throw new HttpError(404, "not_found", `시도 없음: ${id}`);
        send(res, 200, t);
      });
    }
    if ((r = m(/^\/api\/attempts\/([^/]+)$/))) {
      const id = decodeId(r[1]!);
      return this.only(method, "GET", () => {
        const a = getAttempt(this.db, id);
        if (!a) throw new HttpError(404, "not_found", `시도 없음: ${id}`);
        send(res, 200, a);
      });
    }
    if (p === "/api/sessions") return this.only(method, "GET", () => send(res, 200, { sessions: listSessions(this.db, this.o.runner.cfg.tmuxSocket) }));
    if (p === "/api/stats/agents" || p === "/api/stats") return this.only(method, "GET", () => send(res, 200, agentStats(this.db, { ...optMs(q, "from"), ...optMs(q, "to") })));
    if (p === "/api/alerts") {
      return this.only(method, "GET", () =>
        this.query(() =>
          send(res, 200, listAlerts(this.db, {
            ...(q.get("status") ? { status: q.get("status")! } : {}),
            ...(q.get("limit") !== null ? { limit: Number(q.get("limit")) } : {}),
          })),
        ),
      );
    }
    if (p === "/api/schedules") {
      if (method === "GET") return send(res, 200, listSchedules(this.db));
      if (method === "POST") return this.saveSchedule(req, res, null);
      throw new HttpError(405, "method_not_allowed", "GET 또는 POST만 받습니다");
    }
    if ((r = m(/^\/api\/schedules\/([^/]+)$/))) {
      const id = decodeId(r[1]!);
      if (method === "PUT") return this.saveSchedule(req, res, id);
      if (method === "DELETE") return this.scheduleResult(res, deleteUserSchedule(this.db, id), 200);
      throw new HttpError(405, "method_not_allowed", "PUT 또는 DELETE만 받습니다");
    }
    if (p === "/api/sms") {
      return this.only(method, "GET", () =>
        this.query(() =>
          send(res, 200, listSmsMessages(this.db, {
            ...(q.get("status") ? { status: q.get("status")! } : {}),
            ...(q.get("limit") !== null ? { limit: Number(q.get("limit")) } : {}),
          })),
        ),
      );
    }
    if (p === "/api/interactions") {
      return this.only(method, "GET", () =>
        this.query(() => {
          const out = listInteractions(this.db, {
            ...(q.get("status") ? { status: q.get("status")!.split(",") } : {}),
            ...(q.get("target_kind") ? { targetKind: q.get("target_kind")! } : {}),
            ...(q.get("target_id") ? { targetId: q.get("target_id")! } : {}),
            ...(q.get("limit") !== null ? { limit: Number(q.get("limit")) } : {}),
          });
          send(res, 200, { interactions: out.interactions.map(sanitizeInteractionForApi) });
        }),
      );
    }
    if ((r = m(/^\/api\/interactions\/([^/]+)\/decide$/))) {
      const id = decodeId(r[1]!);
      return this.only(method, "POST", () => this.decideInteractionApi(req, res, auth, id));
    }
    if (p === "/api/routing/decisions") {
      return this.only(method, "GET", () =>
        this.query(() => send(res, 200, listRouteDecisions(this.db, { ...(q.get("cursor") ? { cursor: q.get("cursor")! } : {}), ...(q.get("limit") !== null ? { limit: Number(q.get("limit")) } : {}) }))),
      );
    }
    // 문자 브리지 전용(mission-8 imsg-bridge): 토큰 헤더로만(대시보드 세션 거부), sms.enabled일 때만
    if (p === "/api/sms/ingest") return this.only(method, "POST", () => this.smsIngest(req, res, auth));
    if (p === "/api/sms/outbox") return this.only(method, "GET", () => this.smsOutbox(req, res, auth, q));
    if ((r = m(/^\/api\/sms\/outbox\/([^/]+)\/start$/))) { const id = decodeId(r[1]!); return this.only(method, "POST", () => this.smsStart(req, res, auth, id)); }
    if ((r = m(/^\/api\/sms\/outbox\/([^/]+)\/result$/))) { const id = decodeId(r[1]!); return this.only(method, "POST", () => this.smsResult(req, res, auth, id)); }
    if ((r = m(/^\/api\/agents\/([^/]+)\/probe$/))) { const agent = decodeId(r[1]!); return this.only(method, "POST", () => this.probe(req, res, agent)); }
    if (p === "/api/agents/health") return this.only(method, "GET", () => send(res, 200, agentHealth(this.db)));
    if ((r = m(/^\/api\/workflows\/([^/]+)\/(\d{1,9})$/))) {
      const id = decodeId(r[1]!);
      const ver = Number(r[2]);
      return this.only(method, "GET", () => {
        const w = getWorkflowDef(this.db, id, ver);
        if (!w) throw new HttpError(404, "not_found", `워크플로우 없음: ${id} v${ver}`);
        send(res, 200, w);
      });
    }
    throw new HttpError(404, "not_found", "없는 API입니다");
  }

  /** 토큰 헤더 또는 대시보드 세션 쿠키와 출처별 보관 키. */
  private authenticate(req: http.IncomingMessage, url: URL): Auth {
    const header = req.headers["x-evoroute-token"];
    const authz = req.headers.authorization;
    const given = typeof header === "string" ? header : typeof authz === "string" && /^Bearer /i.test(authz) ? authz.slice(7).trim() : undefined;
    if (given !== undefined) {
      if (tokenMatches(this.o.token, given)) return { kind: "token" };
      throw new HttpError(401, "unauthorized", "토큰이 맞지 않습니다");
    }
    const session = this.webAuth!.fromCookie(req.headers.cookie);
    // EventSource는 헤더를 지정할 수 없어 이 GET 경로에서만 보관 키를 쿼리로 받는다.
    const proof = url.pathname === "/api/stream" && req.method === "GET" ? url.searchParams.get("session") : req.headers["x-evoroute-session"];
    if (session && this.webAuth!.proofMatches(session, proof)) return { kind: "session", session };
    throw new HttpError(401, "unauthorized", "인증이 필요합니다: 토큰 헤더(X-Evoroute-Token) 또는 `evoroute dashboard`가 주는 링크로 연 세션");
  }

  /** 1회용 로그인 코드 발급. 토큰 헤더로만(세션으로 새 세션을 늘리지 않는다). */
  private issueLink(res: http.ServerResponse, auth: Auth): void {
    if (auth.kind !== "token") throw new HttpError(403, "token_required", "로그인 링크는 토큰 헤더로만 만듭니다");
    const { code, expiresAt } = this.webAuth!.issueLink();
    send(res, 201, { url: `http://127.0.0.1:${this.boundPort}/auth?code=${encodeURIComponent(code)}`, expires_at: expiresAt });
  }

  /** GET /auth?code=: 1회용 코드를 세션으로 바꾸고 현재 출처의 탭에 보관 키를 전달한다. */
  private login(res: http.ServerResponse, url: URL): void {
    const r = this.webAuth!.redeem(url.searchParams.get("code"));
    if (!r) {
      const text = "로그인 링크가 만료됐거나 이미 쓰였습니다. 터미널에서 `evoroute dashboard`로 새 링크를 받으세요.\n";
      res.writeHead(401, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(text) });
      res.end(text);
      return;
    }
    // proof는 base64url 난수다. 외부 스크립트가 탭에 보관한 뒤 주소를 /로 바꾼다.
    const html = `<!doctype html><html lang="ko"><meta charset="utf-8"><title>evoroute 로그인</title><meta name="evoroute-session" content="${r.session.proof}"><script type="module" src="/auth.js"></script><body>로그인 중입니다. 대시보드를 열려면 JavaScript가 필요합니다.</body></html>`;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": this.webAuth!.setCookie(r.id), "cache-control": "no-store", "content-length": Buffer.byteLength(html) });
    res.end(html);
  }

  private query(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      if (e instanceof QueryError || e instanceof InteractionInputError) throw new HttpError(400, e.code, e.message);
      throw e;
    }
  }

  private only(method: string, allowed: string, fn: () => void | Promise<void>): void | Promise<void> {
    if (method !== allowed) throw new HttpError(405, "method_not_allowed", `${allowed}만 받습니다`);
    return fn();
  }

  /** Host·요청 대상·Origin 검사. 통과하면 경로를 돌려준다. */
  private checkBoundary(req: http.IncomingMessage): URL {
    const hosts: string[] = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i]!.toLowerCase() === "host") hosts.push(req.rawHeaders[i + 1]!);
    }
    const host = hosts[0]?.trim().toLowerCase();
    if (hosts.length !== 1 || host === undefined || !this.allowedHosts.has(host)) {
      throw new HttpError(421, "bad_host", "Host 헤더는 127.0.0.1:<port> 또는 localhost:<port>여야 합니다");
    }
    const target = req.url ?? "";
    // origin-form만 받는다. '//evil' 같은 경로는 URL 해석에서 호스트로 읽히므로 거부한다.
    if (!target.startsWith("/") || target.startsWith("//") || target.split("?", 1)[0]!.includes("\\")) throw new HttpError(400, "bad_target", "요청 대상은 /로 시작하는 경로여야 합니다");
    const origin = req.headers.origin;
    if (origin !== undefined && origin.toLowerCase() !== `http://${host}`) {
      throw new HttpError(403, "bad_origin", "다른 출처의 요청은 받지 않습니다");
    }
    return new URL(target, `http://${BIND_HOST}:${this.boundPort}`);
  }

  /** 본문이 있으면 application/json만 받는다(폼 같은 단순 요청 형식 거부). 본문이 없으면 {}. */
  private async readJson(req: http.IncomingMessage): Promise<unknown> {
    const type = String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > MAX_BODY) throw new HttpError(413, "too_large", `본문은 ${MAX_BODY}바이트 이하여야 합니다`);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY) throw new HttpError(413, "too_large", `본문은 ${MAX_BODY}바이트 이하여야 합니다`);
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    if (size === 0) return {};
    if (type !== "application/json") throw new HttpError(415, "unsupported_media_type", "본문은 application/json이어야 합니다");
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new HttpError(400, "bad_json", "본문이 올바른 JSON이 아닙니다");
    }
  }

  /** 에이전트 하나를 짧은 one-shot으로 다시 확인한다(`doctor --probe`와 같은 경로). 로그인한 뒤 비가용 표시를 푸는 데 쓴다. */
  private async probe(req: http.IncomingMessage, res: http.ServerResponse, agent: string): Promise<void> {
    await this.readJson(req);
    if (!(REAL_AGENTS as readonly string[]).includes(agent)) throw new HttpError(404, "not_found", `에이전트 없음: ${agent}`);
    const [result] = await probeAvailability(this.o.runner.cfg, [agent]);
    send(res, 200, result);
  }

  private health(res: http.ServerResponse): void {
    send(res, 200, { ok: true, version: this.o.version, queue: queueStats(this.db), ...(this.o.health?.() ?? {}) });
  }

  private async submit(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await this.readJson(req);
    const r = submitMission(this.o.runner, parseSubmit(body));
    if (!r.ok) {
      const status = r.kind === "limit" ? 429 : 422;
      send(res, status, { error: r.kind, message: r.errors.join("\n"), errors: r.errors });
      return;
    }
    this.o.onSubmitted?.();
    send(res, 201, { id: r.missionId, status: "queued", position: r.position, bundle_id: r.bundleId });
  }

  private async saveSchedule(req: http.IncomingMessage, res: http.ServerResponse, id: string | null): Promise<void> {
    const body = await this.readJson(req);
    this.scheduleResult(res, saveUserSchedule(this.o.runner, body, id), id === null ? 201 : 200);
  }

  private scheduleResult(res: http.ServerResponse, r: UserScheduleResult, okStatus: number): void {
    if (r.ok) return send(res, okStatus, { id: r.id });
    const status = { invalid: 422, not_found: 404, running: 409, limit: 429 }[r.code];
    send(res, status, { error: r.code, message: r.errors.join("\n"), errors: r.errors });
  }

  private async cancel(req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
    const body = (await this.readJson(req)) as { source?: unknown };
    const by = body && typeof body === "object" && body.source === "slack" ? "slack" : "web";
    const r = requestCancel(this.db, id, by);
    if (r.ok) {
      send(res, r.status === "canceled" ? 200 : 202, { id: r.missionId, status: r.status });
      return;
    }
    send(res, r.code === "not_found" ? 404 : 409, { error: r.code, message: r.message, ...(r.status ? { status: r.status } : {}) });
  }

  private async hold(req: http.IncomingMessage, res: http.ServerResponse, id: string, held: boolean): Promise<void> {
    await this.readJson(req);
    const r = setHold(this.db, id, held, "web");
    if (!r.ok) return send(res, r.code === "not_found" ? 404 : 409, { error: r.code, message: r.message, ...(r.status ? { status: r.status } : {}) });
    if (!held) this.o.onSubmitted?.();
    send(res, 200, { id: r.missionId, status: r.status, held: r.held });
  }

  private async rerun(req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
    await this.readJson(req);
    const r = rerunMission(this.o.runner, id);
    if (!r.ok) {
      const status = r.kind === "not_found" ? 404 : r.kind === "not_rerunnable" ? 409 : r.kind === "limit" ? 429 : 422;
      send(res, status, { error: r.kind, message: r.errors.join("\n"), errors: r.errors });
      return;
    }
    this.o.onSubmitted?.();
    send(res, 201, { id: r.missionId, status: "queued", position: r.position, bundle_id: r.bundleId, rerun_of: id });
  }

  /** POST /api/interactions/:id/decide {action, value?} — 결정 주체(web/api)는 인증에서 고정하며 클라이언트 입력으로 위조할 수 없다. */
  private async decideInteractionApi(req: http.IncomingMessage, res: http.ServerResponse, auth: Auth, id: string): Promise<void> {
    const raw = await this.readJson(req);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new HttpError(400, "bad_request", "본문은 JSON 객체여야 합니다");
    }
    const b = raw as Record<string, unknown>;
    const allowed = ["action", "value"];
    const extra = Object.keys(b).filter((k) => !allowed.includes(k));
    if (extra.length) {
      throw new HttpError(400, "bad_request", `모르는 키: ${extra.slice(0, 5).join(", ")}`);
    }
    if (typeof b.action !== "string" || !b.action.trim() || b.action.length > 80 || /[\u0000-\u001f\u007f]/.test(b.action)) {
      throw new HttpError(400, "bad_request", "action은 1~80자의 한 줄 문자열입니다");
    }
    if (b.value !== undefined && (typeof b.value !== "string" || b.value.length > 4_000)) {
      throw new HttpError(400, "bad_request", "value는 4000자 이하 문자열입니다");
    }
    const decidedBy = auth.kind === "session" ? "web" : "api";
    const r = decideInteraction(this.o.runner, {
      id,
      action: b.action.trim(),
      ...(typeof b.value === "string" ? { value: b.value } : {}),
      decidedBy,
      source: auth.kind === "session" ? "web" : "api",
      channel: "local",
      ...(this.o.now ? { now: this.o.now() } : {}),
      ...(this.o.onSubmitted ? { wake: this.o.onSubmitted } : {}),
    });
    if (r.ok || r.code === "expired") {
      this.o.onInteractionChanged?.();
    }
    if (!r.ok) {
      const status =
        r.code === "not_found"
          ? 404
          : r.code === "denied"
            ? 403
            : r.code === "already_closed" || r.code === "expired" || r.code === "conflict"
              ? 409
              : 400;
      send(res, status, { error: r.code, message: r.message, ...(r.interaction ? { interaction: sanitizeInteractionForApi(r.interaction) } : {}) });
      return;
    }
    send(res, 200, { ok: true, interaction: sanitizeInteractionForApi(r.interaction), message: r.message, ...(r.effect ? { effect: r.effect } : {}) });
  }

  /** 문자 브리지 API 공통 문: Authorization: Bearer 토큰만(X-Evoroute-Token·세션은 받지 않는다), sms.enabled만 */
  private smsGate(req: http.IncomingMessage, auth: Auth): void {
    const authz = req.headers.authorization;
    if (auth.kind !== "token" || typeof authz !== "string" || !/^Bearer /i.test(authz) || req.headers["x-evoroute-token"] !== undefined) {
      throw new HttpError(403, "token_required", "문자 브리지 API는 Authorization: Bearer 토큰으로만 부릅니다");
    }
    if (!this.o.runner.cfg.sms.enabled) throw new HttpError(409, "sms_disabled", "config.json의 sms.enabled가 꺼져 있습니다");
  }

  /** POST /api/sms/ingest {messages:[…]}: imsg-bridge가 읽은 수신 문자. 같은 ROWID·guid는 duplicate */
  private async smsIngest(req: http.IncomingMessage, res: http.ServerResponse, auth: Auth): Promise<void> {
    this.smsGate(req, auth);
    const body = await this.readJson(req);
    let items;
    try {
      items = parseIngestBody(body);
    } catch (e) {
      if (e instanceof SmsInputError) throw new HttpError(400, "bad_request", e.message);
      throw e;
    }
    const results = ingestSms(this.o.runner, items, { ...(this.o.onSubmitted ? { wake: this.o.onSubmitted } : {}) });
    send(res, 200, { results });
  }

  /** GET /api/sms/outbox?limit=N: 승인된 답장을 원자적으로 sending으로 꺼낸다 */
  private smsOutbox(req: http.IncomingMessage, res: http.ServerResponse, auth: Auth, q: URLSearchParams): void {
    this.smsGate(req, auth);
    const raw = q.get("limit");
    const limit = raw === null ? 10 : Number(raw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new HttpError(400, "bad_limit", "limit은 1~20 정수입니다");
    send(res, 200, { items: claimSmsOutbox(this.db, this.o.runner.cfg.slack, { limit }) });
  }

  /** 문자 브리지 본문: 정해진 키만 받는 JSON 객체 */
  private async smsBody(req: http.IncomingMessage, keys: readonly string[]): Promise<Record<string, unknown>> {
    const body = await this.readJson(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "bad_request", "본문은 JSON 객체여야 합니다");
    const extra = Object.keys(body).filter((k) => !keys.includes(k));
    if (extra.length) throw new HttpError(400, "bad_request", `모르는 키: ${extra.slice(0, 5).join(", ")}`);
    return body as Record<string, unknown>;
  }

  /** POST /api/sms/outbox/:id/start {idempotency_key, claim}: 발송 직전 세대 확인·임대 갱신. 오래된 claim이면 409 */
  private async smsStart(req: http.IncomingMessage, res: http.ServerResponse, auth: Auth, id: string): Promise<void> {
    this.smsGate(req, auth);
    const b = await this.smsBody(req, ["idempotency_key", "claim"]);
    const r = startSmsSend(this.db, this.o.runner.cfg.slack, id, { idempotency_key: b.idempotency_key, claim: b.claim });
    if (!r.ok) throw new HttpError(r.code === "not_found" ? 404 : r.code === "bad_request" ? 400 : 409, r.code, r.message);
    send(res, 200, { id, claim: r.claim });
  }

  /** POST /api/sms/outbox/:id/result {idempotency_key, claim, status: sent|failed, sent_guid?, error?} */
  private async smsResult(req: http.IncomingMessage, res: http.ServerResponse, auth: Auth, id: string): Promise<void> {
    this.smsGate(req, auth);
    const b = await this.smsBody(req, ["idempotency_key", "claim", "status", "sent_guid", "error"]);
    const r = ackSmsOutbox(this.db, id, { idempotency_key: b.idempotency_key, claim: b.claim, status: b.status, sent_guid: b.sent_guid, error: b.error });
    if (!r.ok) throw new HttpError(r.code === "not_found" ? 404 : r.code === "conflict" ? 409 : 400, r.code, r.message);
    send(res, 200, { id, status: r.status, changed: r.changed });
  }

  private list(res: http.ServerResponse, url: URL): void {
    const q = url.searchParams;
    const many = (k: string) => (q.get(k) ? q.get(k)!.split(",") : undefined);
    const limitRaw = q.get("limit");
    try {
      send(res, 200, listMissions(this.db, {
        ...(many("status") ? { status: many("status")! } : {}),
        ...(many("workflow") ? { workflow: many("workflow")! } : {}),
        ...(many("source") ? { source: many("source")! } : {}),
        ...(many("agent") ? { agent: many("agent")! } : {}),
        ...optMs(q, "from"),
        ...optMs(q, "to"),
        ...(q.get("cursor") ? { cursor: q.get("cursor")! } : {}),
        ...(limitRaw !== null ? { limit: Number(limitRaw) } : {}),
      }));
    } catch (e) {
      if (e instanceof QueryError) throw new HttpError(400, e.code, e.message);
      throw e;
    }
  }

  private mission(res: http.ServerResponse, id: string): void {
    const m = getMission(this.db, id);
    if (!m) throw new HttpError(404, "not_found", `미션 없음: ${id}`);
    send(res, 200, m);
  }

  /**
   * SSE. 이벤트 ID는 events.seq이고, 마지막으로 보낸 seq보다 큰 것만 seq 순으로 보낸다.
   * SQLite 쓰기 트랜잭션은 한 번에 하나라 seq는 커밋 순서대로 할당·공개된다. 커밋되지 않은 행은 독자에게 보이지 않고, 롤백된
   * 트랜잭션의 seq는 다음 커밋이 다시 쓸 수 있지만(AUTOINCREMENT의 sqlite_sequence 갱신도 함께 롤백된다) 그 번호는 보낸 적이
   * 없다. 나중에 커밋되는 행은 이미 커밋된 어느 행보다 seq가 크므로 "seq > 마지막"으로 이어받으면 빠지거나 겹치는 이벤트가 없다.
   *
   * 한 틱의 쓰기는 SSE_WRITE_BUDGET(1 MiB) 이하다(2라운드 막음 6): DB에서 본문 크기를 먼저 보고 이벤트 예산만큼만 읽고,
   * 실제 프레임 크기로 다시 자르며, 커서(last)는 실제로 담은 프레임까지만 옮긴다. 남은 예산 하나를 모든 attempt의 로그가
   * 나눠 쓰고(LogFollower.pump), 들어가지 않는 로그 조각은 오프셋을 두고 다음 틱에 보낸다. SSE_EVENT_MAX를 넘는 이벤트 하나는 seq·이벤트 이름을 그대로 두고 data 없이 truncated로 보낸다.
   *
   * 쓰기는 본문·keepalive 모두 write() 하나로 한다(리뷰 daemon 1라운드 막음 7). 소켓 버퍼가 차면 drain까지 다음 읽기와
   * keepalive를 멈추고, drain이 SSE_DRAIN_TIMEOUT_MS 안에 오지 않거나 버퍼가 SSE_MAX_BUFFER를 넘으면 연결을 닫는다
   * (클라이언트는 Last-Event-ID로 다시 붙는다). 연결이 닫히면 대기와 리스너, 연 로그 파일을 모두 푼다.
   */
  private stream(req: http.IncomingMessage, res: http.ServerResponse, url: URL, authValid: () => boolean = () => true): void {
    if (this.streams.size >= MAX_STREAMS) throw new HttpError(503, "too_many_streams", "열린 스트림이 너무 많습니다");
    const withLogs = url.searchParams.get("logs") !== "0";
    // 기준 seq와 실행 중 attempt 목록을 한 읽기 스냅샷에서 읽는다: 목록에 있던 attempt는 지금 파일 끝부터, 그 뒤에 창을 연
    // attempt는 attempt.running 이벤트(seq > 기준)로 발견해 처음부터 보낸다.
    let logs: LogFollower | null = null;
    let maxSeq = 0;
    this.db.exec("BEGIN");
    try {
      logs = withLogs ? new LogFollower(this.logSource()) : null;
      maxSeq = (this.db.prepare("SELECT coalesce(max(seq),0) AS n FROM events").get() as { n: number }).n;
    } finally {
      this.db.exec("COMMIT");
    }
    const raw = req.headers["last-event-id"] ?? url.searchParams.get("after") ?? undefined;
    let last = maxSeq;
    if (raw !== undefined) {
      const text = String(raw).trim();
      if (!/^\d{1,15}$/.test(text)) {
        logs?.close();
        throw new HttpError(400, "bad_last_event_id", "Last-Event-ID는 events.seq 정수여야 합니다");
      }
      // DB를 새로 만든 뒤라 클라이언트 값이 더 크면, 그 사이 이벤트가 없으므로 지금 끝에서 시작한다.
      last = Math.min(Number(text), maxSeq);
    }
    const connectSeq = maxSeq;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(`retry: 2000\nid: ${last}\n: evoroute stream from ${last}\n\n`);

    // 먼저 크기만 보고(본문은 읽지 않음) 이번 틱의 끝 seq를 정한 뒤, 그 범위만 읽는다.
    // SSE_EVENT_MAX를 넘는 본문과 신호 전용 이벤트(sms.*·ops.*·schedule.*)는 data_json을 아예 SELECT에서 읽지 않는다.
    const signalSql = "(type LIKE 'sms.%' OR type LIKE 'ops.%' OR type LIKE 'schedule.%')";
    const nextSizes = this.db.prepare(`SELECT seq, CASE WHEN ${signalSql} THEN 0 ELSE coalesce(length(CAST(data_json AS BLOB)),0) END AS len FROM events WHERE seq > ? ORDER BY seq LIMIT ${EVENT_BATCH}`);
    const nextEvents = this.db.prepare(`SELECT seq, at, mission_id, step_id, attempt_id, type,
      CASE WHEN NOT ${signalSql} AND length(CAST(data_json AS BLOB)) <= ${SSE_EVENT_MAX} THEN data_json END AS data_json,
      CASE WHEN ${signalSql} THEN 0 ELSE coalesce(length(CAST(data_json AS BLOB)),0) END AS len
      FROM events WHERE seq > ? AND seq <= ? ORDER BY seq`);
    let busy = false;
    let closed = false;
    let draining: Promise<void> | null = null;

    /** 본문·keepalive 공용 쓰기. 버퍼가 차면 drain 대기를 건다. */
    const write = (text: string): void => {
      if (closed) return;
      if (res.writableLength + Buffer.byteLength(text) > SSE_MAX_BUFFER) {
        end(); // 클라이언트는 Last-Event-ID로 다시 붙는다
        return;
      }
      if (res.write(text) || draining) return;
      draining = new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          res.off("drain", done);
          res.off("close", done);
          draining = null;
          resolve();
        };
        const timer = setTimeout(() => {
          done();
          end(); // 읽지 않는 클라이언트
        }, this.o.drainTimeoutMs ?? SSE_DRAIN_TIMEOUT_MS);
        res.on("drain", done);
        res.on("close", done);
      });
    };

    type Row = { seq: number; at: number; mission_id: string | null; step_id: string | null; attempt_id: string | null; type: string; data_json: string | null; len: number };
    const pump = async () => {
      if (busy || closed || draining) return;
      if (!authValid()) {
        end(); // 세션 만료: 브라우저는 다시 붙다가 401을 받고 로그인 안내를 띄운다
        return;
      }
      busy = true;
      try {
        // 이번 틱에 읽을 끝 seq: 본문 크기(상한 초과분은 0으로 침)의 합이 이벤트 예산을 넘기 전까지, 적어도 한 행
        const sizes = nextSizes.all(last) as { seq: number; len: number }[];
        let upto = last;
        let planned = 0;
        for (const r of sizes) {
          const len = r.len > SSE_EVENT_MAX ? 0 : r.len;
          if (upto > last && planned + len > SSE_EVENT_BUDGET) break;
          planned += len;
          upto = r.seq;
        }
        const more = upto < (sizes[sizes.length - 1]?.seq ?? last) || sizes.length === EVENT_BATCH;
        const rows = upto > last ? (nextEvents.all(last, upto) as Row[]) : [];
        let out = "";
        let bytes = 0;
        let sent = last;
        let cursor = last;
        let stoppedEarly = false;
        for (const r of rows) {
          const name = sseName(r.type);
          let frame = "";
          if (name) {
            // sms.updated·ops.updated는 화면 새로고침 신호 전용이다: 본문·초안·운영 상세는 각 조회 API의 마스킹·OTP 차단 규칙을 통해서만 내보낸다.
            const signalOnly = name === "sms.updated" || name === "ops.updated";
            const truncated = !signalOnly && r.data_json === null && r.len > 0;
            const data = signalOnly
              ? { seq: r.seq, at: r.at, type: r.type, mission_id: null, step_id: null, attempt_id: null, data: null }
              : {
                  seq: r.seq, at: r.at, type: r.type, mission_id: r.mission_id, step_id: r.step_id, attempt_id: r.attempt_id,
                  data: r.data_json ? (JSON.parse(r.data_json) as unknown) : null,
                  // 너무 큰 본문은 보내지 않는다. 전문은 GET /api/missions/:id의 events에서 본다.
                  ...(truncated ? { truncated: true, data_bytes: r.len } : {}),
                };
            frame = `id: ${r.seq}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
            const size = Buffer.byteLength(frame);
            // 실제 프레임이 예산을 넘으면 이 행부터 다음 틱으로 미룬다(커서는 실제로 담은 프레임까지만)
            if (bytes > 0 && bytes + size > SSE_WRITE_BUDGET) {
              stoppedEarly = true;
              break;
            }
            bytes += size;
          }
          cursor = r.seq;
          if (logs && r.type === "attempt.running" && r.attempt_id && r.seq > connectSeq) logs.started(r.attempt_id);
          if (frame) {
            out += frame;
            sent = r.seq;
          }
        }
        // 보내지 않는 종류만 남았어도 이어받을 위치는 앞으로 옮긴다: data 없는 id 블록은 이벤트를 만들지 않고 마지막 ID만 바꾼다.
        if (cursor > sent) out += `id: ${cursor}\n\n`;
        last = cursor;
        // 로그는 이벤트 프레임·커서 마커까지 잰 실제 길이를 뺀 나머지 예산 하나를 모든 attempt가 나눠 쓴다(3라운드 막음 1)
        if (logs) for (const chunk of logs.pump(SSE_WRITE_BUDGET - Buffer.byteLength(out))) out += logFrame(chunk);
        if (out) write(out);
        if (draining) await draining;
        // 예산 때문에 다 못 보냈으면 바로 이어서 보낸다
        if ((more || stoppedEarly || logs?.backlogged) && !closed) setImmediate(() => void pump());
      } catch (e) {
        end();
        console.error(`SSE 오류: ${(e as Error).message}`);
      } finally {
        busy = false;
      }
    };
    const poll = setInterval(() => void pump(), this.o.pollMs ?? 250);
    const keepalive = setInterval(() => {
      // 본문이 밀려 있으면 keepalive를 더 쌓지 않는다(소켓이 살아 있다는 것은 drain 대기가 확인한다).
      if (!draining) write(": keepalive\n\n");
    }, this.o.keepaliveMs ?? 15_000);
    const end = () => {
      if (closed) return;
      closed = true;
      clearInterval(poll);
      clearInterval(keepalive);
      this.streams.delete(end);
      logs?.close();
      // 밀린 버퍼가 있으면 기다리지 않고 끊는다. 응답 close가 drain 대기를 풀고 리스너를 지운다.
      if (draining) res.destroy();
      else res.end();
    };
    this.streams.add(end);
    req.on("close", end);
    res.on("close", end);
    res.on("error", end);
    void pump();
  }

  /** log.append의 원천: attempts 표와 run 폴더의 term.log. events 행이 아니므로 SSE id를 붙이지 않는다. */
  private logSource() {
    const running = this.db.prepare("SELECT id, mission_id, run_dir FROM attempts WHERE collected_at IS NULL AND status IN ('running','killing')");
    const one = this.db.prepare("SELECT mission_id, run_dir, collected_at FROM attempts WHERE id=?");
    // 실행기가 만든 term.log의 신원(attempt.launching 데이터). 없으면(이전 버전) 로그를 보내지 않는다.
    const launching = this.db.prepare("SELECT json_extract(data_json,'$.termLog') AS ident FROM events WHERE attempt_id=? AND type='attempt.launching' ORDER BY seq DESC LIMIT 1");
    const identOf = (id: string): FileIdent | null => {
      const raw = (launching.get(id) as { ident: string | null } | undefined)?.ident;
      if (!raw) return null;
      const v = JSON.parse(raw) as Partial<FileIdent>;
      return typeof v?.dev === "string" && typeof v.ino === "string" && typeof v.birth === "string" ? { dev: v.dev, ino: v.ino, birth: v.birth } : null;
    };
    return {
      running: () => (running.all() as { id: string; mission_id: string; run_dir: string }[])
        .map((r) => ({ id: r.id, mission_id: r.mission_id, file: runFile(r.run_dir, "term"), ident: identOf(r.id) })),
      collected: (id: string) => (one.get(id) as { collected_at: number | null } | undefined)?.collected_at != null,
      lookup: (id: string) => {
        const r = one.get(id) as { mission_id: string; run_dir: string } | undefined;
        return r ? { mission_id: r.mission_id, file: runFile(r.run_dir, "term"), ident: identOf(id) } : undefined;
      },
    };
  }

  private fail(res: http.ServerResponse, e: unknown): void {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (e instanceof HttpError) {
      send(res, e.status, { error: e.code, message: e.message, ...e.extra });
      return;
    }
    console.error(`API 오류: ${(e as Error).stack ?? String(e)}`);
    send(res, 500, { error: "internal", message: "내부 오류" });
  }
}

/** events.type → SSE 이벤트 이름. 화면·Slack이 쓰지 않는 종류(daemon.* 등)는 보내지 않는다. */
export function sseName(type: string): string | null {
  if (type.startsWith("mission.")) return "mission.updated";
  if (type.startsWith("step.") || type.startsWith("verify.") || type.startsWith("workspace.")) return "step.updated";
  if (type.startsWith("attempt.") || type.startsWith("agent.")) return "attempt.state";
  if (type.startsWith("sms.")) return "sms.updated";
  if (type.startsWith("ops.") || type.startsWith("schedule.")) return "ops.updated";
  return null;
}

/** 기간 필터 값(unix ms). 없으면 빈 객체, 형식이 틀리면 400. */
function optMs(q: URLSearchParams, key: "from" | "to"): { from?: number; to?: number } {
  const v = q.get(key);
  if (v === null || v === "") return {};
  if (!/^\d{1,15}$/.test(v)) throw new HttpError(400, "bad_request", `${key}는 unix ms 정수입니다`);
  return { [key]: Number(v) };
}

function decodeId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "bad_id", "미션 ID가 올바르지 않습니다");
  }
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

const str = (v: unknown, name: string, max: number): string => {
  if (typeof v !== "string" || !v || v.length > max) throw new HttpError(400, "bad_request", `${name}: ${max}자 이하 문자열이어야 합니다`);
  return v;
};

/** POST /api/missions 본문: {workflow, inputs?, agents?, version?, title?, source?: web|slack, slack?: {channel, thread_ts, user}} */
export function parseSubmit(body: unknown): SubmitRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "bad_request", "본문은 JSON 객체여야 합니다");
  const b = body as Record<string, unknown>;
  const allowed = new Set(["workflow", "inputs", "agents", "version", "title", "source", "slack"]);
  const unknown = Object.keys(b).filter((k) => !allowed.has(k));
  if (unknown.length) throw new HttpError(400, "bad_request", `모르는 필드: ${unknown.join(", ")}`);
  const inputs = Object.create(null) as Record<string, string>;
  if (b.inputs !== undefined) {
    if (!b.inputs || typeof b.inputs !== "object" || Array.isArray(b.inputs)) throw new HttpError(400, "bad_request", "inputs는 객체여야 합니다");
    for (const [k, v] of Object.entries(b.inputs as Record<string, unknown>)) {
      if (typeof v === "string") inputs[k] = v;
      else if (typeof v === "number" || typeof v === "boolean") inputs[k] = String(v);
      else throw new HttpError(400, "bad_request", `inputs.${k}: 문자열·숫자·참거짓만 받습니다`);
    }
  }
  const out: SubmitRequest = { workflow: str(b.workflow, "workflow", 100), inputs, source: "web" };
  if (b.source !== undefined) {
    if (b.source !== "web" && b.source !== "slack") throw new HttpError(400, "bad_request", "source는 web 또는 slack입니다");
    out.source = b.source;
  }
  if (b.agents !== undefined) {
    if (!Array.isArray(b.agents) || b.agents.length > 10) throw new HttpError(400, "bad_request", "agents는 10개 이하 문자열 배열입니다");
    // "agent"(최대 32자) + "/" + "model"(최대 128자, config.ts MODEL_NAME) = 최대 161자
    out.agents = b.agents.map((a, i) => str(a, `agents[${i}]`, 161));
  }
  if (b.version !== undefined) {
    if (!Number.isSafeInteger(b.version) || Number(b.version) < 1) throw new HttpError(400, "bad_request", "version은 양의 정수입니다");
    out.version = Number(b.version);
  }
  if (b.title !== undefined) out.title = str(b.title, "title", 200);
  if (b.slack !== undefined) {
    if (!b.slack || typeof b.slack !== "object" || Array.isArray(b.slack)) throw new HttpError(400, "bad_request", "slack은 객체여야 합니다");
    const s = b.slack as Record<string, unknown>;
    out.slack = {
      ...(s.channel !== undefined ? { channel: str(s.channel, "slack.channel", 100) } : {}),
      ...(s.thread_ts !== undefined ? { threadTs: str(s.thread_ts, "slack.thread_ts", 100) } : {}),
      ...(s.user !== undefined ? { user: str(s.user, "slack.user", 100) } : {}),
    };
  }
  return out;
}
