import { createHash } from "node:crypto";
import { otherDaemonAlive } from "../daemon/lease.js";
import { sameProcessAlive, selfProcessStart } from "../proc.js";
import { collectFile, FailureCollector, failureSignature, signatureFromDigest } from "../signature.js";
import fs from "node:fs";
import path from "node:path";
import { getAdapter } from "../adapters/index.js";
import type { ParsedResult, PermissionProfile, StepGuard } from "../adapters/types.js";
import type { Config } from "../config.js";
import { appendEvent, type Db, tx } from "../db/db.js";
import { nextAttemptId, nextMissionId } from "../ids.js";
import { abortMission, admissionError, executionBlocker, type Limits, MINUTE_MS, missionWorkspaceOverLimit, type StopReason } from "../limits.js";
import { launched } from "../launcher.js";
import { Tmux } from "../tmux.js";
import { agentEnvironment } from "./agent-env.js";
import { type ConfigChange, discardConfigSnapshot, restoreConfig, snapshotConfig } from "./config-guard.js";
import { candidateHealth, clearQuota, markSignInUnavailable, recordQuota } from "./quota.js";
import { normalizePrompt, readExit, readText, runFile, type WrapperSpec, writeAtomic } from "./files.js";

/** 1단계는 워크플로우 엔진 전이라 단일 프롬프트를 "adhoc" 워크플로우 1단계짜리 미션으로 기록한다. */
const ADHOC_WORKFLOW = { id: "adhoc", version: 1, yaml: "id: adhoc\nversion: 1\nsteps:\n  - id: main\n    kind: general\n" };
const STEP_ID = "main";
const SUMMARY_LIMIT = 600; // step_runs.output_summary (설계 7장)
const FINAL_INLINE_LIMIT = 64 * 1024;

export interface RunRequest {
  agent: string;
  prompt: string;
  cwd?: string;
  profile?: PermissionProfile;
  model?: string;
  effort?: string;
  title?: string;
  timeoutMs?: number;
  source?: "cli" | "slack" | "web";
}

/** launch()에 넘기는 값. attempt 행은 호출하는 쪽이 이미 preparing으로 만들어 두었다. */
export interface LaunchSpec {
  missionId: string;
  stepId: string;
  attemptId: string;
  agent: string;
  promptText: string;
  workspace: string;
  runDir: string;
  existingWorkspace?: boolean;
  quotaCooldownMinutes?: number;
  maxWorkspaceBytes?: number;
  timeoutMs?: number;
  profile: PermissionProfile;
  model?: string;
  effort?: string;
  guard?: StepGuard;
  /** 워크플로우 미션: 이 실행기가 쥔 미션 실행권 토큰. 일치하지 않으면 창을 열지 않는다. */
  leaseToken?: string;
  /**
   * 시작 승인 경계(쓰기 트랜잭션 안)에서 부른다. 거부 사유를 돌려주면 창을 열지 않거나(launching 전), 연 창의 에이전트 시작
   * 게이트를 열지 않고 그 사유로 수거한다(attempt.running 전). 엔진은 취소 요청과 full 허용을 여기서 본다(리뷰 daemon 2라운드 막음 3·4).
   */
  gate?: () => { failClass: string; message: string } | null;
}

export interface Started {
  missionId: string;
  attemptId: string;
  target: string;
  runDir: string;
}

export interface AttemptRow {
  id: string;
  mission_id: string;
  step_id: string;
  agent: string;
  model: string | null;
  status: string;
  tmux_target: string | null;
  run_dir: string;
  collected_at: number | null;
  started_at: number | null;
  /** 'adhoc'이면 one-shot, 그 밖은 워크플로우 엔진 미션 */
  workflow_id: string;
  mission_started_at: number;
}

/**
 * 수거 결과. status=verifying은 워크플로우 미션에서 프로세스가 정상 종료해 엔진의 검증을 기다린다는 뜻이다
 * (attempt는 검증이 끝날 때까지 running으로 남고 단계는 verifying이 된다).
 */
export type RecoverAction = "collected" | "still_running" | "lost" | "already" | "not_started" | "leased";

export type CollectOutcome =
  | { kind: "collected"; status: "succeeded" | "failed" | "verifying"; failClass: string | null; exitCode: number | null }
  | { kind: "already" };

interface CollectOptions {
  failClassOverride?: string;
  paneDeadStatus?: number | null;
  maxWorkspaceBytes?: number;
}

export class Runner {
  readonly tmux: Tmux;
  private readonly workspaceSamples = new Map<string, { at: number; cap: number; exceeds: boolean }>();

  constructor(
    readonly db: Db,
    readonly cfg: Config,
  ) {
    this.tmux = new Tmux(cfg);
  }

  workspaceExceeds(missionId: string, cap: number, force = false): boolean {
    const last = this.workspaceSamples.get(missionId);
    if (!force && last?.cap === cap && performance.now() - last.at < 30_000) return last.exceeds;
    const exceeds = missionWorkspaceOverLimit(this.cfg, missionId, cap);
    this.workspaceSamples.set(missionId, { at: performance.now(), cap, exceeds });
    return exceeds;
  }

  forgetWorkspaceSample(missionId: string): void {
    this.workspaceSamples.delete(missionId);
  }

  /** one-shot(adhoc): 미션·단계·attempt 행을 만들고 tmux 창에서 실행을 시작한다. 결과를 기다리지 않는다. */
  start(req: RunRequest): Started {
    getAdapter(req.agent); // 이름 검사를 행 생성보다 먼저
    const profile = req.profile ?? (req.cwd ? "read-only" : "workspace-write");
    if (profile === "full") throw new Error("full은 등록된 워크플로우에서만 사용할 수 있습니다");
    const now = Date.now();
    const promptText = normalizePrompt(req.prompt);

    const previous = executionBlocker(this.db);
    if (previous?.workflow_id === ADHOC_WORKFLOW.id) this.reconcile(previous.id);
    const spec = tx(this.db, () => {
      const denied = admissionError(this.db, this.cfg, this.cfg.limits, now);
      if (denied) throw new Error(denied);
      const blocker = executionBlocker(this.db);
      if (blocker) throw new Error(`미션 ${blocker.mission_id}의 ${blocker.id}가 실행 슬롯을 사용 중입니다 (동시 실행 상한 1)`);
      // 데몬과 같은 쓰기 잠금 안에서 중재한다: 데몬이 살아 있으면 one-shot을 받지 않는다(리뷰 daemon 2라운드 막음 1).
      const daemon = otherDaemonAlive(this.db);
      if (daemon) throw new Error(`데몬(pid ${daemon.pid})이 이 데이터 폴더를 실행 중이라 one-shot을 실행하지 않습니다`);
      const routeError = this.directRouteError(req, Date.now());
      if (routeError) throw new Error(routeError);
      this.ensureAdhocWorkflow(now);
      const missionId = nextMissionId(this.db, now);
      const attemptId = nextAttemptId(this.db);
      const workspace = this.workspaceFor(missionId, 0, req.cwd);
      const runDir = this.runDirFor(missionId, 0, attemptId);
      const inputs = { agent: req.agent, prompt: promptText, cwd: workspace, profile, model: req.model ?? null };

      appendEvent(this.db, { missionId, type: "mission.created", source: "cli", data: { workflow: "adhoc", inputs } });
      this.db
        .prepare(
          `INSERT INTO missions (id, workflow_id, workflow_ver, title, inputs_json, status, source, created_at, started_at, runner_pid, runner_start)
           VALUES (?,?,?,?,?,'running',?,?,?,?,?)`,
        )
        // 접수한 프로세스를 남긴다(실행권 토큰은 없음): 그 프로세스가 창을 열기 전이면 다른 프로세스의 recover가 lost로 닫지 않는다.
        .run(missionId, ADHOC_WORKFLOW.id, ADHOC_WORKFLOW.version, req.title ?? firstLine(promptText), JSON.stringify(inputs), req.source ?? "cli", now, now,
          process.pid, selfProcessStart());
      appendEvent(this.db, { missionId, stepId: STEP_ID, type: "step.running", source: "engine" });
      this.db
        .prepare(
          `INSERT INTO step_runs (mission_id, step_id, kind, depends_on, depth, status, attempts_used, started_at)
           VALUES (?,?,'general','[]',0,'running',1,?)`,
        )
        .run(missionId, STEP_ID, now);
      appendEvent(this.db, { missionId, stepId: STEP_ID, attemptId, type: "attempt.preparing", source: "engine", data: { agent: req.agent, profile } });
      this.db
        .prepare(
          `INSERT INTO attempts (id, mission_id, step_id, seq, agent, model, effort, reason, status, workspace, run_dir)
           VALUES (?,?,?,1,?,?,?,'first','preparing',?,?)`,
        )
        .run(attemptId, missionId, STEP_ID, req.agent, req.model ?? null, req.effort ?? null, workspace, runDir);
      const launch: LaunchSpec = {
        missionId, stepId: STEP_ID, attemptId, agent: req.agent, promptText, workspace, runDir, profile, timeoutMs: req.timeoutMs,
        gate: () => {
          const message = this.directRouteError(req, Date.now());
          return message ? { failClass: "route_changed", message } : null;
        },
        ...(req.model ? { model: req.model } : {}),
        ...(req.effort ? { effort: req.effort } : {}),
      };
      return launch;
    });
    return this.launch(spec);
  }

  private directRouteError(req: RunRequest, now: number): string | null {
    const health = candidateHealth(this.db, req.agent, req.model ?? null, this.cfg.agentBudgets, now);
    if (health.unavailable) return `${req.agent} 비가용 상태입니다 (doctor --probe로 재확인)`;
    if (health.cooldownUntil > now) return `${req.agent} 쿼터 대기 중 (재개 가능 ${new Date(health.cooldownUntil).toISOString()})`;
    if (health.budgets.some(({ used, cap }) => used >= cap)) return `${req.agent} 5시간 자체 예산에 도달했습니다`;
    return null;
  }

  /**
   * 기본 작업 폴더: work/<미션>/steps/<단계 번호>/ (격리는 3단계 safety 몫).
   * 단계 ID를 경로에 쓰지 않는다: '.'·'..'이나 대소문자만 다른 ID(macOS 기본 파일시스템)가 겹치지 않게
   * 정의 순서 번호(0부터)를 쓴다(리뷰 2라운드 C). 단계 ID는 runs/<미션>/steps/<번호>/step.json에 남긴다.
   */
  workspaceFor(missionId: string, stepNo: number, cwd?: string): string {
    return cwd ? path.resolve(cwd) : path.join(this.cfg.workDir, missionId, "steps", stepDir(stepNo));
  }

  runDirFor(missionId: string, stepNo: number, attemptId: string): string {
    return path.join(this.cfg.runsDir, missionId, "steps", stepDir(stepNo), attemptId);
  }

  /**
   * 이미 만들어 둔 attempt 행(status=preparing)을 실행한다. 행을 누가 만들었는지(adhoc·엔진)는 상관하지 않는다.
   * 파일 준비 → launching 기록 → tmux 창 → running 기록.
   */
  launch(req: LaunchSpec): Started {
    const result = this.withFinalizer(req.attemptId, () => this.launchOnce(req));
    if (!result) throw new Error(`이미 처리 중인 attempt: ${req.attemptId}`);
    return result;
  }

  private launchOnce(req: LaunchSpec): Started {
    const { missionId, stepId, attemptId, workspace, runDir } = req;
    const adapter = getAdapter(req.agent);
    const promptText = normalizePrompt(req.promptText);

    const plan = adapter.build({ promptText, cwd: workspace, runDir, profile: req.profile, model: req.model, effort: req.effort, externalSandbox: this.cfg.externalSandbox, guard: req.guard });
    const [exe, ...rest] = plan.argv;
    const resolved = exe ? resolveExecutable(exe) : null;
    const spec: WrapperSpec = {
      attemptId,
      // 실행 파일을 못 찾았으면 그대로 두어 래퍼가 127로 기록하게 한다.
      argv: resolved ? launched(resolved, rest).flat() : [exe ?? "", ...rest],
      cwd: workspace,
      env: {
        ...agentEnvironment(this.cfg.userHome, this.cfg.accounts),
        EVOROUTE_ATTEMPT_ID: attemptId,
      },
      promptVia: plan.promptVia,
      runDir,
      ...(testGateTimeout() ? { gateTimeoutMs: testGateTimeout() } : {}),
    };
    // 창을 만들기 전에 launching을 먼저 기록한다. 복구 때 "launching 기록은 있는데 창도 종료 기록도 없음"이면
    // 재실행하지 않고 lost로 둔다(설계 3.4: 같은 attempt로 창을 두 번 만들지 않는다).
    const target = Tmux.target(missionId, attemptId);
    // 창을 열기 직전의 쓰기 트랜잭션: attempt가 아직 preparing이고, 워크플로우 미션이면 실행권이 내 것인지 확인한다.
    // 아니면 창을 열지 않는다(리뷰 2라운드 B). recover는 살아 있는 실행권의 attempt를 건드리지 않으므로 이 뒤로는 경합이 없다.
    const authorized = () => this.db.prepare(`
      SELECT 1 FROM attempts a JOIN missions m ON m.id=a.mission_id
      WHERE a.id=? AND a.status='preparing' AND a.collected_at IS NULL AND
        (m.workflow_id='adhoc' OR m.runner_token=?)
    `).get(attemptId, req.leaseToken ?? null) !== undefined;
    if (!authorized()) throw new Error(`실행할 수 없는 attempt (preparing이 아니거나 미션 실행권이 없음): ${attemptId}`);

    let configSnapshot: string;
    let termLog: { dev: string; ino: string; birth: string };
    try {
      fs.mkdirSync(runDir, { recursive: true });
      termLog = createTermLog(runFile(runDir, "term"));
      if (!req.existingWorkspace) fs.mkdirSync(workspace, { recursive: true });
      writeAtomic(path.join(path.dirname(runDir), "step.json"), JSON.stringify({ missionId, stepId, workspace }, null, 2));
      fs.writeFileSync(runFile(runDir, "prompt"), promptText);
      writeAtomic(runFile(runDir, "spec"), JSON.stringify(spec, null, 2));
      const previous = this.latestConfigCheckpoint();
      if (previous) {
        const changes = restoreConfig(this.cfg, previous.id, previous.hash, attemptId);
        if (changes.length) {
          tx(this.db, () => {
            this.recordConfigChanges(this.getAttempt(previous.id)!, changes, attemptId);
            const errors = changes.filter((change) => change.restoreError);
            if (errors.length) this.recordConfigChanges(this.getAttempt(attemptId)!, errors);
          });
          return this.failLaunchOnce(attemptId, "직전 attempt 종료 뒤 보호 파일이 변경되었습니다", "config_tampered");
        }
      }
      configSnapshot = snapshotConfig(this.cfg, this.db, attemptId);
    } catch (e) {
      return this.failLaunchOnce(attemptId, `attempt 파일을 준비하지 못했습니다: ${(e as Error).message}`);
    }

    const refusedBefore = tx(this.db, () => {
      if (!authorized()) throw new Error(`attempt 실행권을 잃었습니다: ${attemptId}`);
      const refused = req.gate?.() ?? null;
      if (refused) return refused;
      appendEvent(this.db, { missionId, stepId, attemptId, type: "attempt.launching", source: "engine",
        data: { target, argv0: spec.argv[0], quotaCooldownMinutes: req.quotaCooldownMinutes, maxWorkspaceBytes: req.maxWorkspaceBytes, timeoutMs: req.timeoutMs, configSnapshot, termLog } });
      this.db.prepare("UPDATE attempts SET status='launching', tmux_target=? WHERE id=?").run(target, attemptId);
      return null;
    });
    if (refusedBefore) return this.failLaunchOnce(attemptId, refusedBefore.message, refusedBefore.failClass);

    try {
      this.tmux.openWindow(missionId, attemptId, [process.execPath, this.cfg.cliPath, "exec", "--spec", runFile(runDir, "spec")], workspace);
      this.tmux.pipeToFile(target, runFile(runDir, "term"));
    } catch (e) {
      // 창을 못 만들었으면 종료 기록을 직접 남기고 수거한다(launch 실패).
      writeAtomic(runFile(runDir, "exit"), JSON.stringify({ code: 125, signal: null, spawnError: `tmux: ${(e as Error).message}`, finishedAt: Date.now() }));
      this.collectOnce(attemptId, {});
      return { missionId, attemptId, target, runDir };
    }
    // 에이전트 시작 게이트를 열기 전의 마지막 승인: 취소 요청·권한을 같은 쓰기 트랜잭션에서 보고 attempt.running을 적는다.
    // 요청이 이 트랜잭션보다 먼저면 게이트를 열지 않는다(에이전트는 시작하지 않는다). 나중이면 실행 중 attempt의 기존 중단 경로를 탄다.
    const refusedAfter = tx(this.db, () => {
      const refused = req.gate?.() ?? null;
      if (refused) return refused;
      appendEvent(this.db, { missionId, stepId, attemptId, type: "attempt.running", source: "process" });
      this.db.prepare("UPDATE attempts SET status='running', started_at=? WHERE id=? AND status='launching'").run(Date.now(), attemptId);
      return null;
    });
    if (refusedAfter) {
      try {
        this.tmux.killWindow(target);
      } catch {
        // 이미 닫힘
      }
      writeAtomic(runFile(runDir, "exit"), JSON.stringify({ code: 125, signal: null, spawnError: `시작 전 거부: ${refusedAfter.message}`, finishedAt: Date.now() }));
      this.collectOnce(attemptId, { failClassOverride: refusedAfter.failClass });
      return { missionId, attemptId, target, runDir };
    }
    testCrashAfterApproval();
    fs.writeFileSync(runFile(runDir, "startGate"), String(Date.now()));
    return { missionId, attemptId, target, runDir };
  }

  failLaunch(attemptId: string, message: string, limit?: "max_wall_minutes" | "max_workspace_bytes"): Started {
    const result = this.withFinalizer(attemptId, () => this.failLaunchOnce(attemptId, message, limit));
    if (!result) throw new Error(`이미 처리 중인 attempt: ${attemptId}`);
    return result;
  }

  private failLaunchOnce(attemptId: string, message: string, failClassOverride?: string): Started {
    const a = this.getAttempt(attemptId);
    if (!a || a.status !== "preparing" || a.collected_at !== null) throw new Error(`준비 중인 attempt가 없습니다: ${attemptId}`);
    fs.mkdirSync(a.run_dir, { recursive: true });
    writeAtomic(runFile(a.run_dir, "exit"), JSON.stringify({ code: 125, signal: null, spawnError: message, finishedAt: Date.now() }));
    this.collectOnce(attemptId, { failClassOverride });
    return { missionId: a.mission_id, attemptId, target: Tmux.target(a.mission_id, attemptId), runDir: a.run_dir };
  }

  /** 파일 부작용 동안 SQLite 쓰기 잠금을 유지하지 않고, 죽은 실행기의 소유권은 회수한다. */
  private withFinalizer<T>(attemptId: string, work: () => T): T | undefined {
    const a = this.getAttempt(attemptId);
    if (!a) throw new Error(`attempt 없음: ${attemptId}`);
    if (a.collected_at !== null) return undefined;
    const held = tx(this.db, () => {
      if (this.getAttempt(attemptId)?.collected_at !== null) return false;
      const last = this.db.prepare(`SELECT type,data_json FROM events WHERE attempt_id=?
        AND type IN ('attempt.finalizer_claimed','attempt.finalizer_released') ORDER BY seq DESC LIMIT 1`).get(attemptId);
      if (last?.type === "attempt.finalizer_claimed") {
        const { pid, start } = JSON.parse(String(last.data_json)) as { pid: number; start: string | null };
        if (sameProcessAlive(pid, start)) return false;
      }
      appendEvent(this.db, { missionId: a.mission_id, stepId: a.step_id, attemptId, type: "attempt.finalizer_claimed",
        source: "engine", data: { pid: process.pid, start: selfProcessStart() } });
      return true;
    });
    if (!held) return undefined;
    try {
      return work();
    } finally {
      appendEvent(this.db, { missionId: a.mission_id, stepId: a.step_id, attemptId, type: "attempt.finalizer_released", source: "engine" });
    }
  }

  /** 창의 종료 기록을 기다리며 시간·정체·작업 폴더 상한을 감시한다. */
  async waitAndCollect(attemptId: string, opts: {
    timeoutMs: number;
    deadline?: number;
    stallMs?: number;
    wallDeadline?: number;
    maxWorkspaceBytes?: number;
    pollMs?: number;
    /** 매 폴링마다 묻는 외부 중단 사유(예: 미션 취소 요청). 있으면 그 사유로 kill한다. */
    stop?: () => StopReason | undefined;
  }): Promise<CollectOutcome> {
    const poll = opts.pollMs ?? 300;
    const polledAt = Date.now();
    // attempt 마감: 명시가 없으면 폴링 시작이 아니라 기록된 시작 시각(started_at)과 접수 때 기록한 timeout으로 잡는다.
    // reconcile과 같은 마감을 쓴다(리뷰 daemon 3라운드 막음 2).
    const timeoutMs = this.launchPolicy(attemptId).timeoutMs ?? opts.timeoutMs;
    for (;;) {
      const a = this.getAttempt(attemptId);
      if (!a) throw new Error(`attempt 없음: ${attemptId}`);
      if (a.collected_at !== null) return { kind: "already" };
      const deadline = opts.deadline ?? (a.started_at ?? polledAt) + timeoutMs;
      const pendingStop = this.stopReason(a);
      const now = Date.now();
      const wall = opts.wallDeadline ?? a.mission_started_at + this.cfg.limits.max_wall_minutes * MINUTE_MS;
      // 이미 기록된 중단 사유(attempt.killing)는 그대로 쓴다
      if (pendingStop) return this.kill(attemptId, pendingStop);
      const workspaceCap = opts.maxWorkspaceBytes ?? this.cfg.limits.max_workspace_bytes;
      // 종료 기록이 있으면 지금 시각이 아니라 종료 시각으로 마감을 판정한다: 마감 앞에 끝나고 늦게 수거한 것은 결과 그대로다
      const exit = readExit(a.run_dir);
      if (exit) return this.collect(attemptId, { failClassOverride: lateClass(exit.finishedAt, wall, deadline), maxWorkspaceBytes: workspaceCap });
      const external = opts.stop?.();
      if (external) return this.kill(attemptId, external);
      if (now >= wall) return this.kill(attemptId, "max_wall_minutes");
      if (this.workspaceExceeds(a.mission_id, workspaceCap)) return this.kill(attemptId, "max_workspace_bytes");
      const pane = a.tmux_target ? this.tmux.paneState(a.tmux_target) : null;
      if (!pane || pane.dead) {
        // 래퍼가 종료 기록을 쓰기 직전일 수 있으니 잠깐 더 본다.
        await sleep(500);
        if (readExit(a.run_dir)) continue;
        return pane ? this.collect(attemptId, { paneDeadStatus: pane.deadStatus }) : this.markLost(attemptId, "window vanished");
      }
      const signIn = getAdapter(a.agent).isWaitingForSignIn;
      if (signIn?.(readText(runFile(a.run_dir, "stderr"), 4096))) return this.kill(attemptId, "sign_in");
      if (now >= deadline) return this.kill(attemptId, "timeout");
      const idleBudget = opts.stallMs ?? this.cfg.limits.stall_minutes * MINUTE_MS;
      const last = lastLogActivity(a);
      if (now - last >= idleBudget) return this.kill(attemptId, "stalled");
      await sleep(Math.max(1, Math.min(poll, wall - now, deadline - now, last + idleBudget - now)));
    }
  }

  /**
   * 주인 없이 남은 attempt(데몬이 넘겨받은 detach one-shot 등)가 넘긴 상한. 접수 때 기록한 timeout(attempt.launching)과
   * 미션 wall 상한을 본다. 넘었으면 kill 사유, 아니면 undefined(리뷰 daemon 2라운드 막음 1).
   */
  overdue(attemptId: string, now = Date.now()): StopReason | undefined {
    const a = this.getAttempt(attemptId);
    if (!a || a.collected_at !== null) return undefined;
    if (now >= a.mission_started_at + this.cfg.limits.max_wall_minutes * MINUTE_MS) return "max_wall_minutes";
    const timeoutMs = this.launchPolicy(attemptId).timeoutMs ?? this.cfg.limits.timeout_minutes * MINUTE_MS;
    if (a.started_at !== null && now >= a.started_at + timeoutMs) return "timeout";
    return undefined;
  }

  /** SIGINT(C-c) → 10초 → 창 종료(SIGHUP) 순서로 멈추고 수거한다(설계 3.4 축약판). */
  async kill(attemptId: string, reason: StopReason, graceMs = 10_000): Promise<CollectOutcome> {
    const a = this.getAttempt(attemptId);
    if (!a || a.collected_at !== null) return { kind: "already" };
    const why = tx(this.db, () => {
      const cur = this.getAttempt(attemptId)!;
      if (cur.collected_at !== null) return null;
      const pending = this.stopReason(cur);
      if (pending) return pending;
      appendEvent(this.db, { missionId: a.mission_id, stepId: a.step_id, attemptId, type: "attempt.killing", source: "engine", data: { why: reason } });
      this.db.prepare("UPDATE attempts SET status='killing' WHERE id=?").run(attemptId);
      return reason;
    });
    if (!why) return { kind: "already" };
    if (a.tmux_target && !readExit(a.run_dir) && this.tmux.windowExists(a.tmux_target)) {
      this.tmux.sendInterrupt(a.tmux_target);
      const until = Date.now() + graceMs;
      while (Date.now() < until && !readExit(a.run_dir) && this.tmux.paneState(a.tmux_target)?.dead === false) await sleep(200);
      if (!readExit(a.run_dir)) this.tmux.killWindow(a.tmux_target);
    }
    return this.collect(attemptId, { failClassOverride: why });
  }

  private launchPolicy(attemptId: string): { quotaCooldownMinutes?: number; maxWorkspaceBytes?: number; timeoutMs?: number; configSnapshot?: boolean | string } {
    const launch = this.db.prepare("SELECT data_json FROM events WHERE attempt_id=? AND type='attempt.launching' ORDER BY seq DESC LIMIT 1").get(attemptId);
    return launch ? JSON.parse(String(launch.data_json)) as { quotaCooldownMinutes?: number; maxWorkspaceBytes?: number; timeoutMs?: number; configSnapshot?: boolean | string } : {};
  }

  private stopReason(a: AttemptRow): StopReason | undefined {
    if (a.status !== "killing") return undefined;
    const event = this.db.prepare("SELECT data_json FROM events WHERE attempt_id=? AND type='attempt.killing' ORDER BY seq DESC LIMIT 1").get(a.id);
    return event ? (JSON.parse(String(event.data_json)) as { why: StopReason }).why : undefined;
  }

  /**
   * 결과 수거. attempt당 정확히 한 번만 기록한다(설계 3.4).
   * BEGIN IMMEDIATE 안에서 collected_at IS NULL을 확인하고, UPDATE에도 같은 조건을 건다.
   */
  collect(attemptId: string, opts: CollectOptions = {}): CollectOutcome {
    return this.withFinalizer(attemptId, () => this.collectOnce(attemptId, opts)) ?? { kind: "already" };
  }

  private collectOnce(attemptId: string, opts: CollectOptions): CollectOutcome {
    const a = this.getAttempt(attemptId);
    if (!a) throw new Error(`attempt 없음: ${attemptId}`);
    if (a.collected_at !== null) return { kind: "already" };

    const adapter = getAdapter(a.agent);
    const exit = readExit(a.run_dir);
    const stdout = readText(runFile(a.run_dir, "stdout"));
    const stderr = readText(runFile(a.run_dir, "stderr"), 64 * 1024);
    const signinWarning = adapter.signInWarning?.(stderr, stdout);
    const specLast = path.join(a.run_dir, "last.md");
    const lastMessage = fs.existsSync(specLast) ? readText(specLast) : null;
    const parsed: ParsedResult = adapter.parse(stdout, { lastMessage, stderr });
    const exitCode = exit?.code ?? opts.paneDeadStatus ?? null;

    const adhoc = a.workflow_id === ADHOC_WORKFLOW.id;
    const checks = [
      { type: "exit_code", pass: exitCode === 0, evidence: exit?.spawnError ?? `exit=${exitCode}${exit?.signal ? ` signal=${exit.signal}` : ""}` },
    ];
    // one-shot은 출력 비어 있음도 여기서 본다. 워크플로우는 단계의 verify 목록(output_nonempty 등)을 엔진이 돌린다.
    if (adhoc) checks.push({ type: "output_nonempty", pass: parsed.finalText.trim().length > 0, evidence: `${parsed.finalText.length} chars` });
    const now = Date.now();
    // 최종 출력 전문은 트랜잭션 전에 파일로 남긴다(같은 내용이라 두 번 써도 같다).
    const finalPath = runFile(a.run_dir, "final");
    if (parsed.finalText) writeAtomic(finalPath, parsed.finalText);

    const configChanges = this.inspectConfig(a);
    const { maxWorkspaceBytes, quotaCooldownMinutes } = this.launchPolicy(a.id);
    // launch를 마친 attempt를 수거할 때 마지막 작업 폴더 크기를 확정한다.
    const over = a.status !== "preparing" && this.workspaceExceeds(
      a.mission_id, opts.maxWorkspaceBytes ?? maxWorkspaceBytes ?? this.cfg.limits.max_workspace_bytes, true,
    );
    const done = tx(this.db, () => {
      const cur = this.getAttempt(attemptId)!;
      if (cur.collected_at !== null) return null;

      const requestedStop = this.stopReason(cur) ?? opts.failClassOverride;
      const stop = !requestedStop && over ? "max_workspace_bytes" : requestedStop;
      const tampered = this.recordConfigChanges(a, configChanges);
      const forced = tampered ? "config_tampered" : stop;
      const providerBlocked = parsed.ok !== true && (parsed.hint === "sign_in" || parsed.hint === "limit");
      const processOk = !forced && checks.every((c) => c.pass) && parsed.ok !== false && !providerBlocked;
      let failClass = processOk ? null : decideFailClass(forced, exit?.spawnError, parsed, exitCode);
      if (!adhoc && failClass === "verify") failClass = "agent_error"; // 종료 코드 0인데 CLI가 스스로 실패를 밝힌 경우
      const failSignature = failClass
        ? agentFailureSignature(failClass, runFile(a.run_dir, "stderr"), stderr, parsed.errorText, checks.find((c) => !c.pass)?.evidence ?? "")
        : null;
      const status: "succeeded" | "failed" | "verifying" = !processOk ? "failed" : adhoc ? "succeeded" : "verifying";
      const summary = (processOk ? parsed.finalText : `[${failClass}] ${tampered ? "보호 파일이 변경되었습니다" : exit?.spawnError ?? parsed.errorText ?? parsed.finalText}`).slice(0, SUMMARY_LIMIT);


      if (signinWarning) {
        appendEvent(this.db, {
          missionId: a.mission_id,
          stepId: a.step_id,
          attemptId,
          type: "agent.signin_expiring",
          source: "process",
          data: signinWarning,
        });
      }
      if (failClass === "blocked") {
        markSignInUnavailable(this.db, a.agent, now);
        appendEvent(this.db, { missionId: a.mission_id, stepId: a.step_id, attemptId,
          type: "agent.sign_in_required", source: "process", data: { agent: a.agent, reason: "sign_in" } });
      }
      appendEvent(this.db, {
        missionId: a.mission_id,
        stepId: a.step_id,
        attemptId,
        type: "attempt.collected",
        source: "process",
        // finalSha256: 최종 출력 파일(final)의 신원. 나중에 파일을 읽는 쪽(Slack 첨부)이 같은 내용인지 대조한다.
        data: { status, failClass, failSignature, exitCode, hint: failClass === "blocked" ? "sign_in" : parsed.hint ?? null,
          ...(failClass === "limited" ? { quotaScope: parsed.quotaScope ?? "account" } : {}),
          finalSha256: parsed.finalText ? createHash("sha256").update(parsed.finalText).digest("hex") : null },
      });
      const r = this.db
        .prepare(
          `UPDATE attempts SET status=?, fail_class=?, fail_signature=?, exit_code=?, session_ref=?, model_resolved=?,
             provider_usage_json=?, collected_at=?, finished_at=?
           WHERE id=? AND collected_at IS NULL`,
        )
        .run(
          // 워크플로우의 정상 종료 attempt는 엔진 검증이 끝날 때까지 running으로 둔다.
          status === "verifying" ? "running" : status, failClass, failSignature, exitCode, parsed.sessionRef ?? null, parsed.modelResolved ?? null,
          parsed.providerUsage ? JSON.stringify(parsed.providerUsage) : null, now, exit?.finishedAt ?? now, attemptId,
        );
      if (Number(r.changes) !== 1) throw new Error(`수거 경합: ${attemptId}`);

      const vstmt = this.db.prepare("INSERT INTO verifications (attempt_id, idx, type, verdict, evidence, created_at) VALUES (?,?,?,?,?,?)");
      checks.forEach((c, i) => vstmt.run(attemptId, i, c.type, c.pass ? "pass" : "fail", c.evidence, now));

      const astmt = this.db.prepare("INSERT INTO artifacts (attempt_id, kind, path, inline_text, bytes, created_at) VALUES (?,?,?,?,?,?)");
      if (parsed.finalText) {
        astmt.run(attemptId, "final", finalPath, parsed.finalText.slice(0, FINAL_INLINE_LIMIT), Buffer.byteLength(parsed.finalText), now);
      }
      for (const [kind, name] of [["stream", "stdout"], ["term_log", "term"], ["stderr", "stderr"]] as const) {
        const p = runFile(a.run_dir, name);
        if (fs.existsSync(p)) astmt.run(attemptId, kind, p, null, fs.statSync(p).size, now);
      }

      if (failClass === "limited") {
        recordQuota(this.db, a.agent, attemptId, now, quotaCooldownMinutes ?? this.cfg.limits.quota_cooldown_minutes, parsed.quotaResetAt, {
          quotaScope: parsed.quotaScope ?? "account",
          model: a.model,
        });
      } else if (processOk) {
        clearQuota(this.db, a.agent, now, { quotaScope: "account" });
        if (a.model) clearQuota(this.db, a.agent, now, { quotaScope: "model", model: a.model });
      }

      if (stop === "max_wall_minutes" || stop === "max_workspace_bytes") {
        this.projectWorkflow(a, false, { attemptId, failClass, failSignature, summary, now });
        abortMission(this.db, a.mission_id, stop);
      } else if (adhoc) this.projectAdhoc(a, processOk ? "succeeded" : "failed", attemptId, summary, now);
      else this.projectWorkflow(a, processOk, { attemptId, failClass, failSignature, summary, now });
      const obsolete = status === "verifying" ? undefined : this.checkpointConfig(a, configChanges);
      return { outcome: { kind: "collected", status, failClass, exitCode } as const, obsolete };
    });
    if (!done) return { kind: "already" };

    if (a.tmux_target) this.tmux.killWindow(a.tmux_target);
    if (done.outcome.status !== "verifying") this.pruneConfig(a.id, done.obsolete);
    if (adhoc) this.forgetWorkspaceSample(a.mission_id);
    return done.outcome;
  }

  inspectConfig(a: AttemptRow): ConfigChange[] {
    return restoreConfig(this.cfg, a.id, this.launchPolicy(a.id).configSnapshot);
  }

  /** 원복은 호출자가 마쳤다. 이벤트와 상태 전이를 함께 기록한다. */
  recordConfigChanges(a: AttemptRow, changes: ConfigChange[], detectedBefore?: string): boolean {
    for (const change of changes) {
      if (detectedBefore && this.db.prepare(`SELECT 1 FROM events WHERE attempt_id=? AND type='attempt.config_tampered'
        AND json_extract(data_json,'$.detectedBefore')=? AND json_extract(data_json,'$.path')=?`).get(a.id, detectedBefore, change.path)) continue;
      appendEvent(this.db, {
        missionId: a.mission_id, stepId: a.step_id, attemptId: a.id,
        type: "attempt.config_tampered", source: "engine", data: { ...change, detectedBefore },
      });
    }
    return changes.length > 0;
  }

  private latestConfigCheckpoint(): { id: string; hash: string } | undefined {
    const event = this.db.prepare("SELECT attempt_id,data_json FROM events WHERE type='attempt.config_checkpoint' ORDER BY seq DESC LIMIT 1").get();
    return event ? { id: String(event.attempt_id), hash: String(JSON.parse(String(event.data_json)).hash) } : undefined;
  }

  /** 검증이나 수거 상태 전이와 함께 다음 실행의 기준을 고정한다. */
  checkpointConfig(a: AttemptRow, changes: ConfigChange[]): string | undefined {
    const hash = this.launchPolicy(a.id).configSnapshot;
    if (typeof hash !== "string" || changes.some((change) => change.restoreError)) return undefined;
    const previous = this.latestConfigCheckpoint();
    if (previous?.id === a.id) return undefined;
    appendEvent(this.db, { missionId: a.mission_id, stepId: a.step_id, attemptId: a.id, type: "attempt.config_checkpoint", source: "engine", data: { hash } });
    return previous?.id;
  }

  pruneConfig(attemptId: string, obsolete?: string): void {
    if (obsolete) discardConfigSnapshot(this.cfg, obsolete);
    if (this.latestConfigCheckpoint()?.id !== attemptId) discardConfigSnapshot(this.cfg, attemptId);
  }

  /** one-shot 미션: 단계 하나뿐이므로 attempt 결과가 곧 단계·미션 결과다(1단계 동작 그대로). */
  private projectAdhoc(a: AttemptRow, status: "succeeded" | "failed", attemptId: string, summary: string, now: number): void {
    appendEvent(this.db, { missionId: a.mission_id, stepId: a.step_id, type: `step.${status}`, source: "engine" });
    this.db
      .prepare("UPDATE step_runs SET status=?, final_attempt_id=?, output_summary=?, finished_at=? WHERE mission_id=? AND step_id=?")
      .run(status, attemptId, summary, now, a.mission_id, a.step_id);
    this.closeMission(a.mission_id, status, status === "succeeded" ? "all_steps_done" : `step_failed:${a.step_id}`, now);
  }

  /**
   * 워크플로우 미션: 단계 상태만 한 칸 옮기고 판단은 엔진에 맡긴다(설계 5.3).
   *   프로세스 정상 종료 → verifying (엔진이 verify 목록을 돌린다)
   *   그 밖(종료 코드·한도·시간 초과·lost·launch) → retry_pending (엔진이 재시도·승격·실패를 정한다)
   */
  private projectWorkflow(
    a: AttemptRow,
    processOk: boolean,
    r: { attemptId: string; failClass: string | null; failSignature: string | null; summary: string; now: number },
  ): void {
    // 동시에 돌던 다른 단계가 미션을 끝냈으면 이 단계도 그때 닫혔다.
    const open = this.db.prepare("SELECT 1 FROM step_runs WHERE mission_id=? AND step_id=? AND status='running'").get(a.mission_id, a.step_id);
    if (!open) return;
    const next = processOk ? "verifying" : "retry_pending";
    appendEvent(this.db, {
      missionId: a.mission_id,
      stepId: a.step_id,
      attemptId: r.attemptId,
      type: `step.${next}`,
      source: "engine",
      data: processOk ? undefined : { failClass: r.failClass, signature: r.failSignature, summary: r.summary },
    });
    this.db
      .prepare("UPDATE step_runs SET status=?, output_summary=? WHERE mission_id=? AND step_id=?")
      .run(next, processOk ? null : r.summary, a.mission_id, a.step_id);
  }

  /** 창도 종료 기록도 없는 attempt. 다시 실행하지 않고 lost로 닫는다. */
  markLost(attemptId: string, why: string, failClass = "lost"): CollectOutcome {
    return this.withFinalizer(attemptId, () => this.markLostOnce(attemptId, why, failClass)) ?? { kind: "already" };
  }

  private markLostOnce(attemptId: string, why: string, failClass: string): CollectOutcome {
    const a = this.getAttempt(attemptId);
    if (!a) throw new Error(`attempt 없음: ${attemptId}`);
    const now = Date.now();
    const changes = this.inspectConfig(a);
    const { maxWorkspaceBytes } = this.launchPolicy(a.id);
    const over = this.workspaceExceeds(a.mission_id, maxWorkspaceBytes ?? this.cfg.limits.max_workspace_bytes, true);
    const done = tx(this.db, () => {
      const cur = this.db.prepare("SELECT collected_at FROM attempts WHERE id=?").get(attemptId) as { collected_at: number | null };
      if (cur.collected_at !== null) return null;
      const actual = this.recordConfigChanges(a, changes) ? "config_tampered" : over ? "max_workspace_bytes" : failClass;
      const failSignature = signature(actual, why);
      appendEvent(this.db, { missionId: a.mission_id, stepId: a.step_id, attemptId, type: "attempt.lost", source: "engine", data: { why, failClass: actual } });
      this.db
        .prepare("UPDATE attempts SET status=?, fail_class=?, fail_signature=?, collected_at=?, finished_at=? WHERE id=? AND collected_at IS NULL")
        .run(actual === "lost" ? "lost" : "failed", actual, failSignature, now, now, attemptId);
      const summary = `[${actual}] ${why}`;
      if (over) {
        this.projectWorkflow(a, false, { attemptId, failClass: actual, failSignature, summary, now });
        abortMission(this.db, a.mission_id, "max_workspace_bytes");
      } else if (a.workflow_id === ADHOC_WORKFLOW.id) this.projectAdhoc(a, "failed", attemptId, summary, now);
      else this.projectWorkflow(a, false, { attemptId, failClass: actual, failSignature, summary, now });
      return { failClass: actual, obsolete: this.checkpointConfig(a, changes) };
    });
    if (!done) return { kind: "already" };
    if (a.tmux_target) this.tmux.killWindow(a.tmux_target);
    this.pruneConfig(attemptId, done.obsolete);
    if (a.workflow_id === ADHOC_WORKFLOW.id) this.forgetWorkspaceSample(a.mission_id);
    return { kind: "collected", status: "failed", failClass: done.failClass, exitCode: null };
  }

  /**
   * 데몬(또는 CLI) 재시작 복구(설계 3.4). 수거되지 않은 attempt마다:
   *  - 종료 기록이 있으면 → 수거
   *  - 창이 살아 있으면 → 그대로 둔다(관측 재개)
   *  - 창은 죽었는데 종료 기록이 없으면 → pane_dead_status로 수거
   *  - 둘 다 없으면 → lost. 재실행하지 않는다
   */
  recover(): { attemptId: string; action: RecoverAction }[] {
    const rows = this.db
      .prepare("SELECT id FROM attempts WHERE collected_at IS NULL ORDER BY id")
      .all() as { id: string }[];
    return rows.map((r) => ({ attemptId: r.id, action: this.reconcile(r.id) }));
  }

  /**
   * attempt 하나를 tmux 창·종료 기록과 맞춘다(recover의 한 줄). 엔진도 재시작할 때 자기 실행권 토큰을 주고 부른다.
   * 다른 살아 있는 실행기가 실행권을 쥔 워크플로우 미션의 attempt는 건드리지 않는다(leased, 리뷰 2라운드 B).
   */
  reconcile(attemptId: string, opts: { leaseToken?: string; timeoutMs?: number } = {}): RecoverAction {
    const r = this.getAttempt(attemptId);
    if (!r || r.collected_at !== null) return "already";
    const m = this.db.prepare("SELECT runner_pid, runner_start, runner_token FROM missions WHERE id=?").get(r.mission_id) as {
      runner_pid: number | null; runner_start: string | null; runner_token: string | null;
    };
    if (r.workflow_id !== ADHOC_WORKFLOW.id) {
      if (m.runner_token && m.runner_token !== opts.leaseToken && sameProcessAlive(m.runner_pid, m.runner_start)) return "leased";
    } else if (m.runner_pid !== null && m.runner_pid !== process.pid && !readExit(r.run_dir) && (r.status === "preparing" || r.status === "launching") &&
      sameProcessAlive(m.runner_pid, m.runner_start)) {
      // one-shot을 접수한 다른 프로세스가 아직 창을 여는 중이다(행을 만든 뒤 창을 열기 전). lost로 닫지 않는다(리뷰 daemon 2라운드 막음 1).
      return "leased";
    }
    // 워크플로우 미션에서 행만 만들고 창을 연 적이 없는 attempt는 실행된 적이 없다. lost로 소모하지 않고
    // 엔진(resume)이 그대로 실행하게 둔다. one-shot(adhoc)은 1단계처럼 lost로 닫는다.
    if (r.status === "preparing" && r.tmux_target === null && r.workflow_id !== ADHOC_WORKFLOW.id) return "not_started";
    const exit = readExit(r.run_dir);
    if (exit) {
      // 종료 시각을 마감과 비교한다: 수거가 늦어도(데몬이 넘겨받은 detach 등) 마감 앞에 끝났으면 그대로, 뒤에 끝났으면 상한 초과다
      // (리뷰 daemon 3라운드 막음 2). wall은 실행기 설정 상한을 쓰는 one-shot에만 본다. 워크플로우 미션은 접수 때 고정한 상한을
      // 엔진이 수거 뒤에 본다.
      const deadline = r.started_at === null ? Infinity
        : r.started_at + (this.launchPolicy(r.id).timeoutMs ?? opts.timeoutMs ?? this.cfg.limits.timeout_minutes * MINUTE_MS);
      const wall = r.workflow_id === ADHOC_WORKFLOW.id ? r.mission_started_at + this.cfg.limits.max_wall_minutes * MINUTE_MS : Infinity;
      return this.collect(r.id, { failClassOverride: lateClass(exit.finishedAt, wall, deadline) }).kind === "collected" ? "collected" : "already";
    }
    const pane = r.tmux_target ? this.tmux.paneState(r.tmux_target) : null;
    if (pane && !pane.dead) return "still_running";
    if (pane?.dead || r.status === "killing") {
      return this.collect(r.id, { paneDeadStatus: pane?.deadStatus }).kind === "collected" ? "collected" : "already";
    }
    return this.markLost(r.id, "no window and no exit record at recovery").kind === "collected" ? "lost" : "already";
  }

  getAttempt(id: string): AttemptRow | undefined {
    return this.db
      .prepare(
        `SELECT a.id, a.mission_id, a.step_id, a.agent, a.model, a.status, a.tmux_target, a.run_dir, a.collected_at, a.started_at, m.workflow_id, coalesce(m.started_at,m.created_at) AS mission_started_at
         FROM attempts a JOIN missions m ON m.id = a.mission_id WHERE a.id=?`,
      )
      .get(id) as AttemptRow | undefined;
  }

  private closeMission(missionId: string, status: "succeeded" | "failed", endReason: string, now: number): void {
    appendEvent(this.db, { missionId, type: `mission.${status}`, source: "engine", data: { endReason } });
    this.db
      .prepare("UPDATE missions SET status=?, end_reason=?, finished_at=? WHERE id=? AND status='running'")
      .run(status, endReason, now, missionId);
  }

  private ensureAdhocWorkflow(now: number): void {
    this.db
      .prepare("INSERT OR IGNORE INTO workflow_defs (id, version, yaml, sha256, created_at) VALUES (?,?,?,?,?)")
      .run(ADHOC_WORKFLOW.id, ADHOC_WORKFLOW.version, ADHOC_WORKFLOW.yaml, sha256(ADHOC_WORKFLOW.yaml), now);
  }
}

function lastLogActivity(a: AttemptRow): number {
  const times = (["stdout", "term", "stderr"] as const).map((name) => {
    const st = fs.lstatSync(runFile(a.run_dir, name), { throwIfNoEntry: false });
    return st?.isFile() && st.size > 0 ? st.mtimeMs : 0;
  });
  return Math.min(Date.now(), Math.max(...times, a.started_at ?? a.mission_started_at));
}

function decideFailClass(override: string | undefined, spawnError: string | undefined, parsed: ParsedResult, exitCode: number | null): string {
  if (override === "sign_in") return "blocked";
  if ((override === "timeout" || override === "stalled") && parsed.ok !== true && parsed.hint === "sign_in") return "blocked";
  if (override) return override;
  if (spawnError) return "launch";
  if (parsed.hint === "sign_in") return "blocked";
  if (parsed.hint === "limit") return "limited";
  if (parsed.hint === "permission") return "permission";
  if (exitCode !== 0) return "exit_nonzero";
  return "verify";
}

/** 실패 시그니처: 실패 분류 + 오류 텍스트의 안정적인 근거(테스트 이름 집합 또는 정규화한 오류 행, 리뷰 R-10). */
export function signature(failClass: string, text: string): string {
  return failureSignature(failClass, text);
}

/**
 * 에이전트 프로세스 실패의 시그니처. 어댑터의 errorText는 보여 주기용이라 stderr 끝 2,000자처럼 잘려 있다.
 * 근거는 stderr 파일 전체를 스트림으로 읽어 모으고(리뷰 3라운드 D와 같은 종류), errorText가 stderr에서 온 것이
 * 아니면(CLI가 JSON으로 밝힌 오류 등) 별도 스트림으로 합친다. 둘 다 없으면 실패한 검사의 증거를 쓴다.
 */
export function agentFailureSignature(failClass: string, stderrFile: string, stderrTail: string, errorText: string | undefined, fallback: string): string {
  const parts = [collectFile(stderrFile)];
  if (errorText && !stderrTail.includes(errorText)) parts.push(new FailureCollector().push(errorText));
  if (!stderrTail.trim() && !errorText) parts.push(new FailureCollector().push(fallback));
  return signatureFromDigest(failClass, FailureCollector.merge(...parts).digest());
}

function stepDir(stepNo: number): string {
  if (!Number.isInteger(stepNo) || stepNo < 0) throw new Error(`단계 번호가 올바르지 않습니다: ${stepNo}`);
  return String(stepNo);
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function firstLine(s: string): string {
  return (s.split("\n").find((l) => l.trim()) ?? "").trim().slice(0, 80);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** tmux 서버의 PATH가 호출자와 다를 수 있으므로 실행 시점에 절대 경로로 고정한다. */
export function resolveExecutable(name: string): string | null {
  if (path.isAbsolute(name)) return fs.existsSync(name) ? name : null;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // 다음 경로
    }
  }
  return null;
}

/**
 * term.log를 실행기가 직접 만들고(링크를 따라가지 않음, 600) 그 파일의 신원(dev, ino)을 돌려준다. tmux pipe-pane은 이 파일에
 * 이어 쓴다(cat >>). SSE log.append는 연 파일의 신원이 이것과 같을 때만 읽으므로, 경로가 바뀌어도 다른 파일을 내보내지 않는다
 * (리뷰 daemon 2라운드 막음 5).
 */
export function createTermLog(file: string): { dev: string; ino: string; birth: string } {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) throw new Error(`term.log가 일반 파일이 아닙니다: ${file}`);
    // 생성 시각(ns)까지 묶는다: 원래 파일을 지운 뒤 같은 inode 번호가 다른 파일에 재사용돼도 생성 시각이 다르다.
    return { dev: String(st.dev), ino: String(st.ino), birth: String(st.birthtimeNs) };
  } finally {
    fs.closeSync(fd);
  }
}

/** 테스트 전용: 래퍼의 시작 게이트 대기 시간(ms). */
function testGateTimeout(): number | undefined {
  const v = Number(process.env.EVOROUTE_TEST_GATE_TIMEOUT_MS);
  return v > 0 ? v : undefined;
}

/** 테스트 전용: 시작 승인(attempt.running) 커밋 뒤 startGate를 쓰기 전에 이 프로세스를 죽인다. */
function testCrashAfterApproval(): void {
  if (process.env.EVOROUTE_TEST_CRASH_AFTER_APPROVAL === "1") process.kill(process.pid, "SIGKILL");
}

/** 종료 기록 시각이 넘긴 마감. wall(미션 경과 상한)이 attempt timeout보다 우선한다. 넘지 않았으면 undefined. */
function lateClass(finishedAt: number, wall: number, deadline: number): "max_wall_minutes" | "timeout" | undefined {
  if (finishedAt > wall) return "max_wall_minutes";
  if (finishedAt > deadline) return "timeout";
  return undefined;
}
