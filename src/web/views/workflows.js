// 워크플로우(/workflows, /workflows/:id/:ver): 정의 목록과 버전, YAML 보기, 그래프 미리보기, 검증 오류.

import { add, clear, empty, fmtFull, h } from "../dom.js";
import { renderGraph } from "../graph.js";

export async function render(root, ctx) {
  const [wid, ver] = ctx.params;
  const r = await ctx.api.get("/api/workflows?all=1");
  const page = h("section", { class: "page workflows" });
  add(root, page);
  const byId = new Map();
  for (const w of r.workflows) byId.set(w.id, [...(byId.get(w.id) ?? []), w]);

  const list = h("ul", { class: "wf-list", "aria-label": "워크플로우 목록" });
  for (const [id, versions] of byId) {
    const latest = versions.find((v) => v.latest) ?? versions[versions.length - 1];
    add(list,
      h(
        "li",
        { class: ["wf-item", id === wid ? "selected" : null] },
        h("a", { href: `/workflows/${encodeURIComponent(id)}/${latest.version}`, "data-link": true }, h("span", { class: "wf-name" }, id), h("span", { class: "wf-ver" }, `v${latest.version}`)),
        latest.description ? h("p", { class: "sub" }, latest.description) : null,
        latest.error ? h("p", { class: "error" }, "검증 오류") : null,
        versions.length > 1
          ? h(
              "p",
              { class: "versions" },
              "버전 ",
              versions.map((v) => h("a", { href: `/workflows/${encodeURIComponent(id)}/${v.version}`, "data-link": true, class: String(v.version) === ver && id === wid ? "current" : null }, `v${v.version}`)),
            )
          : null,
      ),
    );
  }
  const detail = h("div", { class: "wf-detail" });
  add(page, h("div", { class: "page-head" }, h("h1", null, "워크플로우")), h("div", { class: "wf-layout" }, list, detail));

  if (!byId.size) {
    add(clear(list), h("li", null, empty("등록된 워크플로우가 없습니다.", "evoroute workflow add workflows/example-3step.yaml로 등록합니다.")));
  }

  if (!wid) {
    add(detail, empty("왼쪽에서 워크플로우를 고르면 단계 그래프와 YAML 원문을 보여 줍니다."));
    return {};
  }
  const w = await ctx.api.get(`/api/workflows/${encodeURIComponent(wid)}/${ver}`).catch((e) => ({ error: e }));
  if (w.error) {
    add(detail, h("p", { class: "error" }, `불러오지 못했습니다: ${w.error.message}`));
    return {};
  }
  add(detail,
    h("h2", null, `${w.id} v${w.version}`, w.latest ? h("span", { class: "badge t-ok" }, "최신") : h("span", { class: "badge t-idle" }, "이전 버전")),
    w.description ? h("p", null, w.description) : null,
    w.error ? h("div", { class: "callout error" }, h("strong", null, "검증 오류: "), w.error, h("p", { class: "hint" }, "이 버전으로는 미션을 접수하지 않습니다.")) : null,
    h("p", { class: "sub" }, `등록 ${fmtFull(w.created_at)}  sha256 ${w.sha256.slice(0, 12)}`),
    h("h3", null, "단계 그래프"),
    w.steps.length ? renderGraph(w.steps, { label: `${w.id} 단계 그래프` }) : h("p", { class: "muted" }, "해석한 단계가 없습니다."),
    h("h3", null, "입력"),
    w.inputs.length
      ? h(
          "table",
          { class: "table" },
          h("thead", null, h("tr", null, ["이름", "형식", "필수", "기본값", "설명"].map((t) => h("th", { scope: "col" }, t)))),
          h("tbody", null, w.inputs.map((i) => h("tr", null, h("td", null, h("code", null, i.name)), h("td", null, i.type), h("td", null, i.required ? "예" : ""), h("td", null, i.default === null ? "" : String(i.default)), h("td", null, i.description ?? "")))),
        )
      : h("p", { class: "muted" }, "입력이 없습니다."),
    h("h3", null, "YAML"),
    h("pre", { class: "yaml", tabindex: "0" }, w.yaml),
  );
  return {};
}
