// 라우팅(/routing): 최근 결정, 분류기와 최종 선택이 다른 사례, 폴백 비율, 에이전트 건강·쿨다운.
// route_decisions는 router 노드가 채운다. 서버가 보내는 열(columns)을 그대로 보여 주고, 모르는 열은 펼쳐 보기에 둔다.

import { add, clear, empty, fmtFull, fmtPct, fmtTime, h } from "../dom.js";
import { debounce } from "../live.js";

const KNOWN = new Set(["id", "mission_id", "step_id", "category", "difficulty", "candidates", "classifier", "chosen_agent", "chosen_model", "decided_by", "created_at"]);
const DECIDER_LABEL = { pinned: "고정", single_candidate: "후보 하나", classifier: "분류기", fallback: "폴백", explore: "탐색" };
const HEALTH_LABEL = { ok: "정상", cooldown: "쿨다운", unavailable: "사용 불가" };

/** 분류기가 고른 에이전트(원 출력의 흔한 키 중 하나) */
export function classifierPick(c) {
  if (!c || typeof c !== "object") return null;
  for (const k of ["agent", "chosen_agent", "pick", "choice"]) if (typeof c[k] === "string") return c[k];
  return null;
}

export async function render(root, ctx) {
  let disposed = false;
  let cursor = null;
  const summary = h("div", { class: "routing-summary" });
  const body = h("tbody");
  const more = h("button", { type: "button", class: "btn ghost", hidden: true }, "더 보기");
  const healthBox = h("div");
  const columnsNote = h("p", { class: "hint" });
  add(root,
    h(
      "section",
      { class: "page" },
      h("div", { class: "page-head" }, h("h1", null, "라우팅")),
      summary,
      h("h2", null, "최근 결정"),
      columnsNote,
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "table" },
          h("thead", null, h("tr", null, ["시각", "미션·단계", "범주", "결정", "선택", "분류기", "후보", "그 밖의 열"].map((t) => h("th", { scope: "col" }, t)))),
          body,
        ),
      ),
      more,
      h("h2", null, "에이전트 건강"),
      healthBox,
    ),
  );
  more.addEventListener("click", () => void load(true));

  function row(d) {
    const pick = classifierPick(d.classifier);
    const differs = pick && pick !== d.chosen_agent;
    const extra = Object.entries(d).filter(([k]) => !KNOWN.has(k) && d[k] !== null && d[k] !== undefined);
    return h(
      "tr",
      { class: differs ? "differs" : null },
      h("td", { title: fmtFull(d.created_at) }, fmtTime(d.created_at)),
      h("td", null, h("a", { href: `/m/${encodeURIComponent(d.mission_id)}?step=${encodeURIComponent(d.step_id)}`, "data-link": true }, d.mission_id), h("span", { class: "sub" }, d.step_id)),
      h("td", null, [d.category, d.difficulty].filter(Boolean).join(" / ")),
      h("td", null, DECIDER_LABEL[d.decided_by] ?? d.decided_by),
      h("td", null, d.chosen_agent ? [h("span", { class: ["agent", `agent-${d.chosen_agent}`] }, d.chosen_agent), d.chosen_model ? ` ${d.chosen_model}` : ""] : h("span", { class: "muted" }, "없음")),
      h("td", null, pick ? (differs ? h("span", { class: "warn" }, `${pick}(다름)`) : pick) : h("span", { class: "muted" }, "없음")),
      h("td", { class: "num" }, Array.isArray(d.candidates) ? String(d.candidates.length) : ""),
      h("td", null, extra.length ? h("details", null, h("summary", null, `${extra.length}개`), h("pre", { class: "value" }, JSON.stringify(Object.fromEntries(extra), null, 2))) : ""),
    );
  }

  async function load(append = false) {
    const p = new URLSearchParams({ limit: "50" });
    if (append && cursor) p.set("cursor", cursor);
    const [r, health] = await Promise.all([ctx.api.get(`/api/routing/decisions?${p}`), append ? null : ctx.api.get("/api/agents/health")]);
    if (disposed) return;
    cursor = r.next_cursor;
    more.hidden = !cursor;
    columnsNote.textContent = `route_decisions에 지금 있는 열: ${r.columns.join(", ")}`;
    if (!append) {
      clear(body);
      const s = r.summary;
      const differs = r.decisions.filter((d) => {
        const p2 = classifierPick(d.classifier);
        return p2 && p2 !== d.chosen_agent;
      }).length;
      add(clear(summary),
        h(
          "ul",
          { class: "tally" },
          h("li", null, h("span", { class: "tally-n" }, String(s.total)), h("span", null, "결정")),
          h("li", null, h("span", { class: "tally-n" }, s.fallback_rate === null ? "–" : fmtPct(s.fallback_rate)), h("span", null, "폴백 비율")),
          h("li", null, h("span", { class: "tally-n" }, String(differs)), h("span", null, "분류기와 다른 선택(이 페이지)")),
          s.by_decided_by.map((x) => h("li", null, h("span", { class: "tally-n" }, String(x.n)), h("span", null, DECIDER_LABEL[x.decided_by] ?? x.decided_by))),
        ),
      );
      if (!r.decisions.length) {
        add(body, h("tr", null, h("td", { colspan: "8" }, empty("라우팅 결정이 아직 없습니다.", "지금은 사다리 순서로 에이전트를 고릅니다. 라우터(설계 6장)가 결정을 남기기 시작하면 여기에 쌓입니다."))));
      }
      drawHealth(health);
    }
    for (const d of r.decisions) add(body, row(d));
  }

  function drawHealth(hp) {
    clear(healthBox);
    if (!hp.agents.length) {
      add(healthBox, empty("기록된 쿨다운·사용 불가 상태가 없습니다.", "에이전트가 사용량 한도에 닿으면 쿨다운이 여기에 나타납니다."));
    } else {
      add(healthBox,
        h(
          "div",
          { class: "table-wrap" },
          h(
            "table",
            { class: "table" },
            h("thead", null, h("tr", null, ["에이전트", "모델", "상태", "쿨다운 끝", "이유", "확인"].map((t) => h("th", { scope: "col" }, t)))),
            h(
              "tbody",
              null,
              hp.agents.map((a) => {
                const cooling = a.state === "cooldown" && a.cooldown_until && a.cooldown_until > Date.now();
                return h(
                  "tr",
                  null,
                  h("td", null, h("span", { class: ["agent", `agent-${a.agent}`] }, a.agent)),
                  h("td", null, a.model === "*" ? "모든 모델" : a.model),
                  h("td", null, h("span", { class: ["badge", a.state === "ok" || (a.state === "cooldown" && !cooling) ? "t-ok" : a.state === "cooldown" ? "t-wait" : "t-bad"] }, a.state === "cooldown" && !cooling ? "쿨다운 끝남" : HEALTH_LABEL[a.state] ?? a.state)),
                  h("td", null, fmtFull(a.cooldown_until)),
                  h("td", null, a.reason ?? ""),
                  h("td", null, fmtTime(a.checked_at)),
                );
              }),
            ),
          ),
        ),
      );
    }
    if (hp.quota_events.length) {
      add(healthBox,
        h("h3", null, "최근 한도 이벤트"),
        h("ul", { class: "plain" }, hp.quota_events.map((q) => h("li", null, `${fmtTime(q.at)} ${q.agent} ${q.kind}${q.attempt_id ? ` (${q.attempt_id})` : ""}`))),
      );
    }
  }

  const refresh = debounce(() => void load().catch(() => {}), 1500);
  await load();
  return {
    onEvent: (name) => {
      if (name === "attempt.state") refresh();
    },
    onReconnect: () => refresh(),
    dispose: () => {
      disposed = true;
      refresh.cancel();
    },
  };
}
