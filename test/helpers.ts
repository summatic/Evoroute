import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/db.js";
import { Runner } from "../src/runner/runner.js";

/** 테스트마다 EVOROUTE_HOME과 tmux 소켓을 별도로 설정한다. */
export function makeRunner(tag: string, env: NodeJS.ProcessEnv = {}): { runner: Runner; home: string; cleanup: () => void } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `evoroute-test-${tag}-`));
  const cfg = loadConfig({ EVOROUTE_MAX_MISSIONS_PER_HOUR: "1000", EVOROUTE_MAX_ATTEMPTS_PER_DAY: "1000", EVOROUTE_MIN_FREE_BYTES: "0", ...env, HOME: path.join(home, "user"), EVOROUTE_HOME: home, EVOROUTE_TMUX_SOCKET: `evoroute-test-${process.pid}-${tag}` });
  // 테스트 대상은 컴파일된 dist/src/cli.js
  const runner = new Runner(openDb(cfg.dbPath), cfg);
  const previousFakeSetting = process.env.EVOROUTE_ENABLE_FAKE;
  process.env.EVOROUTE_ENABLE_FAKE = "1";
  return {
    runner,
    home,
    cleanup: () => {
      if (previousFakeSetting === undefined) delete process.env.EVOROUTE_ENABLE_FAKE;
      else process.env.EVOROUTE_ENABLE_FAKE = previousFakeSetting;
      runner.tmux.killServer();
      runner.db.close();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function waitFor(pred: () => boolean, timeoutMs = 10_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (pred()) return;
    await sleep(100);
  }
  throw new Error("waitFor timeout");
}

const EXPERIMENTAL_WARNING = /^\(node:\d+\) (?:\[[^\]]+\] )?ExperimentalWarning: /;
const TRACE_WARNING_HINT = /^\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)$/;

/**
 * Node 22(v22.23 등)에서 node:sqlite 로딩 시 stderr에 출력되는 ExperimentalWarning 진단 줄만 제거한다.
 * 실제 오류 출력·다른 경고·오류 스택 트레이스는 그대로 보존한다.
 */
export function stripNodeWarnings(stderr: string): string {
  const lines = stderr.split(/\r?\n/);
  const kept: string[] = [];
  let inWarningTrace = false;
  for (const line of lines) {
    if (EXPERIMENTAL_WARNING.test(line)) {
      inWarningTrace = true;
      continue;
    }
    if (inWarningTrace) {
      if (TRACE_WARNING_HINT.test(line)) {
        inWarningTrace = false;
        continue;
      }
      if (/^\s+at /.test(line)) continue;
      inWarningTrace = false;
    }
    kept.push(line);
  }
  return kept.join("\n");
}
