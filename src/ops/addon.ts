import { keychainService } from "../config.js";
import type { DaemonAddon } from "../daemon/daemon.js";
import { fireDueReminders } from "../reminders/store.js";
import { recoverMemoryEffects } from "../memory/apply.js";
import { GoogleWritePoller } from "../google/write.js";
import type { Runner } from "../runner/runner.js";
import { type HealthCheckOptions, runHealthChecks } from "./health.js";
import { type ProbeOptions, runPeriodicProbe } from "./probe.js";
import { redactOpsText } from "./redact.js";
import {
  recoverScheduleRuns,
  runDueSchedules,
  ScheduleBatchError,
  type ScheduleRunOutcome,
  type SchedulerRunOptions,
  type SettleScheduleRunsOptions,
  settleScheduleRuns,
  syncSchedules,
} from "./scheduler.js";
import { allSchedules } from "./user-schedules.js";

/**
 * 데몬에 붙는 운영·스케줄러 애드온(mission-8 ops-scheduler).
 *
 *  - ops.enabled=true이면 0-토큰 헬스체크(check_interval_seconds 간격)와 유휴 슬롯 주기 doctor --probe를 돌린다.
 *  - schedules가 있으면 cron/간격·지터 스케줄러를 동기화하고 도래한 작업을 실행한다.
 *  - 둘 다 꺼져 있으면 시작해도 타이머를 열지 않는다(기존 동작과 100% 호환).
 *  - 데몬 stop·실행권 상실 시 타이머를 멈추고 진행 중인 틱이 끝날 때까지 기다린다.
 *  - 스케줄 틱은 실행 전에 예외로 남은 이 프로세스의 실행 행을 실행 단위로 정산한다(리뷰 종합 F02·B05). 정산하지 못한 행은 다음 틱에 다시 본다.
 *    다른 프로세스가 남긴 행(그룹 불명으로 기동 복구가 유보한 행 등)은 settle.foreignIntervalMs 간격으로 다시 확인한다.
 *  - 끝나지 않은 메모리 적용(approved_effects의 memory.propose)을 기동 때 기준·결과 해시로 복구하고, memoryPollMs마다
 *    반납(재시도 대기)·영수증 실패 건을 다시 본다(리뷰 종합 F05·B09, src/memory/apply.ts).
 */

export interface OpsAddonOptions {
  /** 내부 루프 점검 간격(ms, 기본 1000) */
  tickMs?: number;
  /** 헬스체크 간격 덮어쓰기(ms, 기본 cfg.ops.checkIntervalSeconds * 1000) */
  healthIntervalMs?: number;
  /** 주기 probe 판단 간격(ms, 기본 60000) */
  probePollMs?: number;
  /** 리마인더 발송 점검 간격(ms, 기본 60000 = 1분) */
  reminderPollMs?: number;
  /** 끝나지 않은 메모리 적용(반납·영수증 실패) 재확인 간격(ms, 기본 30000) */
  memoryPollMs?: number;
  now?: () => number;
  random?: () => number;
  health?: Omit<HealthCheckOptions, "now">;
  probe?: Omit<ProbeOptions, "now" | "isBusy" | "random">;
  scheduler?: Omit<SchedulerRunOptions, "now" | "wake" | "random" | "inFlight">;
  /** 틱 정산: 그룹 수거 대체(테스트 주입)와 다른 프로세스 소유 행의 재확인 간격(ms, 기본 30000) */
  settle?: Pick<SettleScheduleRunsOptions, "reapGroup"> & { foreignIntervalMs?: number };
}

export function opsAddon(runner: Runner, log: (line: string) => void, o: OpsAddonOptions = {}): DaemonAddon {
  const now = o.now ?? Date.now;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let abortController: AbortController | null = null;
  let ticking: Promise<void> | null = null;
  let nextHealthAt = 0;
  let nextProbeAt = 0;
  let nextReminderAt = 0;
  let nextMemoryAt = 0;
  let nextForeignSettleAt = 0;
  const inFlightSchedules = new Set<string>();
  let wakeFn: () => void = () => {};
  let isIdleFn: () => boolean = () => true;
  let holdsLeaseFn: () => boolean = () => true;
  let leaseTokenFn: () => string | null = () => null;
  let notifyInteractionFn: () => void = () => {};
  const safeLog = (line: string) => log(redactOpsText(line));

  const hasOps = () => runner.cfg.ops.enabled;
  const hasSchedules = () => allSchedules(runner).length > 0;
  const canContinue = () => !stopped && !abortController?.signal.aborted && holdsLeaseFn();
  let googleWrites: GoogleWritePoller | null = null;

  const runTick = async () => {
    if (!canContinue()) return;

    if (hasOps() && now() >= nextHealthAt) {
      const intervalMs = o.healthIntervalMs ?? runner.cfg.ops.checkIntervalSeconds * 1_000;
      nextHealthAt = now() + Math.max(10, intervalMs);
      try {
        const res = await runHealthChecks(runner.db, runner.cfg, { ...o.health, now });
        const { opened, reminded, resolved } = res.reconciled;
        if (opened.length || reminded.length || resolved.length) {
          safeLog(`ops: 경보 갱신 (발생 ${opened.length} · 재알림 ${reminded.length} · 복구 ${resolved.length})`);
        }
      } catch (e) {
        safeLog(`ops: 헬스체크 오류: ${(e as Error).message}`);
      }
    }

    if (!canContinue()) return;

    if (hasOps() && now() >= nextProbeAt) {
      const pollMs = o.probePollMs ?? 60_000;
      nextProbeAt = now() + Math.max(10, pollMs);
      try {
        const probeRes = await runPeriodicProbe(runner.db, runner.cfg, {
          ...o.probe,
          now,
          isBusy: () => !isIdleFn(),
          ...(o.random ? { random: o.random } : {}),
        });
        if (probeRes.ran && canContinue()) {
          safeLog(`ops: 주기 probe(${probeRes.mode}) 완료: ${probeRes.agents?.join(", ") ?? ""}`);
          // probe로 agent_health가 바뀌었을 수 있으므로 즉시 헬스체크를 한 번 돌려 복구·이상을 바로 반영한다.
          const after = await runHealthChecks(runner.db, runner.cfg, { ...o.health, now });
          const { opened, resolved } = after.reconciled;
          if (opened.length || resolved.length) {
            safeLog(`ops: probe 뒤 경보 반영 (발생 ${opened.length} · 복구 ${resolved.length})`);
          }
        }
      } catch (e) {
        safeLog(`ops: 주기 probe 오류: ${(e as Error).message}`);
      }
    }

    if (!canContinue()) return;

    if (runner.cfg.googleEnabled) {
      googleWrites?.tick();
    }

    if (!canContinue()) return;

    if (hasSchedules()) {
      const token = leaseTokenFn();
      try {
        const includeForeign = now() >= nextForeignSettleAt;
        if (includeForeign) nextForeignSettleAt = now() + Math.max(10, o.settle?.foreignIntervalMs ?? 30_000);
        const settled = settleScheduleRuns(runner.db, {
          now: now(),
          cooldownMs: runner.cfg.ops.alertCooldownMinutes * 60_000,
          includeForeign,
          shouldContinue: canContinue,
          ...(token ? { leaseToken: token } : {}),
          ...(o.settle?.reapGroup ? { reapGroup: o.settle.reapGroup } : {}),
        });
        const done = settled.outcomes.filter((r) => !r.action.startsWith("skipped_"));
        if (done.length) safeLog(`ops: 미확정 스케줄 실행 ${done.length}건 정산 (${done.map((r) => `${r.scheduleId}:${r.action}`).join(", ")})`);
        for (const e of settled.errors) safeLog(`ops: 스케줄 실행 정산 오류 ${e.scheduleId}(${e.runId}): ${e.error}`);
      } catch (e) {
        safeLog(`ops: 스케줄 정산 오류: ${(e as Error).message}`);
      }

      if (!canContinue()) return;

      const logRuns = (runs: readonly ScheduleRunOutcome[]) => {
        for (const r of runs) {
          if (r.status === "failed") safeLog(`ops: 스케줄 ${r.scheduleId} 실패: ${r.error ?? ""}`);
          else if (r.status === "succeeded") safeLog(`ops: 스케줄 ${r.scheduleId}(${r.kind}) 실행 완료${r.missionId ? ` (${r.missionId})` : ""}`);
        }
      };
      try {
        logRuns(await runDueSchedules(runner, {
          ...o.scheduler,
          logGoogle: safeLog,
          now,
          wake: wakeFn,
          inFlight: inFlightSchedules,
          ...(token ? { leaseToken: token } : {}),
          ...(abortController ? { signal: abortController.signal } : {}),
          shouldContinue: canContinue,
          ...(o.random ? { random: o.random } : {}),
        }));
      } catch (e) {
        if (e instanceof ScheduleBatchError) {
          logRuns(e.outcomes);
          for (const x of e.errors) safeLog(`ops: 스케줄 ${x.scheduleId} 실행 예외(다음 틱에 정산): ${(x.error as Error)?.message ?? String(x.error)}`);
        } else {
          safeLog(`ops: 스케줄러 오류: ${(e as Error).message}`);
        }
      }
    }

    if (!canContinue()) return;

    if (now() >= nextReminderAt) {
      const pollMs = o.reminderPollMs ?? 60_000;
      nextReminderAt = now() + Math.max(10, pollMs);
      try {
        const token = leaseTokenFn();
        const fired = fireDueReminders(runner.db, {
          now: now(),
          ...(token ? { leaseToken: token } : {}),
        });
        if (fired.length) {
          safeLog(`ops: 리마인더 ${fired.length}건 발송 (${fired.map((r) => r.reminderId).join(", ")})`);
          notifyInteractionFn();
        }
      } catch (e) {
        safeLog(`ops: 리마인더 처리 오류: ${(e as Error).message}`);
      }
    }

    if (!canContinue()) return;

    if (runner.cfg.memory.enabled && now() >= nextMemoryAt) {
      nextMemoryAt = now() + Math.max(10, o.memoryPollMs ?? 30_000);
      recoverMemory(false);
    }
  };

  // 메모리 적용 복구(리뷰 종합 F05·B09): 기동 때는 이전 실행자의 started 행까지, 틱에서는 이 프로세스·오래된 행과 재시도 시각이 된 반납 행만 본다.
  let memoryRecoveryError: string | undefined;
  const recoverMemory = (foreign: boolean) => {
    try {
      const settled = recoverMemoryEffects(runner.db, runner.cfg.memory, { now: now(), foreign });
      memoryRecoveryError = undefined;
      const done = settled.filter((r) => r.applied || (r.status === "failed" && r.code !== "closed"));
      if (done.length) {
        safeLog(`ops: 메모리 적용 ${done.length}건 확인 (${done.map((r) => `${r.interactionId}:${r.status}${r.code ? `/${r.code}` : ""}`).join(", ")})`);
        notifyInteractionFn();
      }
    } catch (e) {
      const message = (e as Error).message;
      if (message !== memoryRecoveryError) safeLog(`ops: 메모리 적용 복구 오류: ${message}`);
      memoryRecoveryError = message;
    }
  };

  const kick = () => {
    if (stopped || ticking) return;
    ticking = runTick().finally(() => {
      ticking = null;
    });
  };

  return {
    name: "ops",
    start(ctx) {
      stopped = false;
      abortController = new AbortController();
      googleWrites = new GoogleWritePoller(runner.db, { vaultService: keychainService(runner.cfg, "google"), log: safeLog, now, signal: abortController.signal, shouldContinue: canContinue });
      wakeFn = ctx.wake;
      isIdleFn = ctx.isIdle ?? (() => true);
      holdsLeaseFn = ctx.holdsLease ?? (() => true);
      leaseTokenFn = ctx.leaseToken ?? (() => null);
      notifyInteractionFn = ctx.notifyInteraction ?? (() => {});
      // 새 작업 활성화 여부와 무관하게 이전 비정상 종료로 남은 미확정 스케줄 실행·고아 그룹은 항상 회수한다.
      const recovered = recoverScheduleRuns(runner.db, {
        now: now(),
        cooldownMs: runner.cfg.ops.alertCooldownMinutes * 60_000,
      });
      if (recovered.length) {
        safeLog(`ops: 미확정 스케줄 실행 ${recovered.length}건 복구 (${recovered.map((r) => `${r.scheduleId}:${r.action}`).join(", ")})`);
      }
      recoverMemory(true);
      // config.json에서 제거된 schedules 행을 enabled=0·next_run_at=NULL로 정리하기 위해 항상 동기화한다.
      syncSchedules(runner.db, allSchedules(runner), now(), o.random);
      nextHealthAt = 0;
      nextProbeAt = 0;
      nextReminderAt = 0;
      nextMemoryAt = now() + Math.max(10, o.memoryPollMs ?? 30_000);
      // 기동 복구가 방금 다른 프로세스의 행을 확인했으므로 그 재확인은 한 간격 뒤부터 한다.
      nextForeignSettleAt = now() + Math.max(10, o.settle?.foreignIntervalMs ?? 30_000);
      const tickMs = Math.max(10, o.tickMs ?? 1_000);
      timer = setInterval(kick, tickMs);
      setImmediate(kick);
      safeLog(
        `ops: 시작됨 (경보 ${hasOps() ? "켬" : "끔"} · 스케줄 ${allSchedules(runner).filter((s) => s.enabled).length}개 · 리마인더 켬)`,
      );
    },
    async stop() {
      stopped = true;
      abortController?.abort();
      if (timer) clearInterval(timer);
      timer = null;
      while (ticking) await ticking;
      await googleWrites?.drain();
      googleWrites = null;
      abortController = null;
    },
  };
}
