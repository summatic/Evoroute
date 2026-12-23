#!/usr/bin/env node
/**
 * evoroute CLI (1단계 one-shot 러너 + 2단계 워크플로우 엔진)
 *
 *   evoroute workflow add <파일.yaml>   검사하고 등록한다(정의 스냅샷·해시 저장)
 *   evoroute workflow list
 *   evoroute run <워크플로우ID> [key=value …] [--agents agy,codex,claude] [--version <n>] [--title <t>]
 *               미션을 시작해 끝까지 돌고 요약을 출력한다. --agents는 이 미션의 사다리(기본 EVOROUTE_LADDER)
 *               데몬이 떠 있으면 직접 실행하지 않고 대기열에 넣은 뒤 끝날 때까지 기다린다
 *   evoroute resume <미션ID>             멈춘 워크플로우 미션을 DB 상태에서 이어 간다(데몬이 떠 있으면 데몬이 한다)
 *   evoroute submit <워크플로우ID> [--input key=value …] [--agents …] [--version <n>] [--title <t>]
 *               미션을 대기열(queued)에 넣고 바로 끝난다. 데몬이 가장 오래된 것부터 실행한다
 *   evoroute cancel <미션ID>             queued면 바로 취소, 실행 중이면 attempt를 멈추고 canceled로 닫게 요청한다
 *   evoroute daemon [--port 7788] [--concurrency 1] [--wait-lease]
 *               상주 데몬: 시작 때 recover, 중단된 미션 이어 가기, 대기열 실행, 127.0.0.1 HTTP API(+SSE)
 *               다른 데몬이 떠 있으면 종료 코드 3(--wait-lease면 빌 때까지 기다림), 실행권을 잃으면 종료 코드 4
 *               포트·동시 실행·allow_full·사다리·상한은 <EVOROUTE_HOME>/config.json에서도 읽는다(환경변수가 우선)
 *   evoroute run --agent <claude|codex|agy> (--prompt <텍스트> | --prompt-file <파일>)
 *               [--cwd <폴더>] [--profile read-only|workspace-write] [--model <m>] [--effort <e>]
 *               [--timeout-min 20] [--detach]     one-shot 실행(데몬이 떠 있으면 거부)
 *   evoroute dashboard          떠 있는 데몬에서 대시보드 1회용 로그인 링크(60초)를 받아 출력한다
 *   evoroute recover            수거되지 않은 attempt를 tmux 창·종료 기록과 맞춘다(설계 3.4)
 *   evoroute list [--limit 20]
 *   evoroute show <미션ID>       단계별 상태와 attempt 목록
 *   evoroute alerts [--all] [--json]   운영 경보 목록(기본은 미해결 open만)
 *   evoroute schedules [--json]        내장 스케줄러 목록과 다음 실행 시각
 *   evoroute sms [--all] [--json] [--limit 15]   문자 목록(기본: 답장 대기만). 저장 본문 대신 분류·상태·요약만 출력한다
 *   evoroute memory list|read <file>|delete <file> [--confirm <token>]
 *               로컬 사용자만 허용. 삭제는 첫 호출이 돌려준 확인 토큰을 다시 제출한다
 *   evoroute imsg-bridge [--chat-db <경로>] [--state <경로>] [--once] [--no-send] [--check]
 *               문자 브리지(별도 프로세스, scripts/imsg-bridge-agent.sh). chat.db를 읽기 전용으로 읽어 데몬 API로 넘기고,
 *               /evo sms reply로 승인된 답장만 osascript로 보낸다. --check는 chat.db를 열어 보고 끝난다(권한 확인)
 *   evoroute vault set|check|delete <service> <account>
 *               macOS 로그인 키체인 금고 관리(set은 프롬프트/stdin만 허용, check는 존재·비어있지 않음만 출력, get 금지)
 *   evoroute --version
 *   evoroute doctor [--probe]   환경·CLI 버전 점검. --probe는 짧은 one-shot으로 가용성을 기록
 *   evoroute exec --spec <파일>  (내부용) tmux 창 안에서 도는 실행 래퍼
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { parseArgs } from "node:util";
import { getAdapter, REAL_AGENTS } from "./adapters/index.js";
import type { PermissionProfile } from "./adapters/types.js";
import { loadConfig, MAX_DAEMON_CONCURRENCY, parseLadder } from "./config.js";
import { MAX_TIMER_MS } from "./workflow/types.js";
import { MINUTE_MS } from "./limits.js";
import { resultBranch } from "./engine/workspace.js";
import { readRouteDecisions } from "./engine/route-decisions.js";
import { shellQuote } from "./tmux.js";

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "exec":
      return cmdExec(rest);
    case "run":
      return rest[0] && !rest[0].startsWith("-") ? cmdRunWorkflow(rest) : cmdRun(rest);
    case "workflow":
      return cmdWorkflow(rest);
    case "resume":
      return cmdResume(rest);
    case "submit":
      return cmdSubmit(rest);
    case "cancel":
      return cmdCancel(rest);
    case "daemon":
      return cmdDaemon(rest);
    case "dashboard":
      return cmdDashboard();
    case "recover":
      return cmdRecover();
    case "list":
      return cmdList(rest);
    case "show":
      return cmdShow(rest);
    case "alerts":
      return cmdAlerts(rest);
    case "schedules":
      return cmdSchedules(rest);
    case "sms":
      return cmdSms(rest);
    case "memory":
      return cmdMemory(rest);
    case "imsg-bridge":
      return cmdImsgBridge(rest);
    case "vault":
      return cmdVault(rest);
    case "doctor":
      return cmdDoctor(rest);
    case "--version":
      console.log((await import("./daemon/daemon.js")).VERSION);
      return 0;
    case undefined:
    case "-h":
    case "--help":
    case "help":
      printHelp();
      return 0;
    default:
      console.error(`알 수 없는 명령: ${cmd}`);
      printHelp();
      return 2;
  }
}

function printHelp(): void {
  const src = fs.readFileSync(new URL(import.meta.url), "utf8");
  const m = /\/\*\*([\s\S]*?)\*\//.exec(src);
  console.log((m?.[1] ?? "").replace(/^ \* ?/gm, "").trim());
}

async function cmdExec(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { spec: { type: "string" } } });
  if (!values.spec) throw new Error("--spec 가 필요합니다");
  const { runWrapper } = await import("./runner/wrapper.js");
  return runWrapper(values.spec);
}

async function openRunner() {
  const cfg = loadConfig();
  const { ensurePrivateDataHome } = await import("./daemon/auth.js");
  const { openDb } = await import("./db/db.js");
  const { Runner } = await import("./runner/runner.js");
  ensurePrivateDataHome(cfg.home);
  return new Runner(openDb(cfg.dbPath), cfg);
}

async function cmdMemory(args: string[]): Promise<number> {
  const [action, file, ...rest] = args;
  if (action !== "list" && action !== "read" && action !== "delete")
    throw new Error("memory: list|read <file>|delete <file> 명령이 필요합니다");
  if (action !== "list" && !file) throw new Error("memory: 파일 이름이 필요합니다");
  if (action === "list" && file) throw new Error("memory list: 인자를 받지 않습니다");
  const { values } = parseArgs({ args: rest, options: { confirm: { type: "string" } } });
  if (action !== "delete" && values.confirm) throw new Error("memory: --confirm은 delete에서만 사용합니다");
  const runner = await openRunner();
  try {
    const { manageMemory } = await import("./memory/store.js");
    const result = manageMemory(runner.db, runner.cfg.memory,
      { source: "cli", channel: "local", user: os.userInfo().username }, action, file, values.confirm);
    console.log(typeof result === "string" ? result : JSON.stringify(result));
    return 0;
  } finally { runner.db.close(); }
}

async function cmdRun(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      agent: { type: "string" },
      prompt: { type: "string" },
      "prompt-file": { type: "string" },
      cwd: { type: "string" },
      profile: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      title: { type: "string" },
      "timeout-min": { type: "string" },
      detach: { type: "boolean", default: false },
    },
  });
  if (!values.agent) throw new Error("--agent 가 필요합니다");
  getAdapter(values.agent); // 이름 검사
  const prompt = values.prompt ?? (values["prompt-file"] ? fs.readFileSync(values["prompt-file"], "utf8") : undefined);
  if (!prompt?.trim()) throw new Error("--prompt 또는 --prompt-file 이 필요합니다");
  if (values.profile !== undefined && values.profile !== "read-only" && values.profile !== "workspace-write") {
    throw new Error("--profile 은 read-only 또는 workspace-write (full은 등록된 워크플로우에서만 허용)");
  }

  const runner = await openRunner();
  await refuseWhenDaemon(runner, "one-shot run --agent");
  const timeoutMs = Number(values["timeout-min"] ?? runner.cfg.limits.timeout_minutes) * MINUTE_MS;
  if (!(timeoutMs > 0 && timeoutMs <= MAX_TIMER_MS)) throw new Error("--timeout-min: 양의 분 단위 숫자가 필요합니다");
  const started = runner.start({
    agent: values.agent,
    prompt,
    timeoutMs,
    cwd: values.cwd,
    profile: values.profile as PermissionProfile,
    model: values.model,
    effort: values.effort,
    title: values.title,
  });
  console.log(`접수 ${started.missionId} · attempt ${started.attemptId} · ${values.agent}`);
  console.log(`  보기: tmux -L ${runner.cfg.tmuxSocket} attach -t ${started.target}`);
  console.log(`  로그: ${started.runDir}`);
  if (values.detach) return 0;

  const outcome = await runner.waitAndCollect(started.attemptId, { timeoutMs });
  printMission(runner, started.missionId);
  if (outcome.kind === "already") return runner.db.prepare("SELECT status FROM missions WHERE id=?").get(started.missionId)?.status === "succeeded" ? 0 : 1;
  return outcome.status === "succeeded" ? 0 : 1;
}

async function cmdWorkflow(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const runner = await openRunner();
  const reg = await import("./workflow/registry.js");
  if (sub === "add") {
    const file = rest[0];
    if (!file) throw new Error("등록할 YAML 파일이 필요합니다: evoroute workflow add <파일.yaml>");
    const r = reg.registerWorkflow(runner.db, reg.readWorkflowFile(file));
    if (!r.ok) {
      console.error(`등록 거부: ${file}`);
      for (const e of r.errors) console.error(`  ${e}`);
      return 1;
    }
    console.log(`${r.created ? "등록" : "이미 등록됨"} ${r.id} v${r.version} · 단계 ${r.def.steps.length}개 · sha ${r.sha.slice(0, 12)}`);
    return 0;
  }
  if (sub === "list") {
    const rows = reg.listWorkflows(runner.db);
    if (rows.length === 0) console.log("등록된 워크플로우 없음");
    for (const r of rows) console.log([r.id, `v${r.version}`, `단계 ${r.steps}`, r.sha256.slice(0, 12), new Date(r.created_at).toISOString()].join("\t"));
    return 0;
  }
  throw new Error("사용법: evoroute workflow add <파일.yaml> | evoroute workflow list");
}

async function openEngine(runner: Awaited<ReturnType<typeof openRunner>>) {
  const { Engine } = await import("./engine/engine.js");
  return new Engine(runner, { log: (l) => console.log(l) });
}

async function cmdRunWorkflow(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { agents: { type: "string" }, version: { type: "string" }, title: { type: "string" } },
  });
  const [wfId, ...pairs] = positionals;
  const inputs = parsePairs(pairs);
  const runner = await openRunner();
  const { liveDaemon } = await import("./daemon/queue.js");
  const daemon = liveDaemon(runner.db);
  if (daemon) {
    // 같은 DB에 실행자가 둘 붙지 않게: 데몬이 떠 있으면 대기열에 넣고 데몬이 끝낼 때까지 기다린다.
    const id = await submitOrPrint(runner, await submitReq(wfId!, inputs, values, "cli"));
    if (!id) return 1;
    console.log(`  데몬(pid ${daemon.pid})이 실행합니다. 이 명령을 멈춰도 미션은 계속 돕니다`);
    const status = await followMission(runner, id);
    printMission(runner, id);
    return status === "succeeded" || status === "waiting_input" ? 0 : 1;
  }
  const engine = await openEngine(runner);
  const s = engine.startMission(wfId!, inputs, {
    ...(values.agents ? { agents: parseLadder(values.agents) } : {}),
    ...(values.version ? { version: Number(values.version) } : {}),
    ...(values.title ? { title: values.title } : {}),
  });
  if (!s.ok) {
    console.error(`미션을 시작하지 않았습니다: ${wfId}`);
    for (const e of s.errors) console.error(`  ${e}`);
    return 1;
  }
  console.log(`접수 ${s.missionId} · ${wfId} · 정책 묶음 ${s.bundleId}`);
  if (s.queued) {
    // 조회와 접수 사이에 데몬이 떴다: 대기열에 들어갔으므로 데몬이 실행한다.
    console.log(`  데몬이 떠 있어 대기열에 넣었습니다. 데몬이 실행합니다`);
    const status = await followMission(runner, s.missionId);
    printMission(runner, s.missionId);
    return status === "succeeded" || status === "waiting_input" ? 0 : 1;
  }
  console.log(`  보기: tmux -L ${runner.cfg.tmuxSocket} ls`);
  // 접수와 실행권 획득 사이에 데몬이 떠서 이 미션을 먼저 잡았으면(중단된 미션으로 보고 이어 감) 실패하지 않고 따라간다
  // (리뷰 daemon 1라운드 막음 3).
  const summary = await engine.runMission(s.missionId, { ifFree: true });
  let status = summary.status;
  if (!TERMINAL_MISSION.includes(status) && status !== "waiting_input") {
    const d = liveDaemon(runner.db);
    console.log(`  다른 실행기${d ? `(데몬 pid ${d.pid})` : ""}가 이 미션을 잡았습니다. 끝날 때까지 따라갑니다`);
    status = await followMission(runner, s.missionId);
  }
  printMission(runner, s.missionId);
  if (status === "waiting_input") console.log("  사용자 입력을 기다립니다. 대기 카드는 evoroute show 또는 대시보드에서 확인하세요.");
  return status === "succeeded" || status === "waiting_input" ? 0 : 1;
}

async function cmdResume(args: string[]): Promise<number> {
  const id = args[0];
  if (!id) throw new Error("미션 ID가 필요합니다");
  const runner = await openRunner();
  await refuseWhenDaemon(runner, "resume");
  const engine = await openEngine(runner);
  const summary = await engine.runMission(id);
  printMission(runner, id);
  return summary.status === "succeeded" || summary.status === "waiting_input" ? 0 : 1;
}

function parsePairs(pairs: string[]): Record<string, string> {
  const inputs = Object.create(null) as Record<string, string>; // 'inputs.__proto__' 같은 이름도 그대로 받는다
  for (const p of pairs) {
    const eq = p.indexOf("=");
    if (eq <= 0) throw new Error(`입력은 key=value 꼴이어야 합니다: ${p}`);
    inputs[p.slice(0, eq)] = p.slice(eq + 1);
  }
  return inputs;
}

/** 데몬이 떠 있으면 직접 실행하는 명령을 거부한다(같은 DB에 실행자 둘을 두지 않는다). */
async function refuseWhenDaemon(runner: Awaited<ReturnType<typeof openRunner>>, what: string): Promise<void> {
  const { liveDaemon } = await import("./daemon/queue.js");
  const d = liveDaemon(runner.db);
  if (d) throw new Error(`데몬(pid ${d.pid})이 이 데이터 폴더를 실행 중이라 ${what}을(를) 하지 않습니다. 워크플로우는 evoroute submit으로 넣으세요(데몬이 중단된 미션도 이어 갑니다)`);
}

async function submitReq(workflow: string, inputs: Record<string, string>, values: { agents?: string; version?: string; title?: string }, source: "cli") {
  const { parseLadder: ladder } = await import("./config.js");
  return {
    workflow, inputs, source,
    ...(values.agents ? { agents: ladder(values.agents) } : {}),
    ...(values.version ? { version: Number(values.version) } : {}),
    ...(values.title ? { title: values.title } : {}),
  };
}

/** 접수하고 결과를 출력한다. 거부면 null. */
async function submitOrPrint(runner: Awaited<ReturnType<typeof openRunner>>, req: import("./daemon/queue.js").SubmitRequest): Promise<string | null> {
  const { submitMission } = await import("./daemon/queue.js");
  const r = submitMission(runner, req);
  if (!r.ok) {
    console.error(`접수 거부: ${req.workflow}${r.kind === "limit" ? " (실행 상한)" : ""}`);
    for (const e of r.errors) console.error(`  ${e}`);
    return null;
  }
  console.log(`접수 ${r.missionId} · ${req.workflow} · queued (대기열 ${r.position}번째)`);
  return r.missionId;
}

async function cmdSubmit(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { input: { type: "string", multiple: true, short: "i" }, agents: { type: "string" }, version: { type: "string" }, title: { type: "string" } },
  });
  const [wfId, ...pairs] = positionals;
  if (!wfId) throw new Error("워크플로우 ID가 필요합니다: evoroute submit <워크플로우> [--input key=value …]");
  const inputs = parsePairs([...(values.input ?? []), ...pairs]);
  const runner = await openRunner();
  const q = await import("./daemon/queue.js");
  const id = await submitOrPrint(runner, await submitReq(wfId, inputs, values, "cli"));
  if (!id) return 1;
  const d = q.liveDaemon(runner.db);
  console.log(d ? `  데몬(pid ${d.pid})이 차례가 되면 실행합니다: evoroute show ${id}` : "  데몬이 떠 있지 않습니다. evoroute daemon(또는 scripts/launchagent.sh install)을 시작하면 실행합니다");
  return 0;
}

async function cmdCancel(args: string[]): Promise<number> {
  const id = args[0];
  if (!id) throw new Error("미션 ID가 필요합니다");
  const runner = await openRunner();
  const q = await import("./daemon/queue.js");
  const r = q.requestCancel(runner.db, id, "cli");
  if (!r.ok) {
    console.error(`취소하지 않았습니다: ${r.message}`);
    return 1;
  }
  if (r.status === "canceled") console.log(`취소 ${id} · canceled`);
  else {
    console.log(`취소 요청 ${id} · 실행 중 attempt를 멈추고 canceled로 닫습니다`);
    if (!q.liveDaemon(runner.db)) console.log("  데몬이 떠 있지 않습니다. 이 미션을 돌리는 실행기가 없으면 데몬이나 evoroute resume이 취소를 마칩니다");
  }
  return 0;
}

const TERMINAL_MISSION = ["succeeded", "failed", "canceled", "aborted_limit"];

/** 데몬이 돌리는 미션을 DB로 지켜보며 상태 변화를 출력하고, 끝난 상태를 돌려준다. */
async function followMission(runner: Awaited<ReturnType<typeof openRunner>>, id: string): Promise<string> {
  let lastSeq = 0;
  for (;;) {
    const evs = runner.db.prepare("SELECT seq, type, step_id, attempt_id FROM events WHERE mission_id=? AND seq>? ORDER BY seq").all(id, lastSeq) as { seq: number; type: string; step_id: string | null; attempt_id: string | null }[];
    for (const e of evs) {
      lastSeq = e.seq;
      if (/^(mission\.(started|succeeded|failed|canceled|aborted_limit|waiting_quota|waiting_input)|step\.(running|succeeded|failed|retry|escalated|skipped))$/.test(e.type)) {
        console.log(`  · ${e.type}${e.step_id ? ` ${e.step_id}` : ""}${e.attempt_id ? ` ${e.attempt_id}` : ""}`);
      }
    }
    const m = runner.db.prepare("SELECT status FROM missions WHERE id=?").get(id) as { status: string };
    if (m.status === "waiting_input") {
      console.log("  사용자 입력을 기다립니다. 대기 카드는 evoroute show 또는 대시보드에서 확인하세요.");
      return m.status;
    }
    if (TERMINAL_MISSION.includes(m.status)) return m.status;
    await new Promise((r) => setTimeout(r, 500));
  }
}

/**
 * 대시보드 로그인 링크. 데몬에 토큰 헤더로 POST /api/auth/link를 보내 1회용 코드(60초)가 든 URL을 받는다.
 * 장기 토큰은 URL에 넣지 않는다. 브라우저가 링크를 열면 데몬이 HttpOnly 세션 쿠키로 바꾼다.
 */
async function cmdDashboard(): Promise<number> {
  const runner = await openRunner();
  const { liveDaemon } = await import("./daemon/queue.js");
  const { readToken, tokenPath } = await import("./daemon/auth.js");
  const d = liveDaemon(runner.db);
  if (!d?.port) {
    console.error("데몬이 떠 있지 않습니다. evoroute daemon(또는 scripts/launchagent.sh install)을 먼저 시작하세요");
    return 1;
  }
  const token = readToken(runner.cfg.home);
  if (!token) throw new Error(`토큰 파일을 읽지 못했습니다: ${tokenPath(runner.cfg.home)}`);
  const res = await fetch(`http://127.0.0.1:${d.port}/api/auth/link`, { method: "POST", headers: { "x-evoroute-token": token }, redirect: "error", signal: AbortSignal.timeout(5_000) });
  const body = (await res.json()) as { url?: string; expires_at?: number; message?: string };
  if (res.status !== 201 || !body.url) throw new Error(`링크를 받지 못했습니다(${res.status}): ${body.message ?? ""}`);
  console.log(body.url);
  console.error(`  1회용 링크입니다. ${new Date(body.expires_at!).toLocaleTimeString()}까지 브라우저에서 한 번 열면 12시간 세션이 됩니다`);
  return 0;
}

async function cmdDaemon(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { port: { type: "string" }, concurrency: { type: "string" }, "wait-lease": { type: "boolean" } } });
  const runner = await openRunner();
  // 포트·동시 실행: 옵션 > 환경변수 > config.json > 기본값
  const port = Number(values.port ?? runner.cfg.daemon?.port ?? 7788);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port: 0~65535 정수가 필요합니다");
  const concurrency = Number(values.concurrency ?? runner.cfg.daemon?.concurrency ?? 1);
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("--concurrency: 1 이상의 정수가 필요합니다");
  if (concurrency > MAX_DAEMON_CONCURRENCY) {
    // 실행 슬롯(창을 연 attempt 하나·검증 하나)이 데이터 폴더마다 하나라, 미션을 동시에 꺼내면 슬롯을 기다리는 미션이
    // attempt 없이 경과 시간 상한을 소모한다. 슬롯이 여럿이 될 때(라우터 노드)까지 1만 받는다.
    throw new Error(`--concurrency: 지금은 ${MAX_DAEMON_CONCURRENCY}만 지원합니다(실행 슬롯이 데이터 폴더마다 하나라 동시에 꺼낸 미션이 서로의 경과 시간을 소모합니다)`);
  }
  const keepalive = process.env.EVOROUTE_SSE_KEEPALIVE_MS ? Number(process.env.EVOROUTE_SSE_KEEPALIVE_MS) : undefined;
  const { Daemon, VERSION } = await import("./daemon/daemon.js");
  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
  // Slack(설계 9장): config의 slack.enabled일 때만 붙인다. 토큰은 데몬이 시작할 때 키체인에서 읽는다.
  // 운영 경보·스케줄러·동적 리마인더(mission-8/10): 경보·스케줄은 설정에 따라 켜고, 동적 리마인더 1분 틱은 항상 동작한다.
  const addons: import("./daemon/daemon.js").DaemonAddon[] = [];
  if (runner.cfg.slack?.enabled) addons.push((await import("./slack/index.js")).slackAddon(runner, log));
  addons.push((await import("./ops/addon.js")).opsAddon(runner, log));
  // 문자 후처리(mission-8 imsg-bridge): 트리아지 결과 반영·미답장 리마인드. chat.db·발송은 별도 imsg-bridge 프로세스가 한다.
  if (runner.cfg.sms.enabled) addons.push((await import("./imsg/addon.js")).smsAddon(runner, log));
  const daemon = new Daemon(runner, {
    port, concurrency, log, addons, ...(keepalive ? { keepaliveMs: keepalive } : {}),
    onLeaseLost: () => {
      log("데몬 실행권을 잃어 종료합니다(종료 코드 4)");
      process.exit(4);
    },
  });
  let r = await daemon.start();
  if (!r.ok && values["wait-lease"]) {
    // LaunchAgent용: 수동 데몬이 같은 데이터 폴더를 잡고 있으면 종료·재시작을 반복하지 않고 실행권이 빌 때까지 기다린다.
    log(`다른 데몬(pid ${r.holder.pid}${r.holder.port ? `, 포트 ${r.holder.port}` : ""})이 이 데이터 폴더를 실행 중입니다. 끝날 때까지 기다립니다`);
    const waitMs = Number(process.env.EVOROUTE_LEASE_WAIT_MS ?? 5000);
    let stop = false;
    const quit = () => { stop = true; };
    process.once("SIGTERM", quit);
    process.once("SIGINT", quit);
    while (!r.ok && !stop) {
      await new Promise((res) => setTimeout(res, waitMs));
      if (!stop) r = await daemon.start();
    }
    process.off("SIGTERM", quit);
    process.off("SIGINT", quit);
    if (stop && !r.ok) return 0;
    if (stop && r.ok) {
      await daemon.stop("SIGTERM");
      return 0;
    }
  }
  if (!r.ok) {
    console.error(`evoroute daemon: 다른 데몬(pid ${r.holder.pid}${r.holder.port ? `, 포트 ${r.holder.port}` : ""}, ${new Date(r.holder.acquired_at).toISOString()} 시작)이 이 데이터 폴더(${runner.cfg.home})를 실행 중이라 종료합니다`);
    return 3;
  }
  log(`evoroute daemon ${VERSION} · pid ${process.pid} · http://127.0.0.1:${r.port} · 동시 실행 ${concurrency} · 데이터 ${runner.cfg.home} · 토큰 ${r.tokenFile}`);
  return new Promise<number>(() => {
    let stopping = false;
    const onSignal = (sig: NodeJS.Signals) => {
      if (stopping) return;
      stopping = true;
      void daemon.stop(sig).then((left) => {
        log(`${sig}: 새 미션을 꺼내지 않고 종료합니다. ${left.length ? `실행 중이던 미션 ${left.join(", ")}의 attempt는 그대로 두고 다음 기동 때 recover·resume으로 이어 갑니다` : "실행 중이던 미션은 없습니다"}`);
        process.exit(0);
      });
    };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
  });
}

async function cmdRecover(): Promise<number> {
  const runner = await openRunner();
  const res = runner.recover();
  const { recoverScheduleRuns } = await import("./ops/scheduler.js");
  const schedRes = recoverScheduleRuns(runner.db, { cooldownMs: runner.cfg.ops.alertCooldownMinutes * 60_000 })
    .filter((r) => r.action !== "skipped_live_owner");
  if (res.length === 0 && schedRes.length === 0) console.log("수거할 attempt 없음");
  for (const r of res) console.log(`${r.attemptId}\t${r.action}${r.action === "not_started" ? "\t(창을 연 적 없는 워크플로우 attempt: evoroute resume <미션ID>가 실행한다)" : ""}`);
  for (const r of schedRes) console.log(`${r.runId}\t${r.action}\t(schedule ${r.scheduleId}${r.missionId ? `, mission ${r.missionId}` : ""})`);
  return 0;
}

async function cmdList(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { limit: { type: "string", default: "20" } } });
  const runner = await openRunner();
  const rows = runner.db
    .prepare(
      `SELECT m.id, m.status, m.title, m.created_at, m.finished_at,
              (SELECT group_concat(agent) FROM attempts a WHERE a.mission_id = m.id) AS agents
       FROM missions m ORDER BY m.created_at DESC LIMIT ?`,
    )
    .all(Number(values.limit)) as Record<string, string | number | null>[];
  for (const r of rows) {
    const secs = r.finished_at ? Math.round((Number(r.finished_at) - Number(r.created_at)) / 1000) : null;
    console.log([r.id, r.status, r.agents ?? "-", secs === null ? "…" : `${secs}s`, r.title ?? ""].join("\t"));
  }
  return 0;
}

async function cmdShow(args: string[]): Promise<number> {
  const id = args[0];
  if (!id) throw new Error("미션 ID가 필요합니다");
  const runner = await openRunner();
  return printMission(runner, id) ? 0 : 1;
}

async function cmdAlerts(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { all: { type: "boolean", default: false }, json: { type: "boolean", default: false }, limit: { type: "string" } },
  });
  const limit = values.limit !== undefined ? Number(values.limit) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 1_000)) {
    throw new Error("--limit: 1~1000 정수가 필요합니다");
  }
  const runner = await openRunner();
  try {
    const { listAlerts } = await import("./ops/alerts.js");
    const rows = listAlerts(runner.db, { all: Boolean(values.all), ...(limit !== undefined ? { limit } : {}) });
    if (values.json) {
      console.log(JSON.stringify({ alerts: rows }, null, 2));
      return 0;
    }
    if (rows.length === 0) {
      console.log(values.all ? "운영 경보 없음" : "미해결 운영 경보 없음");
      return 0;
    }
    for (const r of rows) {
      console.log([r.id, r.status, r.severity, r.kind, new Date(r.last_seen_at).toISOString(), oneLine(r.message, 120)].join("\t"));
    }
    return 0;
  } finally {
    runner.db.close();
  }
}

async function cmdSchedules(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { json: { type: "boolean", default: false } },
  });
  const runner = await openRunner();
  try {
    // 조회 명령은 읽기 전용: DB schedules를 절대 덮어쓰지 않고 메모리에서만 현재 설정을 투영한다.
    const { projectSchedules } = await import("./ops/scheduler.js");
    const { allSchedules } = await import("./ops/user-schedules.js");
    const rows = projectSchedules(runner.db, allSchedules(runner), Date.now());
    if (values.json) {
      console.log(JSON.stringify({ schedules: rows }, null, 2));
      return 0;
    }
    if (rows.length === 0) {
      console.log("등록된 스케줄 없음");
      return 0;
    }
    for (const r of rows) {
      const timing = r.cron ?? (r.every_minutes !== null ? `every ${r.every_minutes}m` : r.run_at !== null ? "once" : "-");
      const next = r.next_run_at !== null ? new Date(r.next_run_at).toISOString() : "-";
      console.log([r.id, r.enabled ? "on" : "off", r.kind, timing, `±${r.jitter_sec}s`, next, r.last_status ?? "-", r.name].join("\t"));
    }
    return 0;
  } finally {
    runner.db.close();
  }
}

async function cmdSms(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { all: { type: "boolean", default: false }, json: { type: "boolean", default: false }, limit: { type: "string" } } });
  const limit = values.limit !== undefined ? Number(values.limit) : 15;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("--limit: 1~200 정수가 필요합니다");
  const runner = await openRunner();
  try {
    const { listSms } = await import("./imsg/store.js");
    const rows = listSms(runner.db, { all: Boolean(values.all), limit });
    if (values.json) {
      console.log(JSON.stringify({ sms: rows }, null, 2));
      return 0;
    }
    if (!rows.length) {
      console.log(values.all ? "문자 없음" : "답장 대기 문자 없음");
      return 0;
    }
    for (const r of rows) {
      console.log([r.id, new Date(r.received_at).toISOString(), r.sender_label ?? r.sender, r.category, r.triage_status, r.need_reply ? "reply" : "-", r.has_draft ? "draft" : "-", oneLine(r.summary ?? "", 80)].join("\t"));
    }
    return 0;
  } finally {
    runner.db.close();
  }
}

/**
 * 격리 문자 브리지. evoroute DB를 열지 않는다: 설정(config.json)과 데몬 토큰만 읽고, 127.0.0.1 데몬 API로만 말한다.
 * Full Disk Access·Messages 자동화 권한은 이 프로세스(scripts/imsg-bridge-agent.sh가 만든 전용 node 사본)에만 준다.
 */
async function cmdImsgBridge(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      "chat-db": { type: "string" }, state: { type: "string" }, once: { type: "boolean", default: false }, "no-send": { type: "boolean", default: false },
      check: { type: "boolean", default: false }, "poll-seconds": { type: "string" }, port: { type: "string" },
    },
  });
  const cfg = loadConfig();
  const path = await import("node:path");
  const chatPath = values["chat-db"] ?? path.join(cfg.userHome, "Library", "Messages", "chat.db");
  const { ChatDb } = await import("./imsg/chatdb.js");
  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
  let chat: InstanceType<typeof ChatDb>;
  try {
    chat = new ChatDb(chatPath);
  } catch (e) {
    console.error(`imsg-bridge: chat.db를 읽기 전용으로 열지 못했습니다(${chatPath}): ${(e as Error).message}`);
    console.error("  이 프로세스(전용 node 사본)에 Full Disk Access가 있는지 확인하세요: docs/ops/air-imsg-setup.md");
    return 2;
  }
  if (values.check) {
    console.log(`imsg-bridge: chat.db 읽기 전용 열기 성공(${chatPath}), 최대 ROWID ${chat.maxRowid()}`);
    chat.close();
    return 0;
  }
  if (!cfg.sms.enabled) {
    chat.close();
    console.error("imsg-bridge: config.json의 sms.enabled가 꺼져 있습니다(기본 비활성). 켜고 데몬을 다시 시작한 뒤 실행하세요");
    return 2;
  }
  const { readToken, tokenPath } = await import("./daemon/auth.js");
  const token = readToken(cfg.home);
  if (!token) {
    chat.close();
    console.error(`imsg-bridge: 데몬 토큰을 읽지 못했습니다(${tokenPath(cfg.home)}). evoroute daemon을 먼저 띄우세요`);
    return 2;
  }
  const port = Number(values.port ?? cfg.daemon?.port ?? 7788);
  const pollSeconds = Number(values["poll-seconds"] ?? cfg.sms.bridgePollSeconds);
  if (!Number.isInteger(pollSeconds) || pollSeconds < 1 || pollSeconds > 3_600) throw new Error("--poll-seconds: 1~3600 정수가 필요합니다");
  const { DaemonClient } = await import("./imsg/client.js");
  const { OsascriptSender } = await import("./imsg/sender.js");
  const { ImsgBridge } = await import("./imsg/bridge.js");
  const { acquireBridgeLock, defaultStatePath } = await import("./imsg/state.js");
  const statePath = values.state ?? defaultStatePath(cfg.userHome);
  const sender = values["no-send"] ? null : new OsascriptSender();
  const bridge = new ImsgBridge({ chat, api: new DaemonClient(port, token), sender, statePath, log });
  // 같은 상태 파일로 브리지가 둘 돌면 서로의 커서·발송 기록을 덮어 중복 발송이 날 수 있다: 하나만 돌게 잠근다
  let unlock: () => void;
  try {
    unlock = acquireBridgeLock(statePath);
  } catch (e) {
    chat.close();
    process.stderr.write(`${(e as Error).message}\n`);
    return 2;
  }
  try {
    if (values.once) {
      const s = await bridge.tick();
      log(`imsg-bridge: 한 번 돌았습니다. 읽음 ${s.read} · 수집 ${s.ingested}(OTP 가림 ${s.otp}, 건너뜀 ${s.skipped}) · 발송 ${s.sent} · 실패 ${s.failed}`);
      return 0;
    }
    log(`imsg-bridge: 시작 · chat.db ${chatPath}(읽기 전용) · 데몬 http://127.0.0.1:${port} · ${pollSeconds}초 간격 · 발송 ${sender ? "켬" : "끔(--no-send)"} · 상태 ${statePath}`);
    const ac = new AbortController();
    const stop = () => ac.abort();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    await bridge.run(pollSeconds * 1_000, ac.signal);
    log("imsg-bridge: 종료합니다");
    return 0;
  } finally {
    unlock();
    chat.close();
  }
}

function printMission(runner: Awaited<ReturnType<typeof openRunner>>, id: string): boolean {
  const m = runner.db.prepare("SELECT * FROM missions WHERE id=?").get(id) as Record<string, unknown> | undefined;
  if (!m) {
    console.error(`미션 없음: ${id}`);
    return false;
  }
  const total = m.finished_at && m.started_at ? `${Math.round((Number(m.finished_at) - Number(m.started_at)) / 1000)}s` : "…";
  console.log(`\n${m.id}  ${m.status}  (${m.end_reason ?? "진행 중"})  ${m.workflow_id} v${m.workflow_ver}  ${total}`);
  if (m.bundle_id) console.log(`  정책 묶음 ${m.bundle_id}  입력 ${m.inputs_json}`);
  const steps = runner.db
    .prepare("SELECT * FROM step_runs WHERE mission_id=? ORDER BY depth, started_at IS NULL, started_at, step_id")
    .all(id) as Record<string, unknown>[];
  const decisions = readRouteDecisions(runner.db, id);
  for (const st of steps) {
    console.log(`  [${st.step_id}] ${st.status} · 깊이 ${st.depth} · 시도 ${st.attempts_used}`);
    const attempts = runner.db.prepare("SELECT * FROM attempts WHERE mission_id=? AND step_id=? ORDER BY seq").all(id, String(st.step_id)) as Record<string, unknown>[];
    for (const a of attempts) {
      const secs = a.finished_at && a.started_at ? ((Number(a.finished_at) - Number(a.started_at)) / 1000).toFixed(1) : "…";
      const status = a.status === "running" && a.collected_at ? "verifying" : a.status;
      console.log(`    ${a.seq}. ${a.id} ${a.agent}${a.model_resolved ? `(${a.model_resolved})` : ""} ${a.reason} → ${status}${a.fail_class ? `/${a.fail_class}` : ""} exit=${a.exit_code ?? "-"} ${secs}s`);
      const v = runner.db.prepare("SELECT type, verdict, evidence, reruns FROM verifications WHERE attempt_id=? ORDER BY idx").all(String(a.id)) as Record<string, string | number>[];
      for (const x of v) console.log(`       검증 ${x.type}: ${x.verdict}${Number(x.reruns) ? ` (재실행 ${x.reruns})` : ""} · ${oneLine(String(x.evidence ?? ""), 100)}`);
    }
    if (st.output_summary) console.log(`    결과: ${oneLine(String(st.output_summary), 200)}`);
    for (const decision of decisions.filter((d) => d.step_id === st.step_id)) {
      const chosen = decision.chosen_agent ? [decision.chosen_agent, decision.chosen_model].filter(Boolean).join("/") : "선택 없음";
      console.log(`    라우팅 ${decision.id} · ${decision.decided_by}/${decision.reason ?? "-"} → ${chosen}`);
      if (Array.isArray(decision.candidates)) for (const candidate of decision.candidates) {
        const name = [candidate.agent, candidate.model].filter(Boolean).join("/");
        console.log(`      ${name}: ${candidate.excluded?.join(", ") || (candidate.nearBudget ? "후보 (자체 예산 80% 이상)" : "후보")}`);
      }
    }
  }
  const clone = runner.db.prepare("SELECT data_json FROM events WHERE mission_id=? AND type='mission.clone_ready' LIMIT 1")
    .get(id) as { data_json: string } | undefined;
  if (clone) {
    const { workspace } = JSON.parse(clone.data_json) as { workspace: string };
    console.log(`  가져오기: git fetch ${shellQuote(workspace)} ${resultBranch(id)}`);
  }
  return true;
}

function oneLine(s: string, n: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

async function cmdVault(args: string[]): Promise<number> {
  const { runVaultCli } = await import("./security/vault.js");
  return runVaultCli(args);
}

async function cmdDoctor(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { probe: { type: "boolean" } } });
  const cfg = loadConfig();
  const rows: [string, string][] = [];
  rows.push(["node", process.version]);
  try {
    // 동적 로딩 실패를 잡기 위해 require 대신 동기 확인을 한다.
    execFileSync(process.execPath, ["-e", "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(':memory:');d.close()"], { stdio: "pipe" });
    rows.push(["node:sqlite", "ok"]);
  } catch (e) {
    rows.push(["node:sqlite", `실패: ${String((e as Error).message).split("\n")[0]}`]);
  }
  rows.push(["tmux", probe("tmux", ["-V"])]);
  if (values.probe) {
    const { probeAvailability } = await import("./doctor.js");
    for (const r of await probeAvailability(cfg)) {
      const result = r.failure ? `실패 ${r.streak}회 (${r.failure})`
        : r.reason === "limit" ? "한도 응답" : r.reason ? `one-shot ok (${r.reason})` : "one-shot ok";
      rows.push([r.agent, `${r.version ?? "버전 확인 실패"} · ${r.state} · ${result}`]);
    }
  } else {
    for (const name of REAL_AGENTS) {
      const a = getAdapter(name);
      rows.push([name, `${probe(name, a.versionArgs)}${a.verified ? "" : " (0단계 미확인 어댑터)"}`]);
    }
  }
  rows.push(["EVOROUTE_HOME", cfg.home]);
  rows.push(["tmux 소켓", cfg.tmuxSocket]);
  for (const [k, v] of rows) console.log(`${k.padEnd(14)} ${v}`);
  return 0;
}

function probe(cmd: string, args: string[]): string {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 }).trim().split("\n")[0] ?? "";
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    return err.code === "ENOENT" ? "없음" : `실패: ${err.message.split("\n")[0]}`;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(`오류: ${(err as Error).message}`);
    process.exitCode = 2;
  },
);
