// DOM 도우미. 모든 글은 텍스트 노드(textContent)로만 넣는다. HTML 문자열을 해석하는 API는 쓰지 않는다.

const SVG_NS = "http://www.w3.org/2000/svg";
const URL_ATTRS = new Set(["href", "src", "action", "formaction", "xlink:href"]);

/** 같은 출처의 경로만 링크로 쓴다(javascript:, data:, 다른 호스트 차단) */
export function safeHref(v) {
  const s = String(v);
  return s.startsWith("/") && !s.startsWith("//") && !/[\\\r\n\t]/.test(s) ? s : "#";
}

function apply(el, attrs) {
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "on") {
      for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    } else if (k === "class") {
      el.setAttribute("class", Array.isArray(v) ? v.filter(Boolean).join(" ") : String(v));
    } else if (k === "dataset") {
      for (const [dk, dv] of Object.entries(v)) el.dataset[dk] = String(dv);
    } else if (k === "style") {
      for (const [sk, sv] of Object.entries(v)) el.style.setProperty(sk, String(sv));
    } else if (k.startsWith("on")) {
      throw new Error(`이벤트 처리기는 on: {…}으로만 붙입니다: ${k}`);
    } else {
      el.setAttribute(k, URL_ATTRS.has(k) ? safeHref(v) : v === true ? "" : String(v));
    }
  }
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === undefined || c === null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

/** HTML 요소 */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  apply(el, attrs);
  append(el, children);
  return el;
}

/** SVG 요소 */
export function s(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  apply(el, attrs);
  append(el, children);
  return el;
}

/** null·undefined·false를 건너뛰고 붙인다(Element.append는 null을 "null" 글자로 바꾼다) */
export function add(el, ...children) {
  append(el, children);
  return el;
}

export function clear(el) {
  while (el.firstChild) el.firstChild.remove();
  return el;
}

// ── 표시 형식 ───────────────────────────────────────────

export const STATUS_LABEL = {
  queued: "대기",
  running: "실행 중",
  succeeded: "성공",
  failed: "실패",
  canceled: "취소",
  aborted_limit: "상한 중단",
  waiting_quota: "한도 대기",
  waiting_input: "입력 대기",
  pending: "대기",
  ready: "준비",
  routing: "라우팅",
  verifying: "검증 중",
  retry_pending: "재시도 대기",
  skipped_by_condition: "조건 생략",
  upstream_failed: "앞 단계 실패",
  blocked: "막힘",
  preparing: "준비",
  launching: "시작 중",
  killing: "멈추는 중",
  lost: "유실",
  not_started: "시작 안 함",
};

/** 상태 → 색 묶음 이름(CSS의 --st-*) */
export function tone(status) {
  switch (status) {
    case "running":
    case "routing":
    case "verifying":
    case "launching":
    case "preparing":
      return "run";
    case "succeeded":
      return "ok";
    case "failed":
    case "upstream_failed":
    case "lost":
    case "blocked":
      return "bad";
    case "waiting_quota":
    case "waiting_input":
    case "retry_pending":
    case "killing":
      return "wait";
    case "canceled":
    case "aborted_limit":
      return "stop";
    case "skipped_by_condition":
      return "skip";
    default:
      return "idle";
  }
}

export function statusBadge(status) {
  return h("span", { class: ["badge", `t-${tone(status)}`], title: status }, STATUS_LABEL[status] ?? status);
}

export const REASON_LABEL = {
  first: "첫 시도",
  retry_same: "같은 에이전트로 재시도",
  escalate: "승격",
  transient_reroute: "일시 실패 우회",
};

const two = (n) => String(n).padStart(2, "0");

/** 오늘이면 시:분:초, 아니면 월/일 시:분 */
export function fmtTime(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  const now = new Date();
  const time = `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
  if (d.toDateString() === now.toDateString()) return time;
  return `${d.getMonth() + 1}/${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

export function fmtFull(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

export function fmtDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}초`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}분 ${two(sec % 60)}초`;
  return `${Math.floor(min / 60)}시간 ${two(min % 60)}분`;
}

/** 시작~끝(끝이 없으면 지금) */
export function span(start, end) {
  if (!start) return null;
  return (end ?? Date.now()) - start;
}

export function fmtAgo(ms) {
  if (!ms) return "";
  const d = Date.now() - ms;
  if (d < 5_000) return "방금";
  if (d < 60_000) return `${Math.floor(d / 1000)}초 전`;
  if (d < 3_600_000) return `${Math.floor(d / 60_000)}분 전`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)}시간 전`;
  return `${Math.floor(d / 86_400_000)}일 전`;
}

export function fmtPct(v) {
  return v === null || v === undefined ? "" : `${Math.round(Number(v) * 100)}%`;
}

export function fmtBytes(n) {
  if (n === null || n === undefined) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

/** 빈 상태 안내 */
export function empty(text, hint) {
  return h("div", { class: "empty" }, h("p", null, text), hint ? h("p", { class: "hint" }, hint) : null);
}

/** 정의 목록(dt/dd) */
export function facts(pairs) {
  return h(
    "dl",
    { class: "facts" },
    pairs.filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => [h("dt", null, k), h("dd", null, v)]),
  );
}

/**
 * 아주 작은 마크다운 → DOM(제목·목록·코드 블록·문단·인라인 코드). 모두 텍스트 노드로 만든다.
 * 최종 출력은 에이전트가 쓴 글이라 HTML로 해석하지 않는다.
 */
export function markdown(text) {
  const root = h("div", { class: "md" });
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  let list = null;
  let para = [];
  const flush = () => {
    if (para.length) root.append(h("p", null, inline(para.join(" "))));
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^```/.exec(line);
    if (fence) {
      flush();
      list = null;
      const body = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) body.push(lines[i]);
      root.append(h("pre", { class: "code" }, body.join("\n")));
      continue;
    }
    const head = /^(#{1,4})\s+(.*)$/.exec(line);
    if (head) {
      flush();
      list = null;
      root.append(h(`h${Math.min(6, head[1].length + 3)}`, null, inline(head[2])));
      continue;
    }
    const item = /^\s*(?:[-*]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      flush();
      if (!list) root.append((list = h("ul")));
      list.append(h("li", null, inline(item[1])));
      continue;
    }
    if (!line.trim()) {
      flush();
      list = null;
      continue;
    }
    list = null;
    para.push(line.trim());
  }
  flush();
  return root;
}

function inline(text) {
  const out = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(m[1] !== undefined ? h("code", null, m[1]) : h("strong", null, m[2]));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
