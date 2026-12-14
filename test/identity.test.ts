import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { allowFullNow, configFilePath, loadConfig, readConfigFile } from "../src/config.js";
import { ensureToken, tokenPath } from "../src/daemon/auth.js";
import { openDb } from "../src/db/db.js";
import { matchStart, processStart, reapGroup, sameProcessAlive } from "../src/proc.js";

/**
 * 리뷰 daemon 1라운드: 프로세스 시작 식별자(막음 1), 운영 설정 파일(막음 2·권함 3), 토큰 회전 직렬화(권함 1).
 */

const PROC = path.resolve(import.meta.dirname, "..", "src", "proc.js");
const AUTH = path.resolve(import.meta.dirname, "..", "src", "daemon", "auth.js");
const DB_MODULE = path.resolve(import.meta.dirname, "..", "src", "db", "db.js");

function tmp(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `evoroute-${tag}-`));
}

/** 다른 TZ·로캘의 프로세스에서 processStart(pid)를 읽는다. */
function startSeenFrom(pid: number, env: Record<string, string>): string {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `import(${JSON.stringify(PROC)}).then((m) => process.stdout.write(String(m.processStart(${pid}))))`], {
    env: { ...process.env, ...env }, encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

/** 이 프로세스의 TZ·로캘 그대로의 ps lstart(이전 버전이 기록하던 형식) */
function legacyStart(pid: number, env: Record<string, string> = {}): string {
  return spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, ...env } }).stdout.trim();
}

function deadPid(): number {
  return spawnSync(process.execPath, ["-e", ""]).pid!;
}

describe("프로세스 시작 식별자(막음 1)", () => {
  it("시작 시각은 utc: 형식이고, 읽는 프로세스의 TZ·로캘과 상관없이 같다", () => {
    const mine = processStart(process.pid)!;
    assert.match(mine, /^utc:/);
    const envs: Record<string, string>[] = [{ TZ: "UTC" }, { TZ: "Asia/Seoul" }, { TZ: "America/New_York", LC_ALL: "fr_FR.UTF-8" }];
    for (const env of envs) {
      assert.equal(startSeenFrom(process.pid, env), mine, JSON.stringify(env));
    }
  });

  it("새 형식: 같으면 same, 다르면 other(pid 재사용), 프로세스가 없으면 gone", () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      assert.equal(matchStart(child.pid!, processStart(child.pid!)), "same");
      assert.equal(matchStart(child.pid!, "utc:Thu Jan  1 00:00:00 1970"), "other");
      assert.equal(sameProcessAlive(child.pid!, "utc:Thu Jan  1 00:00:00 1970"), false);
    } finally {
      child.kill("SIGKILL");
    }
    assert.equal(matchStart(deadPid(), "utc:Thu Jan  1 00:00:00 1970"), "gone");
    assert.equal(matchStart(null, null), "gone");
  });

  it("이전 형식: 이 프로세스의 TZ 형식이나 UTC 형식과 맞으면 same, 살아 있는데 확정하지 못하면 unknown(회수 보류), 죽었으면 gone", () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      assert.equal(matchStart(child.pid!, legacyStart(child.pid!)), "same", "같은 TZ에서 기록한 이전 행");
      assert.equal(matchStart(child.pid!, legacyStart(child.pid!, { TZ: "UTC0", LC_ALL: "C" })), "same", "UTC TZ에서 기록한 이전 행");
      const otherTz = legacyStart(child.pid!, { TZ: process.env.TZ === "Pacific/Kiritimati" ? "Pacific/Pago_Pago" : "Pacific/Kiritimati" });
      // 다른 TZ에서 기록한 이전 행: 같은 프로세스인지 확정할 수 없으므로 살아 있다고 보고 회수하지 않는다
      assert.equal(matchStart(child.pid!, otherTz), "unknown");
      assert.equal(sameProcessAlive(child.pid!, otherTz), true);
    } finally {
      child.kill("SIGKILL");
    }
    const gone = deadPid();
    assert.equal(matchStart(gone, "Mon Dec  1 09:00:00 2026"), "gone");
    assert.equal(sameProcessAlive(gone, "Mon Dec  1 09:00:00 2026"), false);
  });

  it("검증 명령 그룹: 이전 형식 시작 시각을 확정하지 못하면 죽이지 않고 stuck, 새 형식이 다르면 reused", async () => {
    const leader = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
    try {
      const otherTz = legacyStart(leader.pid!, { TZ: "Pacific/Kiritimati" });
      if (otherTz !== legacyStart(leader.pid!)) {
        assert.equal(await reapGroup(leader.pid!, otherTz, 200), "stuck");
        assert.equal(matchStart(leader.pid!, null), "same", "죽이지 않았다");
      }
      assert.equal(await reapGroup(leader.pid!, "utc:Thu Jan  1 00:00:00 1970", 200), "reused");
      assert.equal(matchStart(leader.pid!, null), "same");
      assert.equal(await reapGroup(leader.pid!, processStart(leader.pid!), 5_000), "reaped");
    } finally {
      try {
        process.kill(-leader.pid!, "SIGKILL");
      } catch {
        // 이미 끝남
      }
    }
  });
});

describe("운영 설정 파일 config.json(막음 2·권함 3)", () => {
  it("allow_full·사다리·상한·포트·동시 실행을 읽고, 환경변수가 있으면 그쪽이 우선한다", () => {
    const home = tmp("config");
    try {
      fs.writeFileSync(configFilePath(home), JSON.stringify({
        allow_full: true, ladder: ["codex", "agy"], limits: { max_missions_per_hour: 3, timeout_minutes: 5 }, port: 7799, daemon_concurrency: 1, tmux_socket: "evo-x",
      }), { mode: 0o600 });
      const cfg = loadConfig({ HOME: home, EVOROUTE_HOME: home });
      assert.equal(cfg.allowFull, true);
      assert.deepEqual(cfg.ladder, ["codex", "agy"]);
      assert.equal(cfg.limits.max_missions_per_hour, 3);
      assert.equal(cfg.limits.timeout_minutes, 5);
      assert.deepEqual(cfg.daemon, { port: 7799, concurrency: 1 });
      assert.equal(cfg.tmuxSocket, "evo-x");
      const over = loadConfig({ HOME: home, EVOROUTE_HOME: home, EVOROUTE_ALLOW_FULL: "0", EVOROUTE_MAX_MISSIONS_PER_HOUR: "9", EVOROUTE_PORT: "7000" });
      assert.equal(over.allowFull, false);
      assert.equal(over.limits.max_missions_per_hour, 9);
      assert.equal(over.daemon?.port, 7000);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("설정 파일에서 읽은 allow_full은 full을 띄울 때 파일을 다시 읽어 시작 때 값과 지금 값이 모두 허용일 때만 허용한다", () => {
    const home = tmp("config-full");
    try {
      const file = configFilePath(home);
      fs.writeFileSync(file, JSON.stringify({ allow_full: false }), { mode: 0o600 });
      const off = loadConfig({ HOME: home, EVOROUTE_HOME: home });
      assert.equal(off.allowFullSource, "file");
      // 에이전트가 attempt 도중 고친 값: 시작 때 불허였으므로 허용하지 않는다
      fs.writeFileSync(file, JSON.stringify({ allow_full: true }));
      assert.equal(allowFullNow(off), false);
      // 고친 값을 읽고 시작한 프로세스: 수거 때 원복되면 다시 읽은 값이 불허라 허용하지 않는다
      const tainted = loadConfig({ HOME: home, EVOROUTE_HOME: home });
      assert.equal(tainted.allowFull, true);
      assert.equal(allowFullNow(tainted), true);
      fs.writeFileSync(file, JSON.stringify({ allow_full: false }));
      assert.equal(allowFullNow(tainted), false);
      fs.writeFileSync(file, "{broken");
      assert.equal(allowFullNow(tainted), false, "읽지 못하면 불허");
      // 환경변수로 준 값은 파일과 상관없다
      fs.writeFileSync(file, JSON.stringify({ allow_full: false }));
      const env = loadConfig({ HOME: home, EVOROUTE_HOME: home, EVOROUTE_ALLOW_FULL: "1" });
      assert.equal(env.allowFullSource, "env");
      assert.equal(allowFullNow(env), true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("모르는 키·잘못된 값·다른 사용자가 쓸 수 있는 파일·링크는 읽지 않고 오류로 멈춘다", () => {
    const home = tmp("config-bad");
    try {
      const file = configFilePath(home);
      fs.writeFileSync(file, JSON.stringify({ allow_ful: true }), { mode: 0o600 });
      assert.throws(() => readConfigFile(home), /모르는 키 allow_ful/);
      fs.writeFileSync(file, JSON.stringify({ allow_full: "yes" }));
      assert.throws(() => readConfigFile(home), /allow_full은 true\/false/);
      fs.writeFileSync(file, JSON.stringify({ limits: { max_mission_per_hour: 1 } }));
      assert.throws(() => readConfigFile(home), /모르는 상한/);
      fs.writeFileSync(file, JSON.stringify({ allow_full: true }));
      fs.chmodSync(file, 0o666);
      assert.throws(() => readConfigFile(home), /그룹·다른 사용자가 쓸 수 있습니다/);
      fs.rmSync(file);
      const real = path.join(home, "real.json");
      fs.writeFileSync(real, JSON.stringify({ allow_full: true }), { mode: 0o600 });
      fs.symlinkSync(real, file);
      assert.throws(() => readConfigFile(home), /심볼릭 링크/);
      fs.rmSync(file);
      assert.deepEqual(readConfigFile(home), {}, "없으면 기본값");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("토큰 파일 회전·권한(권함 1)", () => {
  it("여러 프로세스가 동시에 600이 아닌 토큰을 회전해도 모두 같은 토큰을 받고 그것이 파일 내용이다", async () => {
    const home = tmp("token-race");
    try {
      fs.chmodSync(home, 0o700);
      fs.writeFileSync(tokenPath(home), `${"a".repeat(64)}\n`, { mode: 0o644 });
      fs.chmodSync(tokenPath(home), 0o644);
      const at = Date.now() + 700; // 모든 프로세스가 이 시각에 함께 시작한다
      const code = `const m = await import(${JSON.stringify(AUTH)}); while (Date.now() < ${at}); const r = m.ensureToken(${JSON.stringify(home)}); process.stdout.write(JSON.stringify(r));`;
      const runs = await Promise.all(Array.from({ length: 6 }, () => new Promise<{ token: string; rotated: boolean }>((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let err = "";
        child.stdout.on("data", (b: Buffer) => (out += b.toString()));
        child.stderr.on("data", (b: Buffer) => (err += b.toString()));
        child.on("exit", (c) => (c === 0 ? resolve(JSON.parse(out) as { token: string; rotated: boolean }) : reject(new Error(err))));
      })));
      const file = fs.readFileSync(tokenPath(home), "utf8").trim();
      assert.equal(new Set(runs.map((r) => r.token)).size, 1, "모두 같은 토큰");
      assert.equal(runs[0]!.token, file, "파일 내용과 같다");
      assert.notEqual(file, "a".repeat(64), "회전했다");
      assert.equal(runs.filter((r) => r.rotated).length, 1, "회전은 한 번만");
      assert.equal(fs.statSync(tokenPath(home)).mode & 0o777, 0o600);
      assert.equal(fs.existsSync(`${tokenPath(home)}.lock`), false, "잠금 파일을 쓰지 않는다");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("권한이 정확히 600이 아니면(좁아도) 회전하고, 데이터 폴더를 남이 쓸 수 있으면 거부하며, 잠금은 DB 쓰기 잠금이라 쥔 프로세스가 죽으면 풀린다", async () => {
    const home = tmp("token-mode");
    try {
      fs.chmodSync(home, 0o700);
      const first = ensureToken(home);
      assert.ok(first.created);
      fs.chmodSync(tokenPath(home), 0o400);
      const second = ensureToken(home);
      assert.ok(second.rotated);
      assert.notEqual(second.token, first.token);
      assert.equal(fs.statSync(tokenPath(home)).mode & 0o777, 0o600);
      // 살아 있는 다른 연결이 쓰기 잠금을 쥐고 있으면 기다리다 실패한다
      const holder = openDb(path.join(home, "evoroute.db"));
      holder.exec("BEGIN IMMEDIATE");
      assert.throws(() => ensureToken(home, { waitMs: 200 }), /토큰 잠금\(데이터 폴더 DB 쓰기 잠금\)을 잡지 못했습니다/);
      holder.exec("ROLLBACK");
      holder.close();
      // 잠금을 쥔 채 SIGKILL로 죽은 프로세스: 잠금 파일처럼 치울 것이 없고 OS가 풀어 준다
      const code = `const { openDb } = await import(${JSON.stringify(DB_MODULE)}); const db = openDb(${JSON.stringify(path.join(home, "evoroute.db"))}); db.exec("BEGIN IMMEDIATE"); process.stdout.write("held"); setInterval(() => {}, 1000);`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      assert.throws(() => ensureToken(home, { waitMs: 100 }), /토큰 잠금/);
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
      assert.equal(ensureToken(home, { waitMs: 1_000 }).token, second.token);
      assert.equal(fs.existsSync(`${tokenPath(home)}.lock`), false, "잠금 파일을 쓰지 않는다");
      fs.chmodSync(home, 0o770);
      assert.throws(() => ensureToken(home), /그룹·다른 사용자가 쓸 수 있습니다/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
