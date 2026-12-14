import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { Config } from "./config.js";

/** 전용 소켓(-L)과 설정 파일(-f)로 tmux를 부른다. 사용자 ~/.tmux.conf는 읽지 않는다. */
export class Tmux {
  constructor(private readonly cfg: Config) {}

  private run(args: string[]): string {
    return execFileSync("tmux", ["-L", this.cfg.tmuxSocket, "-f", this.cfg.tmuxConf, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  private tryRun(args: string[]): string | null {
    try {
      return this.run(args);
    } catch {
      return null;
    }
  }

  ensureConf(): void {
    if (fs.existsSync(this.cfg.tmuxConf)) return;
    fs.writeFileSync(
      this.cfg.tmuxConf,
      [
        "# evoroute 전용 tmux 서버 설정(설계 3.4)",
        "set -g history-limit 50000",
        "set -g remain-on-exit on",
        "set -g default-terminal screen-256color",
        "",
      ].join("\n"),
    );
  }

  static sessionName(missionId: string): string {
    return `m-${missionId}`;
  }

  static windowName(attemptId: string): string {
    return `a-${attemptId}`;
  }

  static target(missionId: string, attemptId: string): string {
    return `${Tmux.sessionName(missionId)}:${Tmux.windowName(attemptId)}`;
  }

  hasSession(session: string): boolean {
    return this.tryRun(["has-session", "-t", `=${session}`]) !== null;
  }

  /**
   * 창을 만들고 remain-on-exit를 켠다. 같은 tmux 호출 안에서 이어 실행해 그 사이 틈이 없다.
   * 명령은 셸 한 줄로 넘기므로 인자는 모두 작은따옴표로 감싼다.
   */
  openWindow(missionId: string, attemptId: string, argv: string[], cwd: string): string {
    this.ensureConf();
    const session = Tmux.sessionName(missionId);
    const win = Tmux.windowName(attemptId);
    const target = `${session}:${win}`;
    const cmd = argv.map(shellQuote).join(" ");
    const create = this.hasSession(session)
      ? ["new-window", "-d", "-t", `${session}:`, "-n", win, "-c", cwd, cmd]
      : ["new-session", "-d", "-s", session, "-n", win, "-c", cwd, "-x", "200", "-y", "50", cmd];
    this.run([...create, ";", "set-option", "-w", "-t", target, "remain-on-exit", "on"]);
    return target;
  }

  pipeToFile(target: string, file: string): void {
    this.run(["pipe-pane", "-o", "-t", target, `cat >> ${shellQuote(file)}`]);
  }

  /** 창 상태. 창이 없으면 null. */
  paneState(target: string): { dead: boolean; deadStatus: number | null; pid: number | null } | null {
    const out = this.tryRun(["display-message", "-p", "-t", target, "#{pane_dead} #{pane_dead_status} #{pane_pid}"]);
    if (out === null) return null;
    // display-message는 창이 없을 때 오류 대신 현재 창을 보여 줄 수 있다. 창 이름으로 한 번 더 확인한다.
    if (!this.windowExists(target)) return null;
    const [dead, status, pid] = out.trim().split(" ");
    return {
      dead: dead === "1",
      deadStatus: status ? Number(status) : null,
      pid: pid ? Number(pid) : null,
    };
  }

  windowExists(target: string): boolean {
    const [session, win] = target.split(":");
    if (!session || !win || !this.hasSession(session)) return false;
    const out = this.tryRun(["list-windows", "-t", `=${session}`, "-F", "#{window_name}"]);
    return out !== null && out.split("\n").includes(win);
  }

  sendInterrupt(target: string): void {
    this.tryRun(["send-keys", "-t", target, "C-c"]);
  }

  capture(target: string, lines = 200): string | null {
    return this.tryRun(["capture-pane", "-p", "-J", "-t", target, "-S", `-${lines}`]);
  }

  killWindow(target: string): void {
    if (this.windowExists(target)) this.tryRun(["kill-window", "-t", target]);
  }

  listWindows(): string[] {
    const out = this.tryRun(["list-windows", "-a", "-F", "#{session_name}:#{window_name}"]);
    return out ? out.split("\n").filter(Boolean) : [];
  }

  killServer(): void {
    this.tryRun(["kill-server"]);
  }
}

export function shellQuote(s: string): string {
  if (s === "") return "''";
  if (/^[A-Za-z0-9_./:=@%+,-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
