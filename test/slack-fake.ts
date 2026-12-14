import {
  type AckResponse,
  type AppHomeOpenedPayload,
  type BlockActionPayload,
  type EphemeralArgs,
  type OpenViewArgs,
  type PostArgs,
  type PublishViewArgs,
  type SlackApi,
  SlackApiError,
  type SlashCommand,
  type SocketHandlers,
  type SocketTransport,
  type UpdateArgs,
  type ViewSubmissionPayload,
} from "../src/slack/transport.js";

/**
 * 가짜 Slack. 네트워크 없이 Socket Mode 이벤트(연결·끊김·슬래시 명령·block_actions·view_submission)와
 * Web API 호출(chat.postMessage·chat.update·views.open·chat.postEphemeral·files 업로드)을 흉내 낸다.
 *  - calls: Web API 호출 기록(성공한 것만). at은 주입한 시계 값.
 *  - failNext(...): 다음 호출들이 던질 오류(429·연결 오류·영구 오류)
 *  - startFailures: 다음 start()들 중 실패시킬 횟수(재연결 백오프 확인)
 */
export interface FakeCall {
  method: "chat.postMessage" | "chat.update" | "views.open" | "views.publish" | "chat.postEphemeral" | "files.upload" | "chat.getPermalink";
  args: Record<string, unknown>;
  at: number;
  ts?: string;
}

export class FakeSlack {
  readonly calls: FakeCall[] = [];
  readonly startTimes: number[] = [];
  /** API 호출 시도(실패 포함) */
  attempts = 0;
  startFailures = 0;
  stopCount = 0;
  connected = false;
  autoConnect = true;
  handlers: SocketHandlers | null = null;
  private readonly failures: SlackApiError[] = [];
  private tsSeq = 100;
  private pendingStart: (() => void) | null = null;

  constructor(private readonly clock: () => number = Date.now) {}

  readonly socket = (h: SocketHandlers): SocketTransport => {
    this.handlers = h;
    return {
      start: async () => {
        this.startTimes.push(Date.now());
        if (this.startFailures > 0) {
          this.startFailures--;
          throw new Error("가짜 연결 실패");
        }
        if (this.autoConnect) {
          this.connected = true;
          h.onConnected();
          return;
        }
        // SDK처럼 hello를 받을 때까지(restore) 끝나지 않는다.
        await new Promise<void>((resolve) => (this.pendingStart = resolve));
      },
      stop: async () => {
        this.stopCount++;
        this.connected = false;
      },
    };
  };

  failNext(...errs: SlackApiError[]): void {
    this.failures.push(...errs);
  }

  private record(method: FakeCall["method"], args: Record<string, unknown>, ts?: string): void {
    this.attempts++;
    const err = this.failures.shift();
    if (err) throw err;
    this.calls.push({ method, args, at: this.clock(), ...(ts ? { ts } : {}) });
  }

  readonly api: SlackApi = {
    postMessage: async (a: PostArgs) => {
      const ts = `1765000000.${String(this.tsSeq++).padStart(6, "0")}`;
      this.record("chat.postMessage", { ...a }, ts);
      return { ts };
    },
    update: async (a: UpdateArgs) => {
      this.record("chat.update", { ...a });
    },
    openView: async (a: OpenViewArgs) => {
      this.record("views.open", { ...a });
    },
    viewsPublish: async (a: PublishViewArgs) => {
      this.record("views.publish", { ...a });
    },
    postEphemeral: async (a: EphemeralArgs) => {
      this.record("chat.postEphemeral", { ...a });
    },
    uploadFile: async (a) => {
      this.record("files.upload", { ...a });
    },
    permalink: async (a) => {
      this.record("chat.getPermalink", { ...a });
      return `https://example.slack.com/archives/${a.channel}/p${a.ts.replace(".", "")}`;
    },
  };

  /** Socket Mode로 슬래시 명령이 들어온 것처럼 부르고 ack 응답을 돌려준다. */
  slash(text: string, o: { user?: string; channel?: string; command?: string; trigger_id?: string; envelope_id?: string } = {}): Promise<AckResponse> {
    if (!this.handlers) throw new Error("연결 전");
    const body: SlashCommand = {
      command: o.command ?? "/evo",
      text,
      user_id: o.user ?? ALLOWED_USER,
      channel_id: o.channel ?? ALLOWED_CHANNEL,
      ...(o.trigger_id !== undefined ? { trigger_id: o.trigger_id } : {}),
      ...(o.envelope_id !== undefined ? { envelope_id: o.envelope_id } : {}),
    };
    return this.handlers.onSlashCommand(body);
  }

  /** Socket Mode로 block_actions가 들어온 것처럼 부른다. */
  async blockAction(
    actionId: string,
    o: {
      user?: string;
      channel?: string;
      value?: string;
      trigger_id?: string;
      message_ts?: string;
      container_type?: string;
      view_type?: string;
      envelope_id?: string;
    } = {},
  ): Promise<void> {
    if (!this.handlers?.onBlockActions) throw new Error("onBlockActions 미등록");
    const payload: BlockActionPayload = {
      user_id: o.user ?? ALLOWED_USER,
      channel_id: o.channel !== undefined ? o.channel : ALLOWED_CHANNEL,
      actions: [{ action_id: actionId, ...(o.value !== undefined ? { value: o.value } : {}) }],
      ...(o.trigger_id !== undefined ? { trigger_id: o.trigger_id } : { trigger_id: `trig_${Date.now()}` }),
      ...(o.message_ts !== undefined ? { message_ts: o.message_ts } : {}),
      ...(o.container_type !== undefined ? { container_type: o.container_type } : {}),
      ...(o.view_type !== undefined ? { view_type: o.view_type } : {}),
      ...(o.envelope_id !== undefined ? { envelope_id: o.envelope_id } : {}),
    };
    await this.handlers.onBlockActions(payload);
  }

  /** Socket Mode로 app_home_opened가 들어온 것처럼 부른다. */
  async appHomeOpened(user = ALLOWED_USER, o: { tab?: string; event_id?: string } = {}): Promise<void> {
    if (!this.handlers?.onAppHomeOpened) throw new Error("onAppHomeOpened 미등록");
    const payload: AppHomeOpenedPayload = {
      user,
      ...(o.tab !== undefined ? { tab: o.tab } : { tab: "home" }),
      ...(o.event_id !== undefined ? { event_id: o.event_id } : {}),
    };
    await this.handlers.onAppHomeOpened(payload);
  }

  /** Socket Mode로 view_submission이 들어온 것처럼 부른다. */
  async viewSubmission(
    callbackId: string,
    values: Record<string, Record<string, string | null | undefined>>,
    o: { user?: string; private_metadata?: string; envelope_id?: string } = {},
  ): Promise<void> {
    if (!this.handlers?.onViewSubmission) throw new Error("onViewSubmission 미등록");
    const payload: ViewSubmissionPayload = {
      user_id: o.user ?? ALLOWED_USER,
      callback_id: callbackId,
      ...(o.private_metadata !== undefined ? { private_metadata: o.private_metadata } : {}),
      values,
      ...(o.envelope_id !== undefined ? { envelope_id: o.envelope_id } : {}),
    };
    await this.handlers.onViewSubmission(payload);
  }

  drop(): void {
    this.connected = false;
    this.handlers?.onDisconnected(new Error("가짜 끊김"));
  }

  restore(): void {
    this.connected = true;
    const p = this.pendingStart;
    this.pendingStart = null;
    if (p) p();
    else this.handlers?.onConnected();
  }

  posts(): FakeCall[] {
    return this.calls.filter((c) => c.method === "chat.postMessage");
  }

  updates(): FakeCall[] {
    return this.calls.filter((c) => c.method === "chat.update");
  }

  views(): FakeCall[] {
    return this.calls.filter((c) => c.method === "views.open");
  }

  publishedViews(): FakeCall[] {
    return this.calls.filter((c) => c.method === "views.publish");
  }

  ephemerals(): FakeCall[] {
    return this.calls.filter((c) => c.method === "chat.postEphemeral");
  }
}

export const ALLOWED_USER = "U0ALLOWED1";
export const ALLOWED_CHANNEL = "C0ALLOWED1";
