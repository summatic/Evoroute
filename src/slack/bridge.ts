import { TARGET_CAPABILITY } from "../capabilities/registry.js";
import type { SlackConfig } from "../config.js";
import { appendEvent, tx } from "../db/db.js";
import { redactIngress } from "../security/redact-ingress.js";
import { getMission } from "../daemon/service.js";
import { renderSmsNotice, SMS_NOTIFY, type SmsNotice } from "../imsg/notify.js";
import { expireInteractions, getInteraction } from "../interactions/store.js";
import { INTERACTION_CREATED, INTERACTION_DECIDED, INTERACTION_EXPIRED, INTERACTION_UPDATED, TARGET_REMINDER } from "../interactions/types.js";
import type { OpsNotice } from "../ops/alerts.js";
import type { Runner } from "../runner/runner.js";
import { handleSlash } from "./commands.js";
import { esc, finalOutputOf, type MissionView, renderEscalated, renderFinal, renderOpsNotice, renderRoot, renderWaitingInput, renderWaitingQuota, TERMINAL_MISSION } from "./format.js";
import { handleAppHomeOpened, publishHomeView } from "./home.js";
import { handleBlockActions, handleViewSubmission, renderBriefingNotice, renderInteractionCard } from "./interactive.js";
import {
  enqueue, enqueueIn, loadConnectPausedUntil, loadPausedUntil, markConnectPaused, markFailed, markPaused, markSent, markUpdateAttempt, markUpdated, missionSlackState, nextPending, type PendingRow,
} from "./outbox.js";
import { channelAllowed, isValidTs, mentionAllowed, targetAllowed } from "./policy.js";
import { errorText, makeRedactor, type Redactor } from "./redact.js";
import { type AppMentionPayload, type SlackApi, SlackApiError, type SocketHandlers, type SocketTransport } from "./transport.js";

/**
 * 데몬 안의 Slack 연동(설계 9장). 데몬이 slack.enabled이고 키체인에서 토큰을 읽었을 때만 만든다.
 *
 * 연결
 *  - Socket Mode 연결 하나. 시작 실패·끊김은 지수 백오프(1초부터 두 배, 최대 60초, ±20% 지터)로 다시 연다. 연결 API가 429를 주면
 *    Retry-After보다 일찍 다시 열지 않는다. 연결되면 백오프를 되돌린다. 연결 시도가 CONNECT_TIMEOUT_MS 안에 끝나지 않으면 닫고 다시 시도한다.
 *    연결 실패는 무엇으로 reject되든(값 없음 포함) 정규화해 다시 연결을 예약한다(리뷰 1라운드 막음 4).
 *  - stop()은 다시 연결하지 않고, 돌던 틱(보내는 중인 Web API 호출 포함)이 끝날 때까지 기다린 뒤 돌아간다. 데몬은 stop·실행권 상실 때
 *    부른다(같은 앱으로 연결이 둘 열리면 이벤트가 나뉜다).
 *
 * 메시지 흐름(9.3)
 *  - 접수: slack 출처 미션마다 루트 메시지 하나를 채널에 게시하고(ts를 missions.slack_thread_ts에 적음) 그 메시지를 스레드 뿌리로 쓴다.
 *  - 진행: 루트를 chat.update로 고친다. 같은 메시지의 갱신(게시 포함)은 updateIntervalMs(30초)에 한 번 이하이고, 내용이 바뀌었을 때만 한다.
 *    간격은 부르기 직전에 남긴 시도 기록(slack.update_attempt)으로 재므로, 응답을 잃거나 재시작해도 30초 안에 다시 부르지 않는다.
 *  - 스레드 답글: 중요 이벤트만(step.escalated 승격, mission.waiting_quota 한도 대기, mission.<종료> 종료 보고와 긴 출력 첨부).
 *    스레드가 없으면(루트가 영구 실패) 채널에 따로 올리지 않고 그 메시지를 slack.failed(no_thread)로 남긴다(막음 5).
 *
 * 보내는 쪽 허용 목록(막음 2): 보관함 전송과 루트 갱신 직전에 미션의 채널·요청자를 지금의 허용 목록으로 다시 본다. 밖이면 보내지 않는다.
 *
 * 장애(9.4)
 *  - 보낼 메시지는 모두 events의 slack.pending으로 먼저 남기고(outbox.ts), 연결돼 있을 때 일어난 순서대로 보낸다. 끊긴 동안에는 쌓기만
 *    한다. 미션 나이와 관계없이 미전송분과 새 이벤트를 복구한다(만료 없음, 막음 6).
 *  - 429(Retry-After)를 받으면 그 시간 동안 어떤 Web API도 부르지 않는다(slack.paused로 남겨 재시작해도 지킨다). 연결 API의 429도
 *    slack.connect_paused로 남겨 재시작해도 Retry-After보다 일찍 다시 열지 않는다. 일시적 오류는 백오프 뒤 같은 것부터 다시,
 *    토큰 오류는 AUTH_PAUSE_MS 동안 멈춘다(보관함은 그대로). 그 밖의 영구 오류는 그 메시지만 slack.failed로 버린다.
 *  - 로그·이벤트·ACK에 남기는 오류는 정해진 코드이거나 비밀을 가린 글이다(막음 1).
 *  - 설계 9.4의 별도 운영 경보(로그인 만료·디스크 부족·데몬 재시작)는 운영 경보 채널 설정이 들어오는 후속 단계에서 붙인다.
 *
 * 운영 알림(ops.notify)은 ops.alert_channel로, 문자 알림(sms.notify: 답장 제안·리마인드·발송 결과)은 sms.notify_channel(없으면
 * ops.alert_channel)로 보낸다. 둘 다 같은 보관함·재시도 경로를 타고, 보관할 때와 보내기 직전에 허용 채널인지 다시 본다.
 */

export interface BridgeOptions {
  runner: Runner;
  cfg: SlackConfig;
  /** 연결을 만든다(실제: SdkSocketTransport, 테스트: 가짜) */
  socket: (h: SocketHandlers) => SocketTransport;
  api: SlackApi;
  /** 대시보드 주소(http://127.0.0.1:<포트>). 데몬이 API를 연 뒤에 정해진다. */
  dashboard: () => string | null;
  /** 접수 뒤 데몬 스케줄 루프를 깨운다 */
  wake: () => void;
  log: (line: string) => void;
  /** 로그·ACK에 쓰기 전에 비밀과 URL을 가린다(기본: 토큰·URL 모양만) */
  redact?: Redactor;
  now?: () => number;
  tickMs?: number;
  updateIntervalMs?: number;
  /** 연속 Web API 호출 사이 최소 간격(채널당 초당 1건 권장치) */
  sendGapMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  connectTimeoutMs?: number;
  random?: () => number;
  onMention?: (envelope: AppMentionPayload) => Promise<string | null>;
}

export const UPDATE_INTERVAL_MS = 30_000;
const CONNECT_TIMEOUT_MS = 30_000;
const AUTH_PAUSE_MS = 5 * 60_000;
/** 한 틱에 보내는 보관 메시지 수 상한(나머지는 다음 틱) */
const SEND_PER_TICK = 10;
const EVENT_BATCH = 500;
/** 보관함에 옮기는 이벤트: 접수(루트 게시)와 중요 이벤트. 일어난 순서(seq)대로 옮기므로 보내는 순서도 같다. */
const IMPORTANT = ["mission.created", "step.escalated", "mission.waiting_quota", "mission.waiting_input", ...TERMINAL_MISSION.map((s) => `mission.${s}`)];

interface Tracked {
  /** 루트 내용(갱신 시각 제외). 같으면 다시 고치지 않는다 */
  lastKey: string | null;
}

interface MissionTarget {
  slack_channel: string | null;
  slack_thread_ts: string | null;
  requested_by: string | null;
  source: string;
}

export class SlackBridge {
  private botUserId: string | null = null;
  private readonly socket: SocketTransport;
  private readonly now: () => number;
  private readonly redact: Redactor;
  private connectedFlag = false;
  private connecting = false;
  private stopped = true;
  private failures = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private connectTimeout: NodeJS.Timeout | null = null;
  private cancelConnect: (() => void) | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private ticking: Promise<void> | null = null;
  private again = false;
  /** 이 시각 전에는 Web API를 부르지 않는다(429·일시 오류·토큰 오류) */
  private pausedUntil = 0;
  /** 이 시각 전에는 Socket Mode 연결을 다시 열지 않는다(연결 API 429) */
  private connectPausedUntil = 0;
  /** DB 기록이 일시 실패했을 때 메모리에서 보관하고 다음 틱에 재시도할 대기 기한 */
  private pendingBotPause: { at: number; until: number; code: string } | null = null;
  private pendingConnectPause: { at: number; until: number; code: string } | null = null;
  /** Slack 전송은 성공했지만 slack.sent DB 쓰기가 일시 실패한 pending(같은 프로세스 내 중복 게시 방지) */
  private readonly sentBuffer = new Map<number, { ts?: string; skipped?: string; interactionId?: string; postedStatus?: string }>();
  private transientFailures = 0;
  private nextSendAt = 0;
  /** 이 seq까지의 slack.pending은 모두 보냈거나 버렸다 */
  private outboxFloor = 0;
  /** 이 seq까지의 이벤트를 보관함에 옮겼다 */
  private eventCursor = 0;
  /** 이 seq까지의 ops.notify 이벤트를 보관함에 옮겼다 */
  private opsEventCursor = 0;
  private warnedBadOpsChannel = false;
  /** 이 seq까지의 sms.notify 이벤트를 보관함에 옮겼다(mission-8 imsg-bridge) */
  private smsEventCursor = 0;
  private warnedBadSmsChannel = false;
  /** 이 seq까지의 interaction.* 이벤트를 보관함에 옮겼다(mission-9 Stage 1) */
  private interactionEventCursor = 0;
  private initialized = false;
  /** 루트를 고칠 수 있는 미션(종료 상태 갱신까지 마치면 뺀다) */
  private readonly tracked = new Map<string, Tracked>();

  constructor(private readonly o: BridgeOptions) {
    this.now = o.now ?? Date.now;
    this.redact = o.redact ?? makeRedactor();
    const homeCtx = {
      db: o.runner.db,
      cfg: o.cfg,
      api: o.api,
      log: (line: string) => this.log(line),
      now: this.now,
      redact: this.redact,
    };
    const interactiveCtx = {
      runner: o.runner,
      cfg: o.cfg,
      api: o.api,
      wake: o.wake,
      kick: () => void this.kick(),
      refreshHome: async (userId: string) => {
        await publishHomeView(homeCtx, userId);
      },
      log: (line: string) => this.log(line),
      now: this.now,
      redact: this.redact,
    };
    this.socket = o.socket({
      onConnected: () => this.onConnected(),
      onDisconnected: (err) => this.onDisconnected(err),
      onSlashCommand: (body) =>
        handleSlash({ runner: o.runner, cfg: o.cfg, wake: o.wake, dashboard: o.dashboard, submitted: () => void this.kick(), now: this.now, redact: this.redact }, body),
      onBlockActions: async (payload) => {
        await handleBlockActions(interactiveCtx, payload);
      },
      onViewSubmission: async (payload) => {
        await handleViewSubmission(interactiveCtx, payload);
      },
      onAppHomeOpened: async (payload) => {
        await handleAppHomeOpened(homeCtx, payload);
      },
      onAppMention: async (envelope) => {
        if (!mentionAllowed(o.cfg, envelope, this.botUserId) || !isValidTs(envelope.thread_ts) || !o.onMention) return;
        const text = await o.onMention(envelope);
        if (text && mentionAllowed(o.cfg, envelope, this.botUserId)) {
          const safe = esc(redactIngress(this.redact(text), { max: 3500 }).text);
          tx(o.runner.db, () => {
            const src = appendEvent(o.runner.db, { type: "slack.mention_response", source: "slack",
              data: { eventId: envelope.event_id, channel: envelope.channel, threadTs: envelope.thread_ts } });
            enqueueIn(o.runner.db, null, { kind: "mention", channel: envelope.channel, threadTs: envelope.thread_ts,
              user: envelope.user, text: safe, src }, this.now());
          });
        }
        void this.kick();
      },
      onUnsupported: (type, who) => this.log(`slack: ${type}는 지원하지 않아 ack만 하고 무시합니다(사용자 ${who.user ?? "?"}, 채널 ${who.channel ?? "?"})`),
    });
  }

  get connected(): boolean {
    return this.connectedFlag;
  }

  private log(line: string): void {
    this.o.log(this.redact(line).slice(0, 1_000));
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.o.api.authUserId?.().then((id) => { if (id) this.botUserId = id; }).catch((e: unknown) => this.log(`slack: 봇 ID 조회 실패 ${errorText(e)}`));
    try {
      this.pausedUntil = Math.max(this.pausedUntil, loadPausedUntil(this.o.runner.db));
      this.connectPausedUntil = Math.max(this.connectPausedUntil, loadConnectPausedUntil(this.o.runner.db));
    } catch (e) {
      this.log(`slack: 대기 시각 읽기 실패 ${errorText(e)}`);
    }
    const connectWait = this.connectPausedUntil - this.now();
    if (connectWait > 0) this.scheduleReconnect(connectWait, false);
    else this.connect();
    this.tickTimer = setInterval(() => void this.kick(), this.o.tickMs ?? 1_000);
    void this.kick();
  }

  /** 다시 연결하지 않고 연결을 닫는다. 돌던 틱이 끝날 때까지 기다린다. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.connectTimeout) clearTimeout(this.connectTimeout);
    this.connectTimeout = null;
    const cancel = this.cancelConnect;
    this.cancelConnect = null;
    cancel?.();
    this.connectedFlag = false;
    await this.socket.stop().catch((e: unknown) => this.log(`slack: 연결 닫기 실패 ${errorText(e)}`));
    while (this.ticking) await this.ticking;
  }

  // ── 연결과 백오프 ──────────────────────────────────────────────

  private connect(): void {
    if (this.stopped || this.connecting) return;
    this.connecting = true;
    const limit = this.o.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    const timeout = new Promise<never>((_, reject) => {
      this.cancelConnect = () => reject(new SlackApiError("transient", "stopping"));
      this.connectTimeout = setTimeout(() => reject(new SlackApiError("transient", "connect_timeout")), limit);
    });
    let started: Promise<void>;
    try {
      started = Promise.resolve(this.socket.start());
    } catch (e) {
      started = Promise.reject(e);
    }
    Promise.race([started, timeout])
      .then(() => {
        this.connecting = false;
        // hello 전에 끝나는 구현에 대비해 연결 확인을 여기서도 한다(두 번 불러도 같다).
        this.onConnected();
      }, (e: unknown) => {
        this.connecting = false;
        if (this.stopped) return;
        this.connectedFlag = false;
        const err = asApiError(e);
        this.log(`slack: 연결 실패 ${err.message}`);
        this.socket.stop().catch(() => {});
        if (err.kind === "rate_limited") {
          const now = this.now();
          const until = Math.max(this.connectPausedUntil, now + err.retryAfterSec * 1000);
          this.connectPausedUntil = until;
          this.pendingConnectPause = { at: now, until, code: err.message };
          // DB 기록이 실패해도 메모리 기한과 재연결 예약은 반드시 유지한다(2차 리뷰 막음 4).
          this.flushConnectPause();
          this.scheduleReconnect(Math.max(0, until - now));
        } else {
          this.scheduleReconnect(0);
        }
      })
      .catch((e: unknown) => this.log(`slack: 연결 처리 오류 ${errorText(e)}`))
      .finally(() => {
        if (this.connectTimeout) clearTimeout(this.connectTimeout);
        this.connectTimeout = null;
        this.cancelConnect = null;
      });
    // 시간 초과·종료로 진 쪽의 reject가 처리되지 않은 채 남지 않게 한다.
    started.catch(() => {});
  }

  private flushConnectPause(): void {
    const p = this.pendingConnectPause;
    if (!p) return;
    if (p.until <= this.now()) {
      this.pendingConnectPause = null;
      return;
    }
    try {
      markConnectPaused(this.o.runner.db, p.at, p.until, p.code);
      this.pendingConnectPause = null;
    } catch (e) {
      this.log(`slack: 연결 429 대기 시각 기록 실패(다음 틱 재시도): ${errorText(e)}`);
    }
  }

  private flushBotPause(): void {
    const p = this.pendingBotPause;
    if (!p) return;
    if (p.until <= this.now()) {
      this.pendingBotPause = null;
      return;
    }
    try {
      markPaused(this.o.runner.db, p.at, p.until, p.code);
      this.pendingBotPause = null;
    } catch (e) {
      this.log(`slack: 429·권한 대기 시각 기록 실패(다음 틱 재시도): ${errorText(e)}`);
    }
  }

  private onConnected(): void {
    if (this.stopped) return;
    if (!this.connectedFlag) this.log("slack: Socket Mode 연결됨");
    this.connectedFlag = true;
    this.failures = 0;
    if (this.botUserId === null) {
      void this.o.api.authUserId?.().then((id) => { if (id) this.botUserId = id; }).catch((e: unknown) => this.log(`slack: 봇 ID 조회 실패 ${errorText(e)}`));
    }
    void this.kick();
  }

  private onDisconnected(err?: Error): void {
    if (this.stopped) return;
    const was = this.connectedFlag;
    this.connectedFlag = false;
    // 연결 시도 중의 끊김은 connect()의 실패 처리가 다시 연결을 잡는다.
    if (this.connecting) return;
    if (was) this.log(`slack: 연결 끊김${err ? ` (${errorText(err)})` : ""}. 보낼 메시지는 slack.pending에 쌓고 다시 연결합니다`);
    this.scheduleReconnect(0);
  }

  /** 다음 연결 시도까지 기다릴 시간: base·2^n, 최대 max, ±20% 지터 */
  backoffMs(n: number): number {
    const base = this.o.backoffBaseMs ?? 1_000;
    const max = this.o.backoffMaxMs ?? 60_000;
    const raw = Math.min(max, base * 2 ** Math.min(n, 30));
    const jitter = 1 + ((this.o.random ?? Math.random)() * 0.4 - 0.2);
    return Math.max(0, Math.round(raw * jitter));
  }

  private scheduleReconnect(atLeastMs: number, countFailure = true): void {
    if (this.stopped || this.reconnectTimer || this.connecting) return;
    const wait = countFailure ? Math.max(atLeastMs, this.backoffMs(this.failures++)) : Math.max(0, atLeastMs);
    this.log(`slack: ${Math.round(wait / 100) / 10}초 뒤 다시 연결합니다${countFailure ? `(${this.failures}번째)` : "(연결 429 대기 이어감)"}`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, wait);
  }

  // ── 틱: 보관함 채우기 → 보내기 → 루트 갱신 ────────────────────

  /** 틱을 돌린다. 돌고 있으면 끝난 뒤 한 번 더 돈다. 끝나면 풀리는 Promise(테스트용). 절대 reject하지 않는다. */
  kick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.ticking) {
      this.again = true;
      return this.ticking;
    }
    this.ticking = (async () => {
      try {
        do {
          this.again = false;
          await this.tick();
        } while (this.again && !this.stopped);
      } catch (e) {
        this.log(`slack: 처리 오류 ${errorText(e)}`);
      } finally {
        this.ticking = null;
      }
    })();
    return this.ticking;
  }

  private async tick(): Promise<void> {
    this.flushConnectPause();
    this.flushBotPause();
    try {
      expireInteractions(this.o.runner.db, this.now());
    } catch (e) {
      this.log(`slack: interaction 만료 정리 실패 ${errorText(e)}`);
    }
    this.collect();
    if (!this.connectedFlag || this.stopped) return;
    await this.drain();
    await this.refreshRoots();
  }

  private target(missionId: string): MissionTarget | undefined {
    return this.o.runner.db.prepare("SELECT slack_channel, slack_thread_ts, requested_by, source FROM missions WHERE id=?").get(missionId) as MissionTarget | undefined;
  }

  /** 지금의 허용 목록으로 이 미션의 채널·요청자에게 보내도 되는가 */
  private allowed(m: MissionTarget | undefined): m is MissionTarget & { slack_channel: string } {
    return !!m && m.source === "slack" && targetAllowed(this.o.cfg, { user: m.requested_by, channel: m.slack_channel });
  }

  /** 접수·중요 이벤트를 보관함에 넣고, 루트를 고칠 미션을 모은다. 연결과 관계없이 돈다. 미션 나이로 거르지 않는다. */
  private collect(): void {
    const db = this.o.runner.db;
    const now = this.now();
    const add = (id: string) => {
      if (!this.tracked.has(id)) this.tracked.set(id, { lastKey: null });
    };
    if (!this.initialized) {
      // 재시작: 끝났지만 루트를 종료 상태로 아직 고치지 못한 미션도 이어서 고친다.
      const rows = db.prepare(`SELECT m.id FROM missions m WHERE m.source='slack' AND m.slack_channel IS NOT NULL
        AND m.status IN (${TERMINAL_MISSION.map(() => "?").join(",")})
        AND EXISTS (SELECT 1 FROM events r WHERE r.mission_id=m.id AND r.type='slack.sent' AND json_extract(r.data_json,'$.kind')='root')
        AND NOT EXISTS (SELECT 1 FROM events u WHERE u.mission_id=m.id AND u.type='slack.updated'
          AND (json_extract(u.data_json,'$.final')=1 OR json_extract(u.data_json,'$.stopped') IS NOT NULL))`).all(...TERMINAL_MISSION) as { id: string }[];
      for (const r of rows) add(r.id);
      this.initialized = true;
    }
    const open = db.prepare(`SELECT id FROM missions WHERE source='slack' AND slack_channel IS NOT NULL
      AND status NOT IN (${TERMINAL_MISSION.map(() => "?").join(",")})`).all(...TERMINAL_MISSION) as { id: string }[];
    for (const r of open) add(r.id);

    const events = db.prepare(`SELECT e.seq, e.type, e.mission_id, m.slack_channel, m.slack_thread_ts, m.requested_by, m.source
      FROM events e JOIN missions m ON m.id=e.mission_id
      WHERE e.seq > ? AND e.type IN (${IMPORTANT.map(() => "?").join(",")}) AND m.source='slack' AND m.slack_channel IS NOT NULL
      ORDER BY e.seq LIMIT ${EVENT_BATCH}`).all(this.eventCursor, ...IMPORTANT) as unknown as ({ seq: number; type: string; mission_id: string } & MissionTarget)[];
    for (const e of events) {
      if (this.allowed(e)) {
        const channel = e.slack_channel;
        if (e.type === "mission.created") {
          // 접수 때 스레드를 정해 준 미션(API의 slack.thread_ts)은 그 스레드에 답글만 단다. 없으면 루트를 게시한다(미션마다 하나).
          // 잘못된(비유효) 기존 스레드 값이 들어 있는 행은 루트도 올리지 않는다(답글도 invalid_thread_ts로 차단).
          if (e.slack_thread_ts === null) enqueue(db, e.mission_id, { kind: "root", channel }, now);
        } else if (e.type.startsWith("mission.") && TERMINAL_MISSION.includes(e.type.slice("mission.".length))) {
          // 종료 보고 다음에 긴 출력 첨부(보낼 때 첨부할 것이 없으면 건너뜀)
          enqueue(db, e.mission_id, { kind: "final", channel, src: e.seq }, now);
          enqueue(db, e.mission_id, { kind: "file", channel, src: e.seq }, now);
          add(e.mission_id);
        } else {
          enqueue(db, e.mission_id, { kind: "reply", channel, src: e.seq }, now);
        }
      }
      // 필요한 outbox 적재가 모두 끝난 뒤에만 커서를 전진시킨다(2차 리뷰 막음 3).
      this.eventCursor = e.seq;
    }
    if (events.length === EVENT_BATCH) this.again = true;

    const opsEvents = db.prepare(`SELECT seq FROM events WHERE seq > ? AND type = 'ops.notify' ORDER BY seq LIMIT ${EVENT_BATCH}`)
      .all(this.opsEventCursor) as { seq: number }[];
    const alertChannel = this.o.runner.cfg.ops?.alertChannel ?? null;
    for (const e of opsEvents) {
      if (alertChannel && channelAllowed(this.o.cfg, alertChannel)) {
        enqueue(db, null, { kind: "ops", channel: alertChannel, src: e.seq }, now);
        this.warnedBadOpsChannel = false;
      } else if (alertChannel && !this.warnedBadOpsChannel) {
        this.warnedBadOpsChannel = true;
        this.log(`slack: ops.alert_channel(${alertChannel})이 slack.allowed_channels 밖이라 운영 알림을 보내지 않습니다`);
      }
      this.opsEventCursor = e.seq;
    }
    if (opsEvents.length === EVENT_BATCH) this.again = true;

    // 문자 알림(답장 제안·리마인드·발송 결과): sms.notify_channel, 없으면 ops.alert_channel. 허용 채널 밖이면 보내지 않는다.
    const smsEvents = db.prepare(`SELECT seq FROM events WHERE seq > ? AND type = '${SMS_NOTIFY}' ORDER BY seq LIMIT ${EVENT_BATCH}`)
      .all(this.smsEventCursor) as { seq: number }[];
    const smsChannel = this.smsChannel();
    for (const e of smsEvents) {
      if (smsChannel && channelAllowed(this.o.cfg, smsChannel)) {
        enqueue(db, null, { kind: "sms", channel: smsChannel, src: e.seq }, now);
        this.warnedBadSmsChannel = false;
      } else if (smsChannel && !this.warnedBadSmsChannel) {
        this.warnedBadSmsChannel = true;
        this.log(`slack: sms.notify_channel(${smsChannel})이 slack.allowed_channels 밖이라 문자 알림을 보내지 않습니다`);
      }
      this.smsEventCursor = e.seq;
    }
    if (smsEvents.length === EVENT_BATCH) this.again = true;

    // 범용 interactions 카드 게시(interaction.created) 및 즉시 갱신(interaction.decided·updated·expired)
    const ixTypes = [INTERACTION_CREATED, INTERACTION_DECIDED, INTERACTION_UPDATED, INTERACTION_EXPIRED];
    const ixEvents = db.prepare(`SELECT seq, type, mission_id, data_json FROM events
      WHERE seq > ? AND type IN (${ixTypes.map(() => "?").join(",")}) ORDER BY seq LIMIT ${EVENT_BATCH}`)
      .all(this.interactionEventCursor, ...ixTypes) as { seq: number; type: string; mission_id: string | null; data_json: string | null }[];
    for (const e of ixEvents) {
      let data: Record<string, unknown> = {};
      if (e.data_json) {
        try {
          data = JSON.parse(e.data_json) as Record<string, unknown>;
        } catch {
          data = {};
        }
      }
      const interactionId = typeof data.interactionId === "string" ? data.interactionId : null;
      if (interactionId) {
        if (e.type === INTERACTION_CREATED) {
          if (data.managedByNotice !== true) {
            const ix = getInteraction(db, interactionId);
            const explicitChannel = (typeof data.channel === "string" ? data.channel : null) ?? ix?.slack_channel ?? null;
            const allowFallback = ix?.target_kind !== TARGET_REMINDER && ix?.target_kind !== TARGET_CAPABILITY;
            const ch = explicitChannel ?? (allowFallback ? alertChannel : null);
            if (ch && channelAllowed(this.o.cfg, ch)) {
              enqueue(db, e.mission_id, { kind: "interaction", channel: ch, src: e.seq, interactionId }, now);
            }
          }
        } else {
          // 결정·만료·취소 시 30초 루트 제한을 타지 않는 별도 update outbox 경로로 즉시 chat.update한다.
          const ix = getInteraction(db, interactionId);
          if (ix && ix.slack_channel && isValidTs(ix.slack_ts) && channelAllowed(this.o.cfg, ix.slack_channel)) {
            enqueue(db, e.mission_id, { kind: "update", channel: ix.slack_channel, src: e.seq, interactionId: ix.id }, now);
          }
        }
      }
      this.interactionEventCursor = e.seq;
    }
    if (ixEvents.length === EVENT_BATCH) this.again = true;
  }

  /** 문자 알림 채널: sms.notify_channel, 없으면 ops.alert_channel */
  private smsChannel(): string | null {
    const cfg = this.o.runner.cfg;
    return cfg.sms?.notifyChannel ?? cfg.ops?.alertChannel ?? null;
  }

  private paused(): boolean {
    return this.now() < this.pausedUntil;
  }

  private canSend(): boolean {
    return !this.stopped && this.connectedFlag && !this.paused() && this.now() >= this.nextSendAt;
  }

  /** 보관함을 오래된 것부터 보낸다. 일시적 오류면 멈추고(순서 유지) 다음 틱에 같은 것부터 다시 한다. */
  private async drain(): Promise<void> {
    const db = this.o.runner.db;
    for (let i = 0; i < SEND_PER_TICK; i++) {
      if (this.stopped || !this.connectedFlag || this.paused()) return;
      const p = nextPending(db, this.outboxFloor);
      if (!p) return;
      // update(chat.update)는 30초 루트 갱신 제한과 postMessage 간격(sendGapMs)을 타지 않고 즉시 전송한다(429 paused는 준수).
      if (p.data.kind !== "update" && this.now() < this.nextSendAt) return;
      if (!(await this.send(p))) return;
      this.outboxFloor = p.seq;
    }
    this.again = true;
  }

  /** 보냈거나 버렸으면 true, 다시 해야 하면 false */
  private async send(p: PendingRow): Promise<boolean> {
    const db = this.o.runner.db;
    const buffered = this.sentBuffer.get(p.seq);
    let done: { ts?: string; skipped?: string; interactionId?: string; postedStatus?: string };
    if (buffered) {
      done = buffered;
    } else {
      try {
        // stop 중이어도 Slack이 이미 받은 것은 기록한다(다음 기동 때 두 번 보내지 않게). stop()은 이 틱이 끝나길 기다린다.
        done = await this.deliver(p);
      } catch (e) {
        const err = asApiError(e, (raw) => this.log(`slack: ${p.data.kind} 전송 중 예외 ${errorText(raw)}`));
        return this.onApiError(err, () => {
          try {
            markFailed(db, p, this.now(), err.message);
          } catch (dbErr) {
            this.log(`slack: ${p.data.kind} 실패 기록(slack.failed) 실패(재시도): ${errorText(dbErr)}`);
            return false;
          }
          this.log(`slack: ${p.data.kind} 메시지(${p.missionId ?? p.data.interactionId ?? `ops#${p.data.src ?? "?"}`})를 보내지 않고 버립니다: ${err.message}`);
          return true;
        });
      }
      // Slack 전송 성공 응답을 메모리에 보관한다: 직후 DB 기록(slack.sent)만 실패해도 같은 프로세스에서 중복 게시하지 않는다(2차 리뷰 권함 2).
      this.sentBuffer.set(p.seq, done);
      this.transientFailures = 0;
      if (p.data.kind !== "update") {
        this.nextSendAt = this.now() + (this.o.sendGapMs ?? 1_000);
      }
    }
    try {
      markSent(db, p, this.now(), done);
      this.sentBuffer.delete(p.seq);
      return true;
    } catch (dbErr) {
      this.log(`slack: ${p.data.kind} 전송 확정(slack.sent) 기록 실패(다음 틱 재시도): ${errorText(dbErr)}`);
      return false;
    }
  }

  /** 오류를 분류해 멈출 시간을 정한다. permanent면 drop을 부르고 true(다음으로), 아니면 false(같은 것부터 다시). */
  private onApiError(err: SlackApiError, drop: () => boolean): boolean {
    const now = this.now();
    switch (err.kind) {
      case "rate_limited":
        this.pausedUntil = Math.max(this.pausedUntil, now + err.retryAfterSec * 1000);
        this.pendingBotPause = { at: now, until: this.pausedUntil, code: err.message };
        this.flushBotPause();
        this.log(`slack: rate limit(429). ${err.retryAfterSec}초 동안 보내지 않습니다`);
        return false;
      case "auth":
        this.pausedUntil = Math.max(this.pausedUntil, now + AUTH_PAUSE_MS);
        this.pendingBotPause = { at: now, until: this.pausedUntil, code: err.message };
        this.flushBotPause();
        this.log(`slack: 토큰·권한 오류(${err.message}). ${AUTH_PAUSE_MS / 60_000}분 뒤 다시 시도합니다(보낼 메시지는 남겨 둡니다)`);
        return false;
      case "transient": {
        const wait = Math.min(60_000, 1_000 * 2 ** Math.min(this.transientFailures++, 6));
        this.pausedUntil = Math.max(this.pausedUntil, now + wait);
        this.log(`slack: 일시적 오류(${err.message}). ${wait / 1000}초 뒤 다시 보냅니다`);
        return false;
      }
      default:
        return drop();
    }
  }

  private view(missionId: string): MissionView | null {
    return getMission(this.o.runner.db, missionId) as MissionView | null;
  }

  private async deliver(p: PendingRow): Promise<{ ts?: string; skipped?: string; interactionId?: string; postedStatus?: string }> {
    const db = this.o.runner.db;
    const api = this.o.api;
    if (p.data.kind === "mention") {
      if (!p.data.user || !targetAllowed(this.o.cfg, { user: p.data.user, channel: p.data.channel }) ||
          !isValidTs(p.data.threadTs) || !p.data.text) throw new SlackApiError("permanent", "mention_not_allowed");
      const r = await api.postMessage({ channel: p.data.channel, thread_ts: p.data.threadTs, text: p.data.text });
      return { ts: r.ts };
    }
    if (p.data.kind === "interaction") {
      if (!channelAllowed(this.o.cfg, p.data.channel)) {
        throw new SlackApiError("permanent", "channel_not_allowed");
      }
      const ix = p.data.interactionId ? getInteraction(db, p.data.interactionId) : null;
      if (!ix) return { skipped: "interaction_gone" };
      if (ix.slack_channel && ix.slack_channel !== p.data.channel) {
        throw new SlackApiError("permanent", "channel_not_allowed");
      }
      const card = renderInteractionCard(ix, this.now(), this.redact);
      const thread = ix.payload.threadTs && isValidTs(ix.payload.threadTs) ? ix.payload.threadTs : undefined;
      const r = await api.postMessage({
        channel: p.data.channel,
        text: card.text,
        blocks: card.blocks,
        ...(thread ? { thread_ts: thread } : {}),
      });
      return { ts: r.ts, interactionId: ix.id, postedStatus: ix.status };
    }
    if (p.data.kind === "update") {
      if (!channelAllowed(this.o.cfg, p.data.channel)) {
        throw new SlackApiError("permanent", "channel_not_allowed");
      }
      const ix = p.data.interactionId ? getInteraction(db, p.data.interactionId) : null;
      if (!ix) return { skipped: "interaction_gone" };
      if (!ix.slack_channel || ix.slack_channel !== p.data.channel) {
        throw new SlackApiError("permanent", "channel_not_allowed");
      }
      if (!isValidTs(ix.slack_ts)) return { skipped: "no_message_ts" };
      const card = renderInteractionCard(ix, this.now(), this.redact);
      await api.update({
        channel: ix.slack_channel,
        ts: ix.slack_ts,
        text: card.text,
        blocks: card.blocks,
      });
      return { ts: ix.slack_ts };
    }
    if (p.data.kind === "ops") {
      const alertChannel = this.o.runner.cfg.ops?.alertChannel ?? null;
      if (!alertChannel || alertChannel !== p.data.channel || !channelAllowed(this.o.cfg, p.data.channel)) {
        throw new SlackApiError("permanent", "channel_not_allowed");
      }
      const ev = db.prepare("SELECT at, data_json FROM events WHERE seq=? AND type='ops.notify'").get(p.data.src ?? -1) as
        | { at: number; data_json: string | null }
        | undefined;
      if (!ev?.data_json) return { skipped: "event_gone" };
      let notice: OpsNotice;
      try {
        notice = JSON.parse(ev.data_json) as OpsNotice;
      } catch {
        return { skipped: "invalid_notice" };
      }
      if (notice.category === "ops.briefing") {
        const rendered = renderBriefingNotice(notice, ev.at, this.redact, p.data.src);
        const r = await api.postMessage({
          channel: p.data.channel,
          text: rendered.text,
          ...(rendered.blocks ? { blocks: rendered.blocks } : {}),
        });
        return { ts: r.ts };
      }
      const text = renderOpsNotice(notice, ev.at, this.redact);
      const r = await api.postMessage({ channel: p.data.channel, text });
      return { ts: r.ts };
    }
    if (p.data.kind === "sms") {
      const smsChannel = this.smsChannel();
      if (!smsChannel || smsChannel !== p.data.channel || !channelAllowed(this.o.cfg, p.data.channel)) {
        throw new SlackApiError("permanent", "channel_not_allowed");
      }
      const ev = db.prepare(`SELECT at, data_json FROM events WHERE seq=? AND type='${SMS_NOTIFY}'`).get(p.data.src ?? -1) as
        | { at: number; data_json: string | null }
        | undefined;
      if (!ev?.data_json) return { skipped: "event_gone" };
      let notice: SmsNotice;
      try {
        notice = JSON.parse(ev.data_json) as SmsNotice;
      } catch {
        return { skipped: "invalid_notice" };
      }
      const fallbackText = renderSmsNotice(notice, ev.at, this.redact);
      const ix = notice.interactionId ? getInteraction(db, notice.interactionId) : null;
      if (ix) {
        const card = renderInteractionCard(ix, this.now(), this.redact, { fallbackText });
        const r = await api.postMessage({ channel: p.data.channel, text: card.text, blocks: card.blocks });
        return { ts: r.ts, interactionId: ix.id, postedStatus: ix.status };
      }
      const r = await api.postMessage({ channel: p.data.channel, text: fallbackText });
      return { ts: r.ts };
    }
    if (!p.missionId) return { skipped: "mission_gone" };
    const m = this.target(p.missionId);
    const v = this.view(p.missionId);
    if (!m || !v) return { skipped: "mission_gone" };
    // 보내기 직전에 지금의 허용 목록으로 다시 본다(보관한 뒤 목록이 바뀐 경우, 보관 때와 채널이 다른 경우).
    if (!this.allowed(m) || m.slack_channel !== p.data.channel) throw new SlackApiError("permanent", "channel_not_allowed");
    const channel = m.slack_channel;
    if (p.data.kind === "root") {
      const r = await api.postMessage({ channel, text: renderRoot(v, this.now()) });
      if (!isValidTs(r.ts)) throw new SlackApiError("permanent", "invalid_ts");
      const t = this.tracked.get(p.missionId);
      if (t) t.lastKey = renderRoot(v, 0);
      return { ts: r.ts };
    }
    // 답글·종료·첨부는 유효한 스레드에만 단다. 루트가 영구 실패했거나 저장된 ts가 비유효하면 채널에 올리지 않는다(2차 리뷰 막음 2).
    const rawThread = m.slack_thread_ts;
    if (!rawThread) throw new SlackApiError("permanent", "no_thread");
    if (!isValidTs(rawThread)) throw new SlackApiError("permanent", "invalid_thread_ts");
    const thread = rawThread;
    switch (p.data.kind) {
      case "reply": {
        const ev = db.prepare("SELECT type, step_id, data_json FROM events WHERE seq=?").get(p.data.src ?? -1) as { type: string; step_id: string | null; data_json: string | null } | undefined;
        if (!ev) return { skipped: "event_gone" };
        const data = ev.data_json ? (JSON.parse(ev.data_json) as Record<string, unknown>) : {};
        const waitingText = ev.type === "mission.waiting_input" ? renderWaitingInput(ev.step_id) : renderWaitingQuota(ev.step_id);
        if ((ev.type === "mission.waiting_quota" || ev.type === "mission.waiting_input") && typeof data.interactionId === "string") {
          const ix = getInteraction(db, data.interactionId);
          if (ix) {
            const card = renderInteractionCard(ix, this.now(), this.redact, { fallbackText: waitingText });
            const r = await api.postMessage({ channel, text: card.text, blocks: card.blocks, thread_ts: thread });
            return { ts: r.ts, interactionId: ix.id, postedStatus: ix.status };
          }
        }
        const text = ev.type === "step.escalated"
          ? renderEscalated(ev.step_id ?? "?", data as { fromAgent?: string; nextAgent?: string; failClass?: string | null })
          : waitingText;
        const r = await api.postMessage({ channel, text, thread_ts: thread });
        return { ts: r.ts };
      }
      case "final": {
        const { text } = renderFinal(v, finalOutputOf(db, v), this.o.dashboard());
        const r = await api.postMessage({ channel, text, thread_ts: thread });
        return { ts: r.ts };
      }
      case "file": {
        const out = finalOutputOf(db, v);
        const { needsFile } = renderFinal(v, out, null);
        if (!out || !needsFile) return { skipped: "no_attachment" };
        await api.uploadFile({ channel, thread_ts: thread, filename: `${p.missionId}-${out.stepId}.txt`, title: `${p.missionId} ${out.stepId} 출력`, content: out.text });
        return {};
      }
    }
    return { skipped: "unknown_kind" };
  }

  /** 루트 메시지를 지금 상태로 고친다: 내용이 바뀌었고, 마지막 게시·갱신 시도에서 간격이 지났을 때만. */
  private async refreshRoots(): Promise<void> {
    const db = this.o.runner.db;
    const interval = this.o.updateIntervalMs ?? UPDATE_INTERVAL_MS;
    for (const [id, t] of [...this.tracked]) {
      if (!this.canSend()) return;
      const m = this.target(id);
      const v = this.view(id);
      if (!m || !v || !this.allowed(m)) {
        this.tracked.delete(id);
        continue;
      }
      const st = missionSlackState(db, id);
      const terminal = TERMINAL_MISSION.includes(v.mission.status);
      // 루트가 없거나(게시 전, 영구 실패, 외부 스레드) 유효한 ts가 아니면 고칠 것이 없다. 종료됐고 게시 대기도 없으면 추적을 끝낸다.
      if (!isValidTs(st.rootTs)) {
        if (terminal && !(st.rootQueued && !st.rootFailed && st.unsent > 0)) this.tracked.delete(id);
        continue;
      }
      if ((terminal && st.finalUpdated) || st.updatesStopped) {
        if (terminal || st.updatesStopped) this.tracked.delete(id);
        continue;
      }
      const key = renderRoot(v, 0);
      if (key === t.lastKey) {
        // 보이는 내용이 이미 종료 상태면 고칠 것 없이 마감만 남긴다.
        if (terminal) {
          markUpdated(db, id, this.now(), { ts: st.rootTs, final: true, unchanged: true });
          this.tracked.delete(id);
        }
        continue;
      }
      if (this.now() - st.lastWriteAt < interval) continue;
      // 부르기 전에 시도를 남긴다: 응답을 잃어도(시간 초과 뒤 Slack은 반영) 간격을 지킨다.
      markUpdateAttempt(db, id, this.now(), st.rootTs);
      try {
        await this.o.api.update({ channel: m.slack_channel, ts: st.rootTs, text: renderRoot(v, this.now()) });
        markUpdated(db, id, this.now(), { ts: st.rootTs, final: terminal });
        t.lastKey = key;
        this.nextSendAt = this.now() + (this.o.sendGapMs ?? 1_000);
      } catch (e) {
        const err = asApiError(e, (raw) => this.log(`slack: 루트 갱신 중 예외 ${errorText(raw)}`));
        this.onApiError(err, () => {
          // 루트를 고칠 수 없으면(메시지 삭제 등) 더 고치지 않는다. 스레드 답글은 계속 보낸다.
          this.log(`slack: ${id} 루트 메시지를 고치지 못해 진행 갱신을 멈춥니다: ${err.message}`);
          try {
            markUpdated(db, id, this.now(), { ts: st.rootTs!, final: terminal, stopped: err.message });
          } catch (dbErr) {
            this.log(`slack: 루트 갱신 중단 기록 실패: ${errorText(dbErr)}`);
            return false;
          }
          return true;
        });
        return;
      }
    }
  }
}

/** SlackApi 구현이 분류하지 않은 예외는 일시적 오류(코드 unknown_error)로 본다. 원문은 onRaw로만(가린 뒤 로그) 넘긴다. */
function asApiError(e: unknown, onRaw?: (raw: unknown) => void): SlackApiError {
  if (e instanceof SlackApiError) return e;
  onRaw?.(e);
  return new SlackApiError("transient", "unknown_error");
}
