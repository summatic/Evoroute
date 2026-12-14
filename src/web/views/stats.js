// 통계(/stats): 전체·성능(실력)·가용성 분리 요약, 에이전트·모델별 성공률·평균 소요·한도 도달·재시도·승격 비율, 범주별 히트맵.

import { add, clear, empty, fmtDuration, fmtPct, h, STATUS_LABEL } from "../dom.js";
import { debounce } from "../live.js";

const PERIODS = [
  ["7d", "최근 7일", 7 * 86_400_000],
  ["30d", "최근 30일", 30 * 86_400_000],
  ["1d", "최근 24시간", 86_400_000],
  ["", "전체 기간", 0],
];

const PERF_TIP = "한도 도달(limited)·인증 만료(auth_expired)·런타임 유실(lost)·기동 실패(launch) 등 가용성 장애를 제외한 실력·품질 성공률 (perf_ok / perf_runs)";
const AVAIL_TIP = "전체 시도 중 한도 도달·인증 만료·런타임 유실·기동 실패 등 플랫폼/운영 장애 없이 실행된 비율 ((runs - avail_failures) / runs)";

export async function render(root, ctx) {
  let period = ctx.query.get("period") ?? "30d";
  let disposed = false;
  const content = h("div", { class: "stats" });
  const sel = h(
    "select",
    { "aria-label": "기간" },
    PERIODS.map(([v, t]) => h("option", { value: v, ...(v === period ? { selected: true } : {}) }, t)),
  );
  sel.addEventListener("change", () => {
    period = sel.value;
    history.replaceState(null, "", `/stats${period ? `?period=${period}` : ""}`);
    void load().catch((e) => {
      if (!disposed && e?.status !== 401) ctx.toast?.(String(e?.message ?? e), "error");
    });
  });
  add(root, h("section", { class: "page" }, h("div", { class: "page-head" }, h("h1", null, "통계"), h("form", { class: "filters", on: { submit: (e) => e.preventDefault() } }, sel)), content));

  async function load() {
    const ms = PERIODS.find(([v]) => v === period)?.[2] ?? 0;
    const r = await ctx.api.get(`/api/stats/agents${ms ? `?from=${Date.now() - ms}` : ""}`);
    if (disposed) return;
    clear(content);

    const summary = r.summary ?? computeFallbackSummary(r.by_agent ?? []);
    add(content, summaryCards(summary));

    const totalMissions = (r.missions ?? []).reduce((n, x) => n + x.n, 0);
    add(content,
      h("h2", null, "미션"),
      totalMissions
        ? h("ul", { class: "tally" }, r.missions.map((x) => h("li", null, h("span", { class: "tally-n" }, String(x.n)), h("span", null, STATUS_LABEL[x.status] ?? x.status))))
        : empty("이 기간에 접수한 미션이 없습니다."),
    );
    if (!r.by_agent.length) {
      add(content, empty("이 기간에 끝난 시도가 없습니다.", "기간을 넓혀 보세요."));
      return;
    }
    const limits = new Map((r.limit_hits ?? []).map((x) => [x.agent, x.n]));
    add(content,
      h("h2", null, "에이전트·모델별"),
      h("p", { class: "hint" }, "성능 성공률(실력)은 한도·인증·유실·기동 같은 가용성 장애를 모수에서 빼고 계산합니다. 가용성은 플랫폼/운영 장애 없이 실행된 비율입니다."),
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "table" },
          h(
            "thead",
            null,
            h(
              "tr",
              null,
              h("th", { scope: "col" }, "에이전트"),
              h("th", { scope: "col" }, "모델"),
              h("th", { scope: "col", class: "num" }, "시도"),
              h("th", { scope: "col" }, "전체 성공률"),
              h("th", { scope: "col", title: PERF_TIP }, "성능 성공률 (실력)"),
              h("th", { scope: "col", title: AVAIL_TIP }, "가용성 (장애 제외)"),
              h("th", { scope: "col", class: "num" }, "평균 소요"),
              h("th", { scope: "col", class: "num" }, "한도 도달"),
              h("th", { scope: "col", class: "num" }, "재시도 비율"),
              h("th", { scope: "col", class: "num" }, "승격 비율"),
              h("th", { scope: "col", class: "num" }, "일시 실패 우회"),
            ),
          ),
          h(
            "tbody",
            null,
            r.by_agent.map((x) => {
              const perfRuns = x.perf_runs ?? x.runs;
              const perfOk = x.perf_ok ?? x.ok;
              const perfRate = x.perf_success_rate !== undefined ? x.perf_success_rate : x.success_rate;
              const availFailures = x.avail_failures ?? 0;
              const availRate = x.avail_rate !== undefined ? x.avail_rate : (x.runs > 0 ? (x.runs - availFailures) / x.runs : null);
              return h(
                "tr",
                null,
                h("td", null, h("span", { class: ["agent", `agent-${x.agent}`] }, x.agent)),
                h("td", null, x.model || h("span", { class: "muted" }, "기본")),
                h("td", { class: "num" }, String(x.runs)),
                h("td", null, rateBar(x.success_rate)),
                h(
                  "td",
                  { title: PERF_TIP },
                  perfRate === null ? h("span", { class: "muted" }, "평가 없음") : rateBar(perfRate, "perf"),
                  h("span", { class: "sub" }, `${perfOk}/${perfRuns} 시도`),
                ),
                h(
                  "td",
                  { title: AVAIL_TIP },
                  availRate === null ? h("span", { class: "muted" }, "-") : rateBar(availRate, "avail"),
                  h("span", { class: "sub" }, availFailures > 0 ? `장애 ${availFailures}건` : "장애 없음"),
                ),
                h("td", { class: "num" }, fmtDuration(x.avg_ms) || "-"),
                h("td", { class: "num" }, String(x.limited ?? 0)),
                h("td", { class: "num" }, x.runs > 0 ? fmtPct(x.retries / x.runs) : "-"),
                h("td", { class: "num" }, x.runs > 0 ? fmtPct(x.escalations / x.runs) : "-"),
                h("td", { class: "num" }, x.runs > 0 ? fmtPct(x.reroutes / x.runs) : "-"),
              );
            }),
          ),
        ),
      ),
      limits.size ? h("p", { class: "hint" }, `한도 이벤트(quota_events): ${[...limits].map(([a, n]) => `${a} ${n}회`).join(", ")}`) : null,
      h("h2", null, "범주별 성공률"),
      h("p", { class: "hint" }, "범주는 라우터가 정한 category이고, 라우팅 기록이 없는 시도는 단계 kind로 묶습니다. 칸의 숫자는 시도 수입니다."),
      heatmap(r.by_category),
      r.failures.length ? [h("h2", null, "실패 분류"), h("ul", { class: "tally" }, r.failures.map((x) => h("li", null, h("span", { class: "tally-n" }, String(x.n)), h("span", null, `${x.agent} ${x.fail_class}`))))] : null,
    );
  }

  function computeFallbackSummary(rows) {
    const runs = rows.reduce((s, x) => s + Number(x.runs ?? 0), 0);
    const ok = rows.reduce((s, x) => s + Number(x.ok ?? 0), 0);
    const availFailures = rows.reduce((s, x) => s + Number(x.avail_failures ?? 0), 0);
    const perfRuns = Math.max(0, runs - availFailures);
    return {
      runs,
      ok,
      success_rate: runs > 0 ? ok / runs : null,
      perf_runs: perfRuns,
      perf_ok: ok,
      perf_success_rate: perfRuns > 0 ? ok / perfRuns : null,
      avail_failures: availFailures,
      avail_rate: runs > 0 ? (runs - availFailures) / runs : null,
    };
  }

  function summaryCards(s) {
    return h(
      "div",
      { class: "kpi-grid" },
      h(
        "article",
        { class: "kpi-card" },
        h("span", { class: "kpi-label" }, "전체 성공률"),
        h("strong", { class: "kpi-value" }, s.success_rate === null ? "-" : fmtPct(s.success_rate)),
        h("span", { class: "kpi-sub" }, s.runs > 0 ? `${s.ok} / ${s.runs} 시도 성공` : "끝난 시도 없음"),
      ),
      h(
        "article",
        { class: "kpi-card kpi-perf", title: PERF_TIP },
        h("span", { class: "kpi-label" }, "성능 성공률 (실력)"),
        h("strong", { class: "kpi-value" }, s.perf_success_rate === null ? "-" : fmtPct(s.perf_success_rate)),
        h("span", { class: "kpi-sub" }, s.perf_runs > 0 ? `${s.perf_ok} / ${s.perf_runs} 평가 시도 · 가용성 장애 제외` : "평가 모수 없음"),
      ),
      h(
        "article",
        { class: "kpi-card kpi-avail", title: AVAIL_TIP },
        h("span", { class: "kpi-label" }, "가용성 (한도·장애 제외)"),
        h("strong", { class: "kpi-value" }, s.avail_rate === null ? "-" : fmtPct(s.avail_rate)),
        h("span", { class: "kpi-sub" }, s.runs > 0 ? `장애 ${s.avail_failures}건 / 전체 ${s.runs}건` : "끝난 시도 없음"),
      ),
    );
  }

  function rateBar(rate, variant = "") {
    if (rate === null || rate === undefined || !Number.isFinite(Number(rate))) return h("span", { class: "muted" }, "-");
    const pct = Math.max(0, Math.min(100, Math.round(Number(rate) * 100)));
    return h(
      "span",
      { class: "rate" },
      h("span", { class: "rate-bar", "aria-hidden": "true" }, h("span", { class: ["rate-fill", variant ? `rate-${variant}` : ""], style: { width: `${pct}%` } })),
      `${pct}%`,
    );
  }

  function heatmap(rows) {
    const agents = [...new Set(rows.map((x) => x.agent))];
    const cats = [...new Set(rows.map((x) => x.category))].sort();
    const at = new Map(rows.map((x) => [`${x.agent}\u0000${x.category}`, x]));
    return h(
      "div",
      { class: "table-wrap" },
      h(
        "table",
        { class: "heatmap" },
        h("thead", null, h("tr", null, h("th", { scope: "col" }, "에이전트"), cats.map((c) => h("th", { scope: "col" }, c)))),
        h(
          "tbody",
          null,
          agents.map((a) =>
            h(
              "tr",
              null,
              h("th", { scope: "row" }, a),
              cats.map((c) => {
                const x = at.get(`${a}\u0000${c}`);
                if (!x) return h("td", { class: "cell-none" }, "");
                return h("td", { class: "cell", style: { "--rate": String(x.success_rate) }, title: `${a} · ${c}: ${x.ok}/${x.runs} 성공` }, h("span", { class: "cell-rate" }, fmtPct(x.success_rate)), h("span", { class: "cell-n" }, String(x.runs)));
              }),
            ),
          ),
        ),
      ),
    );
  }

  const refresh = debounce(() => void load().catch(() => {}), 2000);
  await load();
  return {
    onEvent: (name) => {
      if (name === "attempt.state" || name === "mission.updated") refresh();
    },
    onReconnect: () => refresh(),
    dispose: () => {
      disposed = true;
      refresh.cancel();
    },
  };
}
