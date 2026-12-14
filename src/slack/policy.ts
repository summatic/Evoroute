import type { SlackConfig } from "../config.js";

/**
 * Slack 허용 목록 정책 한 곳(리뷰 slack 1라운드 막음 2). 받는 쪽(슬래시 명령), 접수(submitMission: Slack·API 모두), 보내는 쪽
 * (보관함 전송·루트 갱신 직전)이 같은 규칙을 쓴다.
 *  - 사용자는 allowed_users, 채널은 allowed_channels에 있어야 한다. 둘 다 맞아야 한다.
 *  - 채널은 공개(C)·비공개(G) 채널만 받는다. DM(D)은 허용 목록에 적어도 받지 않는다.
 */

export const SLACK_USER_ID = /^[UW][A-Z0-9]{2,30}$/;
export const SLACK_CHANNEL_ID = /^[CG][A-Z0-9]{2,30}$/;
/** 메시지 ts 모양(초.마이크로초) */
export const SLACK_TS = /^\d{1,12}\.\d{1,9}$/;

export function isValidTs(ts: unknown): ts is string {
  return typeof ts === "string" && SLACK_TS.test(ts);
}

type Lists = Pick<SlackConfig, "allowedUsers" | "allowedChannels">;

export function userAllowed(cfg: Lists | undefined, user: string | null | undefined): boolean {
  return !!user && !!cfg?.allowedUsers.includes(user);
}

export function channelAllowed(cfg: Lists | undefined, channel: string | null | undefined): boolean {
  return !!channel && SLACK_CHANNEL_ID.test(channel) && !!cfg?.allowedChannels.includes(channel);
}

/** 이 사용자·채널로 오가는 것을 허용하는가(받기·보내기 공통) */
export function targetAllowed(cfg: Lists | undefined, t: { user?: string | null; channel?: string | null }): boolean {
  return userAllowed(cfg, t.user) && channelAllowed(cfg, t.channel);
}

/** block_actions·view_submission 상호작용도 슬래시 명령과 동일한 허용 사용자·허용 채널 정책으로 재검증한다(DM 거부). */
export function interactionAllowed(cfg: Lists | undefined, t: { user?: string | null; channel?: string | null }): boolean {
  return targetAllowed(cfg, t);
}

/** App Home(app_home_opened·홈 탭 버튼)은 채널이 없으므로 허용 사용자(allowed_users)로만 검증한다. */
export function homeAllowed(cfg: Lists | undefined, user: string | null | undefined): boolean {
  return !!user && SLACK_USER_ID.test(user) && userAllowed(cfg, user);
}

/** Mentions share the same allow lists and ignore bot echoes, including our own user id. */
export function mentionAllowed(cfg: Lists | undefined, t: { user?: string; channel?: string; bot_id?: string }, botUserId?: string | null): boolean {
  return !t.bot_id && t.user !== botUserId && targetAllowed(cfg, t);
}

/**
 * 접수 때 Slack 메타데이터 검사. 문제가 있으면 사유, 없으면 null.
 * Slack 메타데이터는 source=slack일 때만 받고, 그때는 허용 목록 안의 채널·사용자가 있어야 한다(로컬 API 접수도 같다).
 */
export function slackSubmitError(cfg: Lists | undefined, source: string, slack: { channel?: string; threadTs?: string; user?: string } | undefined): string | null {
  if (source !== "slack") return slack ? "slack: Slack 정보는 source가 slack일 때만 받습니다" : null;
  if (!slack?.channel || !slack.user) return "slack: source=slack 접수에는 slack.channel과 slack.user가 필요합니다";
  if (!targetAllowed(cfg, slack)) return "slack: 허용 목록(config.json slack.allowed_users·allowed_channels) 밖의 사용자 또는 채널입니다";
  if (slack.threadTs !== undefined && !SLACK_TS.test(slack.threadTs)) return "slack: thread_ts 모양이 아닙니다";
  return null;
}
