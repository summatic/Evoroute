import type { Db } from "../db/db.js";
import { raiseAlert, resolveAlert } from "../ops/alerts.js";
import { vaultGet, vaultSet, type VaultGetResult, type VaultMutateResult } from "../security/vault.js";

export const GOOGLE_VAULT_SERVICE = "evoroute-google";
export const GOOGLE_READ_SCOPES = ["https://www.googleapis.com/auth/calendar.readonly", "https://www.googleapis.com/auth/gmail.readonly"] as const;
export const GOOGLE_WRITE_SCOPES = ["https://www.googleapis.com/auth/calendar.events", "https://www.googleapis.com/auth/gmail.send"] as const;
const MAX_RESPONSE = 256 * 1024;
const revokedDatabases = new WeakSet<Db>();

export class GoogleError extends Error {
  constructor(readonly code: "missing_secret" | "unavailable" | "http_error" | "invalid_response" | "invalid_grant" | "too_large" | "vault_error", readonly status?: number) { super(code); }
}

export interface GoogleOAuthOptions {
  db: Db;
  /** 키체인 서비스 이름. 기본 evoroute-google */
  vaultService?: string;
  fetch?: typeof fetch;
  get?: (service: string, account: string) => Promise<VaultGetResult>;
  set?: (service: string, account: string, value: string) => Promise<VaultMutateResult>;
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
}

/** A bounded JSON reader; rejected responses are never copied to errors or logs. */
async function readJson(response: Response): Promise<unknown> {
  if (!response.body) throw new GoogleError("invalid_response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_RESPONSE) throw new GoogleError("too_large");
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof GoogleError) throw e;
    throw new GoogleError("unavailable");
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  try { return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))); }
  catch { throw new GoogleError("invalid_response"); }
}

export class GoogleOAuth {
  private access: { value: string; expiresAt: number } | null = null;
  private disabled = false;
  private refreshing: Promise<string> | null = null;
  private readonly service: string;
  constructor(private readonly options: GoogleOAuthOptions) {
    this.service = options.vaultService ?? GOOGLE_VAULT_SERVICE;
  }

  private async secret(account: string): Promise<string> {
    let result: VaultGetResult;
    try { result = await (this.options.get ?? vaultGet)(this.service, account); }
    catch { throw new GoogleError("missing_secret"); }
    if (!result.ok) throw new GoogleError("missing_secret");
    return result.value;
  }

  async token(): Promise<string> {
    if (this.disabled || revokedDatabases.has(this.options.db)) throw new GoogleError("invalid_grant");
    const now = (this.options.now ?? Date.now)();
    if (this.access && this.access.expiresAt > now + 30_000) return this.access.value;
    if (!this.refreshing) this.refreshing = this.refresh().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  private async refresh(): Promise<string> {
    const [clientId, clientSecret, refreshToken] = await Promise.all([
      this.secret("client-id"), this.secret("client-secret"), this.secret("refresh-token"),
    ]);
    let response: Response;
    try {
      response = await (this.options.fetch ?? fetch)("https://oauth2.googleapis.com/token", {
        method: "POST", redirect: "error", signal: this.signal(),
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: "refresh_token" }),
      });
    } catch { throw new GoogleError("unavailable"); }
    const body = await readJson(response);
    if (!response.ok) {
      if ((body as { error?: unknown } | null)?.error === "invalid_grant") {
        this.disabled = true;
        revokedDatabases.add(this.options.db);
        raiseAlert(this.options.db, { kind: "google_auth", fingerprint: "google_auth:invalid_grant", severity: "critical",
          message: "Google 재인증이 필요합니다 (invalid_grant)" }, (this.options.now ?? Date.now)(), 24 * 60 * 60_000);
        throw new GoogleError("invalid_grant");
      }
      throw new GoogleError("http_error", response.status);
    }
    const token = (body as { access_token?: unknown } | null)?.access_token;
    const seconds = (body as { expires_in?: unknown } | null)?.expires_in;
    if (typeof token !== "string" || !token || typeof seconds !== "number" || seconds <= 0) throw new GoogleError("invalid_response");
    this.access = { value: token, expiresAt: (this.options.now ?? Date.now)() + seconds * 1000 };
    resolveAlert(this.options.db, "google_auth:invalid_grant", (this.options.now ?? Date.now)(), "Google 재인증 완료");
    return token;
  }

  private signal(): AbortSignal {
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 10_000);
    return this.options.signal ? AbortSignal.any([timeout, this.options.signal]) : timeout;
  }

  async request(url: string, init: RequestInit = {}, acquiredToken?: string): Promise<unknown> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = attempt === 0 && acquiredToken ? acquiredToken : await this.token();
      let response: Response;
      try {
        response = await (this.options.fetch ?? fetch)(url, { ...init, redirect: "error",
          signal: this.signal(),
          headers: { ...init.headers, Authorization: `Bearer ${token}` } });
      } catch { throw new GoogleError("unavailable"); }
      if (response.status === 401 && attempt === 0) {
        await response.body?.cancel().catch(() => undefined);
        this.access = null;
        continue;
      }
      const body = await readJson(response);
      if (!response.ok) throw new GoogleError("http_error", response.status);
      return body;
    }
    throw new GoogleError("http_error");
  }

  async cursor(): Promise<string | null> {
    try { const r = await (this.options.get ?? vaultGet)(this.service, "gmail-history-id"); return r.ok ? r.value : null; }
    catch { return null; }
  }
  async saveCursor(value: string): Promise<void> {
    if (!/^\d{1,30}$/.test(value)) throw new GoogleError("invalid_response");
    let r: VaultMutateResult;
    try { r = await (this.options.set ?? vaultSet)(this.service, "gmail-history-id", value); }
    catch { throw new GoogleError("vault_error"); }
    if (!r.ok) throw new GoogleError("vault_error");
  }

  async seenBillingIds(): Promise<string[]> {
    try {
      const r = await (this.options.get ?? vaultGet)(this.service, "gmail-billing-seen-ids");
      if (!r.ok) return [];
      const ids: unknown = JSON.parse(r.value);
      return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id)).slice(-100) : [];
    } catch { return []; }
  }

  async saveSeenBillingIds(ids: string[]): Promise<void> {
    let r: VaultMutateResult;
    try { r = await (this.options.set ?? vaultSet)(this.service, "gmail-billing-seen-ids", JSON.stringify(ids.slice(-100))); }
    catch { throw new GoogleError("vault_error"); }
    if (!r.ok) throw new GoogleError("vault_error");
  }
}
