import { createHash, randomBytes } from "node:crypto";
import { tokenMatches } from "./auth.js";

/**
 * 대시보드 브라우저 인증(읽기·쓰기 공통).
 *
 * - 로그인 링크: 토큰을 가진 쪽(`evoroute dashboard`)이 POST /api/auth/link로 1회용 코드를 받는다(60초). 브라우저가
 *   GET /auth?code=…를 열면 코드를 지우고 세션 쿠키와 브라우저 출처별 보관 키를 준다.
 *   장기 토큰은 URL·방문 기록·Referer에 남지 않는다.
 * - 세션: 데몬 메모리에만 있다(재시작하면 다시 링크). 만료는 발급 후 SESSION_TTL_MS. 쿠키 값은 32바이트 난수이고,
 *   표에는 그 sha256만 둔다.
 * - 같은 호스트 다른 포트로 쿠키가 전송돼도 출처별 보관 키가 없으면 인증되지 않는다.
 * - CSRF: 브라우저 쓰기는 세션별 CSRF 값을 헤더(X-Evoroute-CSRF)로 함께 보내야 한다.
 *   값은 같은 출처 페이지만 GET /api/session으로 읽을 수 있다(교차 출처는 Origin 검사로 거부되고 CORS 허용이 없다).
 * - 쿠키는 포트를 가리지 않으므로 이름에 포트를 붙여 같은 호스트의 다른 evoroute 데몬과 덮어쓰지 않게 한다.
 */
export const LINK_TTL_MS = 60_000;
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_LINKS = 16;
const MAX_SESSIONS = 32;

export interface WebSession {
  proof: string;
  csrf: string;
  expiresAt: number;
}

const digest = (v: string): string => createHash("sha256").update(v).digest("hex");
const secret = (): string => randomBytes(32).toString("base64url");

export class WebAuth {
  private readonly links = new Map<string, number>();
  private readonly sessions = new Map<string, WebSession>();

  constructor(
    readonly port: number,
    private readonly now: () => number = Date.now,
  ) {}

  get cookieName(): string {
    return `evoroute_session_${this.port}`;
  }

  /** 1회용 로그인 코드. 오래된 것부터 밀어낸다. */
  issueLink(): { code: string; expiresAt: number } {
    this.sweep();
    while (this.links.size >= MAX_LINKS) this.links.delete(this.links.keys().next().value!);
    const code = secret();
    const expiresAt = this.now() + LINK_TTL_MS;
    this.links.set(digest(code), expiresAt);
    return { code, expiresAt };
  }

  /** 코드를 세션으로 바꾼다. 코드는 성공·실패와 상관없이 이 호출로 없어진다. */
  redeem(code: string | null | undefined): { id: string; session: WebSession } | null {
    if (typeof code !== "string" || code.length === 0 || code.length > 200) return null;
    const key = digest(code);
    const expires = this.links.get(key);
    this.links.delete(key);
    if (expires === undefined || expires <= this.now()) return null;
    this.sweep();
    while (this.sessions.size >= MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
    const id = secret();
    const session = { proof: secret(), csrf: secret(), expiresAt: this.now() + SESSION_TTL_MS };
    this.sessions.set(digest(id), session);
    return { id, session };
  }

  /** Cookie 헤더에서 이 데몬의 세션을 찾는다. 같은 이름이 여러 번 오면(다른 곳에서 심은 쿠키) 유효한 것 하나면 된다. */
  fromCookie(header: string | undefined): WebSession | null {
    if (!header) return null;
    for (const part of header.split(";")) {
      const eq = part.indexOf("=");
      if (eq < 0 || part.slice(0, eq).trim() !== this.cookieName) continue;
      const value = part.slice(eq + 1).trim();
      if (!value || value.length > 200) continue;
      const s = this.sessions.get(digest(value));
      if (!s) continue;
      if (s.expiresAt <= this.now()) {
        this.sessions.delete(digest(value));
        continue;
      }
      return s;
    }
    return null;
  }

  csrfMatches(s: WebSession, given: string | string[] | undefined): boolean {
    return typeof given === "string" && tokenMatches(s.csrf, given);
  }

  proofMatches(s: WebSession, given: string | string[] | null | undefined): boolean {
    return typeof given === "string" && tokenMatches(s.proof, given);
  }

  setCookie(id: string): string {
    return `${this.cookieName}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
  }

  private sweep(): void {
    const t = this.now();
    for (const [k, v] of this.links) if (v <= t) this.links.delete(k);
    for (const [k, v] of this.sessions) if (v.expiresAt <= t) this.sessions.delete(k);
  }
}
