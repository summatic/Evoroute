/**
 * imsg-bridge → evoroute 데몬 로컬 HTTP 클라이언트. 127.0.0.1의 데몬 API만 부르고, 데몬 토큰(<EVOROUTE_HOME>/.token)을
 * `Authorization: Bearer`로 보낸다. 브리지는 evoroute DB를 직접 열지 않는다.
 */

export interface IngestItem {
  chat_rowid: number;
  guid: string;
  chat_guid: string | null;
  sender: string;
  is_from_me: false;
  received_at: number;
  /** 브리지 쪽 규칙 필터를 거친 본문(OTP면 이미 가린 글). 본문이 없으면 null */
  text: string | null;
  /** 브리지가 OTP·금융 민감 문자로 보고 가렸다 */
  otp: boolean;
}

export interface IngestResult {
  results: { guid: string; id: string | null; status: "new" | "duplicate" | "skipped"; reason?: string }[];
}

export interface OutboxItem {
  id: string;
  sms_id: string;
  idempotency_key: string;
  recipient: string;
  body: string;
  service: "iMessage" | "SMS";
  /** 이전 claim이 결과 없이 만료돼 다시 넘겨준 행 */
  reclaimed: boolean;
  /** 이 claim의 세대 표. 발송 시작(start)·결과 보고에 그대로 돌려준다(오래된 세대는 데몬이 409로 거부) */
  claim: number;
}

export interface OutboxResult {
  idempotency_key: string;
  /** 결과를 낸 시도의 세대 표(start가 돌려준 값) */
  claim: number;
  status: "sent" | "failed";
  sent_guid?: string | null;
  error?: string | null;
}

/** 브리지가 쓰는 데몬 면. 테스트는 가짜를 넣을 수 있다 */
export interface BridgeApi {
  ingest(items: IngestItem[]): Promise<IngestResult>;
  claimOutbox(limit: number): Promise<OutboxItem[]>;
  /** 발송 직전 세대 확인·임대 갱신. 새 세대 표를 돌려준다. 오래된 claim·승인 철회면 DaemonError(409) */
  startSend(id: string, idempotencyKey: string, claim: number): Promise<number>;
  report(id: string, r: OutboxResult): Promise<void>;
}

export class DaemonError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class DaemonClient implements BridgeApi {
  private readonly base: string;

  constructor(
    port: number,
    private readonly token: string,
    private readonly timeoutMs = 15_000,
  ) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`데몬 포트가 올바르지 않습니다: ${port}`);
    this.base = `http://127.0.0.1:${port}`;
  }

  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      /* 본문이 JSON이 아님 */
    }
    if (!res.ok) {
      const j = (json ?? {}) as { error?: string; message?: string };
      throw new DaemonError(res.status, String(j.error ?? "http_error"), `데몬 ${method} ${path} → ${res.status} ${String(j.message ?? "").slice(0, 300)}`);
    }
    return json;
  }

  async ingest(items: IngestItem[]): Promise<IngestResult> {
    return (await this.call("POST", "/api/sms/ingest", { messages: items })) as IngestResult;
  }

  async claimOutbox(limit: number): Promise<OutboxItem[]> {
    const r = (await this.call("GET", `/api/sms/outbox?limit=${Math.max(1, Math.min(20, Math.trunc(limit)))}`)) as { items?: OutboxItem[] };
    return Array.isArray(r?.items) ? r.items : [];
  }

  async startSend(id: string, idempotencyKey: string, claim: number): Promise<number> {
    const r = (await this.call("POST", `/api/sms/outbox/${encodeURIComponent(id)}/start`, { idempotency_key: idempotencyKey, claim })) as { claim?: unknown };
    if (typeof r?.claim !== "number" || !Number.isSafeInteger(r.claim)) throw new Error("데몬이 세대 표(claim)를 돌려주지 않았습니다");
    return r.claim;
  }

  async report(id: string, r: OutboxResult): Promise<void> {
    await this.call("POST", `/api/sms/outbox/${encodeURIComponent(id)}/result`, r);
  }
}
