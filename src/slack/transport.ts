import { LogLevel, SocketModeClient } from "@slack/socket-mode";
import { WebAPIHTTPError, WebAPIPlatformError, WebAPIRateLimitedError, WebAPIRequestError, WebClient, type WebClientOptions } from "@slack/web-api";
import { isValidTs } from "./policy.js";
import { errorText, makeRedactor } from "./redact.js";
import type { SlackFile } from "../ingress/files.js";

/**
 * Slack과 주고받는 두 길을 얇은 인터페이스 뒤에 둔다. 실제 구현은 공식 SDK이고, 테스트는 가짜(test/slack-fake.ts)를 쓴다.
 *  - SocketTransport: Socket Mode 연결(들어오는 슬래시 명령·이벤트, ack)
 *  - SlackApi: Web API 호출(chat.postMessage·chat.update·files 업로드)
 *
 * 비밀(리뷰 1라운드 막음 1): 이 모듈이 던지는 오류(SlackApiError)의 message는 정해진 코드뿐이다(Slack 오류 코드, http_<상태>,
 * request_error 등). SDK가 만든 원문(URL·응답 경고)은 싣지 않는다. 로그 함수는 부르는 쪽이 비밀을 가리는 것을 넘긴다.
 */

/** 슬래시 명령 본문에서 쓰는 필드(Slack이 보내는 application/x-www-form-urlencoded를 SDK가 객체로 푼 것) */
export interface SlashCommand {
  command: string;
  text: string;
  user_id: string;
  channel_id: string;
  team_id?: string;
  /** 명령 한 번마다 다른 값. ack가 유실돼 같은 명령이 다시 오면 같은 값이다(중복 접수 방지). */
  trigger_id?: string;
  /** Socket Mode 봉투 식별자(trigger_id가 없을 때의 보조 중복 방지 키). */
  envelope_id?: string;
}

/** ack에 실어 보내는 즉시 응답(3초 안). response_type이 ephemeral이면 명령을 친 사람에게만 보인다. */
export interface AckResponse {
  response_type: "ephemeral" | "in_channel";
  text: string;
}

export interface BlockActionItem {
  action_id: string;
  block_id?: string;
  value?: string;
  type?: string;
}

/** Slack block_actions 상호작용 본문에서 쓰는 필드 */
export interface BlockActionPayload {
  user_id: string;
  channel_id: string;
  trigger_id?: string;
  message_ts?: string;
  container_type?: string;
  view_type?: string;
  actions: BlockActionItem[];
  envelope_id?: string;
}

/** Slack app_home_opened 이벤트 본문에서 쓰는 필드 */
export interface AppHomeOpenedPayload {
  user: string;
  tab?: string;
  event_id?: string;
}

/** Slack view_submission 모달 제출 본문에서 쓰는 필드 */
export interface ViewSubmissionPayload {
  user_id: string;
  callback_id: string;
  private_metadata?: string;
  values: Record<string, Record<string, string | null | undefined>>;
  envelope_id?: string;
}

export interface SocketHandlers {
  /** 연결(hello까지 받음) */
  onConnected(): void;
  /** 연결이 끊김(다시 붙는 것은 부르는 쪽 몫) */
  onDisconnected(err?: Error): void;
  /** 슬래시 명령. 돌려준 응답을 ack에 싣는다. */
  onSlashCommand(body: SlashCommand): Promise<AckResponse>;
  /** Block Kit 버튼 클릭(전송 계층이 3초 내 즉시 빈 ack를 보낸 뒤 비동기 호출) */
  onBlockActions?(payload: BlockActionPayload): void | Promise<void>;
  /** 모달 제출(전송 계층이 3초 내 즉시 빈 ack를 보낸 뒤 비동기 호출) */
  onViewSubmission?(payload: ViewSubmissionPayload): void | Promise<void>;
  /** app_mention is acked before this asynchronous callback runs. */
  onAppMention?(payload: AppMentionPayload): void | Promise<void>;
  /** app_home_opened is acked immediately before this asynchronous callback runs. */
  onAppHomeOpened?(payload: AppHomeOpenedPayload): void | Promise<void>;
  /** 지원하지 않는 이벤트(app_mention·shortcut 등). 전송 계층이 빈 ack를 보낸 뒤 알린다. 아무것도 실행하지 않는다. */
  onUnsupported(type: string, who: { user?: string; channel?: string }): void;
}

export interface AppMentionPayload {
  event_id: string;
  channel: string;
  thread_ts: string;
  user: string;
  text: string;
  bot_id?: string;
  files?: SlackFile[];
}

export interface SocketTransport {
  /** 연결을 연다. hello를 받으면 끝나고, 실패하면 SlackApiError를 던진다. 이미 열려 있으면 다시 연다. */
  start(): Promise<void>;
  /** 연결을 닫는다. 닫은 뒤에는 onDisconnected를 부르지 않아도 된다. */
  stop(): Promise<void>;
}

/** Web API 오류를 네 갈래로 나눈다: 429(기다렸다 다시), 일시적(연결·5xx: 다시), 토큰(멈춤), 영구(그 메시지는 버림). */
export class SlackApiError extends Error {
  constructor(
    readonly kind: "rate_limited" | "transient" | "auth" | "permanent",
    /** 정해진 코드만(원문 없음) */
    message: string,
    /** rate_limited일 때 Retry-After(초) */
    readonly retryAfterSec = 0,
  ) {
    super(message);
  }
}

export type SlackBlock = Record<string, unknown>;
export type SlackView = Record<string, unknown>;

export interface PostArgs {
  channel: string;
  text: string;
  thread_ts?: string;
  blocks?: SlackBlock[];
}

export interface UpdateArgs {
  channel: string;
  ts: string;
  text: string;
  blocks?: SlackBlock[];
}

export interface OpenViewArgs {
  trigger_id: string;
  view: SlackView;
}

export interface PublishViewArgs {
  user_id: string;
  view: SlackView;
}

export interface EphemeralArgs {
  channel: string;
  user: string;
  text: string;
  thread_ts?: string;
}

export interface SlackApi {
  postMessage(a: PostArgs): Promise<{ ts: string }>;
  update(a: UpdateArgs): Promise<void>;
  openView(a: OpenViewArgs): Promise<void>;
  viewsPublish(a: PublishViewArgs): Promise<void>;
  postEphemeral?(a: EphemeralArgs): Promise<void>;
  uploadFile(a: { channel: string; thread_ts?: string; filename: string; title: string; content: string }): Promise<void>;
  permalink(a: { channel: string; ts: string }): Promise<string>;
  authUserId?(): Promise<string>;
}

// ── 실제 구현(공식 SDK) ───────────────────────────────────────────

/** 토큰이 들어갈 수 있는 SDK 디버그 로그는 버리고, 경고·오류만 log로 넘긴다(log가 비밀을 가린다). */
export function sdkLogger(log: (line: string) => void) {
  let level = LogLevel.WARN;
  const line = (lv: string, msgs: unknown[]) => log(`slack sdk ${lv}: ${msgs.map(errorText).join(" ")}`);
  return {
    debug: () => {},
    info: () => {},
    warn: (...m: unknown[]) => line("warn", m),
    error: (...m: unknown[]) => line("error", m),
    setLevel: (l: LogLevel) => { level = l; },
    getLevel: () => level,
    setName: () => {},
  };
}

/** 영구 오류 중 토큰·앱 설정 문제(보내지 말고 멈춰 사람을 기다린다). */
const AUTH_ERRORS = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired", "no_permission", "missing_scope", "team_access_not_granted", "ekm_access_denied", "not_allowed_token_type"]);
const TRANSIENT_ERRORS = new Set(["internal_error", "fatal_error", "service_unavailable", "request_timeout"]);
/** 알려진 Slack 플랫폼 영구 오류 코드만 그대로 남기고, 그 밖의 임의 문자열은 모두 platform_error로 정규화한다(2차 리뷰 막음 1). */
const PERMANENT_ERRORS = new Set([
  "channel_not_found", "not_in_channel", "is_archived", "msg_too_long", "message_not_found", "cant_update_message",
  "edit_window_closed", "thread_not_found", "too_many_attachments", "invalid_arguments", "invalid_arg_name",
  "invalid_array_arg", "invalid_charset", "invalid_form_data", "invalid_post_type", "missing_post_type",
  "restricted_action", "restricted_action_read_only_channel", "restricted_action_thread_only_channel",
  "restricted_action_non_threadable_channel", "cannot_reply_to_message", "access_denied", "file_uploads_disabled",
  "file_uploads_except_images_disabled", "no_text", "as_user_not_supported", "user_not_found",
  "not_allowed_for_grid_workspace", "method_deprecated", "deprecated_endpoint", "unknown_method",
  "expired_trigger_id", "invalid_blocks", "invalid_blocks_format", "view_too_large", "duplicate_external_id",
  "not_found", "user_not_in_channel",
]);

/** 모든 오류를 정해진 코드의 SlackApiError로. 원문·미등록 오류 문자열은 버린다. */
export function classifyWebError(e: unknown): SlackApiError {
  if (e instanceof SlackApiError) return e;
  if (e instanceof WebAPIRateLimitedError) return new SlackApiError("rate_limited", "rate_limited", Math.max(1, Math.ceil(Number(e.retryAfter) || 1)));
  if (e instanceof WebAPIPlatformError) {
    const raw = String(e.data?.error ?? "");
    if (raw === "ratelimited") return new SlackApiError("rate_limited", "ratelimited", 1);
    if (AUTH_ERRORS.has(raw)) return new SlackApiError("auth", raw);
    if (TRANSIENT_ERRORS.has(raw)) return new SlackApiError("transient", raw);
    if (PERMANENT_ERRORS.has(raw)) return new SlackApiError("permanent", raw);
    return new SlackApiError("permanent", "platform_error");
  }
  if (e instanceof WebAPIHTTPError) {
    const status = Number(e.statusCode) || 0;
    if (status === 429) {
      const ra = Number(e.headers?.["retry-after"]);
      return new SlackApiError("rate_limited", "http_429", Number.isFinite(ra) && ra > 0 ? Math.ceil(ra) : 1);
    }
    return new SlackApiError(status >= 500 ? "transient" : "permanent", `http_${status}`);
  }
  if (e instanceof WebAPIRequestError) return new SlackApiError("transient", "request_error");
  return new SlackApiError("transient", "unknown_error");
}

export interface SdkOptions {
  /** 테스트용: 네트워크 대신(WebClient의 fetch) */
  fetch?: WebClientOptions["fetch"];
  slackApiUrl?: string;
}

export class SdkSlackApi implements SlackApi {
  private readonly web: WebClient;

  constructor(botToken: string, log: (line: string) => void, o: SdkOptions = {}) {
    const redact = makeRedactor([botToken]);
    const safeLog = (line: string) => log(redact(line).slice(0, 1_000));
    // SDK의 자동 재시도·429 대기는 끄고(rejectRateLimitedCalls) 브리지가 Retry-After를 지킨다.
    this.web = new WebClient(botToken, {
      logger: sdkLogger(safeLog), retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 20_000,
      ...(o.fetch ? { fetch: o.fetch } : {}), ...(o.slackApiUrl ? { slackApiUrl: o.slackApiUrl } : {}),
    });
  }

  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw classifyWebError(e);
    }
  }

  postMessage(a: PostArgs): Promise<{ ts: string }> {
    return this.call(async () => {
      const r = await this.web.chat.postMessage({
        channel: a.channel,
        text: a.text,
        ...(a.thread_ts ? { thread_ts: a.thread_ts } : {}),
        ...(a.blocks ? { blocks: a.blocks as never } : {}),
        unfurl_links: false,
        unfurl_media: false,
      });
      if (!isValidTs(r.ts)) throw new SlackApiError("permanent", "invalid_ts");
      return { ts: r.ts };
    });
  }

  update(a: UpdateArgs): Promise<void> {
    return this.call(async () => {
      await this.web.chat.update({
        channel: a.channel,
        ts: a.ts,
        text: a.text,
        ...(a.blocks ? { blocks: a.blocks as never } : {}),
      });
    });
  }

  openView(a: OpenViewArgs): Promise<void> {
    return this.call(async () => {
      const view = a.view as unknown as Parameters<WebClient["views"]["open"]>[0]["view"];
      await this.web.views.open({ trigger_id: a.trigger_id, view });
    });
  }

  viewsPublish(a: PublishViewArgs): Promise<void> {
    return this.call(async () => {
      const view = a.view as unknown as Parameters<WebClient["views"]["publish"]>[0]["view"];
      await this.web.views.publish({ user_id: a.user_id, view });
    });
  }

  postEphemeral(a: EphemeralArgs): Promise<void> {
    return this.call(async () => {
      await this.web.chat.postEphemeral({
        channel: a.channel,
        user: a.user,
        text: a.text,
        ...(a.thread_ts ? { thread_ts: a.thread_ts } : {}),
      });
    });
  }

  uploadFile(a: { channel: string; thread_ts?: string; filename: string; title: string; content: string }): Promise<void> {
    return this.call(async () => {
      const args = { channel_id: a.channel, filename: a.filename, title: a.title, content: a.content };
      await this.web.files.uploadV2(a.thread_ts ? { ...args, thread_ts: a.thread_ts } : args);
    });
  }

  permalink(a: { channel: string; ts: string }): Promise<string> {
    return this.call(async () => {
      const r = await this.web.chat.getPermalink({ channel: a.channel, message_ts: a.ts });
      return String(r.permalink ?? "");
    });
  }
  authUserId(): Promise<string> { return this.call(async () => String((await this.web.auth.test()).user_id ?? "")); }
}

/**
 * Socket Mode 연결. SDK의 자동 재연결은 끈다: SDK는 재연결 실패를 이벤트 처리기 안에서 다시 던져 프로세스를 끝낼 수 있고,
 * apps.connections.open을 최대 100번 스스로 다시 부르며 429에도 스스로 기다린다. 다시 붙이는 일(429 Retry-After 포함)은
 * SlackBridge의 백오프가 한다. Slack이 보내는 disconnect(refresh_requested·warning)도 끊김으로 받아 바로 다시 연다.
 * start()는 SDK가 값 없이 reject해도(hello 전에 소켓이 닫힘) SlackApiError로 바꿔 던진다(리뷰 1라운드 막음 4).
 */
const UNSUPPORTED_EVENTS = ["shortcut"] as const;

export function parseBlockActionPayload(body: Record<string, unknown>, envelopeId?: string): BlockActionPayload | null {
  const userObj = body.user as { id?: unknown } | undefined;
  const userId = typeof userObj?.id === "string" ? userObj.id : typeof body.user_id === "string" ? body.user_id : "";
  const chanObj = body.channel as { id?: unknown } | undefined;
  const containerObj = body.container as { channel_id?: unknown; message_ts?: unknown; type?: unknown } | undefined;
  const viewObj = body.view as { type?: unknown } | undefined;
  const containerType = typeof containerObj?.type === "string" ? containerObj.type : undefined;
  const viewType = typeof viewObj?.type === "string" ? viewObj.type : undefined;
  const channelId =
    typeof chanObj?.id === "string"
      ? chanObj.id
      : typeof containerObj?.channel_id === "string"
        ? containerObj.channel_id
        : typeof body.channel_id === "string"
          ? body.channel_id
          : "";
  const msgObj = body.message as { ts?: unknown } | undefined;
  const messageTs =
    typeof msgObj?.ts === "string"
      ? msgObj.ts
      : typeof containerObj?.message_ts === "string"
        ? containerObj.message_ts
        : undefined;
  const triggerId = typeof body.trigger_id === "string" ? body.trigger_id : undefined;
  const rawActions = Array.isArray(body.actions) ? body.actions : [];
  const actions: BlockActionItem[] = [];
  for (const item of rawActions) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    if (typeof a.action_id !== "string" || !a.action_id) continue;
    actions.push({
      action_id: a.action_id,
      ...(typeof a.block_id === "string" ? { block_id: a.block_id } : {}),
      ...(typeof a.value === "string" ? { value: a.value } : {}),
      ...(typeof a.type === "string" ? { type: a.type } : {}),
    });
  }
  if (!actions.length) return null;
  return {
    user_id: userId,
    channel_id: channelId,
    ...(triggerId ? { trigger_id: triggerId } : {}),
    ...(messageTs ? { message_ts: messageTs } : {}),
    ...(containerType ? { container_type: containerType } : {}),
    ...(viewType ? { view_type: viewType } : {}),
    actions,
    ...(envelopeId ? { envelope_id: envelopeId } : {}),
  };
}

export function parseViewSubmissionPayload(body: Record<string, unknown>, envelopeId?: string): ViewSubmissionPayload | null {
  const userObj = body.user as { id?: unknown } | undefined;
  const userId = typeof userObj?.id === "string" ? userObj.id : typeof body.user_id === "string" ? body.user_id : "";
  const view = body.view as Record<string, unknown> | undefined;
  if (!view || typeof view !== "object") return null;
  const callbackId = typeof view.callback_id === "string" ? view.callback_id : "";
  if (!callbackId) return null;
  const privateMetadata = typeof view.private_metadata === "string" ? view.private_metadata : undefined;
  const values: Record<string, Record<string, string | null | undefined>> = {};
  const stateValues = (view.state as { values?: unknown } | undefined)?.values;
  if (stateValues && typeof stateValues === "object" && !Array.isArray(stateValues)) {
    for (const [blockId, fields] of Object.entries(stateValues as Record<string, unknown>)) {
      if (!fields || typeof fields !== "object" || Array.isArray(fields)) continue;
      values[blockId] = {};
      for (const [actionId, field] of Object.entries(fields as Record<string, unknown>)) {
        if (!field || typeof field !== "object" || Array.isArray(field)) continue;
        const f = field as Record<string, unknown>;
        if (typeof f.value === "string" || f.value === null) {
          values[blockId]![actionId] = f.value;
        } else if (f.selected_option && typeof f.selected_option === "object") {
          const opt = f.selected_option as { value?: unknown };
          if (typeof opt.value === "string") values[blockId]![actionId] = opt.value;
        }
      }
    }
  }
  return {
    user_id: userId,
    callback_id: callbackId,
    ...(privateMetadata !== undefined ? { private_metadata: privateMetadata } : {}),
    values,
    ...(envelopeId ? { envelope_id: envelopeId } : {}),
  };
}

export class SdkSocketTransport implements SocketTransport {
  private client: SocketModeClient | null = null;
  private connectAbort: AbortController | null = null;
  private cleanups: (() => void)[] = [];
  private stopping = false;
  private readonly safeLog: (line: string) => void;

  constructor(
    private readonly appToken: string,
    private readonly h: SocketHandlers,
    log: (line: string) => void,
    private readonly o: SdkOptions = {},
  ) {
    const redact = makeRedactor([appToken]);
    this.safeLog = (line) => log(redact(line).slice(0, 1_000));
  }

  async start(): Promise<void> {
    this.stopping = false;
    await this.dispose();
    // dispose를 기다리는 사이 stop()이 왔으면 새 연결을 열지 않는다(닫은 뒤 연결이 남지 않게).
    if (this.stopping) throw new SlackApiError("transient", "stopping");
    const ac = new AbortController();
    this.connectAbort = ac;
    const baseFetch: NonNullable<WebClientOptions["fetch"]> = this.o.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const abortableFetch: NonNullable<WebClientOptions["fetch"]> = (input, init) => {
      const signal = init?.signal ? AbortSignal.any([init.signal, ac.signal]) : ac.signal;
      return baseFetch(input, { ...init, signal });
    };
    const client = new SocketModeClient({
      appToken: this.appToken,
      autoReconnectEnabled: false,
      logger: sdkLogger(this.safeLog),
      clientOptions: {
        retryConfig: { retries: 0 },
        rejectRateLimitedCalls: true,
        fetch: abortableFetch,
        ...(this.o.slackApiUrl ? { slackApiUrl: this.o.slackApiUrl } : {}),
      },
    });
    this.client = client;
    const add = (ev: string, fn: (...args: any[]) => void) => {
      client.on(ev, fn);
      this.cleanups.push(() => client.off(ev, fn));
    };
    add("connected", () => {
      if (this.client === client) this.h.onConnected();
    });
    add("disconnected", (err?: unknown) => {
      if (this.client === client && !this.stopping) this.h.onDisconnected(new Error(errorText(err)));
    });
    add("slash_commands", ({ ack, body, envelope_id }: { ack: (r?: unknown) => Promise<void>; body: SlashCommand; envelope_id?: string }) => {
      const payload: SlashCommand = envelope_id && !body.envelope_id ? { ...body, envelope_id } : body;
      void this.h.onSlashCommand(payload)
        .catch((e: unknown) => {
          this.safeLog(`slack: 명령 처리 오류 ${errorText(e)}`);
          return { response_type: "ephemeral" as const, text: "내부 오류가 났습니다(데몬 로그를 보세요)" };
        })
        .then((r) => ack(r))
        .catch((e: unknown) => this.safeLog(`slack: ack 실패 ${errorText(e)}`));
    });
    // interactive(block_actions·view_submission): @slack/socket-mode는 interactive 이벤트로 통합 emit한다.
    // 반드시 3초 내 즉시 빈 ack() 후 비동기 처리한다.
    add("interactive", (args: { ack?: (r?: unknown) => Promise<void>; body?: Record<string, unknown>; envelope_id?: string }) => {
      void args.ack?.().catch((e: unknown) => this.safeLog(`slack: interactive ack 실패 ${errorText(e)}`));
      const body = args.body ?? {};
      const kind = typeof body.type === "string" ? body.type : "interactive";
      if (kind === "block_actions") {
        const parsed = parseBlockActionPayload(body, args.envelope_id);
        if (parsed && this.h.onBlockActions) {
          void Promise.resolve()
            .then(() => this.h.onBlockActions!(parsed))
            .catch((e: unknown) => this.safeLog(`slack: block_actions 처리 오류 ${errorText(e)}`));
        }
        return;
      }
      if (kind === "view_submission") {
        const parsed = parseViewSubmissionPayload(body, args.envelope_id);
        if (parsed && this.h.onViewSubmission) {
          void Promise.resolve()
            .then(() => this.h.onViewSubmission!(parsed))
            .catch((e: unknown) => this.safeLog(`slack: view_submission 처리 오류 ${errorText(e)}`));
        }
        return;
      }
      const user = (body.user as { id?: string } | undefined)?.id;
      const channel = (body.channel as { id?: string } | undefined)?.id;
      this.h.onUnsupported(kind, { ...(user ? { user } : {}), ...(channel ? { channel } : {}) });
    });
    add("app_mention", (args: { ack?: () => Promise<void>; event?: Record<string, unknown>; body?: Record<string, unknown>; envelope_id?: string }) => {
      void args.ack?.().catch((e: unknown) => this.safeLog(`slack: mention ack 실패 ${errorText(e)}`));
      const ev = args.event ?? (args.body?.event as Record<string, unknown> | undefined);
      const eventId = args.body?.event_id;
      if (!ev || typeof eventId !== "string" || typeof ev.channel !== "string" || typeof ev.user !== "string" ||
          typeof ev.text !== "string" || typeof ev.ts !== "string") return;
      const payload: AppMentionPayload = { event_id: eventId, channel: ev.channel, user: ev.user, text: ev.text,
        thread_ts: typeof ev.thread_ts === "string" ? ev.thread_ts : ev.ts,
        ...(typeof ev.bot_id === "string" ? { bot_id: ev.bot_id } : {}),
        ...(Array.isArray(ev.files) ? { files: ev.files.map((item: unknown): SlackFile => {
          const f = item && typeof item === "object" ? item as Record<string, unknown> : {};
          return {
            ...(typeof f.id === "string" ? { id: f.id } : {}),
            ...(typeof f.name === "string" ? { name: f.name } : {}),
            ...(typeof f.mimetype === "string" ? { mimetype: f.mimetype } : {}),
            ...(typeof f.size === "number" ? { size: f.size } : {}),
            ...(typeof f.url_private_download === "string" ? { url_private_download: f.url_private_download } : {}),
          };
        }) } : {}) };
      void Promise.resolve(this.h.onAppMention?.(payload)).catch((e: unknown) => this.safeLog(`slack: mention 처리 오류 ${errorText(e)}`));
    });
    add("app_home_opened", (args: { ack?: () => Promise<void>; event?: Record<string, unknown>; body?: Record<string, unknown>; envelope_id?: string }) => {
      void args.ack?.().catch((e: unknown) => this.safeLog(`slack: app_home_opened ack 실패 ${errorText(e)}`));
      const ev = args.event ?? (args.body?.event as Record<string, unknown> | undefined);
      if (!ev || typeof ev.user !== "string" || !ev.user) return;
      const eventId = typeof args.body?.event_id === "string" ? args.body.event_id : args.envelope_id;
      const payload: AppHomeOpenedPayload = {
        user: ev.user,
        ...(typeof ev.tab === "string" ? { tab: ev.tab } : {}),
        ...(eventId ? { event_id: eventId } : {}),
      };
      void Promise.resolve()
        .then(() => this.h.onAppHomeOpened?.(payload))
        .catch((e: unknown) => this.safeLog(`slack: app_home_opened 처리 오류 ${errorText(e)}`));
    });
    // 구독한 미지원 이벤트는 빈 ack만 하고 아무것도 실행하지 않는다.
    for (const type of UNSUPPORTED_EVENTS) {
      add(type, (args: { ack?: () => Promise<void>; event?: { user?: string; channel?: string }; body?: { user?: { id?: string }; channel?: { id?: string } } }) => {
        void args.ack?.().catch(() => {});
        this.h.onUnsupported(type, { user: args.event?.user ?? args.body?.user?.id, channel: args.event?.channel ?? args.body?.channel?.id });
      });
    }
    try {
      await client.start();
    } catch (e) {
      throw classifyWebError(e);
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.dispose();
  }

  private async dispose(): Promise<void> {
    const ac = this.connectAbort;
    this.connectAbort = null;
    ac?.abort();
    const c = this.client;
    this.client = null;
    // 우리가 붙인 리스너만 떼어 낸다: removeAllListeners는 SDK의 start()/disconnect() 내부 once 리스너까지 지워 start()가 매달릴 수 있다.
    for (const off of this.cleanups.splice(0)) off();
    if (!c) return;
    try {
      await Promise.race([c.disconnect(), new Promise((r) => setTimeout(r, 5_000))]);
    } catch {
      // 이미 끊긴 연결
    }
  }
}
