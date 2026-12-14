import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";

const SOCKET = /^evoroute-test-([1-9]\d*)-[^/\0\r\n]+$/;
const ENV_KEY = "EVOROUTE_TMUX_SOCKET=";
const PS_FIELDS = "pid=,ppid=,uid=,stat=,lstart=,comm=";
const uid = process.getuid?.();
const darwin = process.platform === "darwin";
const linux = process.platform === "linux";

// ps eww는 argv와 환경값을 공백으로 연결한다. macOS의 KERN_PROCARGS2로 NUL 경계를 보존한다.
const DARWIN_SOCKETS = String.raw`
for my $pid (@ARGV) {
    # Darwin <sys/sysctl.h>: CTL_KERN=1, KERN_PROCARGS2=49
    my $mib = pack("i3", 1, 49, $pid);
    my $buffer = "\0" x (1024 * 1024);
    my $size = pack("J", length($buffer));
    # Darwin <sys/syscall.h>: SYS_sysctl=202
    next if syscall(202, $mib, 3, $buffer, $size, 0, 0) != 0;
    my $argc = unpack("i", $buffer);
    next if $argc < 1;
    my $data = substr($buffer, 4, unpack("J", $size) - 4);
    $data =~ s/^[^\0]*\0+// or next;  # 실행 파일 경로와 패딩
    my @fields = split(/\0/, $data, -1);
    my @sockets;
    for my $i ($argc .. $#fields) {
        last if $fields[$i] eq "";
        push @sockets, $1 if $fields[$i] =~ /^EVOROUTE_TMUX_SOCKET=(.*)$/s;
    }
    print "$pid $sockets[0]\n" if @sockets == 1 && $sockets[0] !~ /[\r\n]/;
}
`;

function read(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function command(file, args, env = process.env) {
  return spawnSync(file, args, {
    env: { ...env, LC_ALL: "C" },
    encoding: "utf8",
    timeout: 3_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

function output(file, args) {
  const result = command(file, args);
  return result.status === 0 ? result.stdout : "";
}

function runnerIsDead(socket, selected) {
  if (selected.size && !selected.has(socket)) return false;
  const match = SOCKET.exec(socket);
  if (!match) return false;
  try {
    process.kill(Number(match[1]), 0);
    return false;
  } catch (error) {
    // EPERM과 범위를 벗어난 PID는 건너뛴다.
    return error.code === "ESRCH";
  }
}

function serverPaths() {
  // tmux가 종료 후 남긴 소켓 파일은 커널의 열린 UNIX 소켓 목록에 없다.
  const sockets = darwin ? output("/usr/sbin/netstat", ["-an", "-f", "unix"]) : read("/proc/net/unix");
  return new Set(sockets.split("\n").map((row) => row.match(/\s(\/.*)$/)?.[1]).filter(Boolean));
}

function isOwnedTmuxSocket(socketPath) {
  if (!isAbsolute(socketPath) || basename(dirname(socketPath)) !== `tmux-${uid}`) return false;
  try {
    const stat = lstatSync(socketPath);
    return stat.isSocket() && stat.uid === uid;
  } catch {
    return false;
  }
}

function orphans(pid) {
  const selection = pid === undefined ? ["-A"] : ["-p", String(pid)];
  const rows = output("ps", [...selection, "-ww", "-o", PS_FIELDS]);
  return rows.trim().split("\n").flatMap((row) => {
    const [id, parent, owner, state, weekday, month, day, time, year, ...command] = row.trim().split(/\s+/);
    if (parent !== "1" || Number(owner) !== uid || !year || state.startsWith("Z")) return [];
    if (/^tmux(?:$|:)/.test(basename(command.join(" ")))) return [];
    return [{ pid: Number(id), start: [weekday, month, day, time, year].join(" ") }];
  });
}

function processSockets(candidates) {
  if (darwin) {
    if (!candidates.length) return new Map();
    const rows = output("/usr/bin/perl", ["-e", DARWIN_SOCKETS, "--", ...candidates.map(({ pid }) => String(pid))]);
    return new Map(rows.split("\n").filter(Boolean).map((row) => {
      const separator = row.indexOf(" ");
      return [Number(row.slice(0, separator)), row.slice(separator + 1)];
    }));
  }
  const sockets = new Map();
  for (const { pid } of candidates) {
    const matches = read(`/proc/${pid}/environ`).split("\0").filter((entry) => entry.startsWith(ENV_KEY));
    if (matches.length === 1) sockets.set(pid, matches[0].slice(ENV_KEY.length));
  }
  return sockets;
}

function reap(dryRun, selected) {
  let servers = 0;
  let processes = 0;
  for (const socketPath of serverPaths()) {
    const socket = basename(socketPath);
    if (!SOCKET.test(socket) || !isOwnedTmuxSocket(socketPath) || !runnerIsDead(socket, selected)) continue;
    if (dryRun) {
      console.log(`tmux 서버: ${socketPath}`);
      servers++;
    } else {
      const env = { ...process.env, TMUX_TMPDIR: dirname(dirname(socketPath)) };
      if (command("tmux", ["-L", socket, "kill-server"], env).status === 0) servers++;
    }
  }

  const candidates = orphans();
  const sockets = processSockets(candidates);
  for (const candidate of candidates) {
    const { pid, start } = candidate;
    const socket = sockets.get(pid);
    if (!socket || !runnerIsDead(socket, selected)) continue;
    // 조회 사이에 PID가 재사용됐거나 확인할 수 없으면 건너뛴다.
    if (!orphans(pid).some((current) => current.start === start)) continue;
    if (processSockets([candidate]).get(pid) !== socket || !runnerIsDead(socket, selected)) continue;
    if (dryRun) {
      console.log(`고아 프로세스: ${pid} (${socket})`);
      processes++;
    } else {
      try {
        process.kill(pid, "SIGKILL");
        processes++;
      } catch {
        // 다른 pretest가 이미 회수했거나 권한이 달라진 경우.
      }
    }
  }
  if (servers || processes) {
    console.log(`테스트 잔재: 서버 ${servers}개·프로세스 ${processes}개 ${dryRun ? "종료 예정" : "종료"}`);
  }
}

let dryRun = false;
const selected = new Set();
const args = process.argv.slice(2);
while (args.length) {
  const arg = args.shift();
  if (arg === "--dry-run") dryRun = true;
  else if (arg === "--socket" && args[0] && !args[0].startsWith("-")) selected.add(args.shift());
  else {
    console.error("사용법: node scripts/reap-test-resources.mjs [--dry-run] [--socket <이름>]...");
    process.exit(2);
  }
}

if (darwin || linux) reap(dryRun, selected);
