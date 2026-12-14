// 미션 목록(/): 필터(상태·워크플로우·기간·에이전트·경로), 커서 페이지, 실시간 갱신.

import { add, clear, empty, fmtDuration, fmtFull, fmtTime, h, span, statusBadge, STATUS_LABEL } from "../dom.js";
import { debounce } from "../live.js";

const STATUSES = ["queued", "running", "waiting_quota", "waiting_input", "succeeded", "failed", "canceled", "aborted_limit"];
const PERIODS = [
  ["", "전체 기간"],
  ["1d", "최근 24시간"],
  ["7d", "최근 7일"],
  ["30d", "최근 30일"],
];
const PERIOD_MS = { "1d": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000 };
const AGENTS = ["claude", "codex", "agy"];
const SOURCE_LABEL = { slack: "Slack", web: "웹", cli: "CLI" };

export async function render(root, ctx) {
  const q = ctx.query;
  const filter = {
    status: q.get("status") ?? "",
    workflow: q.get("workflow") ?? "",
    agent: q.get("agent") ?? "",
    period: q.get("period") ?? "",
    source: q.get("source") ?? "",
  };
  let shown = 50;
  let disposed = false;

  const workflows = await ctx.api.get("/api/workflows?all=1").then((r) => [...new Set(r.workflows.map((w) => w.id))]).catch(() => []);

  const body = h("tbody");
  const more = h("button", { type: "button", class: "btn ghost", hidden: true }, "더 보기");
  const count = h("span", { class: "count" });

  function select(name, label, options) {
    const el = h(
      "select",
      { name, "aria-label": label },
      options.map(([v, t]) => h("option", { value: v, ...(filter[name] === v ? { selected: true } : {}) }, t)),
    );
    el.addEventListener("change", () => {
      filter[name] = el.value;
      const p = new URLSearchParams(Object.entries(filter).filter(([, v]) => v));
      history.replaceState(null, "", `/${p.toString() ? `?${p}` : ""}`);
      shown = 50;
      void load();
    });
    return el;
  }

  const agentOptions = new Set(AGENTS);

  add(root,
    h(
      "section",
      { class: "page" },
      h("div", { class: "page-head" }, h("h1", null, "미션"), count),
      h(
        "form",
        { class: "filters", role: "search", on: { submit: (e) => e.preventDefault() } },
        select("status", "상태", [["", "모든 상태"], ...STATUSES.map((st) => [st, STATUS_LABEL[st]])]),
        select("workflow", "워크플로우", [["", "모든 워크플로우"], ...workflows.map((w) => [w, w])]),
        select("agent", "에이전트", [["", "모든 에이전트"], ...[...agentOptions].map((a) => [a, a])]),
        select("period", "기간", PERIODS),
        select("source", "시작 경로", [["", "모든 경로"], ["slack", "Slack"], ["web", "웹"], ["cli", "CLI"]]),
      ),
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "table missions" },
          h(
            "thead",
            null,
            h("tr", null, ["상태", "미션", "제목", "워크플로우", "시작", "소요", "단계", "에이전트", "경로"].map((t) => h("th", { scope: "col" }, t))),
          ),
          body,
        ),
      ),
      more,
    ),
  );

  more.addEventListener("click", () => {
    shown = Math.min(200, shown + 50);
    void load();
  });

  function row(m) {
    const started = m.started_at ?? m.created_at;
    const href = `/m/${encodeURIComponent(m.id)}`;
    const tr = h(
      "tr",
      { dataset: { id: m.id, status: m.status } },
      h("td", null, statusBadge(m.status), m.cancel_requested_at && m.status === "running" ? h("span", { class: "sub" }, "취소 요청됨") : null),
      h("td", { class: "id" }, h("a", { href, "data-link": true }, m.id)),
      h("td", { class: "title" }, m.title ?? h("span", { class: "muted" }, "제목 없음")),
      h("td", null, m.workflow_id === "adhoc" ? h("span", { class: "muted" }, "one-shot") : `${m.workflow_id} v${m.workflow_ver}`),
      h("td", { title: fmtFull(started) }, fmtTime(started)),
      h("td", { class: "num" }, m.started_at ? fmtDuration(span(m.started_at, m.finished_at)) : ""),
      h("td", { class: "num" }, progress(m.steps_done, m.steps_total)),
      h("td", null, m.agents.map((a) => h("span", { class: ["agent", `agent-${a}`] }, a))),
      h("td", null, SOURCE_LABEL[m.source] ?? m.source),
    );
    return tr;
  }

  function progress(done, total) {
    if (!total) return "";
    const bar = h("span", { class: "progress", "aria-hidden": "true" }, h("span", { class: "progress-fill", style: { width: `${Math.round((100 * done) / total)}%` } }));
    return h("span", { class: "progress-cell" }, bar, `${done}/${total}`);
  }

  async function load() {
    const p = new URLSearchParams({ limit: String(shown) });
    for (const k of ["status", "workflow", "agent", "source"]) if (filter[k]) p.set(k, filter[k]);
    if (filter.period && PERIOD_MS[filter.period]) p.set("from", String(Date.now() - PERIOD_MS[filter.period]));
    const r = await ctx.api.get(`/api/missions?${p}`);
    if (disposed) return;
    clear(body);
    if (!r.missions.length) {
      const anyFilter = Object.values(filter).some(Boolean);
      add(body,
        h(
          "tr",
          null,
          h(
            "td",
            { colspan: "9" },
            anyFilter
              ? empty("조건에 맞는 미션이 없습니다.", "필터를 바꾸거나 모두 지워 보세요.")
              : empty("아직 미션이 없습니다.", "evoroute submit <워크플로우> 또는 Slack에서 미션을 시작하면 여기에 바로 나타납니다."),
          ),
        ),
      );
    }
    for (const m of r.missions) add(body, row(m));
    count.textContent = `${r.missions.length}건${r.next_cursor ? " 이상" : ""}`;
    more.hidden = !r.next_cursor || shown >= 200;
  }

  const refresh = debounce(() => void load().catch(() => {}), 300);
  await load();

  return {
    onEvent: (name) => {
      if (name === "mission.updated" || name === "step.updated" || name === "attempt.state") refresh();
    },
    onReconnect: () => refresh(),
    dispose: () => {
      disposed = true;
      refresh.cancel();
    },
  };
}
