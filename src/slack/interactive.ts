import type { SlackConfig } from "../config.js";
import { rerunMission } from "../daemon/views.js";
import { appendEvent, tx } from "../db/db.js";
import { decideInteraction } from "../interactions/decide.js";
import { expireInteractions, getInteraction } from "../interactions/store.js";
import type { InteractionOption, InteractionView } from "../interactions/types.js";
import type { OpsNotice } from "../ops/alerts.js";
import { type BriefingActionSpec, formatOpenAlertsSummary, formatPendingSmsDraftsSummary } from "../ops/briefing.js";
import { combineOpsRedactor } from "../ops/redact.js";
import { cancelReminder, getReminder } from "../reminders/store.js";
import type { Runner } from "../runner/runner.js";
import { approvalOptions, buildApprovalPreview, isCapabilityApproval } from "./approval-preview.js";
import { DENIED } from "./commands.js";
import { clampMrkdwn, cut, esc, escCut, renderOpsNotice, slackTime } from "./format.js";
import { channelAllowed, homeAllowed, interactionAllowed, SLACK_USER_ID } from "./policy.js";
import { errorText, makeRedactor, type Redactor } from "./redact.js";
import type { BlockActionPayload, SlackApi, SlackBlock, SlackView, ViewSubmissionPayload } from "./transport.js";

export const ACTION_PREFIX = "evoroute_ix:";
export const MODAL_PREFIX = "evoroute_ix_modal:";
export const BRIEFING_ACTION_PREFIX = "evoroute_brief:";
export const HOME_REFRESH_ACTION_ID = "evoroute_home:refresh";
export const HOME_REMINDER_CANCEL_PREFIX = "evoroute_home:cancel_rem:";
export const MODAL_INPUT_BLOCK_ID = "ix_input_block";
export const MODAL_INPUT_ACTION_ID = "ix_input_value";
const BRIEFING_MISSION_ID = /^[\w.-]{1,80}$/;

export interface InteractiveContext {
  runner: Runner;
  cfg: SlackConfig;
  api: SlackApi;
  wake: () => void;
  /** 결정·만료 직후 outbox update 경로를 즉시 실행한다 */
  kick: () => void;
  /** App Home 버튼 처리 후 해당 사용자의 Home 뷰를 갱신한다 */
  refreshHome?: (userId: string) => Promise<void>;
  log: (line: string) => void;
  now?: () => number;
  redact?: Redactor;
}

export interface RenderedCard {
  text: string;
  blocks: SlackBlock[];
}

function formatDecidedBy(decidedBy: string | null, mask: (s: string) => string): string {
  if (!decidedBy) return "시스템";
  if (SLACK_USER_ID.test(decidedBy)) return `<@${decidedBy}>`;
  return esc(cut(mask(decidedBy), 60));
}

function optionLabel(interaction: InteractionView, action: string | undefined): string {
  if (!action) return "처리됨";
  const opt = interaction.payload.options.find((o) => o.id === action);
  return opt?.label ?? action;
}

function resolvedSummaryLine(interaction: InteractionView, now: number, mask: (s: string) => string): string {
  const at = interaction.decided_at ?? interaction.updated_at ?? now;
  if (interaction.status === "answered") {
    const label = esc(cut(mask(optionLabel(interaction, interaction.answer?.action)), 80));
    const note = interaction.answer?.note ? ` — ${esc(cut(mask(interaction.answer.note), 300))}` : "";
    const by = formatDecidedBy(interaction.decided_by, mask);
    return `✅ *처리 완료* · 선택: *${label}*${note} · ${by} · ${slackTime(at)}`;
  }
  if (interaction.status === "expired") {
    return `⌛ *만료됨* · 응답 기한이 지나 선택이 닫혔습니다 · ${slackTime(at)}`;
  }
  const note = interaction.answer?.note ? ` — ${esc(cut(mask(interaction.answer.note), 300))}` : "";
  return `🚫 *취소됨*${note} · ${slackTime(at)}`;
}

/** 도구 실행 승인 카드의 결정 뒤 한 줄: 승인됨/거절됨 + 누가·언제 */
function capabilityDecisionLine(interaction: InteractionView, now: number, mask: (s: string) => string): string {
  const at = interaction.decided_at ?? interaction.updated_at ?? now;
  if (interaction.status === "answered") {
    const by = formatDecidedBy(interaction.decided_by, mask);
    const action = interaction.answer?.action;
    const head = action === "approve" ? "✅ *승인됨*" : action === "deny" ? "🚫 *거절됨*" : `✅ *${esc(cut(mask(optionLabel(interaction, action)), 80))}*`;
    return `${head} · ${by} · ${slackTime(at)}`;
  }
  if (interaction.status === "expired") return `⌛ *만료됨* · 응답 시간이 지나 닫혔어요 · ${slackTime(at)}`;
  return `🚫 *취소됨* · ${slackTime(at)}`;
}

/**
 * interactions 행을 Slack Block Kit 카드(fallback text + blocks)로 그린다.
 *  - open: 본문 섹션 + 버튼 actions 블록
 *  - answered / expired / canceled: actions 블록을 완전히 제거하고 결과 컨텍스트로 고정한다.
 */
export function renderInteractionCard(
  interaction: InteractionView,
  now: number,
  redact?: Redactor,
  opts?: { fallbackText?: string },
): RenderedCard {
  const mask = combineOpsRedactor(redact ?? makeRedactor());
  // escCut으로 이스케이프 후 최종 길이를 상한 이내로 고정해 3,000자 초과·엔터티 중간 절단을 막는다.
  const safeTitle = escCut(mask(interaction.payload.title), 180);
  // 도구 실행 승인은 본문을 자르지 않고 실행 입력 전체를 코드 블록으로 보인다(approval-preview.ts).
  const preview = isCapabilityApproval(interaction) ? buildApprovalPreview(interaction, mask) : null;
  const safeBody = preview ? "" : escCut(mask(interaction.payload.text), 2_600);
  const sectionText = preview ? `*${esc(preview.heading)}*` : safeTitle && safeBody
    ? `*${safeTitle}*\n${safeBody}`
    : safeTitle
      ? `*${safeTitle}*`
      : safeBody || `상호작용 \`${esc(interaction.id)}\``;

  const blocks: SlackBlock[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: sectionText,
      },
    },
  ];
  // 열린 승인: 머리말 → 항목 → 정확한 실행 입력 → (불가 시) 안내 → 버튼. 결정 뒤: 머리말 → 결과 한 줄 → 정확한 실행 입력.
  if (preview && interaction.status === "open") blocks.push(...preview.fieldBlocks, ...preview.exactBlocks);

  if (interaction.status === "open") {
    if (preview?.notice) blocks.push(preview.notice);
    const options = approvalOptions(interaction.payload.options, preview);
    if (options.length > 0) {
      blocks.push({
        type: "actions",
        block_id: `evoroute_ix_${interaction.id}`,
        elements: options.slice(0, 25).map((opt) => ({
          type: "button",
          action_id: `${ACTION_PREFIX}${interaction.id}:${opt.id}`,
          text: { type: "plain_text", text: cut(opt.label, 75), emoji: true },
          value: JSON.stringify({ id: interaction.id, action: opt.id, gen: interaction.generation }),
          ...(opt.style ? { style: opt.style } : {}),
        })),
      });
    }
    const text = opts?.fallbackText ?? sectionText;
    return { text, blocks };
  }

  const summary = preview ? capabilityDecisionLine(interaction, now, mask) : resolvedSummaryLine(interaction, now, mask);
  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: summary,
      },
    ],
  });
  if (preview) blocks.push(...preview.exactBlocks);
  const baseText = opts?.fallbackText ?? sectionText;
  const text = `${baseText}\n${summary}`;
  return { text, blocks };
}

/** 브리핑 액션 목록을 Slack Block Kit 버튼 요소 배열로 변환한다. */
export function buildBriefingActionElements(
  actions: readonly BriefingActionSpec[],
  briefingRef: string,
): SlackBlock[] {
  const elements: SlackBlock[] = [];
  for (const a of actions) {
    if (a.kind === "rerun_failed" && a.missionId && BRIEFING_MISSION_ID.test(a.missionId)) {
      elements.push({
        type: "button",
        action_id: `${BRIEFING_ACTION_PREFIX}rerun_failed:${a.missionId}`,
        text: { type: "plain_text", text: cut(a.label, 75), emoji: true },
        style: "primary",
        value: JSON.stringify({ kind: "rerun_failed", missionId: a.missionId, ref: briefingRef }),
      });
    } else if (a.kind === "view_sms_drafts") {
      elements.push({
        type: "button",
        action_id: `${BRIEFING_ACTION_PREFIX}view_sms_drafts`,
        text: { type: "plain_text", text: cut(a.label, 75), emoji: true },
        value: JSON.stringify({ kind: "view_sms_drafts", ref: briefingRef }),
      });
    } else if (a.kind === "view_alerts") {
      elements.push({
        type: "button",
        action_id: `${BRIEFING_ACTION_PREFIX}view_alerts`,
        text: { type: "plain_text", text: cut(a.label, 75), emoji: true },
        value: JSON.stringify({ kind: "view_alerts", ref: briefingRef }),
      });
    }
  }
  return elements;
}

/**
 * ops.briefing 알림을 fallback text + (항목이 존재할 때) Block Kit 액션 버튼으로 그린다.
 * 비밀·토큰·URL은 esc() 전에 가리고 길이를 잘라 HTML 엔터티 절단을 막는다.
 */
export function renderBriefingNotice(
  notice: OpsNotice,
  at: number,
  redact?: Redactor,
  srcSeq?: number,
): { text: string; blocks?: SlackBlock[] } {
  const text = renderOpsNotice(notice, at, redact);
  if (!notice.briefingActions?.length) return { text };
  const briefingRef = srcSeq !== undefined ? `ops_${srcSeq}` : `brief_${at}`;
  const elements = buildBriefingActionElements(notice.briefingActions, briefingRef);
  if (!elements.length) return { text };

  const mask = combineOpsRedactor(redact);
  const safeTitle = escCut(mask(notice.title), 180);
  const safeBody = escCut(mask(notice.text), 2_600);
  const sectionText = clampMrkdwn(`📋 *[요약 브리핑] ${safeTitle}* · ${slackTime(at)}\n${safeBody}`, 3_000);
  const blocks: SlackBlock[] = [
    {
      type: "section",
      text: { type: "mrkdwn", text: sectionText },
    },
    {
      type: "actions",
      block_id: `evoroute_brief_${briefingRef}`,
      elements,
    },
  ];
  return { text, blocks };
}

/** 읽기 전용 안내 모달(App Home에서 미답장 초안·경보 확인·오류 안내 클릭 시 사용) */
function renderInfoModal(title: string, text: string): SlackView {
  return {
    type: "modal",
    title: { type: "plain_text", text: cut(title, 24), emoji: true },
    close: { type: "plain_text", text: "닫기", emoji: true },
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: clampMrkdwn(text, 2_900) },
      },
    ],
  };
}

/** 1-필드 입력/수정 모달(views.open용)을 만든다. */
export function renderInteractionModal(
  interaction: InteractionView,
  opt: InteractionOption,
  channel: string,
  fromHome = false,
): SlackView {
  const m = opt.modal!;
  const maxLength = m.maxLength ?? 1_000;
  return {
    type: "modal",
    callback_id: `${MODAL_PREFIX}${interaction.id}:${opt.id}`,
    private_metadata: JSON.stringify({
      id: interaction.id,
      action: opt.id,
      channel,
      gen: interaction.generation,
      ...(fromHome ? { fromHome: true } : {}),
    }),
    title: { type: "plain_text", text: cut(m.title, 24), emoji: true },
    submit: { type: "plain_text", text: cut(m.submitLabel ?? "제출", 24), emoji: true },
    close: { type: "plain_text", text: "취소", emoji: true },
    blocks: [
      {
        type: "input",
        block_id: MODAL_INPUT_BLOCK_ID,
        label: { type: "plain_text", text: cut(m.inputLabel, 2_000), emoji: true },
        element: {
          type: "plain_text_input",
          action_id: MODAL_INPUT_ACTION_ID,
          multiline: m.multiline === true,
          ...(m.initialValue ? { initial_value: cut(m.initialValue, maxLength) } : {}),
          ...(m.placeholder ? { placeholder: { type: "plain_text", text: cut(m.placeholder, 150) } } : {}),
          max_length: maxLength,
        },
      },
    ],
  };
}

function parseActionTarget(action: { action_id: string; value?: string }): { id: string; action: string; gen?: number } | null {
  // ACTION_PREFIX가 일치하는 버튼만 처리한다(다른 기능의 버튼 value JSON을 오인하지 않게 한다).
  if (!action.action_id.startsWith(ACTION_PREFIX)) return null;
  const rest = action.action_id.slice(ACTION_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return null;
  const id = rest.slice(0, sep);
  const act = rest.slice(sep + 1);
  let gen: number | undefined;
  if (action.value !== undefined) {
    try {
      const parsed = JSON.parse(action.value) as { id?: unknown; action?: unknown; gen?: unknown };
      if (parsed.id !== undefined && parsed.id !== id) return null;
      if (parsed.action !== undefined && parsed.action !== act) return null;
      if (typeof parsed.gen === "number" && Number.isInteger(parsed.gen) && parsed.gen >= 0) {
        gen = parsed.gen;
      }
    } catch {
      return null;
    }
  }
  return { id, action: act, ...(gen !== undefined ? { gen } : {}) };
}

function parseBriefingAction(
  action: { action_id: string; value?: string },
): { kind: "rerun_failed" | "view_sms_drafts" | "view_alerts"; missionId?: string; ref?: string } | null {
  if (!action.action_id.startsWith(BRIEFING_ACTION_PREFIX)) return null;
  const rest = action.action_id.slice(BRIEFING_ACTION_PREFIX.length);
  let ref: string | undefined;
  let valueMissionId: string | undefined;
  if (action.value !== undefined) {
    try {
      const parsed = JSON.parse(action.value) as { kind?: unknown; missionId?: unknown; ref?: unknown };
      if (typeof parsed.ref === "string" && parsed.ref.length <= 120) ref = parsed.ref;
      if (typeof parsed.missionId === "string") valueMissionId = parsed.missionId;
    } catch {
      return null;
    }
  }
  if (rest.startsWith("rerun_failed:")) {
    const missionId = rest.slice("rerun_failed:".length);
    if (!BRIEFING_MISSION_ID.test(missionId)) return null;
    if (valueMissionId !== undefined && valueMissionId !== missionId) return null;
    return { kind: "rerun_failed", missionId, ...(ref ? { ref } : {}) };
  }
  if (rest === "view_sms_drafts") return { kind: "view_sms_drafts", ...(ref ? { ref } : {}) };
  if (rest === "view_alerts") return { kind: "view_alerts", ...(ref ? { ref } : {}) };
  return null;
}

function parseModalTarget(payload: ViewSubmissionPayload): { id: string; action: string; channel?: string; gen?: number; fromHome?: boolean } | null {
  if (!payload.callback_id.startsWith(MODAL_PREFIX)) return null;
  const rest = payload.callback_id.slice(MODAL_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return null;
  const id = rest.slice(0, sep);
  const action = rest.slice(sep + 1);
  let channel: string | undefined;
  let gen: number | undefined;
  let fromHome = false;
  if (payload.private_metadata) {
    try {
      const p = JSON.parse(payload.private_metadata) as { id?: unknown; action?: unknown; channel?: unknown; gen?: unknown; fromHome?: unknown };
      if (!p || typeof p !== "object") return null;
      if (p.id !== undefined && p.id !== id) return null;
      if (p.action !== undefined && p.action !== action) return null;
      if (typeof p.channel === "string") channel = p.channel;
      if (typeof p.gen === "number" && Number.isInteger(p.gen) && p.gen >= 0) gen = p.gen;
      if (p.fromHome === true) fromHome = true;
    } catch {
      return null;
    }
  }
  return { id, action, ...(channel ? { channel } : {}), ...(gen !== undefined ? { gen } : {}), ...(fromHome ? { fromHome: true } : {}) };
}

function extractModalValue(values: ViewSubmissionPayload["values"]): string {
  const direct = values[MODAL_INPUT_BLOCK_ID]?.[MODAL_INPUT_ACTION_ID];
  if (typeof direct === "string") return direct;
  for (const fields of Object.values(values)) {
    for (const v of Object.values(fields)) {
      if (typeof v === "string") return v;
    }
  }
  return "";
}

async function notifyEphemeral(
  ctx: InteractiveContext,
  channel: string,
  user: string,
  text: string,
): Promise<void> {
  // 허용 채널 밖으로는 어떠한 응답 메시지도 보내지 않는다.
  if (!channelAllowed(ctx.cfg, channel) || !user || !ctx.api.postEphemeral) return;
  const redact = ctx.redact ?? makeRedactor();
  try {
    await ctx.api.postEphemeral({ channel, user, text: clampMrkdwn(redact(text), 2_900) });
  } catch (e) {
    ctx.log(`slack: ephemeral 응답 실패 ${errorText(e)}`);
  }
}

export interface InteractiveHandleOutcome {
  ok: boolean;
  denied?: boolean;
  openedModal?: boolean;
  code?: string;
}

async function handleBriefingButton(
  ctx: InteractiveContext,
  payload: BlockActionPayload,
  target: { kind: "rerun_failed" | "view_sms_drafts" | "view_alerts"; missionId?: string; ref?: string },
  isHome: boolean,
): Promise<InteractiveHandleOutcome> {
  const user = payload.user_id;
  const channel = payload.channel_id;
  const db = ctx.runner.db;
  const now = (ctx.now ?? Date.now)();
  const mask = combineOpsRedactor(ctx.redact ?? makeRedactor());

  if (target.kind === "rerun_failed" && target.missionId) {
    const missionId = target.missionId;
    const briefingRef = target.ref ?? payload.message_ts ?? (isHome ? "home" : channel);
    const alertCh = ctx.runner.cfg.ops?.alertChannel ?? null;
    const targetChannel = !isHome
      ? channel
      : (alertCh && channelAllowed(ctx.cfg, alertCh)
        ? alertCh
        : ctx.cfg.allowedChannels.find((c) => channelAllowed(ctx.cfg, c)) ?? null);
    if (!targetChannel) {
      return { ok: false, denied: true, code: "denied" };
    }

    const outcome = tx(db, () => {
      const srcMission = db
        .prepare("SELECT status FROM missions WHERE id=?")
        .get(missionId) as { status: string } | undefined;
      if (!srcMission) {
        return { kind: "error" as const, code: "not_found", message: `미션 없음: ${missionId}` };
      }
      if (srcMission.status !== "failed" && srcMission.status !== "aborted_limit") {
        return { kind: "error" as const, code: "not_failed", message: `실패 상태 미션만 재실행할 수 있습니다 (${srcMission.status})` };
      }
      // 채널 브리핑은 게시물 단위(ops_<seq>)로 1회 고정하고, App Home은 진행 중인 재실행이 없을 때 다시 실행할 수 있게 한다.
      if (!isHome && briefingRef !== "home") {
        const byRef = db
          .prepare(`
            SELECT json_extract(data_json,'$.rerunMissionId') AS id
            FROM events
            WHERE type='briefing.rerun'
              AND json_extract(data_json,'$.briefingRef')=?
              AND json_extract(data_json,'$.sourceMissionId')=?
            ORDER BY seq DESC LIMIT 1
          `)
          .get(briefingRef, missionId) as { id: string | null } | undefined;
        if (byRef?.id) {
          return { kind: "idempotent" as const, existingId: byRef.id };
        }
      }
      const activeRerun = db
        .prepare(`
          SELECT m.id FROM events e
          JOIN missions m ON m.id = e.mission_id
          WHERE e.type='mission.rerun'
            AND json_extract(e.data_json,'$.from')=?
            AND m.status IN ('queued','running','waiting_quota','waiting_input')
          ORDER BY e.seq DESC LIMIT 1
        `)
        .get(missionId) as { id: string } | undefined;
      if (activeRerun) {
        return { kind: "idempotent" as const, existingId: activeRerun.id };
      }

      const r = rerunMission(ctx.runner, missionId, "slack", { channel: targetChannel, user });
      if (!r.ok) {
        return { kind: "error" as const, code: r.kind, message: r.errors.join("; ") };
      }
      appendEvent(db, {
        missionId: r.missionId,
        type: "briefing.rerun",
        source: "slack",
        data: {
          briefingRef,
          sourceMissionId: missionId,
          rerunMissionId: r.missionId,
          user,
          channel: targetChannel,
        },
        at: now,
      });
      return { kind: "created" as const, missionId: r.missionId };
    });

    if (outcome.kind === "created") {
      ctx.wake();
      ctx.kick();
      const msg = `🔁 실패 미션 \`${esc(missionId)}\`을(를) 재실행 접수했습니다 → \`${esc(outcome.missionId)}\``;
      if (!isHome) await notifyEphemeral(ctx, channel, user, msg);
      if (isHome) await ctx.refreshHome?.(user);
      return { ok: true };
    }
    if (outcome.kind === "idempotent") {
      const msg = `🔁 이미 재실행 접수된 미션입니다 (\`${esc(missionId)}\` → \`${esc(outcome.existingId)}\`)`;
      if (!isHome) await notifyEphemeral(ctx, channel, user, msg);
      if (isHome) await ctx.refreshHome?.(user);
      return { ok: true, code: "already_rerun" };
    }
    const errMsg = `재실행하지 못했습니다: ${escCut(mask(outcome.message), 300)}`;
    if (!isHome) {
      await notifyEphemeral(ctx, channel, user, errMsg);
    } else {
      if (payload.trigger_id) {
        try {
          await ctx.api.openView({ trigger_id: payload.trigger_id, view: renderInfoModal("재실행 불가", errMsg) });
        } catch (e) {
          ctx.log(`slack: 브리핑 재실행 오류 모달 열기 실패: ${errorText(e)}`);
        }
      }
      await ctx.refreshHome?.(user);
    }
    return { ok: false, code: outcome.code };
  }

  if (target.kind === "view_sms_drafts") {
    const raw = formatPendingSmsDraftsSummary(db, 5);
    const safe = escCut(mask(raw), 2_800);
    if (!isHome) {
      await notifyEphemeral(ctx, channel, user, safe);
    } else {
      if (payload.trigger_id) {
        try {
          await ctx.api.openView({ trigger_id: payload.trigger_id, view: renderInfoModal("미답장 문자 초안", safe) });
        } catch (e) {
          ctx.log(`slack: 브리핑 초안 모달 열기 실패: ${errorText(e)}`);
        }
      }
      await ctx.refreshHome?.(user);
    }
    return { ok: true };
  }

  const raw = formatOpenAlertsSummary(db, 10);
  const safe = escCut(mask(raw), 2_800);
  if (!isHome) {
    await notifyEphemeral(ctx, channel, user, safe);
  } else {
    if (payload.trigger_id) {
      try {
        await ctx.api.openView({ trigger_id: payload.trigger_id, view: renderInfoModal("미해결 운영 경보", safe) });
      } catch (e) {
        ctx.log(`slack: 브리핑 경보 모달 열기 실패: ${errorText(e)}`);
      }
    }
    await ctx.refreshHome?.(user);
  }
  return { ok: true };
}

export async function handleBlockActions(
  ctx: InteractiveContext,
  payload: BlockActionPayload,
): Promise<InteractiveHandleOutcome> {
  const user = payload.user_id;
  const channel = payload.channel_id;
  const isHome = payload.view_type === "home" || (payload.container_type === "view" && !payload.view_type && !channel);

  if (isHome) {
    if (!homeAllowed(ctx.cfg, user)) {
      ctx.log(`slack: 허용 목록 밖의 App Home block_actions 거부 (사용자 ${user || "?"})`);
      return { ok: false, denied: true, code: "denied" };
    }
  } else if (!interactionAllowed(ctx.cfg, { user, channel })) {
    ctx.log(`slack: 허용 목록 밖의 block_actions 거부 (사용자 ${user || "?"}, 채널 ${channel || "?"})`);
    await notifyEphemeral(ctx, channel, user, DENIED);
    return { ok: false, denied: true, code: "denied" };
  }

  const first = payload.actions[0];
  if (!first) return { ok: false, code: "no_action" };

  if (first.action_id === HOME_REFRESH_ACTION_ID) {
    await ctx.refreshHome?.(user);
    return { ok: true };
  }

  if (first.action_id.startsWith(HOME_REMINDER_CANCEL_PREFIX)) {
    const remId = first.action_id.slice(HOME_REMINDER_CANCEL_PREFIX.length);
    if (!remId || (first.value !== undefined && first.value !== remId)) {
      return { ok: false, code: "invalid_action" };
    }
    const existingRem = getReminder(ctx.runner.db, remId);
    if (existingRem && !channelAllowed(ctx.cfg, existingRem.channel)) {
      ctx.log(`slack: 비허용 채널·로컬 리마인더 취소 거부 (${remId})`);
      return { ok: false, denied: true, code: "denied" };
    }
    const now = (ctx.now ?? Date.now)();
    const r = cancelReminder(ctx.runner.db, remId, { by: user, source: "slack", now });
    ctx.kick();
    if (isHome) await ctx.refreshHome?.(user);
    else if (!r.ok) await notifyEphemeral(ctx, channel, user, esc(r.message));
    return r.ok ? { ok: true } : { ok: false, code: r.code };
  }

  const briefingTarget = parseBriefingAction(first);
  if (briefingTarget) {
    return handleBriefingButton(ctx, payload, briefingTarget, isHome);
  }

  const target = parseActionTarget(first);
  if (!target) {
    ctx.log(`slack: 알 수 없는 block_actions action_id 무시 (${first.action_id.slice(0, 60)})`);
    return { ok: false, code: "unknown_action" };
  }
  const db = ctx.runner.db;
  const now = (ctx.now ?? Date.now)();
  const ix = getInteraction(db, target.id);
  if (!ix) {
    if (!isHome) await notifyEphemeral(ctx, channel, user, `상호작용을 찾지 못했습니다: ${esc(target.id)}`);
    if (isHome) await ctx.refreshHome?.(user);
    return { ok: false, code: "not_found" };
  }

  let effectiveChannel = channel;
  if (isHome) {
    // App Home에서도 Slack 허용 채널에 귀속된 카드만 결정할 수 있다(로컬/웹 전용 slack_channel=null 카드는 차단).
    if (!ix.slack_channel || !channelAllowed(ctx.cfg, ix.slack_channel)) {
      ctx.log(`slack: App Home에서 비허용 채널·미게시 카드 결정 거부 (${ix.id})`);
      return { ok: false, denied: true, code: "denied" };
    }
    effectiveChannel = ix.slack_channel;
  } else {
    if (!ix.slack_channel || ix.slack_channel !== channel) {
      ctx.log(`slack: 카드 채널 불일치 또는 미게시 카드 block_actions 거부 (${ix.id})`);
      await notifyEphemeral(ctx, channel, user, DENIED);
      return { ok: false, denied: true, code: "denied" };
    }
    if (ix.slack_ts && payload.message_ts && ix.slack_ts !== payload.message_ts) {
      ctx.log(`slack: 카드 메시지 ts 불일치로 block_actions 거부 (${ix.id})`);
      await notifyEphemeral(ctx, channel, user, "이 메시지의 버튼은 더 이상 유효하지 않습니다");
      return { ok: false, code: "stale_message" };
    }
  }
  if (target.gen !== undefined && target.gen !== ix.generation) {
    ctx.kick();
    if (!isHome) await notifyEphemeral(ctx, channel, user, "이미 처리되었거나 갱신된 카드입니다");
    if (isHome) await ctx.refreshHome?.(user);
    return { ok: false, code: "already_closed" };
  }
  const opt = ix.payload.options.find((o) => o.id === target.action);
  if (opt?.modal) {
    if (ix.status !== "open" || (ix.expires_at !== null && ix.expires_at <= now)) {
      if (ix.status === "open" && ix.expires_at !== null && ix.expires_at <= now) {
        expireInteractions(db, now);
      }
      ctx.kick();
      if (!isHome) await notifyEphemeral(ctx, channel, user, "이미 처리되었거나 만료된 카드입니다");
      if (isHome) await ctx.refreshHome?.(user);
      return { ok: false, code: ix.status === "open" ? "expired" : "already_closed" };
    }
    if (!payload.trigger_id) {
      if (!isHome) await notifyEphemeral(ctx, channel, user, "모달을 열기 위한 trigger_id가 없습니다");
      return { ok: false, code: "missing_trigger" };
    }
    try {
      await ctx.api.openView({
        trigger_id: payload.trigger_id,
        view: renderInteractionModal(ix, opt, effectiveChannel, isHome),
      });
      return { ok: true, openedModal: true };
    } catch (e) {
      ctx.log(`slack: views.open 실패 (${ix.id}): ${errorText(e)}`);
      if (!isHome) await notifyEphemeral(ctx, channel, user, "입력 모달을 열지 못했습니다. 다시 시도해 주세요");
      return { ok: false, code: "open_view_failed" };
    }
  }

  // 승인 입력 전체를 보일 수 없는 도구 승인은 버튼을 내렸다. 예전 메시지·Home에 남은 승인 버튼도 같은 판정으로 막는다.
  if (target.action === "approve" && ix.status === "open" && isCapabilityApproval(ix)) {
    const preview = buildApprovalPreview(ix, combineOpsRedactor(ctx.redact ?? makeRedactor()));
    if (!preview.approvable) {
      ctx.log(`slack: 승인 입력을 전체 표시할 수 없어 승인 거부 (${ix.id})`);
      ctx.kick();
      if (!isHome) await notifyEphemeral(ctx, channel, user, esc(preview.reason ?? "승인할 수 없어요. 거절해 주세요."));
      if (isHome) await ctx.refreshHome?.(user);
      return { ok: false, code: "preview_unavailable" };
    }
  }

  let r;
  try {
    r = decideInteraction(ctx.runner, {
      id: target.id,
      action: target.action,
      decidedBy: user,
      source: "slack",
      ...(effectiveChannel ? { channel: effectiveChannel } : {}),
      now,
      wake: ctx.wake,
    });
  } catch (e) {
    ctx.log(`slack: block_actions 결정 예외 (${ix.id}): ${errorText(e)}`);
    if (!isHome) await notifyEphemeral(ctx, channel, user, "처리 중 내부 오류가 발생했습니다(데몬 로그를 보세요)");
    if (isHome) await ctx.refreshHome?.(user);
    return { ok: false, code: "internal_error" };
  }
  ctx.kick();
  if (isHome) await ctx.refreshHome?.(user);
  if (!r.ok) {
    const msg = r.code === "denied"
      ? DENIED
      : r.code === "already_closed"
        ? "이미 처리된 카드입니다"
        : `처리하지 못했습니다: ${esc(r.message)}`;
    if (!isHome) await notifyEphemeral(ctx, channel, user, msg);
    return { ok: false, code: r.code, ...(r.code === "denied" ? { denied: true } : {}) };
  }
  return { ok: true };
}

export async function handleViewSubmission(
  ctx: InteractiveContext,
  payload: ViewSubmissionPayload,
): Promise<InteractiveHandleOutcome> {
  const user = payload.user_id;
  const target = parseModalTarget(payload);
  if (!target) {
    ctx.log(`slack: 알 수 없는 view_submission 무시 (${payload.callback_id.slice(0, 60)})`);
    return { ok: false, code: "unknown_modal" };
  }
  const db = ctx.runner.db;
  const ix = getInteraction(db, target.id);
  const fromHome = target.fromHome === true;
  // 카드에 기록된 원래 채널을 권위 있는 채널로 본다(private_metadata 위변조·미게시 카드 제출 방지).
  const channel = ix?.slack_channel ?? target.channel ?? "";
  if (fromHome) {
    if (!homeAllowed(ctx.cfg, user)) {
      ctx.log(`slack: 허용 목록 밖의 App Home view_submission 거부 (사용자 ${user || "?"})`);
      return { ok: false, denied: true, code: "denied" };
    }
    if (!ix?.slack_channel || !channelAllowed(ctx.cfg, ix.slack_channel)) {
      ctx.log(`slack: App Home 모달 비허용 채널·미게시 카드 제출 거부 (${ix?.id ?? target.id})`);
      return { ok: false, denied: true, code: "denied" };
    }
  } else {
    if (ix && (!ix.slack_channel || (target.channel && ix.slack_channel !== target.channel))) {
      ctx.log(`slack: 모달 채널 불일치 또는 미게시 카드 view_submission 거부 (${ix.id})`);
      return { ok: false, denied: true, code: "denied" };
    }
    if (!interactionAllowed(ctx.cfg, { user, channel })) {
      ctx.log(`slack: 허용 목록 밖의 view_submission 거부 (사용자 ${user || "?"}, 채널 ${channel || "?"})`);
      await notifyEphemeral(ctx, channel, user, DENIED);
      return { ok: false, denied: true, code: "denied" };
    }
  }
  if (!ix) {
    if (!fromHome) await notifyEphemeral(ctx, channel, user, `상호작용을 찾지 못했습니다: ${esc(target.id)}`);
    if (fromHome) await ctx.refreshHome?.(user);
    return { ok: false, code: "not_found" };
  }
  if (target.gen !== undefined && target.gen !== ix.generation) {
    ctx.kick();
    if (!fromHome) await notifyEphemeral(ctx, channel, user, "이미 처리되었거나 만료된 카드입니다");
    if (fromHome) await ctx.refreshHome?.(user);
    return { ok: false, code: "already_closed" };
  }
  const now = (ctx.now ?? Date.now)();
  const value = extractModalValue(payload.values);
  let r;
  try {
    r = decideInteraction(ctx.runner, {
      id: target.id,
      action: target.action,
      value,
      decidedBy: user,
      source: "slack",
      ...(channel ? { channel } : {}),
      now,
      wake: ctx.wake,
    });
  } catch (e) {
    ctx.log(`slack: view_submission 결정 예외 (${ix.id}): ${errorText(e)}`);
    if (!fromHome) await notifyEphemeral(ctx, channel, user, "처리 중 내부 오류가 발생했습니다(데몬 로그를 보세요)");
    if (fromHome) await ctx.refreshHome?.(user);
    return { ok: false, code: "internal_error" };
  }
  ctx.kick();
  if (fromHome) await ctx.refreshHome?.(user);
  if (!r.ok) {
    const msg = r.code === "denied"
      ? DENIED
      : r.code === "already_closed"
        ? "이미 처리된 카드입니다"
        : `처리하지 못했습니다: ${esc(r.message)}`;
    if (!fromHome) await notifyEphemeral(ctx, channel, user, msg);
    return { ok: false, code: r.code, ...(r.code === "denied" ? { denied: true } : {}) };
  }
  return { ok: true };
}
