// 운영 경보·스케줄(/alerts): ops_alerts 상태·심각도 필터 목록 + 내장 스케줄러 정의·최근 실행 이력.

import { add, clear, empty, fmtAgo, fmtFull, fmtTime, h } from "../dom.js";
import { debounce } from "../live.js";

const ALERT_TABS = [
  ["open", "미해결", (c) => c.open],
  ["all", "전체", (c) => (c.open ?? 0) + (c.resolved ?? 0)],
  ["resolved", "복구됨", (c) => c.resolved],
];

const SEVERITY_MAP = {
  critical: ["심각", "t-bad"],
  warn: ["주의", "t-wait"],
  info: ["정보", "t-run"],
};

const ALERT_KIND_LABEL = {
  disk_low: "디스크 부족",
  signin_expiring: "로그인 만료 임박",
  daemon_restart: "데몬 재시작",
  agent_unavailable: "에이전트 불가",
  tailscale_down: "Tailscale 끊김",
  schedule_failed: "스케줄 실패",
};

const SCHED_KIND_LABEL = {
  script: ["스크립트", "t-idle"],
  workflow: ["워크플로우", "t-run"],
  briefing: ["브리핑", "t-stop"],
};

const RUN_STATUS_MAP = {
  succeeded: ["성공", "t-ok"],
  suppressed: ["조용히 생략", "t-skip"],
  failed: ["실패", "t-bad"],
  running: ["실행 중", "t-run"],
};

function badge(label, toneClass, title) {
  return h("span", { class: ["badge", toneClass], ...(title ? { title } : {}) }, label);
}

function formatCadence(s) {
  if (s.cron) return `cron: ${s.cron}`;
  if (s.every_minutes) return `매 ${s.every_minutes}분`;
  return "-";
}

function formatSpecHint(spec) {
  if (!spec) return null;
  if (spec.workflow) {
    const parts = [`workflow: ${spec.workflow}`];
    if (Array.isArray(spec.input_keys) && spec.input_keys.length) parts.push(`inputs: ${spec.input_keys.join(", ")}`);
    return parts.join(" · ");
  }
  if (spec.command_name) return `실행: ${spec.command_name}`;
  if (spec.has_command) return "스크립트 명령 설정됨";
  return null;
}

export async function render(root, ctx) {
  const initialStatus = ctx.query.get("status");
  let status = ALERT_TABS.some(([k]) => k === initialStatus) ? initialStatus : "all";
  let disposed = false;

  const bannerEl = h("div", { class: "alert-banner-wrap" });
  const tabsEl = h("div", { class: "tabs", role: "tablist", "aria-label": "경보 상태 필터" });
  const alertsEl = h("div", { class: "alerts-box" });
  const schedulesEl = h("div", { class: "schedules-box" });

  add(
    root,
    h(
      "section",
      { class: "page" },
      h(
        "div",
        { class: "page-head" },
        h("h1", null, "운영 경보 · 스케줄"),
        h("p", { class: "sub" }, "0-토큰 헬스체크 경보(ops_alerts)와 내장 경량 스케줄러 실행 상태를 실시간으로 확인합니다."),
      ),
      bannerEl,
      h("h2", null, "운영 경보"),
      tabsEl,
      alertsEl,
      h("h2", null, "내장 스케줄러"),
      schedulesEl,
    ),
  );

  function drawBanner(counts) {
    clear(bannerEl);
    if ((counts.open ?? 0) > 0) {
      const cls = (counts.critical_open ?? 0) > 0 ? "alert-banner alert-banner-critical" : "alert-banner alert-banner-warn";
      add(
        bannerEl,
        h(
          "div",
          { class: cls, role: "status" },
          h("strong", null, `미해결 운영 경보 ${counts.open}건`),
          h("span", null, `심각 ${counts.critical_open ?? 0}건 · 주의 ${counts.warn_open ?? 0}건 · 복구 이력 ${counts.resolved ?? 0}건`),
        ),
      );
    } else {
      add(
        bannerEl,
        h(
          "div",
          { class: "alert-banner alert-banner-ok", role: "status" },
          h("strong", null, "운영 정상"),
          h("span", null, `미해결 경보 0건 · 누적 복구 ${counts.resolved ?? 0}건`),
        ),
      );
    }
  }

  function drawTabs(counts) {
    clear(tabsEl);
    for (const [key, label, countOf] of ALERT_TABS) {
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
                history.replaceState(null, "", `/alerts${status === "all" ? "" : `?status=${status}`}`);
                void load().catch((e) => {
                  if (!disposed && e?.status !== 401) ctx.toast?.(String(e?.message ?? e), "error");
                });
              },
            },
          },
          label,
          h("span", { class: "tab-count" }, String(countOf(counts) ?? 0)),
        ),
      );
    }
  }

  function drawAlerts(alerts) {
    clear(alertsEl);
    if (!alerts.length) {
      add(alertsEl, empty("표시할 운영 경보가 없습니다.", status === "open" ? "모든 항목이 정상 상태입니다." : "기록된 운영 경보가 아직 없습니다."));
      return;
    }
    add(
      alertsEl,
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "table" },
          h(
            "thead",
            null,
            h("tr", null, ["심각도", "상태", "종류", "메시지", "최초 감지", "최근 확인", "복구 시각"].map((t) => h("th", { scope: "col" }, t))),
          ),
          h(
            "tbody",
            null,
            alerts.map((a) => {
              const [sevLabel, sevTone] = SEVERITY_MAP[a.severity] ?? [a.severity, "t-idle"];
              const stBadge = a.status === "open" ? badge("미해결", "t-bad", "open") : badge("복구됨", "t-ok", "resolved");
              const kindLabel = ALERT_KIND_LABEL[a.kind] ?? a.kind;
              const detailText = a.detail !== null && a.detail !== undefined
                ? (typeof a.detail === "string" ? a.detail : JSON.stringify(a.detail, null, 2))
                : null;
              return h(
                "tr",
                { class: a.status === "open" && a.severity === "critical" ? "row-critical" : "" },
                h("td", null, badge(sevLabel, sevTone, a.severity)),
                h("td", null, stBadge),
                h("td", null, h("strong", null, kindLabel), h("span", { class: "sub id" }, a.kind)),
                h(
                  "td",
                  null,
                  h("div", null, a.message),
                  detailText ? h("details", { class: "inline-detail" }, h("summary", null, "세부 정보"), h("pre", { class: "value" }, detailText)) : null,
                ),
                h("td", { class: "num", title: fmtFull(a.first_seen_at) }, fmtTime(a.first_seen_at) || "-"),
                h("td", { class: "num", title: fmtFull(a.last_seen_at) }, fmtTime(a.last_seen_at) || "-", a.last_seen_at ? h("span", { class: "sub" }, fmtAgo(a.last_seen_at)) : null),
                h("td", { class: "num", title: a.resolved_at ? fmtFull(a.resolved_at) : "" }, a.resolved_at ? fmtTime(a.resolved_at) : h("span", { class: "muted" }, "-")),
              );
            }),
          ),
        ),
      ),
    );
  }

  function drawSchedules(data) {
    clear(schedulesEl);
    const counts = data.counts ?? { total: 0, enabled: 0, disabled: 0, failed: 0 };
    const schedules = data.schedules ?? [];
    add(
      schedulesEl,
      h(
        "ul",
        { class: "tally sched-tally" },
        [
          ["전체 스케줄", counts.total],
          ["활성", counts.enabled],
          ["비활성", counts.disabled],
          ["최근 실패", counts.failed],
        ].map(([label, n]) => h("li", null, h("span", { class: "tally-n" }, String(n ?? 0)), h("span", null, label))),
      ),
    );
    if (!schedules.length) {
      add(schedulesEl, empty("등록된 스케줄이 없습니다.", "config.json의 schedules 항목에 주기 작업을 추가하면 여기에 표시됩니다."));
      return;
    }
    add(
      schedulesEl,
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "table" },
          h(
            "thead",
            null,
            h("tr", null, ["이름", "종류", "주기 · 지터", "활성", "마지막 상태", "다음 실행", "최근 실행 요약"].map((t) => h("th", { scope: "col" }, t))),
          ),
          h(
            "tbody",
            null,
            schedules.map((s) => {
              const [kindLabel, kindTone] = SCHED_KIND_LABEL[s.kind] ?? [s.kind, "t-idle"];
              const [lastLabel, lastTone] = s.last_status ? (RUN_STATUS_MAP[s.last_status] ?? [s.last_status, "t-idle"]) : ["미실행", "t-idle"];
              const specHint = formatSpecHint(s.spec);
              const runs = Array.isArray(s.recent_runs) ? s.recent_runs : [];
              return h(
                "tr",
                null,
                h(
                  "td",
                  null,
                  h("strong", null, s.name),
                  h("span", { class: "sub id" }, s.id),
                  specHint ? h("span", { class: "sub" }, specHint) : null,
                ),
                h("td", null, badge(kindLabel, kindTone, s.kind)),
                h("td", null, h("code", null, formatCadence(s)), h("span", { class: "sub" }, `지터 ±${s.jitter_sec}초`)),
                h("td", null, s.enabled ? badge("활성", "t-ok", "enabled") : badge("비활성", "t-idle", "disabled")),
                h(
                  "td",
                  null,
                  badge(lastLabel, lastTone, s.last_status ?? "never"),
                  s.last_run_at ? h("span", { class: "sub", title: fmtFull(s.last_run_at) }, fmtTime(s.last_run_at)) : null,
                ),
                h(
                  "td",
                  { class: "num", title: s.next_run_at ? fmtFull(s.next_run_at) : "" },
                  s.next_run_at ? fmtTime(s.next_run_at) : h("span", { class: "muted" }, "-"),
                ),
                h(
                  "td",
                  null,
                  s.last_summary ? h("div", null, s.last_summary) : h("span", { class: "muted" }, "요약 없음"),
                  runs.length
                    ? h(
                        "details",
                        { class: "inline-detail" },
                        h("summary", null, `최근 실행 ${runs.length}건`),
                        h(
                          "ul",
                          { class: "run-list" },
                          runs.map((run) => {
                            const [rl, rt] = RUN_STATUS_MAP[run.status] ?? [run.status, "t-idle"];
                            return h(
                              "li",
                              null,
                              badge(rl, rt, run.status),
                              " ",
                              h("span", { class: "muted", title: fmtFull(run.started_at) }, fmtTime(run.started_at)),
                              run.mission_id ? [" · ", h("a", { href: `/m/${encodeURIComponent(run.mission_id)}`, "data-link": true, class: "id" }, run.mission_id)] : null,
                              run.output_summary ? [" — ", run.output_summary] : null,
                              run.error ? [" ", h("span", { class: "error" }, `(${run.error})`)] : null,
                            );
                          }),
                        ),
                      )
                    : null,
                ),
              );
            }),
          ),
        ),
      ),
    );
  }

  async function load() {
    const [alertsRes, schedulesRes] = await Promise.all([
      ctx.api.get(`/api/alerts?status=${encodeURIComponent(status)}&limit=50`),
      ctx.api.get("/api/schedules"),
    ]);
    if (disposed) return;
    const counts = alertsRes.counts ?? { open: 0, resolved: 0, critical_open: 0, warn_open: 0 };
    drawBanner(counts);
    drawTabs(counts);
    drawAlerts(alertsRes.alerts ?? []);
    drawSchedules(schedulesRes ?? {});
  }

  const refresh = debounce(() => void load().catch(() => {}), 1000);
  await load();

  return {
    onEvent: (name, ev) => {
      const t = String(ev?.type ?? "");
      if (name === "ops.updated" || name.startsWith("ops.") || t.startsWith("ops.") || t.startsWith("schedule.")) refresh();
    },
    onReconnect: () => refresh(),
    dispose: () => {
      disposed = true;
      refresh.cancel();
    },
  };
}
