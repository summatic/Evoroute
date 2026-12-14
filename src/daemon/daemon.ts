import fs from "node:fs";
import type http from "node:http";
import { Engine } from "../engine/engine.js";
import { expireInteractions } from "../interactions/store.js";
import { recoverScheduleRuns } from "../ops/scheduler.js";
import type { Runner } from "../runner/runner.js";
import { ApiServer } from "./api.js";
import { ensureToken, tokenPath } from "./auth.js";
import { createStaticHandler } from "./static.js";
import {
  acquireDaemonLease, claimNext, closeStuckMission, orphanAdhocAttempts, slotHeldBy, type DaemonHolder, holdsDaemonLease, interruptedMissions, releaseDaemonLease, setDaemonPort,
} from "./queue.js";

/**
 * 상주 데몬(`evoroute daemon`).
 *
 * 기동 순서: 데몬 실행권(daemon_lease) → recover → 토큰 → HTTP API → 스케줄 루프.
 *  - 실행권을 못 잡으면(다른 데몬이 살아 있음) 포트·토큰을 건드리지 않고 돌아간다. CLI는 이유를 남기고 종료 코드 3으로 끝난다.
 *  - 루프는 빈 슬롯(동시 실행, 기본 1)마다 먼저 중단된 미션(running·waiting_quota인데 실행권 주인이 죽음)을 이어 가고,
 *    그다음 가장 오래된 queued 미션을 꺼낸다. 미션은 Engine.runMission이 돌리므로 미션 실행권·recover 조율(한 attempt는 한 번만
 *    실행)을 그대로 쓴다. 데몬이 SIGKILL돼도 다음 데몬이 recover → 실행권 회수 → resume으로 같은 attempt를 수거만 한다.
 *  - 데몬 실행권을 잃으면(다른 데몬이 이 데몬을 죽은 것으로 판단해 회수) 새 미션을 꺼내지 않고 HTTP·SSE를 닫는다. 돌던 미션
 *    루프가 끝나면 onLeaseLost를 부른다(CLI는 종료 코드 4로 끝난다). 토큰 파일은 지금 실행권 주인의 것이므로 건드리지 않는다.
 *  - stop(): 새 미션을 꺼내지 않고 API를 닫고 데몬 실행권만 푼다. 실행 중 attempt와 미션 실행권은 그대로 둔다(프로세스가 끝나면
 *    주인이 죽은 실행권이 되어 다음 기동 때 회수된다). SIGTERM에서 CLI가 stop() 뒤 프로세스를 끝낸다.
 */

export interface DaemonOptions {
  port: number;
  concurrency: number;
  tickMs?: number;
  keepaliveMs?: number;
  pollMs?: number;
  /** 실행 중 예외로 멈춘 미션을 다시 잡기까지 기다리는 시간 */
  retryBackoffMs?: number;
  log?: (line: string) => void;
  /** 대시보드 정적 파일. 생략하면 src/web, null이면 붙이지 않는다 */
  staticHandler?: ((req: http.IncomingMessage, res: http.ServerResponse, url: URL) => boolean | Promise<boolean>) | null;
  /** 데몬 실행권을 잃고 API를 닫고 돌던 미션 루프까지 끝난 뒤 부른다. */
  onLeaseLost?: () => void;
  /** 데몬 안에 붙는 연동(Slack 등). API를 연 뒤 시작하고, stop·실행권 상실 때 닫는다. */
  addons?: DaemonAddon[];
}

/**
 * 데몬 안에 붙는 연동. 시작 실패는 데몬을 멈추지 않고 로그만 남긴다(미션 실행이 우선).
 * 실행권을 잃으면 닫는다: 같은 Slack 앱 연결이 두 데몬에서 열리면 이벤트가 나뉜다.
 */
export interface DaemonAddon {
  readonly name: string;
  start(ctx: {
    port: number;
    wake: () => void;
    isIdle?: () => boolean;
    holdsLease?: () => boolean;
    leaseToken?: () => string | null;
    notifyInteraction?: () => void;
  }): void | Promise<void>;
  stop(): Promise<void>;
  /** 로컬 API 등에서 interaction 상태가 바뀌었을 때 즉시 반응(예: Slack 카드 chat.update) */
  notifyInteraction?(): void;
}

export const VERSION = readVersion();

const ADHOC_SWEEP_MS = 2_000;

/** 같은 미션의 이어 가기가 이만큼 연속으로 예외를 내면 닫는다. */
export const MAX_RESUME_FAILURES = 3;

function readVersion(): string {
  try {
    return (JSON.parse(fs.readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version: string }).version;
  } catch {
    return "unknown";
  }
}

export type DaemonStart = { ok: true; port: number; tokenFile: string } | { ok: false; holder: DaemonHolder };

export class Daemon {
  private leaseToken: string | null = null;
  private api: ApiServer | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  private ticking = false;
  private readonly slots = new Map<string, Promise<void>>();
  private readonly failures = new Map<string, { at: number; count: number }>();
  private lastAdhocSweep = 0;
  /** 상한을 넘어 멈추는 중인 one-shot attempt(kill은 최대 10초 걸린다) */
  private readonly adhocKills = new Map<string, Promise<unknown>>();

  constructor(
    readonly runner: Runner,
    private readonly o: DaemonOptions,
  ) {
    if (!Number.isInteger(o.concurrency) || o.concurrency < 1) throw new Error("동시 실행 수는 1 이상의 정수여야 합니다");
  }

  private log(line: string): void {
    this.o.log?.(line);
  }

  get port(): number {
    return this.api?.port ?? 0;
  }

  /** 지금 이 데몬이 돌리는 미션 */
  running(): string[] {
    return [...this.slots.keys()];
  }

  async start(): Promise<DaemonStart> {
    const db = this.runner.db;
    const lease = acquireDaemonLease(db, VERSION);
    if (!lease.ok) return { ok: false, holder: lease.holder };
    this.leaseToken = lease.token;
    try {
      for (const r of this.runner.recover()) this.log(`recover ${r.attemptId} ${r.action}`);
      // ops.enabled·schedules가 꺼지거나 삭제돼도 이전 데몬의 미확정 스케줄 실행·고아 프로세스 그룹은 데몬 실행권 아래 회수한다.
      for (const r of recoverScheduleRuns(db, { cooldownMs: this.runner.cfg.ops.alertCooldownMinutes * 60_000 })) {
        this.log(`recover schedule ${r.scheduleId} (${r.runId}) ${r.action}`);
      }
      const token = ensureToken(this.runner.cfg.home, { db: this.runner.db });
      if (token.created) this.log(`토큰을 만들었습니다: ${tokenPath(this.runner.cfg.home)} (600)`);
      if (token.rotated) this.log(`토큰 파일 권한이 넓거나 형식이 틀려 새 토큰으로 바꿨습니다: ${tokenPath(this.runner.cfg.home)}`);
      this.api = new ApiServer({
        runner: this.runner,
        token: token.token,
        version: VERSION,
        port: this.o.port,
        ...(this.o.keepaliveMs !== undefined ? { keepaliveMs: this.o.keepaliveMs } : {}),
        ...(this.o.pollMs !== undefined ? { pollMs: this.o.pollMs } : {}),
        // 대시보드 화면(src/web). null이면 붙이지 않는다(테스트).
        ...(this.o.staticHandler !== null ? { staticHandler: this.o.staticHandler ?? createStaticHandler() } : {}),
        onSubmitted: () => this.wake(),
        onInteractionChanged: () => {
          for (const a of this.o.addons ?? []) a.notifyInteraction?.();
        },
        health: () => ({ pid: process.pid, concurrency: this.o.concurrency }),
      });
      const port = await this.api.listen();
      setDaemonPort(db, lease.token, port);
      this.timer = setInterval(() => this.tick(), this.o.tickMs ?? 500);
      this.wake();
      // 연동 시작(키체인 읽기 등)은 기다리지 않는다: 키체인 대화상자가 데몬 기동을 막지 않게. stop이 먼저 오면 연동이 스스로 접는다.
      void this.startAddons(port);
      return { ok: true, port, tokenFile: tokenPath(this.runner.cfg.home) };
    } catch (e) {
      await this.api?.close();
      this.api = null;
      releaseDaemonLease(db, lease.token, `start_failed: ${(e as Error).message}`);
      this.leaseToken = null;
      throw e;
    }
  }

  wake(): void {
    setImmediate(() => this.tick());
  }

  private async startAddons(port: number): Promise<void> {
    const isIdle = () => this.slots.size === 0 && this.adhocKills.size === 0;
    const holdsLease = () => !this.stopping && !!this.leaseToken && holdsDaemonLease(this.runner.db, this.leaseToken);
    const leaseToken = () => (this.stopping ? null : this.leaseToken);
    const notifyInteraction = () => {
      for (const addon of this.o.addons ?? []) addon.notifyInteraction?.();
    };
    for (const a of this.o.addons ?? []) {
      try {
        await a.start({ port, wake: () => this.wake(), isIdle, holdsLease, leaseToken, notifyInteraction });
      } catch (e) {
        this.log(`${a.name} 시작 실패(데몬은 계속 돕니다): ${(e as Error).message}`);
      }
    }
  }

  private async stopAddons(): Promise<void> {
    await Promise.all((this.o.addons ?? []).map((a) => a.stop().catch((e: unknown) => this.log(`${a.name} 종료 실패: ${(e as Error).message}`))));
  }

  private tick(): void {
    if (this.stopping || this.ticking || !this.leaseToken) return;
    this.ticking = true;
    try {
      if (!holdsDaemonLease(this.runner.db, this.leaseToken)) {
        this.leaseLost();
        return;
      }
      this.sweepAdhoc();
      try {
        const expired = expireInteractions(this.runner.db);
        if (expired.length) {
          for (const a of this.o.addons ?? []) a.notifyInteraction?.();
        }
      } catch (e) {
        this.log(`interactions 만료 정리 오류: ${(e as Error).message}`);
      }
      while (this.slots.size < this.o.concurrency) {
        // 중단된 미션을 먼저 이어 간다(이미 running이라 경과 시간이 흐르고 있다). 새 미션은 실행 중 미션 수와 실행 슬롯을 보고 꺼낸다.
        const id = this.nextInterrupted() ?? claimNext(this.runner.db, this.o.concurrency);
        if (!id) break;
        this.startSlot(id);
      }
    } catch (e) {
      this.log(`스케줄 오류: ${(e as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  /**
   * 다른 데몬이 이 데몬을 죽은 것으로 보고 실행권을 회수했다. 같은 DB에 두 데몬이 돌지 않게 새 미션을 꺼내지 않고 API를 닫는다.
   * 돌던 미션은 미션 실행권으로 보호되므로 끝까지 돌린다(새 데몬은 살아 있는 실행권을 건드리지 않는다).
   */
  private leaseLost(): void {
    this.stopping = true;
    this.leaseToken = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const left = this.running();
    this.log(`데몬 실행권을 잃었습니다. 새 미션을 꺼내지 않고 API를 닫습니다${left.length ? `. 돌던 미션 ${left.join(", ")}이 끝나면 종료합니다` : ""}`);
    const api = this.api;
    this.api = null;
    void (async () => {
      await api?.close();
      await this.stopAddons();
      await this.drain();
      this.o.onLeaseLost?.();
    })();
  }

  /**
   * 주인이 끝난 one-shot attempt를 수거한다(run --detach가 끝난 뒤 등). 창이 아직 돌면 still_running으로 두고 다음에 다시 본다.
   * tmux를 부르므로 2초에 한 번만 한다.
   */
  private sweepAdhoc(): void {
    const now = Date.now();
    if (now - this.lastAdhocSweep < ADHOC_SWEEP_MS) return;
    this.lastAdhocSweep = now;
    for (const id of orphanAdhocAttempts(this.runner.db)) {
      if (this.adhocKills.has(id)) continue;
      const action = this.runner.reconcile(id);
      if (action !== "still_running") {
        if (action !== "already") this.log(`one-shot ${id} 수거: ${action}`);
        continue;
      }
      // 아직 도는 창: 접수 때 정한 timeout·미션 wall 상한을 넘으면 기존 kill 경로(C-c → 창 종료 → 수거)로 멈춘다.
      const why = this.runner.overdue(id, now);
      if (!why) continue;
      this.log(`one-shot ${id} 상한 초과(${why}): 멈추고 수거합니다`);
      const job = this.runner.kill(id, why)
        .catch((e: unknown) => this.log(`one-shot ${id} 중단 실패: ${(e as Error).message}`))
        .finally(() => this.adhocKills.delete(id));
      this.adhocKills.set(id, job);
    }
  }

  private nextInterrupted(): string | undefined {
    const now = Date.now();
    const backoff = this.o.retryBackoffMs ?? 30_000;
    return interruptedMissions(this.runner.db).find((id) => !this.slots.has(id) && !((this.failures.get(id)?.at ?? 0) > now - backoff));
  }

  private startSlot(missionId: string): void {
    const engine = new Engine(this.runner, { log: (l) => this.log(`[${missionId}] ${l.trim()}`) });
    this.log(`▶ ${missionId} 실행`);
    const p = engine
      .runMission(missionId, { ifFree: true })
      .then((s) => {
        this.failures.delete(missionId);
        this.log(`■ ${missionId} ${s.status}${s.endReason ? ` (${s.endReason})` : ""}`);
      })
      .catch((e: unknown) => {
        const count = (this.failures.get(missionId)?.count ?? 0) + 1;
        this.failures.set(missionId, { at: Date.now(), count });
        const message = (e as Error).message;
        // 같은 미션이 거듭 예외로 멈추면 running으로 남아 대기열을 영구히 막는다. 수거할 attempt가 없을 때는 실패로 닫는다.
        if (count >= MAX_RESUME_FAILURES && closeStuckMission(this.runner.db, missionId, message)) {
          this.failures.delete(missionId);
          this.log(`✗ ${missionId} 이어 가기가 ${count}번 실패해 failed(daemon_resume_failed)로 닫았습니다: ${message}`);
        } else if (count >= MAX_RESUME_FAILURES) {
          this.log(`✗ ${missionId} 이어 가기가 ${count}번 실패했지만 ${slotHeldBy(this.runner.db, missionId)}이 남아 실행 슬롯을 점유한 채 둡니다(정리 뒤 다시 이어 감): ${message}`);
        } else {
          this.log(`✗ ${missionId} 실행 중 오류(나중에 다시 이어 감, ${count}회): ${message}`);
        }
      })
      .finally(() => {
        this.slots.delete(missionId);
        this.wake();
      });
    this.slots.set(missionId, p);
  }

  /**
   * 새 미션을 꺼내지 않고 API를 닫고 데몬 실행권을 푼다. 실행 중 attempt·미션 실행권은 건드리지 않는다.
   * 돌려주는 값은 그대로 둔 미션 목록.
   */
  async stop(reason: string): Promise<string[]> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.api?.close();
    this.api = null;
    await this.stopAddons();
    if (this.leaseToken) releaseDaemonLease(this.runner.db, this.leaseToken, reason);
    this.leaseToken = null;
    return this.running();
  }

  /** 테스트용: 돌던 미션 루프가 끝날 때까지 기다린다. */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.slots.values(), ...this.adhocKills.values()]);
  }
}
