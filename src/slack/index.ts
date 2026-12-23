import { keychainService } from "../config.js";
import type { DaemonAddon } from "../daemon/daemon.js";
import type { Runner } from "../runner/runner.js";
import { SlackBridge } from "./bridge.js";
import { makeMentionHandler } from "../orchestrator/handle.js";
import { makeRedactor } from "./redact.js";
import { readSlackTokens, type SlackTokens, type TokenResult } from "./tokens.js";
import { SdkSlackApi, SdkSocketTransport, type SlackApi, type SocketHandlers, type SocketTransport } from "./transport.js";
import { GroqWhisperAdapter } from "../ingress/stt.js";
import type { SttAdapter } from "../ingress/stt.js";

export interface SlackAddonOptions {
  /** 테스트용: 키체인 대신 */
  readTokens?: () => Promise<TokenResult>;
  /** 테스트용: 공식 SDK 대신(가짜 Slack) */
  transport?: (tokens: SlackTokens) => { socket: (h: SocketHandlers) => SocketTransport; api: SlackApi };
  /** 테스트용: SlackBridge 옵션 덮어쓰기 */
  bridge?: { updateIntervalMs?: number; sendGapMs?: number; tickMs?: number };
  /** Replaces Groq transcription without changing Slack or file handling. */
  stt?: SttAdapter;
}

/**
 * 데몬에 붙이는 Slack 연동. config의 slack.enabled가 켜져 있을 때만 cli.ts가 붙인다.
 * 시작할 때 키체인에서 토큰을 읽는다(읽지 못하면 이유를 로그에 남기고 Slack 없이 데몬은 계속 돈다).
 */
export function slackAddon(runner: Runner, log: (line: string) => void, o: SlackAddonOptions = {}): DaemonAddon {
  let bridge: SlackBridge | null = null;
  let stopped = false;
  return {
    name: "slack",
    async start({ port, wake }) {
      const cfg = runner.cfg.slack;
      if (!cfg?.enabled) return;
      const service = keychainService(runner.cfg, "slack");
      if (!cfg.allowedUsers.length || !cfg.allowedChannels.length) {
        log("slack: allowed_users·allowed_channels가 비어 있어 모든 명령에 '권한 없음'만 답합니다");
      }
      const t = await (o.readTokens ?? (() => readSlackTokens({ service })))();
      if (!t.ok) {
        log(`slack: 시작하지 않습니다. ${t.message}${t.code === "missing" || t.code === "empty" || t.code === "malformed" ? " (security add-generic-password -U -s ${service} -a <app-token|bot-token> -w 로 넣으세요)" : ""}`);
        return;
      }
      if (stopped) return;
      const { appToken, botToken } = t.tokens;
      const redact = makeRedactor([appToken, botToken]);
      const safeLog = (line: string) => log(redact(line).slice(0, 1_000));
      const tr = o.transport?.(t.tokens) ?? { api: new SdkSlackApi(botToken, safeLog), socket: (h: SocketHandlers) => new SdkSocketTransport(appToken, h, safeLog) };
      bridge = new SlackBridge({
        runner,
        cfg,
        ...tr,
        dashboard: () => `http://127.0.0.1:${port}`,
        wake,
        onMention: makeMentionHandler(runner, wake, undefined, { botToken,
          stt: o.stt ?? new GroqWhisperAdapter({ ...runner.cfg.ingress.stt, vaultService: keychainService(runner.cfg, "groq") }) }, safeLog),
        log: safeLog,
        redact,
        ...o.bridge,
      });
      bridge.start();
      log(`slack: Socket Mode 연결을 시작합니다(허용 사용자 ${cfg.allowedUsers.length}명, 채널 ${cfg.allowedChannels.length}개)`);
    },
    async stop() {
      stopped = true;
      await bridge?.stop();
      bridge = null;
    },
    notifyInteraction() {
      void bridge?.kick();
    },
  };
}
