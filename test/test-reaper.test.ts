import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const REAPER = path.resolve(import.meta.dirname, "../../scripts/reap-test-resources.mjs");
const FIXTURE = `
  const { spawn } = require("node:child_process");
  const [tag, liveRunner] = process.argv.slice(1);
  const socket = "evoroute-test-" + process.pid + "-" + tag;
  const sockets = [
    socket, socket + "-process-only", "evoroute-test-" + liveRunner + "-" + tag, "unrelated-" + socket,
    "evoroute-test-abc-" + tag, "evoroute-test-0-" + tag, socket + "\\ninvalid",
  ];
  const children = sockets.map(name => spawn(process.execPath,
    ["-e", "setTimeout(() => {}, 45_000)", "--", tag, "EVOROUTE_TMUX_SOCKET=" + socket], {
    env: { EVOROUTE_TMUX_SOCKET: name, EXAMPLE: "text EVOROUTE_TMUX_SOCKET=" + socket }, stdio: "ignore",
  }));
  process.send({ sockets, pids: children.map(child => child.pid) });
  setTimeout(() => {}, 45_000);
`;

test("죽은 러너의 tmux와 고아만 회수한다", async () => {
  const root = mkdtempSync("/tmp/evo-reap-");
  const tag = path.basename(root);
  const env = { ...process.env, TMUX_TMPDIR: root };
  const runner = spawn(process.execPath, ["-e", FIXTURE, "--", tag, String(process.pid)], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exited = once(runner, "exit");
  let sockets: string[] = [];
  let serverSockets: string[] = [];
  let pids: number[] = [];
  const tmux = (socket: string, ...args: string[]) =>
    spawnSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { env, encoding: "utf8", timeout: 5_000 });
  const hasServer = (socket: string) => tmux(socket, "has-session", "-t", "reaper").status === 0;
  const alive = (pid: number) => {
    const ps = spawnSync("ps", ["-ww", "-p", String(pid), "-o", "stat=,args="], { encoding: "utf8" });
    return ps.status === 0 && !ps.stdout.trimStart().startsWith("Z") && ps.stdout.includes(tag);
  };
  const teardownProcesses = () => {
    for (const pid of pids.filter(alive)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
      }
    }
  };
  const runReaper = (...args: string[]) => {
    const result = spawnSync(process.execPath, [REAPER, ...args], { env, encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    assert.equal(result.stderr, "");
    return result.stdout;
  };

  try {
    const [fixture] = await once(runner, "message", { signal: AbortSignal.timeout(10_000) });
    ({ sockets, pids } = fixture);
    assert.equal(sockets.length, 7);
    assert.equal(pids.length, sockets.length);
    assert.ok(pids.every(Number.isInteger));
    const [stale, processOnlySocket, active, unrelated, invalidPid, zeroPid] = sockets as [
      string, string, string, string, string, string,
    ];
    const [orphan, processOnly] = pids as [number, number, ...number[]];
    const selection = sockets.flatMap((socket) => ["--socket", socket]);
    serverSockets = [stale, active, unrelated, invalidPid, zeroPid];
    for (const socket of serverSockets) {
      const started = tmux(socket, "new-session", "-d", "-s", "reaper", "exec sleep 45");
      assert.equal(started.status, 0, started.stderr);
      assert.ok(hasServer(socket));
    }
    assert.equal(runReaper(...selection, "--dry-run"), "", "러너가 살아 있으면 대상이 없다");

    runner.kill("SIGKILL");
    assert.deepEqual(await exited, [null, "SIGKILL"]);
    assert.ok(hasServer(stale), "SIGKILL 뒤 실제 tmux 서버가 남는다");
    assert.ok(pids.every(alive));

    // Linux subreaper가 인수하면 리퍼가 그 PID를 보존해야 한다.
    const targets = ([[orphan, stale], [processOnly, processOnlySocket]] as const).filter(([pid]) => {
      const result = spawnSync("ps", ["-p", String(pid), "-o", "ppid="], { encoding: "utf8", timeout: 5_000 });
      assert.equal(result.status, 0, result.stderr);
      const parent = Number(result.stdout.trim());
      assert.ok(parent > 0 && parent !== runner.pid, "종료한 러너의 자식은 재부모화된다");
      if (process.platform === "darwin") assert.equal(parent, 1);
      return parent === 1;
    });
    const expectedPlan = [
      `tmux 서버: ${path.join(realpathSync(root), `tmux-${process.getuid!()}`, stale)}`,
      ...targets.map(([pid, socket]) => `고아 프로세스: ${pid} (${socket})`),
    ];
    const unscopedPlan = runReaper("--dry-run").split("\n").filter((line) => line.includes(tag));
    assert.deepEqual(unscopedPlan.sort(), [...expectedPlan].sort());
    assert.deepEqual(runReaper(...selection, "--dry-run").trimEnd().split("\n").sort(), [
      ...expectedPlan, `테스트 잔재: 서버 1개·프로세스 ${targets.length}개 종료 예정`,
    ].sort());
    assert.ok(hasServer(stale));
    assert.ok(pids.every(alive), "--dry-run은 종료하지 않는다");

    assert.equal(runReaper(...selection).trimEnd(), `테스트 잔재: 서버 1개·프로세스 ${targets.length}개 종료`);
    const stillRunning = () => hasServer(stale) || targets.some(([pid]) => alive(pid));
    for (let attempt = 0; attempt < 100 && stillRunning(); attempt++) {
      await delay(30);
    }
    assert.equal(stillRunning(), false);
    assert.ok(serverSockets.slice(1).every(hasServer));
    const reapedPids = new Set<number>(targets.map(([pid]) => pid));
    assert.ok(pids.filter((pid) => !reapedPids.has(pid)).every(alive));
    assert.equal(runReaper(...selection), "", "후속 실행은 조용히 끝난다");
  } finally {
    try {
      teardownProcesses();
    } finally {
      if (runner.exitCode === null && runner.signalCode === null) runner.kill("SIGKILL");
      await exited.catch(() => {});
      for (const socket of serverSockets) tmux(socket, "kill-server");
      rmSync(root, { recursive: true, force: true });
    }
  }
});
