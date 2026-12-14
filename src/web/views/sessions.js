// 세션(/sessions): 지금 살아 있는 tmux 창(수거 전 attempt). 에이전트·상태·마지막 활동·화면 끝부분·attach 명령 복사.

import { add, clear, empty, fmtAgo, fmtDuration, h, span, statusBadge } from "../dom.js";
import { cleanTerm, debounce } from "../live.js";

export async function render(root, ctx) {
  let disposed = false;
  const list = h("div", { class: "sessions" });
  const health = h("p", { class: "sub" });
  add(root, h("section", { class: "page" }, h("div", { class: "page-head" }, h("h1", null, "세션"), health), list));

  async function load() {
    const [r, hp] = await Promise.all([ctx.api.get("/api/sessions"), ctx.api.get("/api/health").catch(() => null)]);
    if (disposed) return;
    if (hp) health.textContent = `데몬 pid ${hp.pid ?? "?"}, 실행 ${hp.queue?.running ?? 0}건, 대기 ${hp.queue?.queued ?? 0}건, 동시 실행 ${hp.concurrency ?? 1}`;
    clear(list);
    if (!r.sessions.length) {
      add(list, empty("지금 열린 에이전트 창이 없습니다.", "미션이 단계를 실행하면 tmux 창이 여기에 나타나고, 수거되면 사라집니다."));
      return;
    }
    for (const x of r.sessions) add(list, card(x));
  }

  function card(x) {
    const copy = h("button", { type: "button", class: "btn ghost small" }, "attach 명령 복사");
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(x.attach);
        ctx.toast("attach 명령을 복사했습니다.");
      } catch {
        ctx.toast("복사하지 못했습니다. 명령을 직접 선택해 복사하세요.", "error");
      }
    });
    const pre = h("pre", { class: "term small" }, cleanTerm(x.preview).split("\n").slice(-14).join("\n") || "(아직 출력 없음)");
    return h(
      "article",
      { class: "session-card" },
      h(
        "header",
        null,
        h("h2", null, h("a", { href: `/m/${encodeURIComponent(x.mission_id)}?step=${encodeURIComponent(x.step_id)}`, "data-link": true }, x.title ?? x.mission_id)),
        statusBadge(x.status),
      ),
      h(
        "dl",
        { class: "facts compact" },
        h("dt", null, "단계"),
        h("dd", null, `${x.step_id} #${x.seq}`),
        h("dt", null, "에이전트"),
        h("dd", null, [x.agent, x.model].filter(Boolean).join(" ")),
        h("dt", null, "실행"),
        h("dd", null, x.started_at ? fmtDuration(span(x.started_at)) : ""),
        h("dt", null, "마지막 활동"),
        h("dd", null, `${fmtAgo(x.last_event_at)}${x.last_event ? ` (${x.last_event})` : ""}`),
      ),
      pre,
      x.attach ? h("div", { class: "attach" }, h("code", null, x.attach), copy) : null,
    );
  }

  const refresh = debounce(() => void load().catch(() => {}), 400);
  await load();
  const timer = setInterval(refresh, 10_000);
  return {
    onEvent: (name) => {
      if (name === "attempt.state" || name === "mission.updated") refresh();
    },
    onReconnect: () => refresh(),
    dispose: () => {
      disposed = true;
      clearInterval(timer);
      refresh.cancel();
    },
  };
}
