// 단계 그래프(DAG) 배치와 SVG 그리기. 배치(layoutGraph)는 DOM 없이 계산만 한다.

import { h, s, STATUS_LABEL, tone, fmtDuration } from "./dom.js";

export const NODE_W = 208;
export const NODE_H = 72;
const GAP_X = 56;
const GAP_Y = 18;
const PAD = 16;

/**
 * steps: [{id, depends_on: string[]}] (정의 순서). 열 = 가장 긴 선행 경로의 길이, 열 안의 순서 = 앞 열 부모 위치의 평균(같으면 정의 순서).
 * 모르는 의존(정의에 없는 ID)은 무시한다. 순환이 있으면(검사기가 막지만) 남은 단계를 마지막 열에 둔다.
 */
export function layoutGraph(steps) {
  const ids = new Set(steps.map((st) => st.id));
  const deps = new Map(steps.map((st) => [st.id, (st.depends_on ?? []).filter((d) => ids.has(d))]));
  const col = new Map();
  const visiting = new Set();
  const depth = (id) => {
    if (col.has(id)) return col.get(id);
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const d = Math.max(-1, ...deps.get(id).map(depth)) + 1;
    visiting.delete(id);
    col.set(id, d);
    return d;
  };
  for (const st of steps) depth(st.id);
  const columns = [];
  steps.forEach((st, i) => {
    const c = col.get(st.id);
    (columns[c] ??= []).push({ id: st.id, order: i });
  });
  const row = new Map();
  columns.forEach((list, c) => {
    if (c > 0) {
      for (const n of list) {
        const ps = deps.get(n.id).map((p) => row.get(p)).filter((r) => r !== undefined);
        n.weight = ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : n.order;
      }
      list.sort((a, b) => a.weight - b.weight || a.order - b.order);
    }
    list.forEach((n, r) => row.set(n.id, r));
  });
  const tallest = Math.max(1, ...columns.map((l) => l?.length ?? 0));
  const height = PAD * 2 + tallest * NODE_H + (tallest - 1) * GAP_Y;
  const nodes = steps.map((st) => {
    const c = col.get(st.id);
    const r = row.get(st.id);
    const inCol = columns[c].length;
    // 열마다 세로 가운데 정렬
    const offset = ((tallest - inCol) * (NODE_H + GAP_Y)) / 2;
    return { id: st.id, col: c, row: r, x: PAD + c * (NODE_W + GAP_X), y: PAD + offset + r * (NODE_H + GAP_Y) };
  });
  const at = new Map(nodes.map((n) => [n.id, n]));
  const edges = [];
  for (const st of steps) {
    for (const d of deps.get(st.id)) {
      const a = at.get(d);
      const b = at.get(st.id);
      const x1 = a.x + NODE_W;
      const y1 = a.y + NODE_H / 2;
      const x2 = b.x;
      const y2 = b.y + NODE_H / 2;
      const mx = (x1 + x2) / 2;
      edges.push({ from: d, to: st.id, path: `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2 - 6},${y2}` });
    }
  }
  const width = PAD * 2 + columns.length * NODE_W + Math.max(0, columns.length - 1) * GAP_X;
  return { nodes, edges, width, height };
}

const clip = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

/**
 * steps: [{id, depends_on, status?, agent?, model?, attempts?, ms?, retried?}]
 * selected: 고른 단계 ID, onSelect(id)
 */
export function renderGraph(steps, { selected = null, onSelect = null, label = "단계 그래프" } = {}) {
  const g = layoutGraph(steps);
  const by = new Map(steps.map((st) => [st.id, st]));
  const svg = s("svg", {
    class: "graph",
    viewBox: `0 0 ${g.width} ${g.height}`,
    width: g.width,
    height: g.height,
    role: "group",
    "aria-label": label,
  });
  svg.append(
    s("defs", null, s("marker", { id: "arrow", viewBox: "0 0 8 8", refX: "7", refY: "4", markerWidth: "8", markerHeight: "8", orient: "auto-start-reverse" }, s("path", { d: "M0,0 L8,4 L0,8 z", class: "arrowhead" }))),
  );
  for (const e of g.edges) {
    const done = ["succeeded", "skipped_by_condition"].includes(by.get(e.from)?.status);
    svg.append(s("path", { d: e.path, class: ["edge", done ? "edge-done" : null], "marker-end": "url(#arrow)" }));
  }
  for (const n of g.nodes) {
    const st = by.get(n.id);
    const t = st.status ? tone(st.status) : "def";
    const node = s("g", {
      class: ["node", `t-${t}`, selected === n.id ? "selected" : null, onSelect ? "clickable" : null],
      transform: `translate(${n.x},${n.y})`,
      ...(onSelect ? { tabindex: "0", role: "button", "aria-pressed": selected === n.id ? "true" : "false" } : {}),
      "aria-label": `${n.id}${st.status ? ` ${STATUS_LABEL[st.status] ?? st.status}` : ""}`,
      dataset: { step: n.id },
    });
    node.append(s("rect", { class: "node-box", width: NODE_W, height: NODE_H, rx: "6" }));
    node.append(s("rect", { class: "node-bar", width: "6", height: NODE_H, rx: "3" }));
    node.append(s("text", { class: "node-title", x: "18", y: "24" }, clip(n.id, 22)));
    if (st.status) node.append(s("text", { class: "node-status", x: NODE_W - 12, y: "24", "text-anchor": "end" }, STATUS_LABEL[st.status] ?? st.status));
    const who = [st.agent, st.model].filter(Boolean).join(" ");
    const meta = [who || (st.status ? "에이전트 미정" : st.kind ?? ""), st.attempts ? `시도 ${st.attempts}` : "", st.ms ? fmtDuration(st.ms) : ""].filter(Boolean).join("   ");
    node.append(s("text", { class: "node-meta", x: "18", y: "50" }, clip(meta, 34)));
    if (st.retried) {
      node.append(s("g", { class: "retry-badge", transform: `translate(${NODE_W - 22},${NODE_H - 22})` }, s("circle", { r: "10", cx: "8", cy: "8" }), s("text", { x: "8", y: "12", "text-anchor": "middle" }, "↻"), s("title", null, "재시도·승격한 단계")));
    }
    if (onSelect) {
      node.addEventListener("click", () => onSelect(n.id));
      node.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          onSelect(n.id);
        }
      });
    }
    svg.append(node);
  }
  return h("div", { class: "graph-wrap" }, svg);
}
