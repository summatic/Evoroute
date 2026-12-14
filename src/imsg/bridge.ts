import { bodyHash, type ChatMessage, type ChatSource } from "./chatdb.js";
import { type BridgeApi, DaemonError, type IngestItem, type OutboxItem, type OutboxResult } from "./client.js";
import { screenText } from "./filter.js";
import { type SmsSender, validRecipient } from "./sender.js";
import { type BridgeState, loadState, saveState } from "./state.js";

/**
 * 격리 브리지 프로세스의 본체(`evoroute imsg-bridge`). 데몬과 별도 프로세스(별도 LaunchAgent dev.evoroute.imsg-bridge)로 돌고,
 * Full Disk Access·Messages 자동화 권한은 이 프로세스(전용 node 사본)에만 준다. 데몬과는 127.0.0.1 HTTP + 토큰으로만 말한다.
 *
 * 한 틱
 *  1. 전하지 못한 발송 결과를 먼저 다시 보고한다.
 *  2. 수집: chat.db를 ROWID > cursor로 읽는다(읽기 전용). is_from_me=1, 브리지가 보낸 guid(sentGuids), 탭백·그룹 이벤트, 발신자 없는
 *     행은 건너뛴다(자기 루프 차단). OTP·2FA·금융 민감 문자는 여기서 먼저 숫자·코드를 가려 원문이 HTTP 경계를 넘지 않게 한다.
 *     데몬이 받아 준 뒤에만 커서를 옮긴다(데몬이 꺼져 있거나 sms가 비활성이면 그 자리에서 기다린다).
 *  3. 발송(sender가 있을 때만): 데몬의 승인 큐(/evo sms reply로 허용 운영자가 넣은 행)를 한 건씩 claim해 보낸다.
 *     멱등키가 sentKeys에 있으면 다시 보내지 않고 결과만 보고한다. 보내기 직전에 데몬에 발송 시작을 확인받고(claim 세대가 지금 것일
 *     때만: 만료돼 다른 브리지가 가져간 claim이면 보내지 않는다) inflight를 상태 파일에 먼저 적는다. 한 건의 결과는 한 번의 저장으로 남긴다.
 *
 * 같은 상태 파일로 브리지 둘이 돌지 않게 CLI가 상태 파일 옆 잠금(acquireBridgeLock)을 먼저 잡는다.
 */

export interface ImsgBridgeOptions {
  chat: ChatSource;
  api: BridgeApi;
  /** null이면 수집만 한다(--no-send) */
  sender: SmsSender | null;
  statePath: string;
  log: (line: string) => void;
  now?: () => number;
  /** 한 번에 읽는 chat.db 행 수 */
  batch?: number;
  /** 한 틱에 읽는 최대 묶음 수 */
  maxBatches?: number;
  /** 발송 뒤 chat.db에서 보낸 행(guid)을 찾는 시간 */
  confirmWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface TickStats {
  read: number;
  ingested: number;
  skipped: number;
  otp: number;
  sent: number;
  failed: number;
}

/** 데몬 본문 상한(64KiB) 안에 들어가게 요청을 나눈다 */
const REQUEST_BYTES = 48 * 1024;
const REQUEST_ITEMS = 20;
const TEXT_MAX = 4_000;

export class ImsgBridge {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly o: ImsgBridgeOptions) {
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private load(): BridgeState {
    return loadState(this.o.statePath);
  }

  private save(s: BridgeState): void {
    saveState(this.o.statePath, s);
  }

  async tick(): Promise<TickStats> {
    const stats: TickStats = { read: 0, ingested: 0, skipped: 0, otp: 0, sent: 0, failed: 0 };
    const st = this.load();
    if (st.cursor === null) {
      st.cursor = this.o.chat.maxRowid();
      this.save(st);
      this.o.log(`imsg-bridge: 처음 실행입니다. 지금까지의 문자는 건너뛰고 ROWID ${st.cursor} 다음부터 읽습니다`);
    }
    // 남은 inflight 정산은 발송하는 브리지만(--no-send는 발송 기록을 건드리지 않는다)
    if (this.o.sender) this.settleInflight(st, stats);
    if (!(await this.flushReports(st))) return stats;
    await this.collect(st, stats);
    if (this.o.sender) await this.deliver(st, stats);
    return stats;
  }

  /** 끝날 때까지(signal) pollMs마다 tick. 오류는 로그만 남기고 다음 틱에 다시 한다 */
  async run(pollMs: number, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const s = await this.tick();
        if (s.ingested || s.sent || s.failed || s.otp) {
          this.o.log(`imsg-bridge: 수집 ${s.ingested}(OTP 가림 ${s.otp}, 건너뜀 ${s.skipped}) · 발송 ${s.sent} · 실패 ${s.failed}`);
        }
      } catch (e) {
        this.o.log(`imsg-bridge: 틱 오류(다음 틱에 다시): ${(e as Error).message}`);
      }
      if (signal.aborted) return;
      await new Promise<void>((resolve) => {
        const onAbort = (): void => {
          clearTimeout(t);
          resolve();
        };
        // 타이머로 끝나면 리스너를 떼어 상주 실행 중 리스너가 쌓이지 않게 한다
        const t = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, pollMs);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  /**
   * 틱 시작 때 남아 있는 inflight는 이전 프로세스가 보내던 중 죽은 흔적이다(잠금으로 브리지는 하나뿐이고, 틱 안에서만 inflight를 쓴다).
   * 실제로 나갔는지 chat.db에서 확인해 sent, 아니면 다시 보내지 않고 failed(uncertain_after_crash)로 결론 내 보고 대기에 넣는다.
   * 데몬은 발송을 시작한 행을 다시 내주지 않으므로 재claim을 기다리지 않고 여기서 스스로 보고한다. 결론과 inflight 제거는 한 번에 저장한다.
   */
  private settleInflight(st: BridgeState, stats: TickStats): void {
    const keys = Object.keys(st.inflight);
    if (!keys.length) return;
    for (const key of keys) {
      const prior = st.inflight[key]!;
      const claim = prior.claim ?? 0;
      const guid = this.findSent(prior.recipient, prior.bodySha, prior.at - 5_000);
      delete st.inflight[key];
      if (guid) {
        this.markSent(st, key, guid);
        stats.sent++;
        st.pendingReports.push({ id: prior.id, result: { idempotency_key: key, claim, status: "sent", sent_guid: guid } });
      } else {
        const result = this.markFailed(st, stats, key, claim, "uncertain_after_crash: 발송 도중 브리지가 멈췄고 chat.db에서 발송을 확인하지 못해 다시 보내지 않았습니다. 필요하면 다시 승인하세요");
        st.pendingReports.push({ id: prior.id, result });
      }
      this.o.log(`imsg-bridge: 이전 실행이 보내던 ${prior.id}를 ${guid ? "보냄" : "결과 불명(다시 보내지 않음)"}으로 결론 냈습니다`);
    }
    this.save(st);
  }

  /** 전하지 못한 결과를 보고한다. 데몬에 닿지 않으면 false(이번 틱은 여기서 멈춘다) */
  private async flushReports(st: BridgeState): Promise<boolean> {
    while (st.pendingReports.length) {
      const p = st.pendingReports[0]!;
      try {
        await this.o.api.report(p.id, p.result);
      } catch (e) {
        if (e instanceof DaemonError && e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 429) {
          this.o.log(`imsg-bridge: 발송 결과 보고를 데몬이 거부해 버립니다(${p.id}, ${e.code})`);
        } else {
          this.o.log(`imsg-bridge: 발송 결과 보고 실패(다음 틱에 다시): ${(e as Error).message}`);
          return false;
        }
      }
      st.pendingReports.shift();
      this.save(st);
    }
    return true;
  }

  private toItem(m: ChatMessage): IngestItem {
    // 원문 OTP·승인번호가 이 프로세스 밖으로 나가지 않게 여기서 먼저 가린다(데몬이 한 번 더 규칙 필터를 돈다).
    // 민감 여부는 자르기 전에 본문 전체로 정한다(뒤쪽의 "인증번호"가 잘려 앞쪽 코드가 원문으로 나가지 않게)
    const screened = m.text === null ? null : screenText(m.text, TEXT_MAX);
    const text = screened?.text ?? null;
    const otp = screened?.sensitive ?? false;
    return { chat_rowid: m.rowid, guid: m.guid, chat_guid: m.chatGuid, sender: m.sender!, is_from_me: false, received_at: m.receivedAt, text, otp };
  }

  private async collect(st: BridgeState, stats: TickStats): Promise<void> {
    const sentGuids = new Set(st.sentGuids);
    for (let n = 0; n < (this.o.maxBatches ?? 5); n++) {
      const rows = this.o.chat.readAfter(st.cursor ?? 0, this.o.batch ?? 50);
      if (!rows.length) return;
      stats.read += rows.length;
      const items: IngestItem[] = [];
      for (const r of rows) {
        if (r.isFromMe || sentGuids.has(r.guid) || r.ignorable || !r.sender) {
          stats.skipped++;
          continue;
        }
        const item = this.toItem(r);
        if (item.otp) stats.otp++;
        items.push(item);
      }
      for (const chunk of chunks(items)) {
        // 데몬이 받지 않으면 던진다: 커서를 옮기지 않고 다음 틱에 같은 자리부터 다시 보낸다(데몬은 guid·ROWID로 중복을 거른다)
        const res = await this.o.api.ingest(chunk);
        stats.ingested += res.results.filter((x) => x.status === "new").length;
        stats.skipped += res.results.filter((x) => x.status === "skipped").length;
      }
      st.cursor = rows[rows.length - 1]!.rowid;
      this.save(st);
    }
  }

  /**
   * 승인 큐에서 한 건씩 꺼내 보낸다. 한 건의 결과(inflight 제거·sentKeys·보고 대기)는 한 번의 상태 저장으로 남긴다:
   * 그 사이에 죽어도 "처리 흔적 없음" 상태가 생기지 않는다(inflight가 남거나, 결과가 보고 대기에 있거나).
   */
  private async deliver(st: BridgeState, stats: TickStats): Promise<void> {
    for (let n = 0; n < 10; n++) {
      const [it] = await this.o.api.claimOutbox(1);
      if (!it) return;
      const result = await this.deliverOne(st, it, stats);
      if (result) st.pendingReports.push({ id: it.id, result });
      this.save(st);
      if (!(await this.flushReports(st))) return;
    }
  }

  /** 한 건 처리. 상태(st)는 바꾸기만 하고 마지막 저장은 deliver가 한다(발송 직전 write-ahead만 여기서 저장). null이면 이번에는 건너뜀 */
  private async deliverOne(st: BridgeState, it: OutboxItem, stats: TickStats): Promise<OutboxResult | null> {
    const key = it.idempotency_key;
    const done = st.sentKeys.find((k) => k.key === key);
    if (done) {
      // 이미 보냈다(결과 보고만 잃었다): 다시 보내지 않는다
      return { idempotency_key: key, claim: it.claim, status: "sent", sent_guid: done.guid };
    }
    const failedIdx = st.failedKeys.findIndex((f) => f.key === key);
    if (failedIdx >= 0) {
      if (it.reclaimed) {
        // 이미 실패(또는 발송 불명)로 결론 낸 답장이 임대 만료로 다시 넘어왔다(보고가 버려졌거나 늦었다): 보내지 않고 같은 결과를 다시 보고한다
        stats.failed++;
        return { idempotency_key: key, claim: it.claim, status: "failed", error: st.failedKeys[failedIdx]!.error };
      }
      // 운영자가 다시 승인해 새로 넘어온 행: 발송 시작을 확인받은 뒤(아래) 예전 실패 기록을 지우고 보낸다
    }
    if (!validRecipient(it.recipient)) return this.markFailed(st, stats, key, it.claim, "bad_recipient");
    // 발송 직전 세대 확인(fencing): 이 claim이 만료돼 다른 브리지가 가져갔거나 승인이 철회됐으면 보내지 않는다
    let claim: number;
    try {
      claim = await this.o.api.startSend(it.id, key, it.claim);
    } catch (e) {
      this.o.log(`imsg-bridge: ${it.id}를 보내지 않고 건너뜁니다(발송 시작 확인 실패: ${(e as Error).message.slice(0, 200)})`);
      return null;
    }
    const startedAt = this.now();
    const bodySha = bodyHash(it.body);
    if (failedIdx >= 0) st.failedKeys.splice(failedIdx, 1);
    st.inflight[key] = { id: it.id, at: startedAt, recipient: it.recipient, bodySha, claim };
    this.save(st);
    let sendError: string | null = null;
    try {
      await this.o.sender!.send({ recipient: it.recipient, body: it.body, service: it.service });
    } catch (e) {
      sendError = (e as Error).message.slice(0, 500);
    }
    // 오류(시간 초과 등)가 나도 실제로 나갔을 수 있으니 chat.db에서 확인한다
    let guid: string | null = null;
    const until = this.now() + (sendError ? 0 : (this.o.confirmWaitMs ?? 3_000));
    for (;;) {
      guid = this.findSent(it.recipient, bodySha, startedAt - 5_000);
      if (guid || this.now() >= until) break;
      await this.sleep(300);
    }
    delete st.inflight[key];
    if (sendError && !guid) return this.markFailed(st, stats, key, claim, sendError);
    this.markSent(st, key, guid);
    stats.sent++;
    return { idempotency_key: key, claim, status: "sent", sent_guid: guid };
  }

  private findSent(recipient: string, bodySha: string, sinceMs: number): string | null {
    try {
      return this.o.chat.findSent(recipient, bodySha, sinceMs);
    } catch {
      return null;
    }
  }

  /** 실패로 결론 낸다: 같은 키가 임대 만료로 다시 와도 보내지 않게 기록한다(저장은 deliver가 결과와 함께 한 번에) */
  private markFailed(st: BridgeState, stats: TickStats, key: string, claim: number, error: string): OutboxResult {
    st.failedKeys.push({ key, error, at: this.now() });
    stats.failed++;
    return { idempotency_key: key, claim, status: "failed", error };
  }

  /** 상태만 바꾼다(저장은 deliver가 결과와 함께 한 번에) */
  private markSent(st: BridgeState, key: string, guid: string | null): void {
    st.sentKeys.push({ key, guid, at: this.now() });
    if (guid) st.sentGuids.push(guid);
  }
}

function chunks(items: IngestItem[]): IngestItem[][] {
  const out: IngestItem[][] = [];
  let cur: IngestItem[] = [];
  let bytes = 0;
  for (const it of items) {
    const size = Buffer.byteLength(JSON.stringify(it));
    if (cur.length && (cur.length >= REQUEST_ITEMS || bytes + size > REQUEST_BYTES)) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(it);
    bytes += size;
  }
  if (cur.length) out.push(cur);
  return out;
}
