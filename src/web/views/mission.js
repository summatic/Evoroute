// 미션 상세(/m/:id): 요약, 단계 그래프, 선택한 단계 패널(시도 타임라인·라우팅 근거·검증·최종 출력·인계 메모·터미널 로그), 실시간 이벤트.

import { add, clear, empty, facts, fmtBytes, fmtDuration, fmtFull, fmtTime, h, markdown, REASON_LABEL, span, statusBadge, STATUS_LABEL } from "../dom.js";
import { renderGraph } from "../graph.js";
import { cleanTerm, debounce, LogBuffer } from "../live.js";

const ACTIVE = new Set(["queued", "running", "waiting_quota", "waiting_input"]);
const LIVE_ATTEMPT = new Set(["preparing", "launching", "running", "killing"]);
const SOURCE_LABEL = { slack: "Slack", web: "웹", cli: "CLI" };
const FEED_MAX = 200;

export async function render(root, ctx) {
  const id = ctx.params[0];
  let data = await ctx.api.get(`/api/missions/${encodeURIComponent(id)}`);
  let disposed = false;
  let selectedStep = ctx.query.get("step") ?? pickStep(data.steps);
  let selectedAttempt = null;
  let attemptData = null;
  let log = null; // { attemptId, buffer, pre, note }
  let tailBusy = false;
  let tailAgain = false;
  let headState;
  let attemptRequest = 0;
  let missionRequest = 0;

  const head = h("div", { class: "page-head" });
  const summary = h("div", { class: "summary" });
  const graphBox = h("div", { class: "graph-box" });
  const feed = h("ol", { class: "feed", "aria-label": "실시간 이벤트" });
  const feedNote = h("p", { class: "hint" }, "이 화면을 연 뒤 받은 이벤트입니다. 번호는 events.seq이고, 연결이 끊겼다 돌아오면 마지막 번호 다음부터 이어서 받습니다.");
  const stepHead = h("div", { class: "panel-head" });
  const timeline = h("ol", { class: "timeline", "aria-label": "시도 타임라인" });
  const detail = h("div", { class: "attempt-detail" });
  const logBox = h("div", { class: "log-box" });
  const panel = h("aside", { class: "panel", "aria-label": "단계 패널" }, stepHead, timeline, detail, logBox);

  add(root,
    h(
      "section",
      { class: "page mission" },
      h("p", { class: "crumb" }, h("a", { href: "/", "data-link": true }, "미션 목록")),
      head,
      summary,
      h("div", { class: "mission-body" }, h("div", { class: "mission-main" }, h("h2", null, "단계 그래프"), graphBox, h("h2", null, "실시간 이벤트"), feedNote, feed), panel),
    ),
  );

  // ── 머리·요약 ───────────────────────────────────────────

  function drawHead() {
    const m = data.mission;
    const state = `${m.status}:${m.cancel_requested_at}`;
    if (headState === state) return;
    headState = state;
    add(clear(head),
      h("h1", null, m.title ?? m.id, " ", statusBadge(m.status)),
      h("div", { class: "actions" }, cancelButton(m), rerunButton(m)),
    );
    if (m.title) add(head, h("p", { class: "sub id" }, m.id));
  }

  function cancelButton(m) {
    if (!ACTIVE.has(m.status)) return null;
    if (m.cancel_requested_at) return h("span", { class: "muted" }, "취소 요청됨");
    if (m.workflow_id === "adhoc") return null; // one-shot은 취소 API를 지원하지 않는다
    let armed = false;
    let timer = null;
    const b = h("button", { type: "button", class: "btn danger" }, "미션 취소");
    b.addEventListener("click", async () => {
      if (!armed) {
        armed = true;
        b.textContent = "한 번 더 누르면 취소합니다";
        timer = setTimeout(() => {
          armed = false;
          b.textContent = "미션 취소";
        }, 4000);
        return;
      }
      clearTimeout(timer);
      b.disabled = true;
      try {
        const r = await ctx.api.post(`/api/missions/${encodeURIComponent(id)}/cancel`, {});
        ctx.toast(r.status === "canceled" ? "미션을 취소했습니다." : "취소를 요청했습니다. 실행 중인 시도를 멈추고 닫습니다.");
        void reload();
      } catch (e) {
        ctx.toast(`취소하지 못했습니다: ${e.message}`, "error");
        b.disabled = false;
      }
    });
    return b;
  }

  function rerunButton(m) {
    if (m.workflow_id === "adhoc") return null;
    const b = h("button", { type: "button", class: "btn" }, "다시 실행");
    b.title = "같은 워크플로우·버전·입력으로 새 미션을 접수합니다";
    b.addEventListener("click", async () => {
      b.disabled = true;
      try {
        const r = await ctx.api.post(`/api/missions/${encodeURIComponent(id)}/rerun`, {});
        ctx.toast(`새 미션 ${r.id}을 접수했습니다.`);
        ctx.navigate(`/m/${encodeURIComponent(r.id)}`);
      } catch (e) {
        ctx.toast(`다시 실행하지 못했습니다: ${e.message}`, "error");
        b.disabled = false;
      }
    });
    return b;
  }

  function drawSummary() {
    const m = data.mission;
    const attempts = data.steps.reduce((n, st) => n + st.attempts.length, 0);
    const inputs = Object.entries(m.inputs ?? {});
    add(clear(summary),
      facts([
        ["상태", STATUS_LABEL[m.status] ?? m.status],
        ["종료 사유", m.end_reason],
        ["워크플로우", m.workflow_id === "adhoc" ? "one-shot" : `${m.workflow_id} v${m.workflow_ver}`],
        ["총 시도", String(attempts)],
        ["소요", m.started_at ? fmtDuration(span(m.started_at, m.finished_at)) : ""],
        ["접수", fmtFull(m.created_at)],
        ["시작 경로", SOURCE_LABEL[m.source] ?? m.source],
        ["대기열", m.queue_position ? `${m.queue_position}번째` : ""],
        ["Slack 스레드", m.slack_channel ? `${m.slack_channel} / ${m.slack_thread_ts ?? ""}` : ""],
        ["요청자", m.requested_by],
      ]),
      inputs.length
        ? h("div", { class: "inputs" }, h("h2", null, "입력"), h("dl", { class: "facts inputs-list" }, inputs.map(([k, v]) => [h("dt", null, k), h("dd", null, h("pre", { class: "value" }, String(v)))])))
        : null,
    );
  }

  // ── 그래프 ─────────────────────────────────────────────

  function drawGraph() {
    const nodes = data.steps.map((st) => {
      const last = st.attempts[st.attempts.length - 1];
      return {
        id: st.step_id,
        depends_on: st.depends_on,
        status: st.status,
        kind: st.kind,
        agent: last?.agent,
        model: last?.model_resolved ?? last?.model,
        attempts: st.attempts.length,
        ms: st.started_at ? span(st.started_at, st.finished_at) : null,
        retried: st.attempts.length > 1,
      };
    });
    add(clear(graphBox), renderGraph(nodes, { selected: selectedStep, onSelect: selectStep, label: `${id} 단계 그래프` }));
  }

  function selectStep(stepId) {
    if (selectedStep === stepId) return;
    selectedStep = stepId;
    selectedAttempt = null;
    history.replaceState(null, "", `/m/${encodeURIComponent(id)}?step=${encodeURIComponent(stepId)}`);
    drawGraph();
    drawPanel();
  }

  // ── 단계 패널 ───────────────────────────────────────────

  function drawPanel() {
    const st = data.steps.find((x) => x.step_id === selectedStep);
    clear(stepHead);
    clear(timeline);
    if (!st) {
      add(stepHead, empty("단계를 고르면 시도와 검증, 출력, 로그를 보여 줍니다."));
      clear(detail);
      dropLog();
      return;
    }
    add(stepHead,
      h("h2", null, st.step_id, " ", statusBadge(st.status)),
      facts([
        ["종류", st.kind],
        ["의존", st.depends_on.length ? st.depends_on.join(", ") : "없음"],
        ["시도", String(st.attempts_used ?? st.attempts.length)],
        ["소요", st.started_at ? fmtDuration(span(st.started_at, st.finished_at)) : ""],
        ["작업 폴더", st.workspace],
      ]),
      st.output_summary ? h("p", { class: "output-summary" }, st.output_summary) : null,
    );
    if (!st.attempts.length) {
      add(timeline, h("li", { class: "timeline-empty" }, st.status === "pending" || st.status === "ready" ? "아직 시도하지 않았습니다." : "시도 기록이 없습니다."));
      clear(detail);
      dropLog();
      return;
    }
    if (!selectedAttempt || !st.attempts.some((a) => a.id === selectedAttempt)) selectedAttempt = st.attempts[st.attempts.length - 1].id;
    for (const a of st.attempts) {
      const ms = a.started_at ? span(a.started_at, a.finished_at) : null;
      const item = h(
        "li",
        { class: ["attempt", a.id === selectedAttempt ? "selected" : null] },
        h(
          "button",
          { type: "button", class: "attempt-btn", "aria-pressed": a.id === selectedAttempt ? "true" : "false" },
          h("span", { class: "attempt-seq" }, `#${a.seq}`),
          h("span", { class: "attempt-who" }, [a.agent, a.model_resolved ?? a.model].filter(Boolean).join(" ")),
          statusBadge(a.status),
          h("span", { class: "attempt-reason" }, REASON_LABEL[a.reason] ?? a.reason),
          ms !== null ? h("span", { class: "attempt-time" }, fmtDuration(ms)) : null,
          a.fail_class ? h("span", { class: "attempt-fail" }, a.fail_class) : null,
          a.fail_signature ? h("span", { class: "attempt-sig", title: a.fail_signature }, a.fail_signature) : null,
        ),
      );
      item.querySelector("button").addEventListener("click", () => {
        selectedAttempt = a.id;
        drawPanel();
      });
      add(timeline, item);
    }
    void loadAttempt();
  }

  async function loadAttempt() {
    const aid = selectedAttempt;
    if (!aid) return;
    const request = ++attemptRequest;
    const r = await ctx.api.get(`/api/attempts/${encodeURIComponent(aid)}`).catch((e) => ({ error: e }));
    if (disposed || request !== attemptRequest || aid !== selectedAttempt) return;
    if (r.error) {
      add(clear(detail), h("p", { class: "error" }, `시도를 읽지 못했습니다: ${r.error.message}`));
      return;
    }
    const wasLive = attemptData?.attempt.id === aid && LIVE_ATTEMPT.has(attemptData.attempt.status);
    attemptData = r;
    drawAttempt();
    if (!log || log.attemptId !== aid) openLog(aid);
    else if (wasLive && !LIVE_ATTEMPT.has(r.attempt.status)) void fetchTail(); // 끝난 시도는 마지막까지 다시 읽는다
  }

  function drawAttempt() {
    const r = attemptData;
    const a = r.attempt;
    const route = r.route_decision;
    add(clear(detail),
      h("h3", null, `시도 #${a.seq}`),
      facts([
        ["에이전트", [a.agent, a.model].filter(Boolean).join(" ")],
        ["실제 모델", a.model_resolved],
        ["이유", REASON_LABEL[a.reason] ?? a.reason],
        ["결과", STATUS_LABEL[a.status] ?? a.status],
        ["실패 분류", a.fail_class],
        ["실패 시그니처", a.fail_signature],
        ["종료 코드", a.exit_code === null || a.exit_code === undefined ? "" : String(a.exit_code)],
        ["시작", fmtFull(a.started_at)],
        ["끝", fmtFull(a.finished_at)],
        ["tmux", a.tmux_target],
      ]),
      h("h3", null, "라우팅 근거"),
      route
        ? facts([
            ["결정", route.decided_by],
            ["범주", [route.category, route.difficulty].filter(Boolean).join(" / ")],
            ["선택", [route.chosen_agent, route.chosen_model].filter(Boolean).join(" ")],
            ["후보", Array.isArray(route.candidates) ? route.candidates.map((c) => (c && typeof c === "object" ? c.agent ?? JSON.stringify(c) : String(c))).join(", ") : JSON.stringify(route.candidates)],
            ["확률", route.propensity !== null && route.propensity !== undefined ? String(route.propensity) : ""],
          ])
        : h("p", { class: "muted" }, "이 시도에는 라우팅 결정 기록이 없습니다. 사다리 순서로 골랐습니다."),
      h("h3", null, "검증"),
      r.verifications.length
        ? h(
            "ul",
            { class: "checks" },
            r.verifications.map((v) =>
              h("li", { class: ["check", `v-${v.verdict}`] }, h("span", { class: "verdict" }, v.verdict), h("span", { class: "check-type" }, v.type), v.reruns ? h("span", { class: "muted" }, `재실행 ${v.reruns}회`) : null, v.evidence ? h("pre", { class: "evidence" }, v.evidence) : null),
            ),
          )
        : h("p", { class: "muted" }, LIVE_ATTEMPT.has(a.status) ? "실행이 끝나면 검증합니다." : "검증 기록이 없습니다."),
      h("h3", null, "최종 출력"),
      r.final_output?.text
        ? h("div", { class: "final" }, markdown(r.final_output.text), r.final_output.truncated ? h("p", { class: "hint" }, `표시용 사본입니다(전체 ${fmtBytes(r.final_output.bytes)}). 전문은 run 폴더의 final.md에 있습니다.`) : null)
        : h("p", { class: "muted" }, LIVE_ATTEMPT.has(a.status) ? "아직 출력이 없습니다." : "최종 출력이 없습니다."),
      r.diff ? h("details", null, h("summary", null, "변경 사항"), h("pre", { class: "value" }, r.diff)) : null,
      a.handoff_md ? [h("h3", null, "인계 메모"), h("div", { class: "final" }, markdown(a.handoff_md))] : null,
      r.artifacts.length ? h("p", { class: "hint" }, `산출물: ${r.artifacts.map((x) => `${x.kind} ${fmtBytes(x.bytes)}`).join(", ")}`) : null,
    );
  }

  // ── 터미널 로그(실행 중이면 실시간) ─────────────────────────

  function dropLog() {
    log = null;
    clear(logBox);
  }

  function openLog(aid) {
    const pre = h("pre", { class: "term", tabindex: "0", "aria-label": "터미널 로그 끝부분" });
    const note = h("p", { class: "hint" });
    log = { attemptId: aid, buffer: new LogBuffer(), pre, note, duringTail: null };
    add(clear(logBox), h("h3", null, "터미널 로그"), note, pre);
    void fetchTail();
  }

  async function fetchTail() {
    if (!log) return;
    if (tailBusy) {
      tailAgain = true; // 읽는 중에 생긴 빈틈은 끝난 뒤 한 번 더 읽어 메운다
      return;
    }
    tailBusy = true;
    const cur = log;
    cur.duringTail = [];
    try {
      const t = await ctx.api.get(`/api/attempts/${encodeURIComponent(cur.attemptId)}/log?tail=500`);
      if (disposed || log !== cur) return;
      if (t.unavailable) {
        cur.note.dataset.auto = "0";
        cur.note.textContent = t.unavailable;
      } else {
        cur.note.dataset.auto = "1";
        cur.buffer.reset(t);
        // 조회 이후 응답이 도착하기 전에 붙인 조각도 이어 붙인다.
        for (const chunk of cur.duringTail) if (cur.buffer.append(chunk) === "gap") tailAgain = true;
      }
      drawLog();
    } catch (e) {
      if (log === cur) cur.note.textContent = `로그를 읽지 못했습니다: ${e.message}`;
    } finally {
      cur.duringTail = null;
      tailBusy = false;
      if (tailAgain && !disposed) {
        tailAgain = false;
        void fetchTail();
      }
    }
  }

  function drawLog() {
    if (!log) return;
    const running = attemptData && LIVE_ATTEMPT.has(attemptData.attempt.status);
    const atBottom = log.pre.scrollHeight - log.pre.scrollTop - log.pre.clientHeight < 40;
    log.pre.textContent = cleanTerm(log.buffer.text) || "(비어 있음)";
    if (!log.note.textContent || log.note.dataset.auto === "1") {
      log.note.dataset.auto = "1";
      log.note.textContent = `${running ? "실행 중: 새 출력이 바로 붙습니다." : "끝난 시도의 마지막 500줄입니다."} 바이트 ${log.buffer.start}–${log.buffer.end ?? 0}`;
    }
    if (atBottom || running) log.pre.scrollTop = log.pre.scrollHeight;
  }

  // ── 실시간 이벤트 목록 ──────────────────────────────────────

  function addFeed(name, ev) {
    const item = h(
      "li",
      { class: ["feed-item", `f-${name.split(".")[0]}`] },
      h("span", { class: "feed-seq" }, `#${ev.seq}`),
      h("span", { class: "feed-time" }, fmtTime(ev.at)),
      h("span", { class: "feed-type" }, ev.type),
      ev.step_id ? h("span", { class: "feed-step" }, ev.step_id) : null,
      ev.truncated ? h("span", { class: "muted" }, "(본문 생략)") : null,
    );
    feed.prepend(item);
    while (feed.childElementCount > FEED_MAX) feed.lastElementChild.remove();
  }

  // ── 다시 읽기 ──────────────────────────────────────────

  async function reload() {
    const request = ++missionRequest;
    const next = await ctx.api.get(`/api/missions/${encodeURIComponent(id)}`);
    if (disposed || request !== missionRequest) return;
    data = next;
    drawHead();
    drawSummary();
    drawGraph();
    drawPanel();
  }
  const reloadSoon = debounce(() => void reload().catch(() => {}), 250);
  const attemptSoon = debounce(() => void loadAttempt(), 400);

  drawHead();
  drawSummary();
  drawGraph();
  drawPanel();

  return {
    onEvent(name, ev) {
      if (ev.mission_id !== id) return;
      addFeed(name, ev);
      reloadSoon();
      if (ev.attempt_id && ev.attempt_id === selectedAttempt) attemptSoon();
    },
    onLog(chunk) {
      if (!log || chunk.attempt_id !== log.attemptId) return;
      if (log.duringTail) {
        if (log.duringTail.length < 500) log.duringTail.push(chunk);
        else tailAgain = true;
      }
      const r = log.buffer.append(chunk);
      if (r === "appended") drawLog();
      else if (r === "gap" || (r === "pending" && !tailBusy)) void fetchTail();
    },
    onReconnect() {
      reloadSoon();
      if (log) void fetchTail();
    },
    dispose() {
      disposed = true;
      reloadSoon.cancel();
      attemptSoon.cancel();
    },
  };
}

/** 처음 보여 줄 단계: 실행 중 → 실패 → 마지막으로 시도한 단계 → 첫 단계 */
function pickStep(steps) {
  const by = (pred) => steps.find(pred)?.step_id;
  return (
    by((s) => ["running", "verifying", "routing", "retry_pending", "waiting_quota", "waiting_input"].includes(s.status)) ??
    by((s) => s.status === "failed") ??
    [...steps].reverse().find((s) => s.attempts.length)?.step_id ??
    steps[0]?.step_id ??
    null
  );
}
