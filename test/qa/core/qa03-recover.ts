import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { healthStatus } from "../support/http.js";
import { attemptsOf, countEvents, firstSeq, missionStatus } from "../support/queries.js";
import { realTool, waitUntil, sleep, within, type QaDaemon, type QaSandbox } from "../support/sandbox.js";

/**
 * QA03 · 중단·회수·슬롯 양도(종합 §5).
 * 실제 데몬·CLI 프로세스를 죽이고 다시 띄워 확인한다(모두 가짜 에이전트, 샌드박스 홈).
 *  A) 가짜 장시간 미션 도중 데몬 SIGKILL → recover는 아직 도는 attempt를 건드리지 않고, 재기동이 같은 attempt를 이어 끝낸다.
 *  B) 검증 종료 기록(SQLite)이 실패하면 데몬은 멈추지 않고 오류로 남기며(F09), 재기동이 열린 그룹을 정리한 뒤 검증부터 이어 간다.
 *  C) 검증 명령이 도는 중 데몬 SIGKILL → 취소 요청 → 그룹 상태를 확인할 수 없게(PATH 앞 스텁 pgrep) 하면 슬롯을 지키고(F01),
 *     확인된 뒤에는 열린 그룹을 정리한 다음 취소를 종결해 뒤 미션에 슬롯을 넘긴다(F03). 데몬 재기동 경로와
 *     다른 미션이 슬롯을 요구하는 `evoroute run` 경로(Engine.recoverSlot)를 각각 실행한다.
 * 단위·기능 테스트(process-group·verify-finish-record·orphan-cancel)에만 남는 것: pgrep 오류 코드·출력 형식별 판정 표,
 * PID 재사용·시작 시각 기록 부재의 그룹 정리 판정, 취소와 마감 초과가 겹친 우선순위.
 */

const ECHO = `id: qa-echo
version: 1
inputs:
  msg: { type: string, required: true }
steps:
  - id: say
    prompt: "SAY {{inputs.msg}}"
    verify: [output_nonempty]
`;

const GATED = `id: qa-gated
version: 1
inputs:
  gate: { type: string, required: true }
defaults:
  timeout_minutes: 2
steps:
  - id: work
    prompt: |
      GATE {{inputs.gate}}
      SAY gated
    verify: [output_nonempty]
`;

const FINISH = `id: qa-finish
version: 1
steps:
  - id: first
    prompt: SAY first
    verify: [{type: command, run: "echo run >> log.txt"}]
`;

/** 검증 명령이 게이트 파일이 생길 때까지 도는 워크플로우(취소 대상 고아를 만든다). */
const orphanWorkflow = (id: string, gate: string) => `id: ${id}
version: 1
steps:
  - id: first
    prompt: SAY first
    verify: [{type: command, run: "while [ ! -f ${gate} ]; do sleep 0.1; done; echo checked >> verified"}]
  - {id: next, depends_on: [first], prompt: SAY next}
`;

function register(sb: QaSandbox, name: string, yaml: string): void {
  const file = path.join(sb.root, `${name}.yaml`);
  fs.writeFileSync(file, yaml);
  const r = sb.cli(["workflow", "add", file]);
  assert.equal(r.code, 0, r.err + r.out);
}

function submit(sb: QaSandbox, workflow: string, ...inputs: string[]): string {
  const r = sb.cli(["submit", workflow, ...inputs.flatMap((i) => ["--input", i])]);
  assert.equal(r.code, 0, r.err + r.out);
  const id = /접수 (m_\d+_\d+)/.exec(r.out)?.[1];
  assert.ok(id, r.out);
  return id;
}

function groupGone(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

const groupAlive = (pgid: number) => !groupGone(pgid);

async function crashDaemon(d: QaDaemon): Promise<void> {
  await d.stop("SIGKILL");
}

export async function qa03(sb: QaSandbox): Promise<void> {
  register(sb, "qa-echo", ECHO);
  register(sb, "qa-gated", GATED);
  register(sb, "qa-finish", FINISH);
  const db = sb.db();
  const why = (d: { output(): string }) => () => sb.redact(d.output());

  // pgrep 스텁: 실패 표지 파일이 있으면 오류로 끝나 그룹 상태를 확인할 수 없게 하고, 없으면 실제 pgrep에 넘긴다.
  const pgrepFail = path.join(sb.root, "pgrep-fails");
  sb.writeStub("pgrep", `#!/bin/sh\nif [ -e "${pgrepFail}" ]; then echo "pgrep: injected failure" >&2; exit 3; fi\nexec "${realTool("pgrep")}" "$@"\n`);

  // ── A) 데몬 중단 → recover → 같은 attempt 잇기 ─────────────────────────────
  {
    const gate = path.join(sb.root, "gate-a");
    const a = submit(sb, "qa-gated", `gate=${gate}`);
    const b = submit(sb, "qa-echo", "msg=after-a");
    const first = await sb.startDaemon("daemon-a1");
    await waitUntil("A attempt 실행 중", () => attemptsOf(db, a, "work")[0]?.status === "running", { why: why(first) });
    const victim = attemptsOf(db, a, "work")[0]!.id;
    await crashDaemon(first);
    assert.equal(missionStatus(db, a), "running");
    assert.equal(missionStatus(db, b), "queued", "죽은 데몬은 B를 꺼내지 않았다");
    // recover는 아직 도는 attempt를 건드리지 않는다(창 안의 attempt는 계속 돈다).
    const rec = sb.cli(["recover"]);
    assert.equal(rec.code, 0, rec.err);
    assert.match(rec.out, new RegExp(`^${victim}\\tstill_running$`, "m"));
    assert.equal(attemptsOf(db, a, "work")[0]!.collected_at, null);
    fs.writeFileSync(gate, "");
    const second = await sb.startDaemon("daemon-a2");
    await waitUntil("A·B 성공", () => missionStatus(db, a) === "succeeded" && missionStatus(db, b) === "succeeded", { timeoutMs: 60_000, why: why(second) });
    assert.deepEqual(attemptsOf(db, a, "work").map((x) => x.id), [victim], "같은 단계에 새 attempt를 만들지 않는다");
    assert.equal(countEvents(db, { attempt: victim }, "attempt.launching"), 1, "죽기 전에 연 창을 다시 열지 않는다");
    assert.equal(countEvents(db, { attempt: victim }, "attempt.collected"), 1);
    assert.ok(firstSeq(db, a, "mission.lease_reclaimed"), "죽은 데몬의 미션 실행권을 회수했다");
    assert.ok(firstSeq(db, b, "mission.started")! > firstSeq(db, a, "mission.succeeded")!, "이어 가기가 끝난 뒤에 다음 미션");
    assert.equal((await second.stop("SIGTERM")).code, 0);
    sb.note("A 데몬 중단·재기동", `${a}: 같은 attempt ${victim} 이어 감, 창 1회·수거 1회`);
  }

  // ── B) 검증 종료 기록 실패: 데몬은 오류로 남기고 살아 있고, 재기동이 열린 그룹을 정리한 뒤 이어 간다 ──
  {
    db.exec(`CREATE TRIGGER qa_fail_finish BEFORE INSERT ON events WHEN NEW.type='verify.command_finished'
             BEGIN SELECT RAISE(ABORT, 'disk I/O error (qa 주입)'); END`);
    const m = submit(sb, "qa-finish");
    const d = await sb.startDaemon("daemon-b1");
    await waitUntil("종료 기록 실패가 데몬 로그에 남음", () => /실행 중 오류.*qa 주입/.test(d.output()), { timeoutMs: 40_000, why: why(d) });
    assert.ok(d.alive(), "데몬은 멈추지 않는다");
    const row = db.prepare("SELECT status, runner_token FROM missions WHERE id=?").get(m) as { status: string; runner_token: string | null };
    assert.deepEqual({ ...row }, { status: "running", runner_token: null }, "실행권은 놓았고 미션은 이어 갈 수 있다");
    assert.equal(countEvents(db, { mission: m }, "verify.command_started"), 1);
    assert.equal(countEvents(db, { mission: m }, "verify.command_finished"), 0);
    assert.equal(countEvents(db, { mission: m }, "verify.result"), 0, "검증 결과는 적지 않았다");
    assert.equal((await d.stop("SIGTERM")).code, 0);
    db.exec("DROP TRIGGER qa_fail_finish");
    const again = await sb.startDaemon("daemon-b2");
    await waitUntil("검증부터 이어 미션 성공", () => missionStatus(db, m) === "succeeded", { timeoutMs: 40_000, why: why(again) });
    const reaped = db.prepare("SELECT seq, data_json FROM events WHERE mission_id=? AND type='verify.command_reaped'").all(m) as { seq: number; data_json: string }[];
    assert.equal(reaped.length, 1, "열린 그룹을 한 번 대조·정리했다");
    assert.equal((JSON.parse(reaped[0]!.data_json) as { result: string }).result, "none");
    assert.equal(attemptsOf(db, m).length, 1, "에이전트 attempt는 다시 돌지 않았다");
    assert.equal(countEvents(db, { mission: m }, "verify.command_started"), 2);
    assert.equal((await again.stop("SIGTERM")).code, 0);
    sb.note("B 검증 종료 기록 실패", `${m}: 데몬 생존, 재기동이 reaped 1회 뒤 검증부터 이어 감`);
  }

  // ── C) 취소된 고아: 그룹 확인 불가 동안 슬롯 보호, 확인되면 정리 → 취소 종결 → 슬롯 양도 ──
  /** 검증 명령이 도는 중 데몬이 죽은 미션을 만든다(검증 그룹은 살아 있다). */
  async function makeOrphan(tag: string): Promise<{ id: string; attemptId: string; pgid: number; gate: string }> {
    const gate = path.join(sb.root, `gate-${tag}`);
    register(sb, `qa-orphan-${tag}`, orphanWorkflow(`qa-orphan-${tag}`, gate));
    const id = submit(sb, `qa-orphan-${tag}`);
    const d = await sb.startDaemon(`daemon-${tag}-1`);
    await waitUntil(`${tag} 검증 명령 시작 기록`, () => firstSeq(db, id, "verify.command_started") !== undefined, { timeoutMs: 40_000, why: why(d) });
    const started = db.prepare("SELECT attempt_id, data_json FROM events WHERE mission_id=? AND type='verify.command_started'").get(id) as { attempt_id: string; data_json: string };
    const { pgid } = JSON.parse(started.data_json) as { pgid: number };
    assert.ok(groupAlive(pgid), "검증 명령 그룹이 돈다");
    await crashDaemon(d);
    assert.ok(groupAlive(pgid), "실행기가 죽어도 검증 그룹은 남는다(고아)");
    const cancel = sb.cli(["cancel", id]);
    assert.equal(cancel.code, 0, cancel.err);
    assert.match(cancel.out, /취소 요청/);
    return { id, attemptId: started.attempt_id, pgid, gate };
  }
  const verified = (id: string) => path.join(db.prepare("SELECT workspace FROM attempts WHERE mission_id=?").get(id)!.workspace as string, "verified");
  const assertSettled = (o: { id: string; attemptId: string; pgid: number }, next: string) => {
    assert.equal(missionStatus(db, o.id), "canceled");
    const row = db.prepare("SELECT end_reason, runner_token FROM missions WHERE id=?").get(o.id) as { end_reason: string; runner_token: string | null };
    assert.deepEqual({ ...row }, { end_reason: "canceled", runner_token: null });
    const att = db.prepare("SELECT status, fail_class FROM attempts WHERE id=?").get(o.attemptId) as { status: string; fail_class: string };
    assert.deepEqual({ ...att }, { status: "failed", fail_class: "canceled" });
    assert.ok(firstSeq(db, o.id, "verify.command_reaped")! < firstSeq(db, o.id, "mission.canceled")!, "그룹 정리 기록이 취소 종결보다 앞선다");
    assert.equal(countEvents(db, { mission: o.id }, "verify.command_started"), 1, "취소된 검증은 다시 시작하지 않았다");
    assert.equal(countEvents(db, { mission: o.id }, "verify.result"), 0);
    assert.equal(fs.existsSync(verified(o.id)), false, "검증 명령의 끝 동작(verified)이 실행되지 않았다");
    assert.ok(groupGone(o.pgid), "옛 검증 그룹을 정리했다");
    assert.equal(missionStatus(db, next), "succeeded");
    assert.ok(firstSeq(db, next, "attempt.launching")! > firstSeq(db, o.id, "mission.canceled")!, "취소가 종결된 뒤에야 다음 미션이 슬롯을 얻었다");
  };

  // C1) 데몬 재기동 경로
  {
    const o = await makeOrphan("c1");
    const next = submit(sb, "qa-echo", "msg=after-c1");
    fs.writeFileSync(pgrepFail, "");
    const blocked = await sb.startDaemon("daemon-c1-2");
    await waitUntil("그룹 확인 불가 오류", () => /검증 명령\(프로세스 그룹 \d+\)이 끝나지 않습니다/.test(blocked.output()), { timeoutMs: 40_000, why: why(blocked) });
    assert.equal(missionStatus(db, o.id), "running", "확인 불가면 취소를 종결하지 않는다");
    assert.equal(firstSeq(db, o.id, "verify.command_reaped"), undefined);
    assert.equal(firstSeq(db, o.id, "mission.canceled"), undefined);
    assert.ok(groupAlive(o.pgid), "확인하지 못한 그룹은 죽이지 않는다");
    // 부정 확인: 데몬 틱(500ms 간격)이 여러 번 돈 뒤에도 뒤 미션은 슬롯을 얻지 못한다. 틱은 DB·로그에 흔적을 남기지 않고 재시도 간격이
    // 30초라 소스를 바꾸지 않고는 틱 횟수를 셀 수 없다. 그래서 벽시계로 6틱 분량(3초)을 기다리되, 그동안 데몬이 살아 있고
    // /api/health에 계속 응답해야 한다(굶지 않고 틱을 돌릴 수 있었다는 증거). 이 확인은 시간 기준이라는 한계가 있다.
    const quietUntil = Date.now() + 3_000;
    do {
      assert.ok(blocked.alive(), "데몬이 계속 살아 있다");
      assert.equal(await healthStatus(blocked.port), 200, "틱이 도는 동안 데몬이 응답한다");
      await sleep(250);
    } while (Date.now() < quietUntil);
    assert.equal(missionStatus(db, next), "queued", "그룹 확인 불가 동안 슬롯을 지킨다");
    assert.equal(attemptsOf(db, next).length, 0);
    assert.equal((await blocked.stop("SIGTERM")).code, 0);
    fs.rmSync(pgrepFail);
    const healed = await sb.startDaemon("daemon-c1-3");
    await waitUntil("취소 종결과 뒤 미션 성공", () => missionStatus(db, o.id) === "canceled" && missionStatus(db, next) === "succeeded", { timeoutMs: 60_000, why: why(healed) });
    assertSettled(o, next);
    assert.equal((await healed.stop("SIGTERM")).code, 0);
    sb.note("C1 취소된 고아·데몬 재기동", `${o.id}: 확인 불가 동안 슬롯 보호, 확인 뒤 취소 종결·${next} 진행`);
  }

  // C2) 다른 미션이 슬롯을 요구하는 경로: 데몬 없이 `evoroute run`이 고아를 회수한다(Engine.recoverSlot)
  {
    const o = await makeOrphan("c2");
    fs.writeFileSync(pgrepFail, "");
    const run = sb.spawnCli("run-c2", ["run", "qa-echo", "msg=after-c2"]);
    await waitUntil("뒤 미션의 슬롯 대기 기록", () => /실행 슬롯 대기/.test(run.output()), { timeoutMs: 40_000, why: why(run) });
    const next = /접수 (m_\d+_\d+)/.exec(run.output())![1]!;
    const waiting = JSON.parse((db.prepare("SELECT data_json FROM events WHERE mission_id=? AND type='mission.waiting_slot' ORDER BY seq DESC LIMIT 1").get(next) as { data_json: string }).data_json) as
      { missionId: string; recoveryError?: string };
    assert.equal(waiting.missionId, o.id);
    assert.match(waiting.recoveryError ?? "", /프로세스 그룹 \d+/);
    assert.equal(missionStatus(db, o.id), "running", "확인 불가면 고아의 취소를 종결하지 않는다");
    assert.equal(firstSeq(db, o.id, "mission.canceled"), undefined);
    assert.ok(groupAlive(o.pgid));
    assert.equal(attemptsOf(db, next).length, 0, "뒤 미션은 시작하지 않았다");
    fs.rmSync(pgrepFail);
    const exit = await within(run.exited, 60_000);
    assert.ok(exit, `run이 슬롯을 얻고 끝나야 한다\n${sb.redact(run.output())}`);
    assert.equal(exit.code, 0, sb.redact(run.output()));
    assertSettled(o, next);
    sb.note("C2 취소된 고아·run 슬롯 요구", `${o.id}: recoverSlot이 그룹 정리 뒤 취소 종결, ${next} 성공`);
  }
}
