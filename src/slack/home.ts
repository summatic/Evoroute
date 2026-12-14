import type { SlackConfig } from "../config.js";
import { listMissions } from "../daemon/service.js";
import type { Db } from "../db/db.js";
import { expireInteractions, listInteractions } from "../interactions/store.js";
import { buildBriefing } from "../ops/briefing.js";
import { combineOpsRedactor } from "../ops/redact.js";
import { listReminders, MAX_SNOOZE_COUNT } from "../reminders/store.js";
import { redactIngress } from "../security/redact-ingress.js";
import { approvalOptions, buildApprovalPreview, isCapabilityApproval } from "./approval-preview.js";
import { clampMrkdwn, cut, esc, escCut, missionLabel, slackTime } from "./format.js";
import {
  ACTION_PREFIX,
  buildBriefingActionElements,
  HOME_REFRESH_ACTION_ID,
  HOME_REMINDER_CANCEL_PREFIX,
} from "./interactive.js";
import { channelAllowed, homeAllowed } from "./policy.js";
import { errorText, makeRedactor, type Redactor } from "./redact.js";
import type { AppHomeOpenedPayload, SlackApi, SlackBlock, SlackView } from "./transport.js";

/**
 * Slack App Home 모바일 미니 대시보드 (mission-10 Stage 3-A).
 *
 * 보안 불변식:
 *  - allowed_users(homeAllowed)에 포함된 사용자에게만 브리핑·대기 카드·예정 리마인더·진행 미션을 렌더링한다.
 *  - 비허용 사용자에게는 민감 데이터가 전혀 없는 권한 없음 안내 뷰만 반환한다.
 *  - 모든 동적 텍스트는 redactIngress + combineOpsRedactor + esc를 거쳐 마스킹·이스케이프한다.
 *    예외: 도구 실행 승인 입력은 채널 카드와 같게 combineOpsRedactor + esc만 거쳐 전체를 보인다(approval-preview.ts).
 *    마스킹이 입력을 바꾸면 승인 버튼을 내린다.
 */

export interface HomeContext {
  db: Db;
  cfg: SlackConfig;
  api: SlackApi;
  log: (line: string) => void;
  now?: () => number;
  redact?: Redactor;
}

function safeText(raw: string, max: number, mask: (s: string) => string): string {
  const redacted = redactIngress(mask(raw), { max: Math.max(max * 2, 200) }).text;
  return escCut(redacted, max);
}

/** 비허용 사용자용 권한 없음 안내 뷰 (민감 데이터 노출 금지) */
export function renderUnauthorizedHomeView(): SlackView {
  return {
    type: "home",
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: "evoroute", emoji: true },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: "🔒 *권한 없음*\n허용된 사용자(`slack.allowed_users`)에게만 대시보드가 표시됩니다.",
        },
      },
    ],
  };
}

/** 허용 사용자용 모바일 미니 대시보드 Block Kit Home View */
export function renderAuthorizedHomeView(
  db: Db,
  cfg: SlackConfig,
  now = Date.now(),
  redact?: Redactor,
): SlackView {
  const mask = combineOpsRedactor(redact ?? makeRedactor());
  const blocks: SlackBlock[] = [
    {
      type: "header",
      text: { type: "plain_text", text: "evoroute 대시보드", emoji: true },
    },
    {
      type: "section",
      text: { type: "mrkdwn", text: `모바일 미니 대시보드 · 갱신 ${slackTime(now)}` },
      accessory: {
        type: "button",
        action_id: HOME_REFRESH_ACTION_ID,
        text: { type: "plain_text", text: "새로고침", emoji: true },
        value: "refresh",
      },
    },
    { type: "divider" },
  ];

  // 1. 오늘 브리핑 요약
  const briefing = buildBriefing(db, now, 24);
  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: `📋 *오늘 브리핑 요약*\n${safeText(briefing.text, 1_500, mask)}`,
    },
  });
  if (briefing.actions.length > 0) {
    const briefElements = buildBriefingActionElements(briefing.actions, "home");
    if (briefElements.length > 0) {
      blocks.push({
        type: "actions",
        block_id: "evoroute_home_briefing_actions",
        elements: briefElements,
      });
    }
  }
  blocks.push({ type: "divider" });

  // 2. 대기 중인 interactions 목록(버튼): Slack 허용 채널에 귀속된 카드만 노출한다(로컬/웹 전용 카드 격리).
  const openInteractions = listInteractions(db, { status: ["open"], limit: 15 }).interactions
    .filter((ix) => !!ix.slack_channel && channelAllowed(cfg, ix.slack_channel))
    .slice(0, 5);
  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: `🃏 *대기 중인 카드* (${openInteractions.length}건)`,
    },
  });
  if (openInteractions.length === 0) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: "_대기 중인 승인·선택 카드가 없습니다._" }],
    });
  } else {
    for (const ix of openInteractions) {
      // 도구 실행 승인은 채널 카드와 같은 모양(머리말·항목·정확한 실행 입력)을 쓰고, 표시할 수 없으면 승인 버튼을 내린다.
      const preview = isCapabilityApproval(ix) ? buildApprovalPreview(ix, mask) : null;
      const title = preview ? esc(preview.heading) : safeText(ix.payload.title || ix.id, 120, mask);
      const body = preview ? "" : safeText(ix.payload.text || "", 300, mask);
      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: body ? `*${title}*\n${body}` : `*${title}*` },
      });
      if (preview) blocks.push(...preview.fieldBlocks, ...preview.exactBlocks, ...(preview.notice ? [preview.notice] : []));
      const options = approvalOptions(ix.payload.options, preview);
      if (options.length > 0) {
        blocks.push({
          type: "actions",
          block_id: `evoroute_home_ix_${ix.id}`,
          elements: options.slice(0, 5).map((opt) => ({
            type: "button",
            action_id: `${ACTION_PREFIX}${ix.id}:${opt.id}`,
            text: { type: "plain_text", text: cut(opt.label, 75), emoji: true },
            value: JSON.stringify({ id: ix.id, action: opt.id, gen: ix.generation }),
            ...(opt.style ? { style: opt.style } : {}),
          })),
        });
      }
    }
  }
  blocks.push({ type: "divider" });

  // 3. 예정된 리마인더(Slack 허용 채널에 귀속된 리마인더만 표시)
  const reminders = listReminders(db, { status: ["scheduled"], limit: 15 }).reminders
    .filter((r) => channelAllowed(cfg, r.channel))
    .slice(0, 5);
  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: `⏰ *예정된 리마인더* (${reminders.length}건)`,
    },
  });
  if (reminders.length === 0) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: "_예정된 리마인더가 없습니다._" }],
    });
  } else {
    for (const r of reminders) {
      const msg = safeText(r.message.replace(/`/g, "'"), 160, mask);
      const snooze = r.snooze_count > 0 ? ` · 스누즈 ${r.snooze_count}/${MAX_SNOOZE_COUNT}` : "";
      blocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: clampMrkdwn(`• ${slackTime(r.fire_at)} — ${msg}${snooze} (\`${esc(r.id)}\`)`, 3_000),
        },
        accessory: {
          type: "button",
          action_id: `${HOME_REMINDER_CANCEL_PREFIX}${r.id}`,
          text: { type: "plain_text", text: "취소", emoji: true },
          style: "danger",
          value: r.id,
        },
      });
    }
  }
  blocks.push({ type: "divider" });

  // 4. 진행/대기 중 미션 요약
  const activeMissions = listMissions(db, {
    status: ["running", "waiting_quota", "waiting_input", "queued"],
    limit: 5,
  }).missions;
  if (activeMissions.length === 0) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "🚀 *진행/대기 중 미션* (0건)\n_현재 진행 중이거나 대기 중인 미션이 없습니다._",
      },
    });
  } else {
    const lines = activeMissions.map(
      (m) =>
        `• ${missionLabel(m.status)} \`${esc(m.id)}\` ${safeText(m.workflow_id, 60, mask)} · ${m.steps_done}/${m.steps_total} 단계`,
    );
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `🚀 *진행/대기 중 미션* (${activeMissions.length}건)\n${lines.join("\n")}`,
      },
    });
  }

  return {
    type: "home",
    blocks: blocks.slice(0, 100),
  };
}

/** 사용자 권한을 검사해 허용 사용자에게는 미니 대시보드를, 비허용 사용자에게는 권한 없음 뷰를 반환한다. */
export function buildHomeView(
  db: Db,
  cfg: SlackConfig,
  userId: string,
  now = Date.now(),
  redact?: Redactor,
): SlackView {
  if (!homeAllowed(cfg, userId)) {
    return renderUnauthorizedHomeView();
  }
  return renderAuthorizedHomeView(db, cfg, now, redact);
}

/** views.publish로 App Home 뷰를 게시한다. */
export async function publishHomeView(ctx: HomeContext, userId: string): Promise<boolean> {
  if (!userId) return false;
  const now = (ctx.now ?? Date.now)();
  if (homeAllowed(ctx.cfg, userId)) {
    try {
      expireInteractions(ctx.db, now);
    } catch {
      // 만료 정리 실패가 홈 렌더링을 막지 않게 한다
    }
  }
  const view = buildHomeView(ctx.db, ctx.cfg, userId, now, ctx.redact);
  try {
    await ctx.api.viewsPublish({ user_id: userId, view });
    return true;
  } catch (e) {
    ctx.log(`slack: views.publish 실패 (${userId}): ${errorText(e)}`);
    return false;
  }
}

/** Socket Mode app_home_opened 이벤트 처리기 (전송 계층이 즉시 ack한 뒤 비동기 실행된다). */
export async function handleAppHomeOpened(ctx: HomeContext, payload: AppHomeOpenedPayload): Promise<boolean> {
  if (payload.tab && payload.tab !== "home") return false;
  return publishHomeView(ctx, payload.user);
}
