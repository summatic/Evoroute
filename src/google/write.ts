import { createHash, randomUUID } from "node:crypto";
import { capability, validateCapabilityInput } from "../capabilities/registry.js";
import type { Db } from "../db/db.js";
import { getInteraction } from "../interactions/store.js";
import type { InteractionView } from "../interactions/types.js";
import { GoogleError, GoogleOAuth, type GoogleOAuthOptions } from "./oauth.js";
import {
  catchUpGoogleWrites, claimGoogleWrite, failQueuedGoogleWrite, listQueuedGoogleWrites, recoverStaleGoogleWrites, settleGoogleWrite,
  STALE_STARTED_MIN_MS, sweepGoogleUnknownNotices, type GoogleClaim, type GoogleEffectName, type GoogleSettlement,
} from "./write-store.js";

function mimeSubject(value: string): string {
  const chunks: string[] = [];
  let chunk = "";
  for (const char of value) {
    if (Buffer.byteLength(chunk + char, "utf8") > 42) {
      chunks.push(`=?UTF-8?B?${Buffer.from(chunk, "utf8").toString("base64")}?=`);
      chunk = "";
    }
    chunk += char;
  }
  if (chunk) chunks.push(`=?UTF-8?B?${Buffer.from(chunk, "utf8").toString("base64")}?=`);
  return chunks.join("\r\n ");
}

/** 한 실행자(폴러)가 처리 사이에 들고 있는 것: 실행권 이름(owner), 마지막 옛 기록 정산 위치, 아직 기록하지 못한 결과. */
export interface GoogleWriteState {
  readonly owner: string;
  reconciledSeq: number | null;
  readonly unrecorded: Map<string, { claim: GoogleClaim; result: GoogleSettlement }>;
}

export function newGoogleWriteState(owner = `google-write:${process.pid}:${randomUUID()}`): GoogleWriteState {
  return { owner, reconciledSeq: null, unrecorded: new Map() };
}

/** 미뤄야 하는 이유: 토큰 확보 실패(보내기 전), Google 인증 거절(401, 처리되지 않음), 결과 기록 실패. */
export type GoogleWriteBackoff = "token" | "unauthorized" | "record";

/** Only approved capability rows (approved_effects) reach Google writes; see write-store.ts for the claim contract. */
export interface GoogleWriteOptions extends Partial<Omit<GoogleOAuthOptions, "db">> {
  log?: (line: string) => void;
  /** 폴러는 같은 상태를 계속 넘긴다. 없으면 이번 호출만의 상태(새 owner)를 쓴다. */
  state?: GoogleWriteState;
  /** 다음 시도를 미뤄야 할 때. 없으면 log로 남긴다. */
  onBackoff?: (code: string, reason: GoogleWriteBackoff) => void;
  /** 토큰을 확보해 한 건을 끝까지 처리했을 때 */
  onProgress?: () => void;
  shouldContinue?: () => boolean;
}

function backoffLine(code: string, reason: GoogleWriteBackoff): string {
  if (reason === "token") return `google: 승인 쓰기 발송 전 실패 (${code})`;
  if (reason === "unauthorized") return `google: 승인 쓰기를 Google이 인증 거절해 보내지 않았습니다 (${code})`;
  return `google: 승인 쓰기 결과를 기록하지 못했습니다 (${code}); 다시 보내지 않고 기록만 다시 시도합니다`;
}

const lostLine = (id: string) => `google: 승인 쓰기 실행권을 잃어 결과를 기록하지 않았습니다 (${id})`;

/** 승인된 그대로의 입력. 승인이 아니면 null, 승인 입력이 맞지 않으면(보내기 전 확정 실패) 던진다. */
function approvedInput(ix: InteractionView | null, name: GoogleEffectName): Record<string, unknown> | null {
  if (!ix || ix.kind !== "approve" || ix.target_kind !== "capability" || ix.status !== "answered" || ix.answer?.action !== "approve"
    || ix.payload.meta?.name !== name) return null;
  const def = capability(name);
  if (!def) throw new Error("unknown_capability");
  const input = validateCapabilityInput(def, ix.payload.meta?.input);
  const preview = JSON.stringify(input);
  if (ix.payload.meta?.inputHash !== createHash("sha256").update(preview).digest("hex") || ix.payload.text !== preview) {
    throw new Error("approval_mismatch");
  }
  return input;
}

function googleRequest(name: GoogleEffectName, input: Record<string, unknown>): { url: string; init: RequestInit } {
  if (name === "calendar.create") {
    return { url: "https://www.googleapis.com/calendar/v3/calendars/primary/events", init: {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        summary: input.summary, description: input.description ?? "", start: { dateTime: input.start }, end: { dateTime: input.end },
      }),
    } };
  }
  const body = Buffer.from(String(input.body), "utf8").toString("base64").match(/.{1,76}/g)?.join("\r\n") ?? "";
  const source = `To: ${input.to}\r\nSubject: ${mimeSubject(String(input.subject))}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${body}`;
  const raw = Buffer.from(source, "utf8").toString("base64url");
  return { url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send", init: {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ raw }),
  } };
}

/** 쓰기 URL로 나간 한 번의 시도. status가 없으면 응답 상태를 받기 전에 끊겼다(보냈는지 알 수 없다). */
interface Dispatch { status?: number }

function receiptOf(body: unknown): string | null {
  const id = (body as { id?: unknown } | null)?.id;
  return typeof id === "string" && id.length > 0 && id.length <= 256 ? id : null;
}

/**
 * 쓰기 요청이 던진 뒤의 판정. oauth.request는 응답 본문을 상태 확인보다 먼저 읽고, 401이면 토큰을 갱신해 한 번 더 보낸다.
 * 그래서 오류 코드만으로는 보낸 뒤인지 알 수 없다(unavailable·invalid_response·too_large는 2xx 본문 읽기에서도, 401 뒤 토큰
 * 갱신에서도 난다). 쓰기 URL로 나간 시도와 그 응답 상태를 직접 기록해 판정한다.
 *  - 시도가 없거나 모든 시도가 401: Google이 처리하지 않았음이 확실하다 → 반납(queued)하고 백오프한다.
 *  - 마지막 시도가 상태를 받기 전에 끊김(네트워크·시간 초과·중단): 보냈는지 알 수 없다 → unknown 'response_lost'.
 *  - 2xx인데 본문을 읽지 못함(파싱 실패·너무 큼·스트림 끊김): 처리됐을 수 있다 → unknown 'unreadable_response'.
 *  - 502·504: 게이트웨이 뒤 서버가 처리했을 수 있다 → unknown 'gateway_error'.
 *  - 그 밖의 4xx·5xx: Google이 요청을 처리하지 않았다고 답했다 → failed 'http_error'(확정 실패).
 */
function classifyFailure(error: unknown, dispatches: readonly Dispatch[]): GoogleSettlement {
  if (dispatches.every((d) => d.status === 401)) {
    return { status: "queued", code: error instanceof GoogleError && error.code !== "http_error" ? error.code : "unauthorized" };
  }
  const last = dispatches[dispatches.length - 1]!;
  if (last.status === undefined) return { status: "unknown", code: "response_lost" };
  if (last.status >= 200 && last.status < 300) return { status: "unknown", code: "unreadable_response" };
  if (last.status === 502 || last.status === 504) return { status: "unknown", code: "gateway_error" };
  return { status: "failed", code: "http_error" };
}

/**
 * 승인된 Google 쓰기를 한 번 처리한다. 순서: 지난번에 기록하지 못한 결과 기록 → 옛 기록 정산 → 결과 없이 멈춘 started를
 * 불명으로 회수 → 불명 안내 → 대기 건마다 [승인 입력 확인 → 토큰 확보 → 실행권(claim) → 전송 → 종결·안내].
 * 불명 건은 다시 보내지 않는다. 이번에 종결한 건 수를 돌려준다.
 */
export async function processApprovedGoogleWrites(db: Db, options: GoogleWriteOptions = {}): Promise<number> {
  const now = options.now ?? Date.now;
  const state = options.state ?? newGoogleWriteState();
  const log = (line: string) => options.log?.(line);
  const backoff = (code: string, reason: GoogleWriteBackoff) => {
    if (options.onBackoff) options.onBackoff(code, reason);
    else log(backoffLine(code, reason));
  };
  const proceed = () => !options.shouldContinue || options.shouldContinue();
  let count = 0;

  for (const [id, pending] of state.unrecorded) {
    let outcome: "settled" | "lost";
    try { outcome = settleGoogleWrite(db, pending.claim, pending.result, now()); }
    catch { backoff("record_failed", "record"); return count; }
    state.unrecorded.delete(id);
    if (outcome === "lost") log(lostLine(id));
    else if (pending.result.status !== "queued") count++;
  }
  state.reconciledSeq = catchUpGoogleWrites(db, state.reconciledSeq);
  const stale = recoverStaleGoogleWrites(db, now() - Math.max(STALE_STARTED_MIN_MS, 6 * (options.timeoutMs ?? 10_000)), now());
  if (stale.length) log(`google: 결과 없이 멈춘 승인 쓰기 ${stale.length}건을 결과 불명으로 표시했습니다 (자동 재발송 없음)`);
  const swept = sweepGoogleUnknownNotices(db, now());
  if (swept.untargeted) log(`google: 결과 불명 승인 쓰기 ${swept.untargeted}건은 Slack 안내 대상이 없습니다. 메일함·캘린더에서 직접 확인하세요`);

  const queued = listQueuedGoogleWrites(db, 20);
  if (!queued.length) return count;
  let writeUrl: string | null = null;
  let dispatches: Dispatch[] = [];
  const baseFetch = options.fetch ?? fetch;
  const tracked: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== writeUrl) return baseFetch(input, init);
    const dispatch: Dispatch = {};
    dispatches.push(dispatch);
    const response = await baseFetch(input, init);
    dispatch.status = response.status;
    return response;
  };
  const oauth = new GoogleOAuth({ db, ...options, fetch: tracked });
  for (const item of queued) {
    if (!proceed()) break;
    let input: Record<string, unknown> | null;
    try { input = approvedInput(getInteraction(db, item.interactionId), item.name); }
    catch {
      if (failQueuedGoogleWrite(db, item.interactionId, "invalid_approved_input", now())) count++;
      continue;
    }
    if (!input) continue;
    let acquiredToken: string;
    try {
      // A token failure has not sent anything and nothing is claimed yet: the approval stays queued.
      acquiredToken = await oauth.token();
    } catch (e) {
      backoff(e instanceof GoogleError ? e.code : "unavailable", "token");
      break;
    }
    if (!proceed()) break;
    const claim = claimGoogleWrite(db, item.interactionId, state.owner, now());
    if (!claim) continue;
    const request = googleRequest(item.name, input);
    const sent: Dispatch[] = [];
    writeUrl = request.url;
    dispatches = sent;
    let result: GoogleSettlement;
    try { result = { status: "succeeded", receiptId: receiptOf(await oauth.request(request.url, request.init, acquiredToken)) }; }
    catch (e) { result = classifyFailure(e, sent); }
    finally { writeUrl = null; }
    if (result.status === "failed" || result.status === "unknown") {
      log(`google: 승인 쓰기 ${result.status === "failed" ? "실패" : "결과 불명"} (${result.code})`);
    }
    let outcome: "settled" | "lost";
    try { outcome = settleGoogleWrite(db, claim, result, now()); }
    catch {
      // Nothing was committed: the row stays started under this owner, so no executor can send it again.
      state.unrecorded.set(claim.interactionId, { claim, result });
      backoff("record_failed", "record");
      break;
    }
    if (outcome === "lost") log(lostLine(claim.interactionId));
    if (result.status === "queued") {
      backoff(result.code, "unauthorized");
      break;
    }
    if (outcome === "settled") count++;
    options.onProgress?.();
  }
  return count;
}

/** Keep token retries away from the daemon tick, leave unclaimed approvals queued, and retry unrecorded results. */
export class GoogleWritePoller {
  private inFlight: Promise<void> | null = null;
  private nextAt = 0;
  private delayMs = 30_000;
  private readonly state: GoogleWriteState;
  constructor(private readonly db: Db, private readonly options: GoogleWriteOptions = {}) {
    this.state = options.state ?? newGoogleWriteState();
  }

  tick(): void {
    const now = this.options.now ?? Date.now;
    if (this.inFlight || now() < this.nextAt || (this.options.shouldContinue && !this.options.shouldContinue())) return;
    this.inFlight = processApprovedGoogleWrites(this.db, {
      ...this.options,
      state: this.state,
      onBackoff: (code, reason) => {
        this.nextAt = now() + this.delayMs;
        this.options.log?.(`${backoffLine(code, reason)}; ${this.delayMs / 1_000}초 후 재시도`);
        this.delayMs = Math.min(this.delayMs * 2, 15 * 60_000);
      },
      onProgress: () => {
        this.nextAt = 0;
        this.delayMs = 30_000;
      },
    }).then(() => undefined, () => { this.options.log?.("google: 승인된 쓰기 처리 실패"); })
      .finally(() => { this.inFlight = null; });
  }

  async drain(): Promise<void> { await this.inFlight; }
}
