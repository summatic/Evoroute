import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type AttemptFact, decideRetry, stepLadder } from "../src/engine/retry.js";
import { stripAnsi } from "../src/engine/handoff.js";
import { MAX_TRANSIENT_REROUTES } from "../src/workflow/types.js";

const R = { max_attempts: 3, same_agent_retries: 1, max_transient_reroutes: 3 };
let n = 0;
function f(agent: string, reason: string, failClass: string, sig: string | null = `${failClass}:x`): AttemptFact {
  n++;
  return { id: `a_${n}`, seq: n, agent, reason, failClass, failSignature: sig };
}

describe("재시도·승격 판단 (설계 5.3)", () => {
  const ladder = ["agy", "codex", "claude"];

  it("처음 보는 시그니처 → 같은 에이전트, 반복 → 다음 칸, 다른 에이전트에서 또 같은 시그니처 → failed", () => {
    const h: AttemptFact[] = [f("agy", "first", "verify", "S")];
    assert.deepEqual(decideRetry(h, ladder, { ...R, max_attempts: 9 }), { action: "retry_same", nextAgent: "agy" });
    h.push(f("agy", "retry_same", "verify", "S"));
    assert.deepEqual(decideRetry(h, ladder, { ...R, max_attempts: 9 }), { action: "escalate", nextAgent: "codex" });
    h.push(f("codex", "escalate", "verify", "S"));
    assert.deepEqual(decideRetry(h, ladder, { ...R, max_attempts: 9 }), { action: "fail", why: "same_signature_cross_agent" });
  });

  it("새 시그니처라도 same_agent_retries를 다 쓰면 승격, 시도 예산을 다 쓰면 failed", () => {
    const h = [f("agy", "first", "verify", "S1"), f("agy", "retry_same", "exit_nonzero", "S2")];
    assert.deepEqual(decideRetry(h, ladder, R), { action: "escalate", nextAgent: "codex" });
    h.push(f("codex", "escalate", "timeout", "S3"));
    assert.deepEqual(decideRetry(h, ladder, R), { action: "fail", why: "attempt_budget" });
  });

  it("사다리 끝이면 ladder_exhausted", () => {
    const h = [f("claude", "first", "verify", "S1")];
    assert.deepEqual(decideRetry(h, ladder, { ...R, same_agent_retries: 0 }), { action: "fail", why: "ladder_exhausted" });
  });

  it("로그인 화면(blocked)은 바로 failed", () => {
    assert.deepEqual(decideRetry([f("agy", "first", "blocked")], ladder, R), { action: "fail", why: "sign_in" });
  });

  it("일시적 실패는 다른 에이전트로 번갈아 넘기되 단계당 3회까지 (R-8), 시도 예산은 쓰지 않는다", () => {
    const two = ["fake", "fake-arg"];
    const h: AttemptFact[] = [f("fake", "first", "limited")];
    const seen: string[] = [];
    for (;;) {
      const d = decideRetry(h, two, { ...R, max_attempts: 1 });
      if (d.action !== "transient_reroute") {
        assert.deepEqual(d, { action: "fail", why: "transient_reroute_limit" });
        break;
      }
      seen.push(d.nextAgent);
      h.push(f(d.nextAgent, "transient_reroute", "limited"));
    }
    assert.deepEqual(seen, ["fake-arg", "fake", "fake-arg"]);
    assert.equal(h.length, 4);
  });

  it("일시적 실패 후 일의 실패는 예산을 처음부터 센다", () => {
    const h = [f("agy", "first", "lost"), f("codex", "transient_reroute", "verify", "S")];
    assert.deepEqual(decideRetry(h, ladder, { ...R, max_attempts: 2 }), { action: "retry_same", nextAgent: "codex" });
  });

  it("사다리에 에이전트가 하나뿐이면 일시적 실패는 같은 에이전트로, 상한 3회는 그대로", () => {
    const h: AttemptFact[] = [f("agy", "first", "launch")];
    for (let i = 1; i <= 3; i++) {
      assert.deepEqual(decideRetry(h, ["agy"], R), { action: "transient_reroute", nextAgent: "agy", transientCount: i });
      h.push(f("agy", "transient_reroute", "launch"));
    }
    assert.deepEqual(decideRetry(h, ["agy"], R), { action: "fail", why: "transient_reroute_limit" });
  });

  it("8: 일시적 실패로 끝난 retry_same은 same_agent_retries를 쓰지 않는다(섞인 이력)", () => {
    // A 첫 검증 실패 → A retry_same이 한도에 걸림 → B로 재라우팅되어 새 시그니처로 실패 → B 같은 에이전트 재시도
    const h = [f("agy", "first", "verify", "S1"), f("agy", "retry_same", "limited"), f("codex", "transient_reroute", "verify", "S2")];
    assert.deepEqual(decideRetry(h, ladder, R), { action: "retry_same", nextAgent: "codex" });
    // 일의 실패로 끝난 retry_same은 그대로 센다
    const h2 = [f("agy", "first", "verify", "S1"), f("agy", "retry_same", "verify", "S2")];
    assert.deepEqual(decideRetry(h2, ladder, R), { action: "escalate", nextAgent: "codex" });
  });

  it(`4: 상한 값이 MAX_TRANSIENT_REROUTES(${MAX_TRANSIENT_REROUTES})를 넘어 들어와도 상한에서 멈춘다`, () => {
    const h: AttemptFact[] = [];
    for (let i = 0; i <= MAX_TRANSIENT_REROUTES; i++) h.push(f("agy", i ? "transient_reroute" : "first", "lost"));
    assert.deepEqual(decideRetry(h, ["agy"], { ...R, max_transient_reroutes: 99 }), { action: "fail", why: "transient_reroute_limit" });
  });

  it("route.prefer가 사다리 순서보다 먼저이고, 미션 사다리에 없는 에이전트는 뺀다", () => {
    assert.deepEqual(stepLadder(["claude", "codex"], ladder), ["claude", "codex", "agy"]);
    assert.deepEqual(stepLadder(["claude"], ["agy"]), ["agy"]);
    assert.deepEqual(stepLadder([], ladder), ladder);
  });

  it("term.log 제어 문자 제거", () => {
    assert.equal(stripAnsi("\x1b[31m빨강\x1b[0m\r\n\x1b]0;title\x07끝"), "빨강\n끝");
  });
});
