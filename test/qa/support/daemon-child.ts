import fs from "node:fs";
import { loadConfig } from "../../../src/config.js";
import { ensurePrivateDataHome } from "../../../src/daemon/auth.js";
import { Daemon, VERSION } from "../../../src/daemon/daemon.js";
import { openDb } from "../../../src/db/db.js";
import { opsAddon } from "../../../src/ops/addon.js";
import type { ScheduleStage } from "../../../src/ops/scheduler.js";
import { Runner } from "../../../src/runner/runner.js";

/**
 * 시험 전용 데몬 자식(QA08). 프로덕션 `evoroute daemon`과 같은 Daemon·Runner·opsAddon을 조립하되, 프로덕션 조립에 없는
 * 주입 지점(OpsAddonOptions.scheduler의 onStage·runScript와 addon의 now)만 시험 제어 파일에 연결한다.
 * 이 파일은 시험에서만 쓰며 소스(src/)는 바꾸지 않는다.
 *
 * 제어 파일(QA_CHILD_CONTROL, JSON): { faults: [{id, schedule, stage, action: "throw"|"crash"}], clockOffsetMs }
 *  - 각 fault는 한 번만 발동한다(`<제어 파일>.fired`에 JSON 줄로 남아 재기동해도 다시 발동하지 않는다). crash는 자기 프로세스에 SIGKILL.
 *  - addon의 시계는 실제 시각 + clockOffsetMs. 시험이 오프셋을 올려 다음 슬롯을 도래시킨다.
 *  - scriptGroupFault: script 실행기가 가짜 프로세스 그룹을 기록한 뒤 예외로 끝난다. groupKnown이 false인 동안 틱 정산은 그 그룹을 확인하지 못한 것으로 본다.
 *  - script 예약은 실제 명령을 실행하지 않고 호출만 `<제어 파일>.scripts`에 남긴다(알림이 나가도록 NO_REPLY가 아닌 본문을 돌려준다).
 */

interface Fault {
  id: string;
  schedule: string;
  stage: ScheduleStage;
  action: "throw" | "crash";
}

interface Control {
  faults: Fault[];
  clockOffsetMs: number;
  /** 한 번만: script 실행기가 그룹을 기록(onSpawn)한 뒤 예외로 빠져나간다 */
  scriptGroupFault?: { id: string; schedule: string };
  /** reapGroup 주입: false인 동안 그룹 상태를 알 수 없는 것으로 보고 정산을 유보한다 */
  groupKnown?: boolean;
}

const controlFile = process.env.QA_CHILD_CONTROL;
if (!controlFile) throw new Error("QA_CHILD_CONTROL이 필요합니다");
const firedFile = `${controlFile}.fired`;
const scriptsFile = `${controlFile}.scripts`;

const control = (): Control => JSON.parse(fs.readFileSync(controlFile, "utf8")) as Control;
const firedIds = (): Set<string> =>
  new Set(fs.existsSync(firedFile) ? fs.readFileSync(firedFile, "utf8").split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { id: string }).id) : []);

/** 존재하지 않는 프로세스 그룹 번호(실제 프로세스를 가리키지 않는다) */
const FAKE_PGID = 2_147_000_000;

const cfg = loadConfig();
ensurePrivateDataHome(cfg.home);
const runner = new Runner(openDb(cfg.dbPath), cfg);
const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

const addon = opsAddon(runner, log, {
  tickMs: 100,
  now: () => Date.now() + control().clockOffsetMs,
  settle: { reapGroup: () => control().groupKnown !== false },
  scheduler: {
    onStage: (stage, info) => {
      const fault = control().faults.find((f) => f.schedule === info.scheduleId && f.stage === stage && !firedIds().has(f.id));
      if (!fault) return;
      fs.appendFileSync(firedFile, `${JSON.stringify({ id: fault.id, action: fault.action, pid: process.pid, stage, ...info })}\n`);
      if (fault.action === "crash") process.kill(process.pid, "SIGKILL");
      throw new Error(`qa_injected_${stage}`);
    },
    runScript: async (command, o) => {
      fs.appendFileSync(scriptsFile, `${JSON.stringify({ pid: process.pid, command })}\n`);
      const gf = control().scriptGroupFault;
      if (gf && !firedIds().has(gf.id)) {
        fs.appendFileSync(firedFile, `${JSON.stringify({ id: gf.id, action: "script_group", pid: process.pid })}\n`);
        o.onSpawn?.(FAKE_PGID, "utc:Fri Dec 11 10:00:00 2026");
        throw new Error("qa_executor_crashed");
      }
      return { exitCode: 0, stdout: "qa-script-report", stderr: "", error: null };
    },
  },
});

const daemon = new Daemon(runner, {
  port: 0, concurrency: 1, log, addons: [addon],
  onLeaseLost: () => {
    log("데몬 실행권을 잃어 종료합니다(종료 코드 4)");
    process.exit(4);
  },
});
const r = await daemon.start();
if (!r.ok) {
  console.error(`다른 데몬(pid ${r.holder.pid})이 실행 중입니다`);
  process.exit(3);
}
log(`evoroute qa-daemon-child ${VERSION} · pid ${process.pid} · http://127.0.0.1:${r.port} · 데이터 ${cfg.home}`);
process.on("SIGTERM", () => {
  void daemon.stop("SIGTERM").then(() => process.exit(0));
});
process.on("SIGINT", () => {
  void daemon.stop("SIGINT").then(() => process.exit(0));
});
await new Promise(() => {});
