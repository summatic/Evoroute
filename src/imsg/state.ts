import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { OutboxResult } from "./client.js";

/**
 * imsg-bridge 자체 상태 파일(기본 ~/.evoroute-imsg/state.json, 폴더 700·파일 600). chat.db에는 아무것도 쓰지 않는다.
 *
 *  cursor          마지막으로 처리한 message.ROWID(null이면 첫 실행: 지금의 최대 ROWID부터 시작해 과거 문자는 보내지 않는다)
 *  sentKeys        보낸 답장의 멱등키(최근 1000개). 데몬이 같은 행을 다시 넘겨도 다시 보내지 않는다
 *  sentGuids       보낸 답장의 chat.db guid(최근 1000개). 이 guid의 행은 수집하지 않는다(자기 루프 차단)
 *  inflight        보내기 직전에 먼저 적는 발송 중 기록(write-ahead, claim 세대 포함). 발송 도중 죽으면 다음 틱 시작 때 chat.db에서 실제 발송을 확인하고,
 *                  확인되지 않으면 다시 보내지 않고 failed로 보고한다(중복 발송보다 누락이 안전: 운영자가 다시 승인)
 *  failedKeys      보내지 못했다고(또는 보냈는지 모른다고) 결론 낸 멱등키(최근 1000개). 그 결과 보고가 오래된 세대라 버려진 뒤
 *                  임대 만료로 같은 행이 다시 넘어와도(reclaimed) 다시 보내지 않고 같은 결과를 지금 세대로 다시 보고한다.
 *                  운영자가 다시 승인해 새로 넘어온 행(reclaimed=false)이면 지우고 보낸다
 *  pendingReports  데몬에 아직 전하지 못한 발송 결과(다음 틱에 다시 보고)
 *
 * 쓰기는 임시 파일(O_EXCL, 600) → fsync → rename으로 원자적으로 한다. 심볼릭 링크·다른 사용자 소유 파일은 읽지 않는다.
 */

export interface BridgeState {
  version: 1;
  cursor: number | null;
  sentKeys: { key: string; guid: string | null; at: number }[];
  sentGuids: string[];
  inflight: Record<string, { id: string; at: number; recipient: string; bodySha: string; claim?: number }>;
  failedKeys: { key: string; error: string; at: number }[];
  pendingReports: { id: string; result: OutboxResult }[];
}

const KEEP = 1_000;

export function defaultStatePath(userHome = os.homedir()): string {
  return path.join(userHome, ".evoroute-imsg", "state.json");
}

export function emptyState(): BridgeState {
  return { version: 1, cursor: null, sentKeys: [], sentGuids: [], inflight: {}, failedKeys: [], pendingReports: [] };
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`상태 폴더가 폴더가 아닙니다(심볼릭 링크 거부): ${dir}`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`상태 폴더의 소유자가 이 사용자가 아닙니다: ${dir}`);
  if ((st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
}

export function loadState(file: string): BridgeState {
  ensureDir(path.dirname(file));
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return emptyState();
    if (code === "ELOOP") throw new Error(`상태 파일이 심볼릭 링크입니다: ${file}`);
    throw e;
  }
  let raw: string;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`상태 파일이 일반 파일이 아닙니다: ${file}`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`상태 파일의 소유자가 이 사용자가 아닙니다: ${file}`);
    if ((st.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
    if (st.size > 4 * 1024 * 1024) throw new Error(`상태 파일이 너무 큽니다: ${file}`);
    raw = fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  let o: Partial<BridgeState>;
  try {
    o = JSON.parse(raw) as Partial<BridgeState>;
  } catch {
    throw new Error(`상태 파일이 JSON이 아닙니다(지우면 처음부터 시작합니다: 과거 문자는 건너뜀): ${file}`);
  }
  const s = emptyState();
  if (typeof o.cursor === "number" && Number.isSafeInteger(o.cursor) && o.cursor >= 0) s.cursor = o.cursor;
  if (Array.isArray(o.sentKeys)) s.sentKeys = o.sentKeys.filter((k) => k && typeof k.key === "string").slice(-KEEP);
  if (Array.isArray(o.sentGuids)) s.sentGuids = o.sentGuids.filter((g) => typeof g === "string").slice(-KEEP);
  if (o.inflight && typeof o.inflight === "object" && !Array.isArray(o.inflight)) s.inflight = o.inflight;
  if (Array.isArray(o.failedKeys)) s.failedKeys = o.failedKeys.filter((f) => f && typeof f.key === "string" && typeof f.error === "string").slice(-KEEP);
  if (Array.isArray(o.pendingReports)) s.pendingReports = o.pendingReports.filter((p) => p && typeof p.id === "string" && p.result);
  return s;
}

/**
 * 같은 상태 파일로 브리지가 둘 돌지 않게 하는 잠금(<상태 파일>.lock, 600). 잠금 파일을 SQLite로 열어 BEGIN EXCLUSIVE를 프로세스가
 * 사는 동안 쥔다: OS 파일 잠금(fcntl)이라 프로세스가 죽으면 OS가 풀고, 다른 프로세스·같은 프로세스의 두 번째 연결은 곧바로 BUSY다.
 * pid 파일처럼 "죽은 잠금을 지우고 다시 잡는" 단계가 없어 동시에 떠도 정확히 하나만 잡는다. 돌려준 함수로 푼다.
 */
export function acquireBridgeLock(stateFile: string): () => void {
  ensureDir(path.dirname(stateFile));
  const lock = `${stateFile}.lock`;
  // 링크·다른 사용자 파일을 거부하고(O_NOFOLLOW·fstat) 600으로 만든다. 이전 형식(pid 글)이면 비운다(SQLite 머리글이 아닌 파일)
  let fd: number;
  try {
    fd = fs.openSync(lock, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ELOOP") throw new Error(`잠금 파일이 심볼릭 링크입니다: ${lock}`);
    throw e;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`잠금 파일이 일반 파일이 아닙니다: ${lock}`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`잠금 파일의 소유자가 이 사용자가 아닙니다: ${lock}`);
    if ((st.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
    if (st.size > 0) {
      const head = Buffer.alloc(16);
      fs.readSync(fd, head, 0, 16, 0);
      if (!head.toString("latin1").startsWith("SQLite format 3")) fs.ftruncateSync(fd, 0);
    }
  } finally {
    fs.closeSync(fd);
  }
  // SQLite가 옆에 만드는 파일(-journal·-wal·-shm)이 미리 링크로 심어져 있으면 거부한다(링크 대상에 쓰지 않게)
  for (const side of ["-journal", "-wal", "-shm"]) {
    try {
      if (fs.lstatSync(`${lock}${side}`).isSymbolicLink()) throw new Error(`잠금 옆 파일이 심볼릭 링크입니다: ${lock}${side}`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  const db = new DatabaseSync(lock);
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("BEGIN EXCLUSIVE");
  } catch (e) {
    db.close();
    if (/locked|busy/i.test((e as Error).message)) throw new Error(`imsg-bridge가 이미 실행 중입니다(같은 상태 파일의 잠금을 다른 프로세스가 쥐고 있습니다: ${lock})`);
    throw e;
  }
  // 강한 참조로 붙잡아 둔다: 연결이 GC로 닫히면 잠금이 몰래 풀린다
  HELD_LOCKS.add(db);
  let released = false;
  // 잠금 파일은 지우지 않는다(지우면 다른 프로세스가 새 파일로 따로 잡을 수 있다). ROLLBACK·close만
  return () => {
    if (released) return;
    released = true;
    try {
      db.exec("ROLLBACK");
    } catch {
      /* 이미 끝남 */
    } finally {
      HELD_LOCKS.delete(db);
      db.close();
    }
  };
}

/** 쥐고 있는 잠금 연결(해제 전까지 GC되지 않게) */
const HELD_LOCKS = new Set<DatabaseSync>();

export function saveState(file: string, s: BridgeState): void {
  ensureDir(path.dirname(file));
  s.sentKeys = s.sentKeys.slice(-KEEP);
  s.sentGuids = s.sentGuids.slice(-KEEP);
  s.failedKeys = s.failedKeys.slice(-KEEP);
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, `${JSON.stringify(s)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}
