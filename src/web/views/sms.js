// 문자 수신함(/sms): 읽기 전용 수신 문자·트리아지 요약·AI 답장 초안·발송 상태.
// 보안 불변식: 대시보드에서 문자를 발송하지 않으며, 발송은 Slack 허용 운영자의 `/evo sms reply` 명령으로만 수행한다.

import { add, clear, empty, fmtAgo, fmtFull, fmtTime, h } from "../dom.js";
import { debounce } from "../live.js";

const TABS = [
  ["need_reply", "답장 대기", (c) => c.need_reply],
  ["all", "전체", (c) => c.total],
  ["replied", "답장 완료", (c) => c.replied],
  ["suppressed", "접힘/차단", (c) => c.suppressed],
  ["dismissed", "무시", (c) => c.dismissed],
];

const CATEGORY_LABEL = {
  personal: ["개인", "t-run"],
  work: ["업무", "t-wait"],
  ad: ["광고", "t-skip"],
  notice: ["통지", "t-idle"],
  otp: ["OTP", "t-stop"],
  other: ["기타", "t-idle"],
};

const URGENCY_LABEL = {
  high: ["긴급", "t-bad"],
  normal: ["보통", "t-idle"],
  low: ["낮음", "t-skip"],
};

const REPLY_STATUS_LABEL = {
  queued: ["발송 대기", "t-wait"],
  sending: ["발송 중", "t-run"],
  sent: ["발송 완료", "t-ok"],
  failed: ["발송 실패", "t-bad"],
};

function messageStateBadge(m) {
  if (m.otp_blocked) return ["OTP 차단", "t-stop", "otp_blocked"];
  if (m.triage_status === "replied") return ["답장 완료", "t-ok", "replied"];
  if (m.triage_status === "dismissed") return ["무시", "t-skip", "dismissed"];
  if (m.triage_status === "suppressed") return ["접힘", "t-skip", "suppressed"];
  if (m.need_reply) return ["답장 필요", "t-wait", "need_reply"];
  if (m.triage_status === "pending") return ["분류 중", "t-run", "pending"];
  return ["확인됨", "t-idle", m.triage_status];
}

function pill(text, toneClass, title) {
  return h("span", { class: ["badge", toneClass], ...(title ? { title } : {}) }, text);
}

export async function render(root, ctx) {
  const initialStatus = ctx.query.get("status");
  let status = TABS.some(([k]) => k === initialStatus) ? initialStatus : "all";
  let disposed = false;

  const tabsEl = h("div", { class: "tabs", role: "tablist", "aria-label": "문자 상태 필터" });
  const content = h("div", { class: "sms-view" });

  add(
    root,
    h(
      "section",
      { class: "page" },
      h(
        "div",
        { class: "page-head" },
        h("h1", null, "문자 수신함"),
        h("p", { class: "sub" }, "읽기 전용 조회 화면입니다. 실제 문자 발송은 Slack 허용 운영자의 ", h("code", null, "/evo sms reply <id>"), " 명령으로만 실행됩니다."),
      ),
      tabsEl,
      content,
    ),
  );

  function drawTabs(counts) {
    clear(tabsEl);
    for (const [key, label, countOf] of TABS) {
      const n = countOf(counts);
      const active = key === status;
      add(
        tabsEl,
        h(
          "button",
          {
            type: "button",
            role: "tab",
            class: ["tab-btn", active ? "active" : ""],
            "aria-selected": active ? "true" : "false",
            on: {
              click: () => {
                if (status === key) return;
                status = key;
                history.replaceState(null, "", `/sms${status === "all" ? "" : `?status=${status}`}`);
                void load().catch((e) => {
                  if (!disposed && e?.status !== 401) ctx.toast?.(String(e?.message ?? e), "error");
                });
              },
            },
          },
          label,
          h("span", { class: "tab-count" }, String(n ?? 0)),
        ),
      );
    }
  }

  function renderReplyStatus(reply) {
    if (!reply) return null;
    const [label, toneClass] = REPLY_STATUS_LABEL[reply.status] ?? [reply.status, "t-idle"];
    return h(
      "div",
      { class: "sms-reply-status" },
      h("span", { class: "sms-label" }, "발송 상태"),
      pill(label, toneClass, reply.status),
      h("span", { class: "muted" }, `승인: ${reply.approved_by}`),
      reply.sent_at ? h("span", { class: "muted", title: fmtFull(reply.sent_at) }, `전송 ${fmtTime(reply.sent_at)}`) : null,
      h("code", { class: "id muted" }, reply.id),
      reply.error ? h("span", { class: "error" }, `오류: ${reply.error}`) : null,
    );
  }

  function renderCard(m) {
    const [catLabel, catTone] = CATEGORY_LABEL[m.category] ?? [m.category, "t-idle"];
    const [urgLabel, urgTone] = URGENCY_LABEL[m.urgency ?? "normal"] ?? [m.urgency ?? "보통", "t-idle"];
    const [stLabel, stTone, stTitle] = messageStateBadge(m);
    const displaySender = m.sender_label || m.sender;
    const showSlackHint = !m.otp_blocked && (m.need_reply || m.triage_status === "pending" || m.triage_status === "triaged");

    return h(
      "article",
      { class: ["sms-card", m.otp_blocked ? "sms-card-otp" : "", m.need_reply ? "sms-card-action" : ""] },
      h(
        "header",
        { class: "sms-card-head" },
        h(
          "div",
          { class: "sms-sender" },
          h("strong", null, displaySender),
          m.sender_label ? h("span", { class: "muted" }, m.sender) : null,
          h("code", { class: "id muted" }, m.id),
        ),
        h(
          "div",
          { class: "sms-badges" },
          pill(stLabel, stTone, stTitle),
          pill(catLabel, catTone, m.category),
          !m.otp_blocked ? pill(urgLabel, urgTone, m.urgency ?? "normal") : null,
        ),
        h("time", { class: "sms-time muted", title: fmtFull(m.received_at) }, `${fmtTime(m.received_at)} (${fmtAgo(m.received_at)})`),
      ),
      m.otp_blocked
        ? h("div", { class: "sms-otp-box" }, "인증번호·보안 문자는 자동 차단되어 원문을 표시하지 않으며, AI 분류와 답장 대상에서 제외됩니다.")
        : [
            m.summary ? h("p", { class: "sms-summary" }, h("span", { class: "sms-label" }, "요약"), " ", m.summary) : null,
            m.body_redacted !== null && m.body_redacted !== undefined
              ? h("div", { class: "sms-body-wrap" }, h("span", { class: "sms-label" }, "본문 (마스킹)"), h("p", { class: "sms-body" }, m.body_redacted))
              : null,
            m.draft_reply
              ? h("div", { class: "sms-draft" }, h("span", { class: "sms-label" }, "AI 답장 초안"), h("p", { class: "sms-draft-text" }, m.draft_reply))
              : null,
            showSlackHint
              ? h(
                  "div",
                  { class: "sms-cmd" },
                  h("span", { class: "sms-label" }, "Slack 답장 명령"),
                  m.draft_reply ? h("code", null, `/evo sms reply ${m.id} --draft`) : null,
                  h("code", null, `/evo sms reply ${m.id} <내용>`),
                  h("code", null, `/evo sms dismiss ${m.id}`),
                )
              : null,
            renderReplyStatus(m.latest_reply),
          ],
    );
  }

  async function load() {
    const qs = new URLSearchParams({ status, limit: "50" });
    const r = await ctx.api.get(`/api/sms?${qs.toString()}`);
    if (disposed) return;
    const counts = r.counts ?? { need_reply: 0, pending: 0, triaged: 0, replied: 0, suppressed: 0, dismissed: 0, otp_blocked: 0, total: 0 };
    drawTabs(counts);
    clear(content);

    add(
      content,
      h(
        "ul",
        { class: "tally sms-tally" },
        [
          ["답장 대기", counts.need_reply],
          ["분류 대기", counts.pending],
          ["분류 완료", counts.triaged],
          ["답장 완료", counts.replied],
          ["접힘", counts.suppressed],
          ["OTP 차단", counts.otp_blocked],
        ].map(([label, n]) => h("li", null, h("span", { class: "tally-n" }, String(n ?? 0)), h("span", null, label))),
      ),
    );

    const messages = r.messages ?? [];
    if (!messages.length) {
      add(content, empty("표시할 문자가 없습니다.", status === "all" ? "imsg-bridge가 수신 문자를 전달하면 이곳에 표시됩니다." : "다른 상태 탭을 선택해 보세요."));
      return;
    }

    add(content, h("div", { class: "sms-list" }, messages.map(renderCard)));
  }

  const refresh = debounce(() => void load().catch(() => {}), 1000);
  await load();

  return {
    onEvent: (name, ev) => {
      if (name === "sms.updated" || name.startsWith("sms.") || String(ev?.type ?? "").startsWith("sms.")) refresh();
    },
    onReconnect: () => refresh(),
    dispose: () => {
      disposed = true;
      refresh.cancel();
    },
  };
}
