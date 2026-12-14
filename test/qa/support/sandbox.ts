import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Db, openDb } from "../../../src/db/db.js";
import { reapGroup } from "../../../src/proc.js";

/**
 * 격리 QA 샌드박스(리뷰 종합 §5 '실제 실행 경로와 격리 조건').
 *
 *  - 실행마다 소유자 전용(0700) 임시 폴더 하나를 만들고 그 안에 EVOROUTE_HOME·HOME·TMPDIR를 둔다.
 *  - tmux 소켓 이름은 `evoroute-qa-<pid>-…`로 다른 시험(`evoroute-test-`, `evo-eval-`)과 겹치지 않는다.
 *  - 자식은 필요한 키만 담은 환경으로 시작한다(부모의 토큰·API 키·SLACK_* 등은 넘기지 않는다).
 *  - 종료 때 이 샌드박스가 시작한 자식 프로세스·검증 명령 그룹·tmux 서버만 회수하고, 증거(TeardownEvidence)를 남긴다.
 *  - 토큰·1회용 URL 원문은 진단·보고에 남기지 않는다(redact).
 */

export const CLI = path.resolve(import.meta.dirname, "..", "..", "..", "src", "cli.js");

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface TrackedChild {
  readonly label: string;
  readonly child: ChildProcess;
  readonly pid: number;
  output(): string;
  alive(): boolean;
  readonly exited: Promise<ExitInfo>;
  /** 신호를 보내고 끝날 때까지 기다린다 */
  stop(signal?: NodeJS.Signals): Promise<ExitInfo>;
}

export interface QaDaemon extends TrackedChild {
  readonly port: number;
}

export interface TeardownEvidence {
  children: { label: string; pid: number; ended: "already_exited" | "SIGTERM" | "SIGKILL"; code: number | null; signal: string | null }[];
  groups: { pgid: number; result: string }[];
  /** 샌드박스 폴더 경로를 명령줄에 가진 채 남아 있던 프로세스(회수했고 문제로 기록한다) */
  leftovers: { pid: number; command: string }[];
  tmux: { socket: string; serverGone: boolean; socketFileRemoved: boolean };
  root: { removed: boolean };
  problems: string[];
}

export interface CliResult {
  code: number | null;
  out: string;
  err: string;
}

export interface WaitOptions {
  timeoutMs?: number;
  intervalMs?: number;
  /** 시간 초과 때 오류에 붙일 진단 */
  why?: () => string;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 조건 대기(폴링 + 상한). 고정 sleep 대신 쓴다. */
export async function waitUntil(label: string, pred: () => boolean | Promise<boolean>, o: WaitOptions = {}): Promise<void> {
  const timeoutMs = o.timeoutMs ?? 30_000;
  const intervalMs = o.intervalMs ?? 50;
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (await pred()) return;
    if (Date.now() >= until) throw new Error(`조건 대기 시간 초과(${timeoutMs}ms): ${label}${o.why ? `\n${o.why()}` : ""}`);
    await sleep(intervalMs);
  }
}

/** 상한을 두고 기다린다. 시간이 지나면 null. 타이머는 항상 정리한다(남은 타이머가 프로세스를 붙잡지 않게). */
export async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

function findTool(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // 다음 후보
    }
  }
  return null;
}

/** 시험에 필요한 도구가 있는 폴더(중복 없이). 자식의 PATH는 이것만으로 구성한다. */
function toolDirs(): string[] {
  const dirs = new Set<string>([path.dirname(process.execPath)]);
  for (const name of ["tmux", "pgrep", "ps", "sh", "sleep"]) {
    const found = findTool(name);
    if (found) dirs.add(path.dirname(found));
  }
  return [...dirs];
}

/** 시스템 도구를 가려 주는 스텁이 가리킬 실제 도구 경로 */
export function realTool(name: string): string {
  const found = findTool(name);
  if (!found) throw new Error(`${name}을(를) PATH에서 찾지 못했습니다`);
  return found;
}

const SECRET_PATTERNS: [RegExp, string][] = [
  [/([?&]code=)[A-Za-z0-9_%.~-]+/g, "$1<redacted>"],
  [/(x-evoroute-(?:token|session|csrf)["':= ]+)[A-Za-z0-9_-]{16,}/gi, "$1<redacted>"],
  [/(evoroute_session_\d+=)[A-Za-z0-9_-]+/g, "$1<redacted>"],
  // 토큰·세션 보관 키·CSRF 값 모양(긴 base64url/16진 연속). 해시·긴 식별자도 가려질 수 있으나 진단에는 필요 없다.
  [/[A-Za-z0-9_-]{40,}/g, "<redacted>"],
];

export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) if (s.length >= 8) out = out.split(s).join("<redacted>");
  for (const [re, to] of SECRET_PATTERNS) out = out.replace(re, to);
  return out;
}

let counter = 0;

/**
 * 자식에게 줄 수 있는 환경 키. 이 밖의 키(공급자 키·SLACK_*·GOOGLE_* 등)는 자식 환경에 넣을 수 없다(env()가 던진다).
 * 외부 발신은 이 허용 목록과, 시험 설정이 Slack·Google·문자 연동을 켜지 않는 것(연동 addon이 붙지 않음)으로 막는다.
 * 별도의 네트워크 샌드박스(발신 차단·루프백 호출 기록 프록시)는 두지 않는다. 호출 기록은 시나리오가 직접 건 루프백 요청뿐이다.
 */
export const ALLOWED_ENV = /^(PATH|HOME|TMPDIR|TERM|LANG|LC_ALL|LC_CTYPE|TZ|TMUX_TMPDIR|QA_CHILD_[A-Z0-9_]+|EVOROUTE_[A-Z0-9_]+)$/;

export class QaSandbox {
  readonly root: string;
  readonly home: string;
  readonly userHome: string;
  readonly tmpDir: string;
  readonly binDir: string;
  readonly socket: string;
  readonly steps: { at: number; step: string; detail?: string }[] = [];

  private readonly children: TrackedChild[] = [];
  private readonly dbs: Db[] = [];
  private readonly secrets: string[] = [];
  private readonly cleanups: (() => void | Promise<void>)[] = [];
  private tearingDown: Promise<TeardownEvidence> | null = null;
  private readonly startedAt = Date.now();

  private constructor(tag: string) {
    this.root = fs.mkdtempSync(path.join(os.tmpdir(), `evoroute-qa-${tag}-`)); // 0700
    fs.chmodSync(this.root, 0o700);
    this.home = path.join(this.root, "home");
    this.userHome = path.join(this.root, "user");
    this.tmpDir = path.join(this.root, "tmp");
    this.binDir = path.join(this.root, "bin");
    for (const dir of [this.home, this.userHome, this.tmpDir, this.binDir]) fs.mkdirSync(dir, { mode: 0o700 });
    this.socket = `evoroute-qa-${process.pid}-${++counter}-${tag}`;
  }

  static create(tag: string): QaSandbox {
    return new QaSandbox(tag.replace(/[^A-Za-z0-9-]/g, "").slice(0, 12) || "qa");
  }

  /** 자식에게 줄 환경. 필요한 키만 담는다. */
  env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      PATH: [...new Set([this.binDir, ...toolDirs(), "/usr/bin", "/bin"])].join(path.delimiter),
      HOME: this.userHome,
      TMPDIR: this.tmpDir,
      TERM: process.env.TERM ?? "xterm-256color",
      EVOROUTE_HOME: this.home,
      EVOROUTE_TMUX_SOCKET: this.socket,
      EVOROUTE_ENABLE_FAKE: "1",
      EVOROUTE_LADDER: "fake",
      EVOROUTE_MAX_MISSIONS_PER_HOUR: "1000",
      EVOROUTE_MAX_ATTEMPTS_PER_DAY: "1000",
      EVOROUTE_MIN_FREE_BYTES: "0",
    };
    for (const key of ["LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMUX_TMPDIR"]) {
      const v = process.env[key];
      if (v !== undefined) env[key] = v;
    }
    const merged: NodeJS.ProcessEnv = Object.assign({}, env, extra);
    for (const key of Object.keys(merged)) {
      if (!ALLOWED_ENV.test(key)) throw new Error(`샌드박스 자식 환경에 허용하지 않은 키: ${key}`);
    }
    return merged;
  }

  /** 종료 때(자식을 회수하기 전에) 부를 정리 함수: 시험이 연 HTTP 연결 같은 것. */
  defer(fn: () => void | Promise<void>): void {
    this.cleanups.push(fn);
  }

  /** 진단·보고에서 가릴 값(토큰 등)을 등록한다. */
  addSecret(value: string | null | undefined): void {
    if (value) this.secrets.push(value);
  }

  redact(text: string): string {
    return redact(text, this.secrets);
  }

  note(step: string, detail?: string): void {
    this.steps.push({ at: Date.now() - this.startedAt, step, ...(detail !== undefined ? { detail: this.redact(detail) } : {}) });
  }

  /** 실패 보고에 붙일 자식 출력의 끝부분(토큰·URL 가림) */
  childTails(maxChars = 2_000): Record<string, string> {
    const tails: Record<string, string> = {};
    for (const c of this.children) tails[`${c.label}#${c.pid}`] = this.redact(c.output().slice(-maxChars));
    return tails;
  }

  writeStub(name: string, body: string): string {
    const file = path.join(this.binDir, name);
    fs.writeFileSync(file, body, { mode: 0o700 });
    return file;
  }

  /** 시험이 읽는 데이터 폴더 DB 연결(종료 때 닫는다). */
  db(): Db {
    const db = openDb(path.join(this.home, "evoroute.db"));
    this.dbs.push(db);
    return db;
  }

  /** 동기 CLI 호출(실제 dist/src/cli.js) */
  cli(args: string[], o: { env?: NodeJS.ProcessEnv; timeoutMs?: number; input?: string } = {}): CliResult {
    const r = spawnSync(process.execPath, [CLI, ...args], {
      env: this.env(o.env), encoding: "utf8", timeout: o.timeoutMs ?? 60_000, cwd: this.userHome,
      ...(o.input !== undefined ? { input: o.input } : {}), stdio: [o.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") this.note("cli 시간 초과", `${args[0] ?? ""}`);
    return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
  }

  /** 비동기 자식(추적·회수 대상) */
  spawn(label: string, command: string, args: string[], o: { env?: NodeJS.ProcessEnv } = {}): TrackedChild {
    const child = spawn(command, args, { env: this.env(o.env), cwd: this.userHome, stdio: ["ignore", "pipe", "pipe"] });
    if (child.pid === undefined) throw new Error(`${label}: 프로세스를 시작하지 못했습니다`);
    let out = "";
    child.stdout!.on("data", (b: Buffer) => (out += b.toString()));
    child.stderr!.on("data", (b: Buffer) => (out += b.toString()));
    const exited = new Promise<ExitInfo>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("error", () => resolve({ code: null, signal: null }));
    });
    const tracked: TrackedChild = {
      label, child, pid: child.pid, exited,
      output: () => out,
      alive: () => child.exitCode === null && child.signalCode === null,
      stop: async (signal = "SIGTERM") => {
        if (tracked.alive()) child.kill(signal);
        return exited;
      },
    };
    this.children.push(tracked);
    this.note(`자식 시작 ${label}`, `pid ${child.pid}`);
    return tracked;
  }

  /** `evoroute <args…>`를 비동기로 띄운다. */
  spawnCli(label: string, args: string[], o: { env?: NodeJS.ProcessEnv } = {}): TrackedChild {
    return this.spawn(label, process.execPath, [CLI, ...args], o);
  }

  /** 데몬을 띄우고 루프백 포트(포트 0)가 열릴 때까지 기다린다. script를 주면 그 시험 전용 진입점을 쓴다. */
  async startDaemon(label: string, o: { args?: string[]; env?: NodeJS.ProcessEnv; script?: string } = {}): Promise<QaDaemon> {
    const proc = o.script
      ? this.spawn(label, process.execPath, [o.script, ...(o.args ?? [])], { ...(o.env ? { env: o.env } : {}) })
      : this.spawnCli(label, ["daemon", "--port", "0", ...(o.args ?? [])], { ...(o.env ? { env: o.env } : {}) });
    const portOf = () => /http:\/\/127\.0\.0\.1:(\d+)/.exec(proc.output())?.[1];
    await waitUntil(`${label} 포트 열림`, () => portOf() !== undefined || !proc.alive(), {
      timeoutMs: 30_000, why: () => this.redact(proc.output()),
    });
    const port = portOf();
    if (!port) throw new Error(`${label}이(가) 뜨지 않았습니다:\n${this.redact(proc.output())}`);
    this.note(`데몬 ${label} 준비`, `pid ${proc.pid} port ${port}`);
    return { ...proc, port: Number(port) };
  }

  /** 이 샌드박스가 띄운 모든 것을 회수하고 증거를 돌려준다. 여러 번 불러도 한 번만 한다. */
  teardown(): Promise<TeardownEvidence> {
    this.tearingDown ??= this.doTeardown();
    return this.tearingDown;
  }

  private async doTeardown(): Promise<TeardownEvidence> {
    const ev: TeardownEvidence = { children: [], groups: [], leftovers: [], tmux: { socket: this.socket, serverGone: false, socketFileRemoved: false }, root: { removed: false }, problems: [] };

    for (const fn of this.cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch (e) {
        ev.problems.push(`정리 함수 오류: ${(e as Error).message}`);
      }
    }

    // 1) 자식 프로세스: 시작한 것만. 이미 끝났으면 기록만 남긴다.
    for (const c of this.children) {
      if (!c.alive()) {
        const info = await c.exited;
        ev.children.push({ label: c.label, pid: c.pid, ended: "already_exited", code: info.code, signal: info.signal });
        continue;
      }
      c.child.kill("SIGTERM");
      let info = await within(c.exited, 5_000);
      let ended: "SIGTERM" | "SIGKILL" = "SIGTERM";
      if (!info) {
        c.child.kill("SIGKILL");
        ended = "SIGKILL";
        info = await within(c.exited, 5_000);
      }
      if (!info) ev.problems.push(`자식 ${c.label}(pid ${c.pid})이(가) 끝나지 않았습니다`);
      ev.children.push({ label: c.label, pid: c.pid, ended, code: info?.code ?? null, signal: info?.signal ?? null });
    }

    // 2) 검증 명령 그룹: 검증 대상 코드가 쓴 종료·회수 기록(finished·reaped)은 믿지 않는다. 시작이 기록된 모든 그룹을
    //    같은 시작 시각의 리더일 때만 직접 확인·정리한다(회귀 코드가 죽이지 않고 reaped를 적어도 고아를 남기지 않기 위해).
    let started: { pgid: number; start: string | null }[] = [];
    try {
      started = this.startedVerifyGroups();
    } catch (e) {
      ev.problems.push(`검증 그룹 기록(DB)을 읽지 못했습니다: ${(e as Error).message}`);
    }
    for (const g of started) {
      const result = await reapGroup(g.pgid, g.start, 3_000).catch((e: unknown) => `error: ${(e as Error).message}`);
      ev.groups.push({ pgid: g.pgid, result });
      if (result === "reaped") ev.problems.push(`검증 명령 그룹 ${g.pgid}이(가) 시험 끝까지 남아 있어 정리했습니다`);
      else if (result === "stuck" || result.startsWith("error")) ev.problems.push(`검증 명령 그룹 ${g.pgid}을(를) 정리하지 못했습니다(${result})`);
    }

    // 3) tmux: 이 샌드박스의 소켓 서버만 종료한다.
    spawnSync("tmux", ["-L", this.socket, "kill-server"], { env: this.env(), stdio: "ignore", timeout: 10_000 });
    ev.tmux.serverGone = spawnSync("tmux", ["-L", this.socket, "ls"], { env: this.env(), stdio: "ignore", timeout: 10_000 }).status !== 0;
    if (!ev.tmux.serverGone) ev.problems.push(`tmux 서버(${this.socket})가 남아 있습니다`);
    // tmux는 서버를 끝내도 소켓 파일을 남길 수 있다: 이 샌드박스가 이름 붙인 소켓 파일만 지운다(서버가 없음을 확인한 뒤에만).
    const socketFile = this.socketFile();
    if (ev.tmux.serverGone && socketFile) fs.rmSync(socketFile, { force: true });
    ev.tmux.socketFileRemoved = !socketFile || !fs.existsSync(socketFile);
    if (!ev.tmux.socketFileRemoved) ev.problems.push(`tmux 소켓 파일이 남아 있습니다: ${socketFile}`);

    // 4) 샌드박스 폴더 경로를 명령줄에 가진 프로세스가 남았는지 프로세스 표에서 직접 본다(DB 기록과 무관). 잠깐 기다려도 남으면 회수하고 문제로 기록한다.
    const lingering = await this.waitForLingering(3_000);
    for (const p of lingering) {
      ev.leftovers.push({ pid: p.pid, command: this.redact(p.command).slice(0, 200) });
      try {
        process.kill(-p.pgid, "SIGKILL");
      } catch {
        try {
          process.kill(p.pid, "SIGKILL");
        } catch {
          // 이미 끝남
        }
      }
    }
    if (lingering.length) ev.problems.push(`샌드박스가 시작한 프로세스 ${lingering.length}개가 정리 뒤에도 남아 있어 회수했습니다`);

    // 5) DB 연결을 닫고 폴더를 지운다.
    for (const db of this.dbs) {
      try {
        db.close();
      } catch {
        // 이미 닫힘
      }
    }
    fs.rmSync(this.root, { recursive: true, force: true });
    ev.root.removed = !fs.existsSync(this.root);
    if (!ev.root.removed) ev.problems.push(`임시 폴더가 남아 있습니다: ${this.root}`);
    return ev;
  }

  /** tmux가 이 소켓 이름으로 만드는 파일 경로(TMUX_TMPDIR 또는 /tmp 아래 tmux-<uid>). 알 수 없으면 null. */
  private socketFile(): string | null {
    if (typeof process.getuid !== "function" || this.socket.includes(path.sep)) return null;
    return path.join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid()}`, this.socket);
  }

  /** 이 샌드박스 DB에 시작이 기록된 모든 검증 명령 그룹(종료·회수 기록과 무관). DB가 없으면 빈 목록, 있는데 읽지 못하면 던진다. */
  private startedVerifyGroups(): { pgid: number; start: string | null }[] {
    const dbPath = path.join(this.home, "evoroute.db");
    if (!fs.existsSync(dbPath)) return [];
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare("SELECT data_json FROM events WHERE type='verify.command_started' ORDER BY seq").all() as { data_json: string }[];
      const seen = new Map<string, { pgid: number; start: string | null }>();
      for (const r of rows) {
        const d = JSON.parse(r.data_json) as { pgid: number; start?: string | null };
        seen.set(`${d.pgid}:${d.start ?? ""}`, { pgid: d.pgid, start: d.start ?? null });
      }
      return [...seen.values()];
    } finally {
      db.close();
    }
  }

  /** 명령줄에 이 샌드박스 폴더가 들어 있는 살아 있는 프로세스(이 시험 프로세스 제외). 사라질 때까지 상한 안에서 기다린다. */
  private async waitForLingering(timeoutMs: number): Promise<{ pid: number; pgid: number; command: string }[]> {
    const scan = () => {
      const r = spawnSync("ps", ["-axo", "pid=,pgid=,command="], { encoding: "utf8", timeout: 10_000 });
      if (r.status !== 0) return [];
      return r.stdout.split("\n").flatMap((line) => {
        const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (!m || Number(m[1]) === process.pid || !m[3]!.includes(this.root)) return [];
        return [{ pid: Number(m[1]), pgid: Number(m[2]), command: m[3]! }];
      });
    };
    const until = Date.now() + timeoutMs;
    let found = scan();
    while (found.length && Date.now() < until) {
      await sleep(100);
      found = scan();
    }
    return found;
  }
}
