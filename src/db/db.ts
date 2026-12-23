import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7, SCHEMA_V8, SCHEMA_V9, SCHEMA_V10, SCHEMA_V11, SCHEMA_V12, SCHEMA_V13, SCHEMA_VERSION } from "./schema.js";

export type Db = DatabaseSync;

export function openDb(dbPath: string): Db {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  // 읽기-쓰기 연결은 닫힐 때 WAL을 본체로 체크포인트한다. 미래 버전 DB는 그 연결을 만들기 전에 거절한다.
  precheckExisting(dbPath);
  const db = new DatabaseSync(dbPath);
  let changedFrom: string | null = null;
  try {
    // busy_timeout을 가장 먼저: 동시에 여는 다른 연결이 잠금을 쥐고 있어도 journal_mode 전환이 바로 실패하지 않게 한다.
    db.exec("PRAGMA busy_timeout=5000");
    // 읽기 전용 확인을 건너뛴 경우(hot journal 복구 등)에도 WAL 전환 같은 초기화보다 먼저 거절한다.
    const before = withBusyRetry(() => ({ version: readUserVersion(db), mode: readJournalMode(db) }));
    schemaIsCurrent(before.version);
    if (before.mode !== "wal") changedFrom = before.mode;
    // 빈 DB를 여러 프로세스가 동시에 처음 열면 WAL 전환이 busy 처리기를 거치지 않고 SQLITE_BUSY를 돌려줄 수 있다
    // (잠금 승격 교착 회피). 초기화는 멱등이라 제한적으로 다시 시도한다(리뷰 3라운드 E).
    withBusyRetry(() => db.exec("PRAGMA journal_mode=WAL"));
    db.exec("PRAGMA foreign_keys=ON");
    withBusyRetry(() => migrate(db));
  } catch (e) {
    // 확인과 WAL 전환 사이에 다른 연결이 미래 버전을 커밋했다면 이번 열기에서 바꾼 저널 모드를 되돌려 본다(최선 노력).
    if (e instanceof UnsupportedSchemaVersionError && changedFrom) restoreJournalMode(db, changedFrom);
    db.close();
    throw e;
  }
  return db;
}

/**
 * 읽기-쓰기 연결을 만들기 전에 이미 있는 DB의 버전을 확인해, 미래 버전 DB의 파일을 건드리지 않고 거절한다.
 * - WAL 프레임이 없으면 본체가 커밋 상태 전부이므로 SQLite 연결 없이 파일 헤더의 user_version(오프셋 60)을 읽는다.
 * - 프레임이 남은 WAL이면 읽기 전용 연결로 읽는다. 읽기 전용 연결은 닫힐 때 체크포인트하지 않아 본체와 WAL이 그대로다.
 * - 내용이 있는 -journal이 있으면 hot journal일 수 있어 커밋 상태는 SQLite 복구 뒤에만 알 수 있다.
 *   이 경우와 읽기 전용 연결이 실패한 경우는 읽기-쓰기 연결의 WAL 전 확인에 맡긴다.
 */
function precheckExisting(dbPath: string): void {
  const header = readHeader(dbPath);
  if (!header) return; // 새 파일이거나 SQLite 파일이 아니다.
  if (fileSize(`${dbPath}-wal`) <= 0) {
    if (fileSize(`${dbPath}-journal`) > 0) return;
    schemaIsCurrent(header.readInt32BE(60));
    return;
  }
  let version: number;
  try {
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try {
      ro.exec("PRAGMA busy_timeout=5000");
      version = readUserVersion(ro);
    } finally {
      ro.close();
    }
  } catch {
    return;
  }
  schemaIsCurrent(version);
}

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "latin1");

function readHeader(file: string): Buffer | null {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(100);
    if (fs.readSync(fd, buf, 0, 100, 0) < 100 || !buf.subarray(0, 16).equals(SQLITE_MAGIC)) return null;
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

/**
 * 최선 노력. 버전 확인과 WAL 전환은 한 잠금 안에 묶을 수 없다(journal_mode는 트랜잭션 안에서 바꿀 수 없다).
 * 그래서 그사이 다른 연결이 미래 버전을 커밋했다면, 거절할 때 지금 모드가 WAL인 경우에만 원래 모드로 돌린다.
 * 알려진 한계: 다른 연결이 열려 있으면 WAL을 벗어날 수 없어 WAL로 남는다. 그사이 다른 연결이 직접 WAL로 바꿨다면
 * 우리 전환과 구별할 수 없다. 어느 경우든 스키마·행·user_version은 그대로다.
 */
function restoreJournalMode(db: Db, mode: string): void {
  if (!/^[a-z]+$/.test(mode)) return;
  try {
    db.exec("PRAGMA busy_timeout=0");
    if (readJournalMode(db) !== "wal") return;
    db.exec(`PRAGMA journal_mode=${mode}`);
  } catch {
    // 되돌리지 못해도 스키마·행·버전은 그대로다.
  }
}

const BUSY_RETRY_MS = 50;
const BUSY_RETRY_TOTAL_MS = 5_000;

export function isBusy(e: unknown): boolean {
  const err = e as { errcode?: number; message?: string };
  // SQLITE_BUSY(5)와 확장 코드(5 | n<<8), 메시지 둘 다 본다
  return (typeof err?.errcode === "number" && (err.errcode & 0xff) === 5) || /database is locked|SQLITE_BUSY/.test(String(err?.message));
}

/** SQLITE_BUSY면 BUSY_RETRY_MS 간격으로 총 BUSY_RETRY_TOTAL_MS까지 다시 한다. 그 밖의 오류는 바로 던진다. */
export function withBusyRetry<T>(fn: () => T, totalMs = BUSY_RETRY_TOTAL_MS): T {
  const until = Date.now() + totalMs;
  for (;;) {
    try {
      return fn();
    } catch (e) {
      if (!isBusy(e) || Date.now() >= until) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, BUSY_RETRY_MS);
    }
  }
}

/**
 * 이 바이너리가 아는 최신 스키마보다 높은 버전의 DB를 열려 한 경우. openDb는 연결을 닫고 스키마·행·user_version을 바꾸지 않는다.
 * 이미 미래 버전인 DB는 파일도 건드리지 않는다. 확인과 WAL 전환 사이의 드문 경합에서는 저널 모드가 바뀔 수 있다(restoreJournalMode).
 */
export class UnsupportedSchemaVersionError extends Error {
  constructor(
    readonly version: number,
    readonly supported: number,
  ) {
    super(`DB 스키마 버전 ${version}은 이 evoroute가 지원하는 최신 버전 ${supported}보다 높습니다. 더 새 evoroute로 여세요.`);
    this.name = "UnsupportedSchemaVersionError";
  }
}

/**
 * 스키마 버전 판정. 지원 범위를 넘으면 UnsupportedSchemaVersionError를 던지고,
 * 최신이면 true(이행 불필요), 과거면 false(이행 필요)를 돌려준다.
 */
export function schemaIsCurrent(version: number): boolean {
  if (version > SCHEMA_VERSION) throw new UnsupportedSchemaVersionError(version, SCHEMA_VERSION);
  return version === SCHEMA_VERSION;
}

function readUserVersion(db: Db): number {
  return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
}

function readJournalMode(db: Db): string {
  return (db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
}

function migrate(db: Db): void {
  if (schemaIsCurrent(readUserVersion(db))) return;
  // 이전 단계에서 외래 키가 가리키는 표를 다시 만든다. foreign_keys는 트랜잭션 안에서 바꿀 수 없어 밖에서 끈다.
  db.exec("PRAGMA foreign_keys=OFF");
  try {
    tx(db, () => {
      // 다른 연결이 그사이 이전을 끝냈을 수 있으니 쓰기 잠금을 잡은 뒤 버전을 다시 읽는다.
      // 그사이 더 새 바이너리가 미래 버전으로 올렸다면 여기서도 거절한다(트랜잭션은 롤백된다).
      const cur = readUserVersion(db);
      if (schemaIsCurrent(cur)) return;
      if (cur < 1) db.exec(SCHEMA_V1);
      if (cur < 2) db.exec(SCHEMA_V2);
      if (cur < 3) db.exec(SCHEMA_V3);
      if (cur < 4) db.exec(SCHEMA_V4);
      if (cur < 5) db.exec(SCHEMA_V5);
      if (cur < 6) db.exec(SCHEMA_V6);
      if (cur < 7) db.exec(SCHEMA_V7);
      if (cur < 8) db.exec(SCHEMA_V8);
      if (cur < 9) db.exec(SCHEMA_V9);
      if (cur < 10) db.exec(SCHEMA_V10);
      if (cur < 11) db.exec(SCHEMA_V11);
      if (cur < 12) db.exec(SCHEMA_V12);
      if (cur < 13) db.exec(SCHEMA_V13);
      const broken = db.prepare("PRAGMA foreign_key_check").all();
      if (broken.length > 0) throw new Error(`스키마 이전 후 외래 키 위반 ${broken.length}건`);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  } finally {
    db.exec("PRAGMA foreign_keys=ON");
  }
}

/**
 * 쓰기 트랜잭션. BEGIN IMMEDIATE로 쓰기 잠금을 먼저 잡아,
 * "조건 확인 → 기록" 사이에 다른 프로세스가 끼어들지 못하게 한다.
 */
export function tx<T>(db: Db, fn: () => T): T {
  // Capability approval runs existing write helpers inside the decision transaction.
  // SAVEPOINT preserves one atomic commit while retaining BEGIN IMMEDIATE for outer callers.
  const nested = db.isTransaction;
  const savepoint = nested ? `evoroute_nested_${++savepointSeq}` : "";
  db.exec(nested ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
    return out;
  } catch (err) {
    db.exec(nested ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}` : "ROLLBACK");
    throw err;
  }
}

let savepointSeq = 0;

export interface EventInput {
  missionId?: string | null;
  stepId?: string | null;
  attemptId?: string | null;
  type: string;
  source: "engine" | "hook" | "screen" | "stream" | "process" | "slack" | "router" | "cli" | "web" | "daemon" | "ops";
  data?: unknown;
  at?: number;
}

/** events는 append-only. 상태 변경은 이벤트를 먼저 쓰고 투영 테이블을 같은 트랜잭션에서 갱신한다(설계 5.3). */
export function appendEvent(db: Db, e: EventInput): number {
  const r = db
    .prepare(
      "INSERT INTO events (at, mission_id, step_id, attempt_id, type, source, data_json) VALUES (?,?,?,?,?,?,?)",
    )
    .run(
      e.at ?? Date.now(),
      e.missionId ?? null,
      e.stepId ?? null,
      e.attemptId ?? null,
      e.type,
      e.source,
      e.data === undefined ? null : JSON.stringify(e.data),
    );
  return Number(r.lastInsertRowid);
}
