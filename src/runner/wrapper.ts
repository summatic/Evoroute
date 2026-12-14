/**
 * tmux 창 안에서 도는 실행 래퍼: `evoroute exec --spec <run_dir>/spec.json` (설계 3.4).
 * - DB를 건드리지 않는다(쓰기는 데몬 하나만, 설계 7장).
 * - 시작 게이트 파일이 생길 때까지 기다린다. 런처가 pipe-pane을 붙인 뒤에야 출력이 시작되게 하기 위해서다.
 * - 프롬프트는 파일에서 stdin으로 넘긴다. 셸로 타이핑하지 않으므로 한글이 깨지지 않는다.
 * - stdout/stderr를 파일과 화면에 동시에 쓰고, 끝나면 종료 기록을 원자적으로 남긴다.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import { type ExitRecord, runFile, type WrapperSpec, writeAtomic } from "./files.js";

const GATE_TIMEOUT_MS = 15_000;

async function waitForFile(file: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

export async function runWrapper(specPath: string): Promise<number> {
  const spec = JSON.parse(fs.readFileSync(specPath, "utf8")) as WrapperSpec;
  const exitFile = runFile(spec.runDir, "exit");
  let written = false;
  const finish = (rec: Omit<ExitRecord, "finishedAt">): number => {
    if (!written) {
      written = true;
      writeAtomic(exitFile, JSON.stringify({ ...rec, finishedAt: Date.now() }));
    }
    return rec.code ?? 1;
  };

  if (!(await waitForFile(runFile(spec.runDir, "startGate"), spec.gateTimeoutMs ?? GATE_TIMEOUT_MS))) {
    return finish({ code: 125, signal: null, spawnError: "start gate timeout" });
  }

  // 창이 닫혀 tty가 사라져도 래퍼는 죽지 않고 종료 기록까지 남겨야 한다.
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});

  const out = fs.createWriteStream(runFile(spec.runDir, "stdout"));
  const err = fs.createWriteStream(runFile(spec.runDir, "stderr"));
  const [cmd, ...args] = spec.argv;
  if (!cmd) return finish({ code: 127, signal: null, spawnError: "empty argv" });

  const child = spawn(cmd, args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: [spec.promptVia === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
  });

  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => {
      if (child.exitCode === null) child.kill(sig);
    });
  }

  if (spec.promptVia === "stdin" && child.stdin) {
    child.stdin.on("error", () => {}); // 자식이 stdin을 다 읽기 전에 끝나도 무시
    fs.createReadStream(runFile(spec.runDir, "prompt")).pipe(child.stdin);
  }
  child.stdout?.on("data", (d: Buffer) => {
    out.write(d);
    process.stdout.write(d);
  });
  child.stderr?.on("data", (d: Buffer) => {
    err.write(d);
    process.stderr.write(d);
  });

  const result = await new Promise<Omit<ExitRecord, "finishedAt">>((resolve) => {
    child.once("error", (e: NodeJS.ErrnoException) =>
      resolve({ code: e.code === "ENOENT" ? 127 : 126, signal: null, spawnError: `${e.code ?? ""} ${e.message}`.trim() }),
    );
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  await Promise.all([new Promise((r) => out.end(r)), new Promise((r) => err.end(r))]);
  const code = finish(result.signal && result.code === null ? { ...result, code: 128 + signalNumber(result.signal) } : result);
  return code;
}

function signalNumber(sig: string): number {
  const table: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
  return table[sig] ?? 0;
}
