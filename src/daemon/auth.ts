import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type Db, isBusy, openDb } from "../db/db.js";

/**
 * 로컬 API 토큰(설계 8.2). <EVOROUTE_HOME>/.token, 권한 600, 내용은 32바이트 난수의 hex 한 줄.
 *
 * - 처음 만들 때: 같은 폴더에 O_CREAT|O_EXCL(0600)로 임시 파일을 쓰고 fsync한 뒤 link()로 제자리에 놓는다.
 *   link는 대상이 있으면 EEXIST로 실패하므로 동시에 두 프로세스가 만들어도 한쪽만 이기고, 진 쪽은 이긴 쪽의 토큰을 읽는다.
 *   부분만 쓰인 파일이 보이는 순간이 없다.
 * - 이미 있으면: O_NOFOLLOW로 열어 fstat으로 일반 파일·내 uid인지 본다(심볼릭 링크·다른 사용자 파일이면 시작하지 않는다).
 *   권한이 정확히 600이 아니거나 형식이 틀리면 새었거나 바뀌었을 수 있으므로 새 토큰으로 바꾼다(임시 파일 → rename).
 */
export const TOKEN_FILE = ".token";
const TOKEN_RE = /^[0-9a-f]{64}$/;
/** 데이터 폴더 DB(config.ts의 dbPath와 같은 이름) */
const DB_FILE = "evoroute.db";

export function tokenPath(home: string): string {
  return path.join(home, TOKEN_FILE);
}

export interface TokenInfo {
  token: string;
  created: boolean;
  rotated: boolean;
}

/**
 * 토큰을 읽거나 만든다. 읽기·검사·생성·회전을 모두 데이터 폴더 DB의 쓰기 트랜잭션(BEGIN IMMEDIATE) 안에서 하므로 두 프로세스가
 * 동시에 회전해도 한쪽이 끝낸 파일을 다른 쪽이 다시 읽는다(리뷰 daemon 1라운드 권함 1). 잠금은 SQLite가 원자적으로 잡고,
 * 쥔 프로세스가 죽으면 OS가 풀어 준다(2라운드 권함: 잠금 파일의 생성·회수 사이 경합을 없앤다).
 * 데이터 폴더는 이 사용자 소유의 폴더여야 하고 그룹·다른 사용자가 쓸 수 없어야 한다(그렇지 않으면 파일을 바꿔치기할 수 있다).
 * db를 주지 않으면 <home>/evoroute.db를 열어 쓰고 닫는다(waitMs는 그 연결의 잠금 대기 시간).
 */
export function ensureToken(home: string, opts: { db?: Db; waitMs?: number } = {}): TokenInfo {
  ensurePrivateDataHome(home);
  const file = tokenPath(home);
  const own = opts.db ? null : openDb(path.join(home, DB_FILE));
  const db = opts.db ?? own!;
  try {
    if (own && opts.waitMs !== undefined) own.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(opts.waitMs))}`);
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (e) {
      if (isBusy(e)) throw new Error(`토큰 잠금(데이터 폴더 DB 쓰기 잠금)을 잡지 못했습니다: ${(e as Error).message}`);
      throw e;
    }
    try {
      return withToken(file);
    } finally {
      db.exec("COMMIT"); // DB에 쓴 것은 없다: 잠금만 푼다
    }
  } finally {
    own?.close();
  }
}

function withToken(file: string): TokenInfo {
  const existing = readExisting(file);
  if (existing.kind === "ok") return { token: existing.token, created: false, rotated: false };
  if (existing.kind === "insecure") return { token: writeNew(file, "replace"), created: false, rotated: true };
  // 잠금 밖에서 만드는 옛 버전과 겹쳐도 link()가 덮어쓰지 않는다.
  try {
    return { token: writeNew(file, "exclusive"), created: true, rotated: false };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const again = readExisting(file);
    if (again.kind === "ok") return { token: again.token, created: false, rotated: false };
    throw new Error(`토큰 파일을 만들거나 읽지 못했습니다: ${file}`);
  }
}

/** DB·실행 기록은 토큰 검사와 별개로 OS 사용자에게 비공개여야 한다. */
export function ensurePrivateDataHome(home: string): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(home, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`데이터 폴더의 소유자가 이 사용자가 아닙니다: ${home}`);
    if (st.mode & 0o022) throw new Error(`데이터 폴더를 그룹·다른 사용자가 쓸 수 있습니다(chmod go-w ${home})`);
    if ((st.mode & 0o777) !== 0o700) fs.fchmodSync(fd, 0o700); // 이전 버전이 만든 755 폴더도 닫는다
  } finally {
    fs.closeSync(fd);
  }
}

/** 클라이언트용: 데몬이 만든 토큰을 읽는다. 없거나 안전하지 않으면 null. */
export function readToken(home: string): string | null {
  const r = readExisting(tokenPath(home));
  return r.kind === "ok" ? r.token : null;
}

type Existing = { kind: "ok"; token: string } | { kind: "missing" } | { kind: "insecure" };

function readExisting(file: string): Existing {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "missing" };
    if (code === "ELOOP") throw new Error(`토큰 파일이 심볼릭 링크입니다. 지우고 다시 시작하세요: ${file}`);
    throw e;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`토큰 파일이 일반 파일이 아닙니다: ${file}`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`토큰 파일의 소유자가 이 사용자가 아닙니다: ${file}`);
    // 정확히 600이 아니면(넓거나 좁거나) 새었거나 바뀌었을 수 있으므로 회전한다.
    if ((st.mode & 0o777) !== 0o600) return { kind: "insecure" };
    const buf = Buffer.alloc(128);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const token = buf.subarray(0, n).toString("utf8").trim();
    return TOKEN_RE.test(token) ? { kind: "ok", token } : { kind: "insecure" };
  } finally {
    fs.closeSync(fd);
  }
}

function writeNew(file: string, how: "exclusive" | "replace"): string {
  const token = randomBytes(32).toString("hex");
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.fchmodSync(fd, 0o600); // umask와 상관없이 600
    fs.writeSync(fd, `${token}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    if (how === "exclusive") fs.linkSync(tmp, file);
    else fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return token;
}

/** 상수 시간 비교. 길이가 달라도 같은 시간이 걸리도록 양쪽을 sha256으로 고정 길이로 만든 뒤 비교한다. */
export function tokenMatches(expected: string, given: string | undefined | null): boolean {
  if (typeof given !== "string") return false;
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(given).digest();
  return timingSafeEqual(a, b);
}
