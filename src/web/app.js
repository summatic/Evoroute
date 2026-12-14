// 대시보드 진입점: 경로 라우팅, API 호출(쿠키 세션 + CSRF), 실시간 연결, 화면 전환.

import { add, clear, h } from "./dom.js";
import { SESSION_KEY } from "./auth.js";
import { LiveStream } from "./live.js";

const viewEl = document.getElementById("view");
const connEl = document.getElementById("conn");
const toastEl = document.getElementById("toast");

/** API 오류. status 401이면 로그인 안내를 띄운다. */
export class ApiError extends Error {
  constructor(status, body) {
    super(body?.message ?? `요청 실패(${status})`);
    this.status = status;
    this.body = body;
  }
}

let csrf = null;
const proof = sessionStorage.getItem(SESSION_KEY);

async function request(method, path, body) {
  const headers = { accept: "application/json" };
  if (proof) headers["x-evoroute-session"] = proof;
  if (method !== "GET") {
    headers["content-type"] = "application/json";
    if (csrf) headers["x-evoroute-csrf"] = csrf;
  }
  const res = await fetch(path, { method, headers, credentials: "same-origin", cache: "no-store", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    if (res.status === 401) showLogin();
    throw new ApiError(res.status, data);
  }
  return data;
}

const api = {
  get: (path) => request("GET", path),
  post: (path, body = {}) => request("POST", path, body),
};

function toast(text, kind = "info") {
  toastEl.textContent = text;
  toastEl.className = `toast toast-${kind}`;
  toastEl.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (toastEl.hidden = true), 4000);
}

// ── 실시간 ──────────────────────────────────────────────

const CONN_TEXT = { connecting: "연결 중", live: "실시간", reconnecting: "다시 연결 중", closed: "끊김" };
const conn = { status: "connecting", reconnects: 0, lastSeq: null };

function drawConn() {
  connEl.className = `conn conn-${conn.status}`;
  const text = connEl.querySelector(".conn-text");
  const seq = conn.lastSeq !== null ? `  #${conn.lastSeq}` : "";
  text.textContent = `${CONN_TEXT[conn.status] ?? conn.status}${seq}`;
  connEl.title = `마지막 이벤트 ${conn.lastSeq ?? "없음"} · 다시 연결 ${conn.reconnects}회`;
}

let current = null; // 지금 화면의 { onEvent, onLog, onReconnect, dispose }
let pendingEvents = null;

const live = new LiveStream({
  url: `/api/stream?session=${encodeURIComponent(proof ?? "")}`,
  create: (url) => new EventSource(url, { withCredentials: true }),
  onStatus: (st) => {
    conn.status = st;
    drawConn();
  },
  onOpen: (reconnected) => {
    if (reconnected) conn.reconnects++;
    drawConn();
    // 연결 전·끊긴 사이의 변화는 다시 읽어 메운다(이벤트는 Last-Event-ID 다음부터 이어서 온다)
    current?.onReconnect?.(reconnected);
  },
  onEvent: (name, data) => {
    conn.lastSeq = live.lastSeq;
    drawConn();
    if (current) current.onEvent?.(name, data);
    else if (pendingEvents) {
      pendingEvents.push([name, data]);
      if (pendingEvents.length > 200) pendingEvents.shift();
    }
  },
  onLog: (chunk) => current?.onLog?.(chunk),
  // EventSource가 200이 아닌 응답으로 닫혔다: 세션이 끝났으면(401) 로그인 안내를 띄우고, 아니면 LiveStream이 ?after=로 다시 연다
  onClosed: () => void api.get("/api/session").catch(() => {}),
});
// ── 라우팅 ──────────────────────────────────────────────

const ROUTES = [
  [/^\/$/, "missions", () => import("./views/missions.js")],
  [/^\/m\/([^/]+)$/, "missions", () => import("./views/mission.js")],
  [/^\/sessions$/, "sessions", () => import("./views/sessions.js")],
  [/^\/stats$/, "stats", () => import("./views/stats.js")],
  [/^\/routing$/, "routing", () => import("./views/routing.js")],
  [/^\/workflows$/, "workflows", () => import("./views/workflows.js")],
  [/^\/workflows\/([^/]+)\/(\d+)$/, "workflows", () => import("./views/workflows.js")],
  [/^\/sms$/, "sms", () => import("./views/sms.js")],
  [/^\/alerts$/, "alerts", () => import("./views/alerts.js")],
];

export function navigate(path, { replace = false } = {}) {
  if (replace) history.replaceState(null, "", path);
  else history.pushState(null, "", path);
  void route();
}

let routeToken = 0;

async function route() {
  if (loginShown) return;
  const token = ++routeToken;
  const events = [];
  pendingEvents = events;
  current?.dispose?.();
  current = null;
  const path = location.pathname;
  const hit = ROUTES.find(([re]) => re.test(path));
  for (const a of document.querySelectorAll("[data-nav]")) a.setAttribute("aria-current", hit && a.dataset.nav === hit[1] ? "page" : "false");
  clear(viewEl);
  if (!hit) {
    pendingEvents = null;
    add(viewEl, h("section", { class: "page" }, h("h1", null, "없는 화면입니다"), h("p", null, h("a", { href: "/", "data-link": true }, "미션 목록으로 가기"))));
    return;
  }
  try {
    const params = hit[0].exec(path).slice(1).map(decodeURIComponent);
    const mod = await hit[2]();
    if (token !== routeToken) return;
    const ctx = { api, navigate, toast, params, query: new URLSearchParams(location.search), live, conn };
    const content = document.createDocumentFragment();
    const rendered = await mod.render(content, ctx);
    if (token !== routeToken) {
      rendered?.dispose?.();
      return;
    }
    add(viewEl, content);
    current = rendered;
    for (const [name, data] of events) current?.onEvent?.(name, data);
  } catch (e) {
    if (token !== routeToken) return;
    if (e instanceof ApiError && e.status === 401) return;
    add(clear(viewEl), h("section", { class: "page" }, h("h1", null, "화면을 그리지 못했습니다"), h("p", { class: "error" }, String(e.message ?? e))));
  } finally {
    if (token === routeToken) pendingEvents = null;
  }
}

document.addEventListener("click", (ev) => {
  const a = ev.target.closest?.("a[data-link]");
  if (!a || ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
  const href = a.getAttribute("href");
  if (!href?.startsWith("/") || href.startsWith("//")) return;
  ev.preventDefault();
  navigate(href);
});
window.addEventListener("popstate", () => void route());

// ── 로그인 ──────────────────────────────────────────────

let loginShown = false;
function showLogin() {
  if (loginShown) return;
  loginShown = true;
  ++routeToken;
  pendingEvents = null;
  sessionStorage.removeItem(SESSION_KEY);
  current?.dispose?.();
  current = null;
  live.stop();
  add(clear(viewEl),
    h(
      "section",
      { class: "page login" },
      h("h1", null, "이 브라우저는 아직 로그인하지 않았습니다"),
      h("ol", null, h("li", null, "데몬을 띄운 터미널에서 ", h("code", null, "evoroute dashboard"), "를 실행합니다."), h("li", null, "출력된 링크를 60초 안에 이 탭에서 엽니다. 링크는 한 번만 쓸 수 있고, 세션은 최대 12시간 동안 유지됩니다.")),
    ),
  );
}

async function boot() {
  drawConn();
  try {
    const sess = await api.get("/api/session");
    csrf = sess.csrf ?? null;
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return; // showLogin이 이미 그렸다
    add(clear(viewEl), h("section", { class: "page" }, h("h1", null, "데몬에 연결하지 못했습니다"), h("p", { class: "error" }, String(e.message ?? e))));
    return;
  }
  live.start();
  await route();
}

void boot();
