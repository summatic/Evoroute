import { spawnSync } from "node:child_process";

/**
 * 프로세스 식별(리뷰 2라운드 A). pid는 재사용되므로 (pid, 시작 시각)을 함께 본다.
 * 시작 시각은 `ps -o lstart=`(macOS·Linux 공통, 초 단위 문자열)로 읽는다.
 *
 * `ps -o lstart=`는 호출한 프로세스의 TZ와 로캘로 시각을 쓴다. 기록하는 쪽과 확인하는 쪽의 TZ가 다르면(LaunchAgent와 터미널 등)
 * 살아 있는 프로세스를 죽은 것으로 보고 실행권을 회수하게 되므로, 항상 TZ=UTC0·LC_ALL=C로 읽는다(리뷰 daemon 1라운드 막음 1).
 * 정밀도는 초 단위다. 같은 초 안에 같은 pid가 재사용되면 구분하지 못한다(README 남은 과제).
 *
 * 새로 기록하는 값은 형식 표시를 붙인 `utc:<lstart>`다. 표시가 없는 값은 이전 버전이 기록한 것으로, 기록한 프로세스의
 * TZ·로캘을 알 수 없다. 그 pid가 살아 있는데 신원을 확정하지 못하면(UTC로도 이 프로세스의 TZ로도 맞지 않음) "모름"으로 보고,
 * 그 pid가 끝난 것이 확인될 때까지 회수를 미룬다(리뷰 daemon 1라운드 막음 1).
 *
 * ps를 실행하지 못한 경우(fork 실패 등)도 "모름"이다. 실행권을 회수하는 쪽은 모름을 살아 있음으로 다룬다.
 */

const FIXED_ENV = { TZ: "UTC0", LC_ALL: "C" };
const FORMAT = "utc:";

/** 외부 도구 한 번 실행한 결과(spawnSync와 같은 모양). */
export type ToolRun = { error?: Error; status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

/**
 * 프로세스 확인·정리에 쓰는 시스템 호출 계약. 기본은 실제 `ps`·`pgrep`·`process.kill`이고,
 * 시험은 도구 부재·시그널 종료·권한 오류·PID 재사용을 이 계약으로 주입한다.
 */
export interface ProcSys {
  run(cmd: "ps" | "pgrep", args: string[], env: Record<string, string> | null): ToolRun;
  kill(pid: number, signal: NodeJS.Signals): void;
}

export const realProcSys: ProcSys = {
  run(cmd, args, env) {
    const r = spawnSync(cmd, args, {
      encoding: "utf8",
      ...(env ? { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env } } : {}),
    });
    return { error: r.error, status: r.status, signal: r.signal, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  },
  kill(pid, signal) {
    process.kill(pid, signal);
  },
};

const LSTART_LINE = /^[^\n]*\b\d{1,2}:\d{2}:\d{2}\b[^\n]*$/;

type PsResult = { kind: "ok"; start: string } | { kind: "none" } | { kind: "error"; message: string };

function ps(pid: number, env: Record<string, string> | null, sys: ProcSys): PsResult {
  if (!Number.isInteger(pid) || pid <= 0) return { kind: "none" };
  const r = sys.run("ps", ["-o", "lstart=", "-p", String(pid)], env);
  if (r.error || r.status === null) return { kind: "error", message: r.error?.message ?? `signal ${r.signal}` };
  const out = r.stdout.trim();
  const err = r.stderr.trim();
  if (r.status === 0) {
    // 성공이어도 오류를 함께 보고했거나 시각 한 줄(시:분:초 포함)이 아니면 시작 시각을 확인한 것으로 보지 않는다.
    // 그렇지 않으면 "?" 같은 출력이 다른 시작 시각으로 읽혀 PID 재사용(other)으로 오판된다.
    if (!err && LSTART_LINE.test(out)) return { kind: "ok", start: out };
    return { kind: "error", message: err || `ps 출력을 해석하지 못했습니다: ${JSON.stringify(out.slice(0, 80))}` };
  }
  // 그 pid의 프로세스가 없으면 ps는 1로 끝나고 아무것도 쓰지 않는다. 그 밖의 실패(stderr가 있음)는 모름.
  if (r.status === 1 && !out && !err) return { kind: "none" };
  return { kind: "error", message: err || `ps 종료 코드 ${r.status}` };
}

/** 프로세스 시작 시각(`utc:` 형식). 그 pid의 프로세스가 없거나 읽지 못하면 null. 기록용. */
export function processStart(pid: number): string | null {
  const r = ps(pid, FIXED_ENV, realProcSys);
  return r.kind === "ok" ? FORMAT + r.start : null;
}

let selfStart: string | undefined;

/** 이 프로세스의 시작 시각(한 번만 읽는다). */
export function selfProcessStart(): string {
  if (selfStart === undefined) {
    const r = ps(process.pid, FIXED_ENV, realProcSys);
    if (r.kind !== "ok") throw new Error(`이 프로세스의 시작 시각을 읽지 못했습니다(ps): ${r.kind === "error" ? r.message : "없음"}`);
    selfStart = FORMAT + r.start;
  }
  return selfStart;
}

export type StartMatch = "same" | "other" | "gone" | "unknown";

/**
 * 기록해 둔 (pid, 시작 시각)과 지금 그 pid를 비교한다.
 *  - same: 같은 프로세스가 살아 있다(시작 시각 기록이 없으면 pid만 본다, 이전 행 호환)
 *  - other: 그 pid를 다른 프로세스가 쓰고 있다(pid 재사용)
 *  - gone: 그 pid의 프로세스가 없다
 *  - unknown: ps를 실행하지 못했거나, 이전 형식 값이라 살아 있는 그 pid가 같은 프로세스인지 확정하지 못했다
 */
export function matchStart(pid: number | null, start: string | null, sys: ProcSys = realProcSys): StartMatch {
  if (pid === null) return "gone";
  const now = ps(pid, FIXED_ENV, sys);
  if (now.kind === "error") return "unknown";
  if (now.kind === "none") return "gone";
  if (start === null) return "same";
  if (start.startsWith(FORMAT)) return start === FORMAT + now.start ? "same" : "other";
  // 이전 형식: UTC로 기록됐을 수도, 이 프로세스의 TZ·로캘로 기록됐을 수도 있다. 둘 다 아니면 확정하지 못한다.
  if (start === now.start) return "same";
  const local = ps(pid, null, sys);
  if (local.kind === "ok" && local.start === start) return "same";
  return "unknown";
}

/**
 * (pid, 시작 시각)이 같은 프로세스가 지금도 살아 있는가. 실행권 회수 판단에 쓰므로, ps를 실행하지 못해 모르면 살아 있다고
 * 답한다(잘못 회수해 같은 attempt를 두 번 돌리는 것보다 다음 확인까지 기다리는 쪽이 안전하다).
 */
export function sameProcessAlive(pid: number | null, start: string | null): boolean {
  const m = matchStart(pid, start);
  return m === "same" || m === "unknown";
}

/**
 * 프로세스 그룹 상태.
 *  - present: 그룹에 프로세스가 남아 있다(pids)
 *  - empty: pgrep이 정상 실행되어 구성원이 없다고 답했다(종료 확인)
 *  - unknown: pgrep을 실행하지 못했거나(부재·fork 실패), 시그널로 끝났거나, 오류 코드·오류 출력·해석할 수 없는 출력을 냈다.
 *    빈 결과와 구분해야 한다: 정리하는 쪽은 unknown을 "아직 살아 있음"으로 다루고 회수 완료를 기록하지 않는다.
 */
export type GroupState = { kind: "present"; pids: number[] } | { kind: "empty" } | { kind: "unknown"; message: string };

export function groupState(pgid: number, sys: ProcSys = realProcSys): GroupState {
  // pgrep -g 0은 "호출한 프로세스의 그룹"을 뜻하므로 잘못된 id는 조회하지 않고 모름으로 둔다.
  if (!Number.isInteger(pgid) || pgid <= 0) return { kind: "unknown", message: `잘못된 프로세스 그룹 id: ${pgid}` };
  const r = sys.run("pgrep", ["-g", String(pgid)], null);
  if (r.error || r.status === null) return { kind: "unknown", message: r.error?.message ?? `pgrep signal ${r.signal}` };
  const out = r.stdout.trim();
  const err = r.stderr.trim();
  if (r.status === 0) {
    // 성공이어도 오류를 함께 보고했거나 10진 pid 목록이 아니면(16진·지수 표기 등) 확인한 것으로 보지 않는다.
    const tokens = out.split(/\s+/).filter(Boolean);
    if (!err && tokens.length > 0 && tokens.every((t) => /^[1-9]\d*$/.test(t))) return { kind: "present", pids: tokens.map(Number) };
    return { kind: "unknown", message: err || `pgrep 출력을 해석하지 못했습니다: ${JSON.stringify(out.slice(0, 80))}` };
  }
  // 일치하는 프로세스가 없으면 pgrep은 1로 끝나고 아무것도 쓰지 않는다. 그 밖의 종료(2: 인자 오류, 3: 내부 오류 등)나 오류 출력은 모름.
  if (r.status === 1 && !out && !err) return { kind: "empty" };
  return { kind: "unknown", message: err || `pgrep 종료 코드 ${r.status}` };
}

/**
 * 기록해 둔 검증 명령 그룹을 정리한다. 그룹 리더가 같은 시작 시각으로 살아 있거나, 리더는 끝났어도 그룹에 프로세스가
 * 남아 있으면(그룹 id는 구성원이 있는 동안 재사용되지 않는다) 그룹째 SIGKILL하고 비워질 때까지 기다린다.
 * 리더 pid가 다른 프로세스에 재사용됐으면 건드리지 않는다. 리더 시작 시각 기록이 없으면(기록 당시 ps 실패) 지금 그 번호의
 * 그룹이 기록한 그룹인지 확정할 수 없으므로 죽이지 않고, 그룹이 비었음을 확인했을 때만 none이다(예약 script 수거와 같은 판정).
 *  - none: 처음부터 그룹이 비어 있음을 확인했다  - reaped: 죽이고 비워진 것을 확인했다  - reused: 리더 pid가 재사용됐다
 *  - stuck: 제한 시간 안에 비워지지 않았거나, 리더·그룹 상태를 확인하지 못했다(ps·pgrep 실패). 호출자는 정리 완료로 기록하지 않는다.
 * 남은 한계: 마지막 확인과 SIGKILL은 별도 호출이라, 그 사이 그룹이 끝나고 같은 번호가 새 그룹에 쓰이는 경쟁은 막지 못한다.
 */
export async function reapGroup(
  pgid: number,
  leaderStart: string | null,
  timeoutMs = 5_000,
  sys: ProcSys = realProcSys,
): Promise<"none" | "reaped" | "reused" | "stuck"> {
  if (leaderStart === null) return groupState(pgid, sys).kind === "empty" ? "none" : "stuck";
  const leader = matchStart(pgid, leaderStart, sys);
  if (leader === "other") return "reused";
  if (leader === "unknown") return "stuck";
  const before = groupState(pgid, sys);
  if (before.kind === "unknown") return "stuck";
  if (before.kind === "empty") return "none";
  try {
    sys.kill(-pgid, "SIGKILL");
  } catch {
    // 이미 비었거나 권한이 없다. 어느 쪽인지는 아래 그룹 확인으로 정한다.
  }
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (groupState(pgid, sys).kind === "empty") return "reaped";
    await new Promise((r) => setTimeout(r, 50));
  }
  return "stuck";
}
