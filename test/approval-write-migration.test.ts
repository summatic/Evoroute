import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { openDb, tx, type Db } from "../src/db/db.js";
import {
  APPROVED_EFFECTS_RECONCILE_V11, SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7, SCHEMA_V8, SCHEMA_V9, SCHEMA_V10,
  SCHEMA_VERSION,
} from "../src/db/schema.js";
import { stripNodeWarnings } from "./helpers.js";

/**
 * v11 승인 외부 효과 저장 계약(approved_effects)과 v10 → v11 이행.
 * v10 fixture는 v10까지의 이행 SQL로 만들고, 옛 코드(src/google/write.ts·src/capabilities/registry.ts·src/memory/store.ts)가
 * 남기던 모양 그대로 events·memory_writes·memory_failures 행을 넣는다.
 */

const DB_JS = pathToFileURL(path.resolve(import.meta.dirname, "..", "src", "db", "db.js")).href;
const BASE = "a".repeat(64);
const FINAL = "b".repeat(64);
const COLS = "interaction_id,name,status,attempt,owner,code,receipt_id,file,base_sha256,final_sha256,result_sha256,created_at,started_at,finished_at,notified_at,updated_at";

function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-approved-effects-"));
}

interface FixtureOptions {
  wal?: boolean;
  /** v11이 표·트리거·정산 뒤 마지막에 만드는 인덱스와 같은 이름을 미리 둬, 이행이 표·행을 만든 뒤에 실패하게 한다. */
  plantIndexClash?: boolean;
  /** interactions에 없는 메모리 영수증(외래 키 위반)을 넣는다. */
  orphanReceipt?: boolean;
}

/** v10 DB를 만들고 옛 코드가 남기던 승인 기록을 넣는다. */
function createV10Fixture(file: string, opts: FixtureOptions = {}): void {
  const raw = new DatabaseSync(file);
  try {
    if (opts.wal) raw.exec("PRAGMA journal_mode=WAL");
    raw.exec("PRAGMA foreign_keys=OFF");
    for (const sql of [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7, SCHEMA_V8, SCHEMA_V9, SCHEMA_V10]) raw.exec(sql);
    raw.exec("PRAGMA user_version = 10");
    const interaction = (id: string, name: string, o: { status?: string; action?: string | null; meta?: Record<string, unknown> } = {}) => {
      const status = o.status ?? "answered";
      const action = o.action === undefined ? "approve" : o.action;
      raw.prepare(`INSERT INTO interactions (id,kind,status,target_kind,target_id,payload_json,answer_json,generation,decided_by,decided_at,created_at,updated_at)
        VALUES (?,'approve',?,'capability',?,?,?,1,?,?,?,?)`).run(
        id, status, id,
        JSON.stringify({ text: "{}", options: [{ id: "approve", label: "승인" }, { id: "deny", label: "거절" }], meta: { name, input: {}, inputHash: "h", ...o.meta } }),
        action === null ? null : JSON.stringify({ action }),
        action === null ? null : "U1", action === null ? null : 900, 800, 900,
      );
    };
    const event = (at: number, type: string, data: unknown) =>
      raw.prepare("INSERT INTO events (at,type,source,data_json) VALUES (?,?,'daemon',?)").run(at, type, typeof data === "string" ? data : JSON.stringify(data));
    const queued = (at: number, id: string, name: string) => event(at, "capability.executed", { interactionId: id, name, result: { queued: true } });
    const started = (at: number, id: string, name: string) => event(at, "google.write.started", { interactionId: id, name });
    const finished = (at: number, id: string, status: string, code?: string) =>
      event(at, "google.write.finished", { interactionId: id, status, ...(code ? { code } : {}) });

    // 결과가 확정된 건
    interaction("g_sent", "gmail.send");
    queued(1000, "g_sent", "gmail.send");
    queued(1050, "g_sent", "gmail.send"); // 같은 승인의 중복 기록도 한 행이 된다
    started(1100, "g_sent", "gmail.send");
    finished(1200, "g_sent", "sent");
    interaction("g_fail", "calendar.create");
    queued(2000, "g_fail", "calendar.create");
    started(2100, "g_fail", "calendar.create");
    finished(2200, "g_fail", "failed", "http_error");
    interaction("g_unavail", "gmail.send");
    queued(2500, "g_unavail", "gmail.send");
    started(2600, "g_unavail", "gmail.send");
    finished(2700, "g_unavail", "failed", "unavailable");
    interaction("g_invalid", "gmail.send");
    queued(3000, "g_invalid", "gmail.send");
    finished(3050, "g_invalid", "failed", "invalid_approved_input"); // 시작 없이 입력 검증에서 실패
    // 시작만 남은 건과 결과 없는 시작이 남은 건
    interaction("g_started", "calendar.create");
    queued(4000, "g_started", "calendar.create");
    started(4100, "g_started", "calendar.create");
    interaction("g_restart_twice", "gmail.send");
    queued(5000, "g_restart_twice", "gmail.send");
    started(5100, "g_restart_twice", "gmail.send");
    finished(5200, "g_restart_twice", "failed", "unavailable");
    started(5300, "g_restart_twice", "gmail.send");
    // 두 실행자가 같은 건을 보낸 기록: 보낸 기록이 하나라도 있으면 완료
    interaction("g_dup_sent", "gmail.send");
    queued(6000, "g_dup_sent", "gmail.send");
    started(6100, "g_dup_sent", "gmail.send");
    started(6110, "g_dup_sent", "gmail.send");
    finished(6200, "g_dup_sent", "sent");
    finished(6210, "g_dup_sent", "failed", "http_error");
    interaction("g_queued", "calendar.create");
    queued(7000, "g_queued", "calendar.create");
    interaction("g_weird", "gmail.send");
    queued(8000, "g_weird", "gmail.send");
    started(8100, "g_weird", "gmail.send");
    finished(8200, "g_weird", "maybe");
    // 승인된 외부 효과가 아닌 기록: 행을 만들지 않는다
    queued(8500, "ix_missing", "gmail.send");
    started(8510, "ix_missing", "gmail.send");
    interaction("g_denied", "gmail.send", { action: "deny" });
    queued(8600, "g_denied", "gmail.send");
    interaction("g_open", "gmail.send", { status: "open", action: null });
    queued(8700, "g_open", "gmail.send");
    interaction("g_mismatch", "calendar.create");
    queued(8800, "g_mismatch", "gmail.send");
    interaction("r_add", "reminders.add");
    event(8850, "capability.executed", { interactionId: "r_add", name: "reminders.add", result: { id: "r1" } });
    event(8900, "capability.executed", "{not json");
    event(8901, "google.write.started", "{not json");
    // 메모리: 영수증은 완료로, 열린 카드의 재시도 대기는 그대로
    interaction("m_done", "memory.propose", { meta: { memoryBaseHash: BASE, memoryFinalHash: FINAL } });
    event(9000, "capability.executed", { interactionId: "m_done", name: "memory.propose", result: { file: "notes.md", applied: true, indexed: true } });
    raw.prepare("INSERT INTO memory_writes (interaction_id,file,sha256,created_at) VALUES ('m_done','notes.md',?,9000)").run(FINAL);
    interaction("m_nobase", "memory.propose");
    raw.prepare("INSERT INTO memory_writes (interaction_id,file,sha256,created_at) VALUES ('m_nobase','places.md',?,9100)").run(FINAL);
    interaction("m_open", "memory.propose", { status: "open", action: null, meta: { memoryBaseHash: BASE, memoryFinalHash: FINAL } });
    raw.prepare("INSERT INTO memory_failures (interaction_id,attempts,next_at) VALUES ('m_open',2,9999)").run();
    if (opts.orphanReceipt) raw.prepare("INSERT INTO memory_writes (interaction_id,file,sha256,created_at) VALUES ('ix_gone','x.md',?,9200)").run(FINAL);
    if (opts.plantIndexClash) raw.exec("CREATE INDEX approved_effects_by_status ON reminders(fire_at)");
  } finally {
    raw.close();
  }
}

type Row = Record<string, unknown>;
const plain = (rows: unknown[]): Row[] => rows.map((r) => ({ ...(r as Row) }));

/** 이행이 지우거나 바꾸면 안 되는 옛 기록. */
function legacySnapshot(db: DatabaseSync): { events: Row[]; writes: Row[]; failures: Row[]; interactions: Row[] } {
  return {
    events: plain(db.prepare("SELECT * FROM events ORDER BY seq").all()),
    writes: plain(db.prepare("SELECT * FROM memory_writes ORDER BY interaction_id").all()),
    failures: plain(db.prepare("SELECT * FROM memory_failures ORDER BY interaction_id").all()),
    interactions: plain(db.prepare("SELECT * FROM interactions ORDER BY id").all()),
  };
}

function inspectRaw<T>(file: string, fn: (db: DatabaseSync) => T): T {
  const raw = new DatabaseSync(file, { readOnly: true });
  try {
    return fn(raw);
  } finally {
    raw.close();
  }
}

const userVersion = (db: DatabaseSync) => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
const tableExists = (db: DatabaseSync, name: string) =>
  (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name=?").get(name) as { n: number }).n === 1;
const effects = (db: DatabaseSync): Row[] => plain(db.prepare(`SELECT ${COLS} FROM approved_effects ORDER BY interaction_id`).all());

const row = (interaction_id: string, name: string, status: string, o: Partial<Row> = {}): Row => ({
  interaction_id, name, status, attempt: 0, owner: null, code: null, receipt_id: null, file: null, base_sha256: null, final_sha256: null,
  result_sha256: null, created_at: 0, started_at: null, finished_at: null, notified_at: null, updated_at: 0, ...o,
});
const UNKNOWN_AT = -1; // 이행 시각으로 채워지는 칸(따로 범위를 확인한다)

/** v10 fixture를 v11로 옮겼을 때 기대하는 행. */
const EXPECTED: Row[] = [
  row("g_dup_sent", "gmail.send", "succeeded", { attempt: 2, created_at: 6000, started_at: 6100, finished_at: 6210, notified_at: 6210, updated_at: 6210 }),
  row("g_fail", "calendar.create", "failed", { attempt: 1, code: "http_error", created_at: 2000, started_at: 2100, finished_at: 2200, notified_at: 2200, updated_at: 2200 }),
  row("g_invalid", "gmail.send", "failed", { code: "invalid_approved_input", created_at: 3000, finished_at: 3050, notified_at: 3050, updated_at: 3050 }),
  row("g_queued", "calendar.create", "queued", { created_at: 7000, updated_at: 7000 }),
  row("g_restart_twice", "gmail.send", "unknown", { attempt: 2, code: "started_without_result", created_at: 5000, started_at: 5100, finished_at: UNKNOWN_AT, updated_at: UNKNOWN_AT }),
  row("g_sent", "gmail.send", "succeeded", { attempt: 1, created_at: 1000, started_at: 1100, finished_at: 1200, notified_at: 1200, updated_at: 1200 }),
  row("g_started", "calendar.create", "unknown", { attempt: 1, code: "started_without_result", created_at: 4000, started_at: 4100, finished_at: UNKNOWN_AT, updated_at: UNKNOWN_AT }),
  row("g_unavail", "gmail.send", "failed", { attempt: 1, code: "unavailable", created_at: 2500, started_at: 2600, finished_at: 2700, notified_at: 2700, updated_at: 2700 }),
  row("g_weird", "gmail.send", "unknown", { attempt: 1, code: "unrecognized_result", created_at: 8000, started_at: 8100, finished_at: UNKNOWN_AT, updated_at: UNKNOWN_AT }),
  row("m_done", "memory.propose", "succeeded", { attempt: 1, file: "notes.md", base_sha256: BASE, final_sha256: FINAL, result_sha256: FINAL,
    created_at: 9000, started_at: 9000, finished_at: 9000, notified_at: 9000, updated_at: 9000 }),
  row("m_nobase", "memory.propose", "succeeded", { attempt: 1, file: "places.md", final_sha256: FINAL, result_sha256: FINAL,
    created_at: 9100, started_at: 9100, finished_at: 9100, notified_at: 9100, updated_at: 9100 }),
];

/** 칸이 정산 시각 [from, to] 안인지 확인하고 UNKNOWN_AT 표식으로 바꿔 기대 행과 비교할 수 있게 한다. */
function maskTime(r: Row, from: number, to: number, keys: string[]): Row {
  const out = { ...r };
  for (const key of keys) {
    const at = Number(r[key]);
    assert.ok(at >= from - 5 && at <= to + 5, `${String(r.interaction_id)}.${key}=${at}는 정산 시각 [${from}, ${to}] 안이어야 한다`);
    out[key] = UNKNOWN_AT;
  }
  return out;
}

/** 이행이 결과 불명으로 옮긴 행의 시각 칸(finished_at·updated_at = 이행 시각)을 표식으로 바꾼다. */
function maskMigrationTime(rows: Row[], from: number, to: number): Row[] {
  return rows.map((r) => (r.status === "unknown" ? maskTime(r, from, to, ["finished_at", "updated_at"]) : r));
}

/**
 * 자식 프로세스에서 openDb를 연다. 이행 트랜잭션의 BEGIN IMMEDIATE 직전(잠금 밖에서 v10을 읽은 뒤)에 at-lock을 출력한다.
 * argv: [db.js URL, DB 경로]
 */
const OPEN_CHILD = `
  const fs = require("node:fs");
  const { DatabaseSync } = require("node:sqlite");
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "BEGIN IMMEDIATE") fs.writeSync(1, "at-lock\\n");
    return exec.call(this, sql);
  };
  import(process.argv[1]).then((m) => {
    const d = m.openDb(process.argv[2]);
    fs.writeSync(1, "opened " + d.prepare("PRAGMA user_version").get().user_version + " " + d.prepare("SELECT count(*) AS n FROM approved_effects").get().n + "\\n");
    d.close();
  });
`;

interface Child { out: string; err: string; code: number | null; atLock: Promise<void>; done: Promise<void> }

function openInChild(file: string): Child {
  const ch = spawn(process.execPath, ["-e", OPEN_CHILD, DB_JS, file], { stdio: ["ignore", "pipe", "pipe"] });
  const state = { out: "", err: "", code: null as number | null };
  let reached!: () => void;
  const atLock = new Promise<void>((resolve) => (reached = resolve));
  ch.stdout.on("data", (d: Buffer) => {
    state.out += d.toString();
    if (state.out.includes("at-lock\n")) reached();
  });
  ch.stderr.on("data", (d: Buffer) => (state.err += d.toString()));
  const done = new Promise<void>((resolve) => ch.on("close", (code) => {
    state.code = code;
    reached(); // 잠금 전에 끝났어도 기다림이 걸리지 않게 한다(결과는 아래 단언이 본다)
    resolve();
  }));
  return Object.assign(state, { atLock, done });
}

/** 승인된 interaction 하나를 만든다(approved_effects 외래 키 대상). */
function approvedInteraction(db: Db, id: string, name: string): void {
  db.prepare(`INSERT INTO interactions (id,kind,status,target_kind,target_id,payload_json,answer_json,created_at,updated_at)
    VALUES (?,'approve','answered','capability',?,?,'{"action":"approve"}',1,1)`).run(id, id, JSON.stringify({ text: "{}", options: [], meta: { name } }));
}

function queuedEffect(db: Db, id: string, name = "gmail.send"): void {
  approvedInteraction(db, id, name);
  db.prepare("INSERT INTO approved_effects (interaction_id,name,status,created_at,updated_at) VALUES (?,?,'queued',10,10)").run(id, name);
}

const CLAIM = "UPDATE approved_effects SET status='started', attempt=attempt+1, owner=?, started_at=?, updated_at=? WHERE interaction_id=? AND status='queued'";
const FINISH = "UPDATE approved_effects SET status=?, code=?, receipt_id=?, finished_at=?, updated_at=? WHERE interaction_id=? AND status='started' AND attempt=? AND owner=?";
const changes = (r: { changes: number | bigint }) => Number(r.changes);
const REFUSED = /approved_effects: 허용되지 않은 변경입니다/;

describe("v11 승인 외부 효과 이행 (v10 fixture)", () => {
  it("v10 DB를 열면 v11로 올라가며 확정 결과·메모리 영수증은 그대로, 시작만 남은 Google 건은 결과 불명, 큐 대기는 대기로 옮기고 옛 기록은 지우지 않는다", () => {
    const home = tempHome();
    try {
      const file = path.join(home, "v10.db");
      createV10Fixture(file);
      const before = inspectRaw(file, legacySnapshot);
      const t0 = Date.now();
      const db = openDb(file);
      const t1 = Date.now();
      try {
        assert.equal(SCHEMA_VERSION, 12);
        assert.equal(userVersion(db), SCHEMA_VERSION);
        assert.deepEqual(maskMigrationTime(effects(db), t0, t1), EXPECTED);
        assert.deepEqual(legacySnapshot(db), before, "events·memory_writes·memory_failures·interactions는 그대로 남는다");
        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
        const objects = plain(db.prepare("SELECT type, name FROM sqlite_master WHERE tbl_name='approved_effects' AND type IN ('index','trigger') AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name").all());
        assert.deepEqual(objects, [
          { type: "index", name: "approved_effects_by_status" },
          { type: "trigger", name: "approved_effects_guard" },
          { type: "trigger", name: "approved_effects_insert_guard" },
          { type: "trigger", name: "approved_effects_no_delete" },
        ]);
        // 같은 정산을 다시 돌려도 새 행이 생기거나 기존 행이 바뀌지 않는다(멱등)
        const migrated = effects(db);
        tx(db, () => db.exec(APPROVED_EFFECTS_RECONCILE_V11));
        assert.deepEqual(effects(db), migrated);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("두 프로세스가 같은 v10 DB를 동시에 열어도 이행은 한 번만 되고 둘 다 v11로 성공한다", async () => {
    const home = tempHome();
    try {
      const file = path.join(home, "v10.db");
      createV10Fixture(file, { wal: true });
      const before = inspectRaw(file, legacySnapshot);
      // 쓰기 잠금을 쥔 동안 두 프로세스가 openDb를 시작한다. 둘 다 잠금 밖에서 v10을 읽고 이행 트랜잭션의 잠금 앞에
      // 이르렀다는 신호(at-lock)를 받은 뒤에야 잠금을 놓는다. 그래서 나중에 잠금을 얻는 쪽은 반드시 잠금 후 재확인으로 이행을 건너뛴다.
      const raw = new DatabaseSync(file);
      raw.exec("BEGIN IMMEDIATE");
      const t0 = Date.now();
      const children = [openInChild(file), openInChild(file)];
      await Promise.all(children.map((c) => c.atLock));
      raw.exec("COMMIT");
      await Promise.all(children.map((c) => c.done));
      const t1 = Date.now();
      raw.close();
      for (const c of children) {
        assert.deepEqual([c.code, stripNodeWarnings(c.err).trim()], [0, ""]);
        assert.match(c.out, new RegExp(`^(at-lock\\n)+opened ${SCHEMA_VERSION} ${EXPECTED.length}\\n$`), "잠금 앞에서 기다린 뒤 최신 버전으로 열린다");
      }
      inspectRaw(file, (db) => {
        assert.equal(userVersion(db), SCHEMA_VERSION);
        assert.deepEqual(maskMigrationTime(effects(db), t0, t1), EXPECTED);
        assert.deepEqual(legacySnapshot(db), before);
        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("v11 이행이 표와 행을 만든 뒤 실패하면 전부 롤백되어 v10과 옛 행이 그대로고, 원인을 치우면 다시 열어 이행된다", () => {
    const home = tempHome();
    try {
      const file = path.join(home, "v10.db");
      createV10Fixture(file, { plantIndexClash: true });
      const before = inspectRaw(file, legacySnapshot);
      assert.throws(() => openDb(file), /index approved_effects_by_status already exists/);
      inspectRaw(file, (db) => {
        assert.equal(userVersion(db), 10);
        assert.equal(tableExists(db, "approved_effects"), false, "이행 중 만든 표와 행도 롤백된다");
        assert.deepEqual(legacySnapshot(db), before);
      });
      const raw = new DatabaseSync(file);
      raw.exec("DROP INDEX approved_effects_by_status");
      raw.close();
      const db = openDb(file);
      try {
        assert.equal(userVersion(db), SCHEMA_VERSION);
        assert.equal(effects(db).length, EXPECTED.length);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("v10 DB에 외래 키가 깨진 영수증이 있으면 이행 뒤 검사에서 롤백되어 버전과 행이 보존된다", () => {
    const home = tempHome();
    try {
      const file = path.join(home, "v10.db");
      createV10Fixture(file, { orphanReceipt: true });
      const before = inspectRaw(file, legacySnapshot);
      assert.throws(() => openDb(file), /스키마 이전 후 외래 키 위반 1건/);
      inspectRaw(file, (db) => {
        assert.equal(userVersion(db), 10);
        assert.equal(tableExists(db, "approved_effects"), false);
        assert.deepEqual(legacySnapshot(db), before);
      });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("v11로 옮긴 뒤에도 옛 코드가 events·memory_writes에만 남긴 기록은 정산 SQL로 따라잡는다: 새 계약이 잡지 않은 queued·unknown 행은 옛 결과로 옮겨 다시 보내지 않고, 잡은 행·확정 행은 건드리지 않는다", () => {
    const home = tempHome();
    try {
      const file = path.join(home, "v10.db");
      createV10Fixture(file);
      const db = openDb(file);
      try {
        const t0 = Date.now();
        const event = (at: number, type: string, data: unknown) =>
          db.prepare("INSERT INTO events (at,type,source,data_json) VALUES (?,?,'daemon',?)").run(at, type, JSON.stringify(data));
        // 새 계약으로 잡은 행: 같은 건의 옛 모양 이벤트가 있어도 정산은 건드리지 않는다
        queuedEffect(db, "n_claimed");
        assert.equal(changes(db.prepare(CLAIM).run("daemon-1", 20_000, 20_000, "n_claimed")), 1);
        event(20_500, "capability.executed", { interactionId: "n_claimed", name: "gmail.send", result: { queued: true } });
        event(20_600, "google.write.started", { interactionId: "n_claimed", name: "gmail.send" });
        event(20_700, "google.write.finished", { interactionId: "n_claimed", status: "sent" });
        // 이행 뒤에도 돌던 옛 데몬(또는 b07만 배포된 기간의 데몬)이 events에만 남긴 진행
        event(21_000, "google.write.started", { interactionId: "g_queued", name: "calendar.create" });
        event(21_100, "google.write.finished", { interactionId: "g_queued", status: "sent" });
        event(21_200, "google.write.finished", { interactionId: "g_started", status: "sent" });
        event(21_300, "google.write.finished", { interactionId: "g_restart_twice", status: "failed", code: "http_error" });
        // 사람이 확인해 확정한 결과는 옛 이벤트가 더 와도 그대로
        assert.equal(changes(db.prepare("UPDATE approved_effects SET status='succeeded', code='confirmed_by_operator' WHERE interaction_id='g_weird'").run()), 1);
        event(21_400, "google.write.finished", { interactionId: "g_weird", status: "failed", code: "http_error" });
        // 이행 뒤 옛 코드가 새로 남긴 승인
        approvedInteraction(db, "g_late", "gmail.send");
        event(21_500, "capability.executed", { interactionId: "g_late", name: "gmail.send", result: { queued: true } });
        event(21_600, "google.write.started", { interactionId: "g_late", name: "gmail.send" });
        approvedInteraction(db, "g_late_queued", "calendar.create");
        event(21_700, "capability.executed", { interactionId: "g_late_queued", name: "calendar.create", result: { queued: true } });
        approvedInteraction(db, "m_late", "memory.propose");
        db.prepare("INSERT INTO memory_writes (interaction_id,file,sha256,created_at) VALUES ('m_late','late.md',?,22000)").run(FINAL);
        const untouched = effects(db).filter((r) => !["g_queued", "g_started", "g_restart_twice"].includes(String(r.interaction_id)));

        tx(db, () => db.exec(APPROVED_EFFECTS_RECONCILE_V11));
        const t1 = Date.now();
        const rows = effects(db);
        const pick = (id: string) => rows.find((r) => r.interaction_id === id)!;
        assert.deepEqual(maskTime(pick("g_queued"), t0, t1, ["updated_at"]),
          row("g_queued", "calendar.create", "succeeded", { attempt: 1, created_at: 7000, started_at: 21_000, finished_at: 21_100, notified_at: 21_100, updated_at: UNKNOWN_AT }));
        assert.deepEqual(maskTime(pick("g_started"), t0, t1, ["updated_at"]),
          row("g_started", "calendar.create", "succeeded", { attempt: 1, created_at: 4000, started_at: 4100, finished_at: 21_200, notified_at: 21_200, updated_at: UNKNOWN_AT }));
        assert.deepEqual(maskTime(pick("g_restart_twice"), t0, t1, ["updated_at"]),
          row("g_restart_twice", "gmail.send", "failed", { attempt: 2, code: "http_error", created_at: 5000, started_at: 5100, finished_at: 21_300, notified_at: 21_300, updated_at: UNKNOWN_AT }));
        assert.deepEqual(maskTime(pick("g_late"), t0, t1, ["finished_at", "updated_at"]),
          row("g_late", "gmail.send", "unknown", { attempt: 1, code: "started_without_result", created_at: 21_500, started_at: 21_600, finished_at: UNKNOWN_AT, updated_at: UNKNOWN_AT }));
        assert.deepEqual(pick("g_late_queued"), row("g_late_queued", "calendar.create", "queued", { created_at: 21_700, updated_at: 21_700 }));
        assert.deepEqual(pick("m_late"), row("m_late", "memory.propose", "succeeded", { attempt: 1, file: "late.md", final_sha256: FINAL, result_sha256: FINAL,
          created_at: 22_000, started_at: 22_000, finished_at: 22_000, notified_at: 22_000, updated_at: 22_000 }));
        const later = new Set(["g_queued", "g_started", "g_restart_twice", "g_late", "g_late_queued", "m_late"]);
        assert.deepEqual(rows.filter((r) => !later.has(String(r.interaction_id))), untouched, "새 계약이 잡은 행·확정 행·나머지 행은 그대로");
        // 옛 데몬이 이미 보낸 건을 새 실행자가 다시 잡지 못한다(재발송 없음)
        for (const id of ["g_queued", "g_started"]) assert.equal(changes(db.prepare(CLAIM).run("daemon-2", 30_000, 30_000, id)), 0, id);
        // 다시 돌려도 같다
        const settled = effects(db);
        tx(db, () => db.exec(APPROVED_EFFECTS_RECONCILE_V11));
        assert.deepEqual(effects(db), settled);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("v11 approved_effects 계약", () => {
  function withDb(fn: (db: Db) => void): void {
    const home = tempHome();
    const db = openDb(path.join(home, "e.db"));
    try {
      fn(db);
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  it("건마다 한 행: 이미 행이 있는 건에 대한 INSERT는 REPLACE·upsert를 포함해 어떤 형태든 아무것도 바꾸지 않는다(recursive_triggers와 무관)", () => withDb((db) => {
    queuedEffect(db, "ix1");
    queuedEffect(db, "done");
    queuedEffect(db, "lost");
    assert.equal(changes(db.prepare(CLAIM).run("o", 1, 1, "done")), 1);
    assert.equal(changes(db.prepare(FINISH).run("succeeded", null, "msg-1", 2, 2, "done", 1, "o")), 1);
    assert.equal(changes(db.prepare(CLAIM).run("o", 1, 1, "lost")), 1);
    assert.equal(changes(db.prepare(FINISH).run("unknown", "response_lost", null, 2, 2, "lost", 1, "o")), 1);
    const before = effects(db);
    const reinsert = [
      "INSERT INTO approved_effects (interaction_id,name,status,created_at,updated_at) VALUES (?,'gmail.send','queued',11,11)",
      "INSERT OR REPLACE INTO approved_effects (interaction_id,name,status,created_at,updated_at) VALUES (?,'gmail.send','queued',11,11)",
      "REPLACE INTO approved_effects (interaction_id,name,status,created_at,updated_at) VALUES (?,'gmail.send','queued',11,11)",
      "INSERT OR IGNORE INTO approved_effects (interaction_id,name,status,created_at,updated_at) VALUES (?,'gmail.send','queued',11,11)",
      "INSERT INTO approved_effects (interaction_id,name,status,created_at,updated_at) VALUES (?,'gmail.send','queued',11,11) ON CONFLICT(interaction_id) DO NOTHING",
      "INSERT INTO approved_effects (interaction_id,name,status,created_at,updated_at) VALUES (?,'gmail.send','queued',11,11) ON CONFLICT(interaction_id) DO UPDATE SET status='queued', finished_at=NULL",
    ];
    for (const recursive of [0, 1]) {
      db.exec(`PRAGMA recursive_triggers=${recursive}`);
      for (const sql of reinsert) {
        for (const id of ["ix1", "done", "lost"]) assert.equal(changes(db.prepare(sql).run(id)), 0, `recursive_triggers=${recursive} ${id}: ${sql}`);
      }
      assert.deepEqual(effects(db), before, `recursive_triggers=${recursive}: 끝난 건·결과 불명 건이 대기로 덮이지 않는다`);
    }
    // 다른 행을 지우는 UPDATE OR REPLACE 경로도 없다: 키는 바꿀 수 없고 rowid는 없다
    assert.throws(() => db.prepare("UPDATE OR REPLACE approved_effects SET interaction_id='lost' WHERE interaction_id='ix1'").run(), REFUSED);
    assert.throws(() => db.prepare("UPDATE OR REPLACE approved_effects SET rowid=1 WHERE interaction_id='ix1'").run(), /no such column: rowid/);
    assert.deepEqual(effects(db), before);
  }));

  it("승인된 interaction에만 행을 만든다: 열린·거절된·만료된 카드, 다른 이름, 다른 대상, 없는 interaction은 거부한다", () => withDb((db) => {
    const ix = (id: string, status: string, answer: string | null, name: string, target = "capability") =>
      db.prepare(`INSERT INTO interactions (id,kind,status,target_kind,target_id,payload_json,answer_json,created_at,updated_at) VALUES (?,'approve',?,?,?,?,?,1,1)`)
        .run(id, status, target, id, JSON.stringify({ text: "{}", options: [], meta: { name } }), answer);
    ix("open", "open", null, "gmail.send");
    ix("denied", "answered", '{"action":"deny"}', "gmail.send");
    ix("expired", "expired", null, "gmail.send");
    ix("other_name", "answered", '{"action":"approve"}', "calendar.create");
    ix("other_target", "answered", '{"action":"approve"}', "gmail.send", "reminder");
    for (const id of ["open", "denied", "expired", "other_name", "other_target", "missing"]) {
      assert.throws(() => db.prepare("INSERT INTO approved_effects (interaction_id,name,status,created_at,updated_at) VALUES (?,'gmail.send','queued',1,1)").run(id),
        /approved_effects: 승인된 interaction에만 행을 만듭니다/, id);
    }
    assert.throws(() => db.prepare("INSERT INTO approved_effects (interaction_id,name,status,created_at,updated_at) VALUES (NULL,'gmail.send','queued',1,1)").run(),
      /승인된 interaction에만 행을 만듭니다|NOT NULL/);
    assert.equal((db.prepare("SELECT count(*) AS n FROM approved_effects").get() as { n: number }).n, 0);
  }));

  it("실행권: 대기 건을 조건부로 잡은 한 실행자만 이기고, 실행권을 잃은 실행자의 종결은 아무것도 바꾸지 않는다", () => withDb((db) => {
    queuedEffect(db, "ix1");
    assert.equal(changes(db.prepare(CLAIM).run("poller-a", 100, 100, "ix1")), 1);
    assert.equal(changes(db.prepare(CLAIM).run("poller-b", 101, 101, "ix1")), 0, "두 번째 실행자는 잡지 못한다");
    assert.equal(changes(db.prepare(FINISH).run("succeeded", null, "msg-1", 200, 200, "ix1", 1, "poller-b")), 0, "소유자가 다르면 종결하지 못한다");
    assert.equal(changes(db.prepare(FINISH).run("succeeded", null, "msg-1", 200, 200, "ix1", 2, "poller-a")), 0, "시도 번호가 다르면 종결하지 못한다");
    assert.equal(changes(db.prepare(FINISH).run("succeeded", null, "msg-1", 200, 200, "ix1", 1, "poller-a")), 1);
    assert.deepEqual({ ...(db.prepare("SELECT status,attempt,owner,receipt_id,started_at,finished_at FROM approved_effects WHERE interaction_id='ix1'").get() as Row) },
      { status: "succeeded", attempt: 1, owner: "poller-a", receipt_id: "msg-1", started_at: 100, finished_at: 200 });
    assert.equal(changes(db.prepare("UPDATE approved_effects SET notified_at=300 WHERE interaction_id='ix1' AND notified_at IS NULL").run()), 1);
    assert.equal(changes(db.prepare("UPDATE approved_effects SET notified_at=301 WHERE interaction_id='ix1' AND notified_at IS NULL").run()), 0, "안내는 한 번만");
  }));

  it("전이 규칙: 허용된 전이만 되고 결과 불명·실패·완료는 대기·시작으로 돌아가지 않으며(자동 재전송 없음) 행은 지울 수 없다", () => withDb((db) => {
    const set = (id: string, assignments: string) => db.prepare(`UPDATE approved_effects SET ${assignments} WHERE interaction_id=?`).run(id);
    const attemptOf = (id: string) => (db.prepare("SELECT attempt, owner FROM approved_effects WHERE interaction_id=?").get(id) as { attempt: number; owner: string | null });
    for (const id of ["legacy", "r", "s", "u", "f", "ok"]) queuedEffect(db, id);
    // claim: 시도 번호는 1씩, 소유자 지정
    assert.throws(() => set("r", "status='started', attempt=attempt+2, owner='o'"), REFUSED, "시도 번호는 1씩만 오른다");
    assert.throws(() => set("r", "status='started', owner='o'"), REFUSED, "시도 번호 없이 잡을 수 없다");
    assert.throws(() => set("r", "attempt=5"), REFUSED);
    for (const id of ["r", "s", "u", "ok"]) assert.equal(changes(db.prepare(CLAIM).run("o1", 1, 1, id)), 1);
    // started에서: 실행권은 가로챌 수 없고, 반납해도 소유자는 남는다
    assert.throws(() => set("s", "owner='o2'"), REFUSED, "시작된 건의 실행권은 가로챌 수 없다");
    assert.throws(() => set("s", "status='started', attempt=attempt+1"), REFUSED);
    assert.equal(changes(set("s", "updated_at=2")), 1, "같은 상태 안 갱신은 된다");
    assert.throws(() => set("r", "status='queued', owner=NULL"), REFUSED, "반납할 때 소유자를 지울 수 없다");
    assert.equal(changes(set("r", "status='queued'")), 1, "외부 호출 전이면 반납할 수 있다");
    assert.deepEqual({ ...attemptOf("r") }, { attempt: 1, owner: "o1" });
    // 한 번 잡혔던 queued는 옛 기록 정산 대상이 아니다: 종결하려면 다시 잡아야 한다
    assert.throws(() => set("r", "status='succeeded', finished_at=3"), REFUSED);
    assert.throws(() => set("r", "status='unknown', finished_at=3"), REFUSED);
    assert.equal(changes(db.prepare(CLAIM).run("o3", 3, 3, "r")), 1);
    assert.deepEqual({ ...attemptOf("r") }, { attempt: 2, owner: "o3" });
    // 옛 기록 정산: 한 번도 잡히지 않은 행(owner NULL)만 queued에서 바로 종결로 갈 수 있고 시도 번호는 줄지 않는다
    assert.throws(() => set("legacy", "status='unknown', owner='x', attempt=1, finished_at=4"), REFUSED, "정산은 소유자를 정하지 않는다");
    assert.equal(changes(set("legacy", "status='unknown', code='started_without_result', attempt=2, finished_at=4")), 1);
    assert.throws(() => set("legacy", "status='succeeded', attempt=1"), REFUSED, "시도 번호는 줄지 않는다");
    assert.throws(() => set("legacy", "status='queued', finished_at=NULL"), REFUSED);
    assert.throws(() => set("legacy", "status='started', attempt=attempt+1, owner='o', finished_at=NULL"), REFUSED);
    assert.equal(changes(set("legacy", "status='succeeded', code=NULL, attempt=3, finished_at=5")), 1, "옛 데몬이 남긴 결과로 정산");
    // unknown에서
    assert.equal(changes(set("u", "status='unknown', code='response_lost', finished_at=4")), 1);
    assert.throws(() => set("u", "status='queued', finished_at=NULL"), REFUSED);
    assert.throws(() => set("u", "status='started', attempt=attempt+1, owner='o4', finished_at=NULL"), REFUSED);
    assert.throws(() => set("u", "status='succeeded', attempt=attempt+1"), REFUSED, "잡힌 행의 시도 번호는 claim에서만 오른다");
    assert.equal(changes(set("u", "notified_at=5")), 1);
    assert.equal(changes(set("u", "status='succeeded', code='confirmed_by_operator'")), 1, "사람이 확인한 결과는 적을 수 있다");
    // failed에서: 사람이 고칠 수는 있어도 대기·시작으로는 못 간다
    assert.equal(changes(set("f", "status='failed', code='invalid_approved_input', finished_at=1")), 1);
    assert.throws(() => set("f", "status='queued', finished_at=NULL"), REFUSED);
    assert.throws(() => set("f", "status='started', attempt=attempt+1, owner='o', finished_at=NULL"), REFUSED);
    assert.equal(changes(set("f", "status='unknown', code='operator_unsure'")), 1, "애매한 옛 실패는 결과 불명으로 고칠 수 있다");
    assert.equal(changes(set("f", "status='failed', code='confirmed_not_sent'")), 1);
    assert.equal(changes(set("f", "status='succeeded', code='confirmed_sent'")), 1);
    // succeeded는 바뀌지 않는다
    assert.equal(changes(set("ok", "status='succeeded', receipt_id='evt-1', finished_at=4")), 1);
    for (const to of ["status='failed'", "status='unknown'", "status='queued', finished_at=NULL"]) assert.throws(() => set("ok", to), REFUSED, to);
    // 불변 칸과 삭제
    assert.throws(() => set("ok", "name='calendar.create'"), REFUSED);
    assert.throws(() => set("ok", "created_at=999"), REFUSED);
    approvedInteraction(db, "other", "gmail.send");
    assert.throws(() => set("ok", "interaction_id='other'"), REFUSED);
    assert.throws(() => db.prepare("DELETE FROM approved_effects WHERE interaction_id='ok'").run(), /승인 외부 효과 기록은 지우지 않습니다/);
    assert.throws(() => db.prepare("DELETE FROM approved_effects").run(), /승인 외부 효과 기록은 지우지 않습니다/);
    assert.equal((db.prepare("SELECT count(*) AS n FROM approved_effects").get() as { n: number }).n, 6);
  }));

  it("정산 SQL은 승인 건수에 비례한다: 집계를 바깥에 두고 interactions는 PK로 찾으며 자동 인덱스로 집계를 훑지 않는다", () => withDb((db) => {
    const statements = APPROVED_EFFECTS_RECONCILE_V11.split(/;\s*\n/).map((x) => x.trim()).filter(Boolean);
    assert.equal(statements.length, 3);
    for (const [n, sql] of statements.entries()) {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail);
      assert.ok(!plan.some((d) => /AUTOMATIC/.test(d)), `문장 ${n}: 자동 인덱스 없이 ${plan.join(" | ")}`);
      assert.ok(plan.some((d) => /^SEARCH i USING .*\(id=\?\)/.test(d)), `문장 ${n}: interactions를 PK로 찾는다 ${plan.join(" | ")}`);
      assert.ok(!plan.some((d) => /^SCAN i\b/.test(d)), `문장 ${n}: interactions 전체를 바깥 루프로 돌지 않는다 ${plan.join(" | ")}`);
    }
  }));

  it("행 제약: 상태 이름·효과 이름·실행권 소유·종결 시각·메모리 의도와 영수증을 검사한다", () => withDb((db) => {
    approvedInteraction(db, "g", "gmail.send");
    approvedInteraction(db, "m", "memory.propose");
    approvedInteraction(db, "sms", "sms.reply");
    const insert = (values: string) => () => db.prepare(`INSERT INTO approved_effects (interaction_id,name,status,attempt,owner,file,base_sha256,final_sha256,result_sha256,finished_at,created_at,updated_at) VALUES ${values}`).run();
    assert.throws(insert("('g','gmail.send','sent',0,NULL,NULL,NULL,NULL,NULL,1,1,1)"), /CHECK/, "옛 이벤트 상태 이름 sent는 쓰지 않는다");
    assert.throws(insert("('sms','sms.reply','queued',0,NULL,NULL,NULL,NULL,NULL,NULL,1,1)"), /CHECK/, "계약 밖 효과 이름");
    assert.throws(insert("('g','gmail.send','started',1,NULL,NULL,NULL,NULL,NULL,NULL,1,1)"), /CHECK/, "시작된 건은 소유자가 있다");
    assert.throws(insert("('g','gmail.send','started',0,'o',NULL,NULL,NULL,NULL,NULL,1,1)"), /CHECK/, "시작된 건은 시도 번호가 1 이상이다");
    assert.throws(insert("('g','gmail.send','succeeded',1,'o',NULL,NULL,NULL,NULL,NULL,1,1)"), /CHECK/, "종결 상태는 종결 시각이 있다");
    assert.throws(insert("('g','gmail.send','queued',0,NULL,NULL,NULL,NULL,NULL,5,1,1)"), /CHECK/, "대기 건은 종결 시각이 없다");
    assert.throws(insert(`('m','memory.propose','queued',0,NULL,NULL,'${BASE}',NULL,NULL,NULL,1,1)`), /CHECK/, "메모리 건은 대상 파일과 기대 해시를 먼저 남긴다");
    assert.throws(insert(`('m','memory.propose','started',1,'o','notes.md',NULL,'${FINAL}',NULL,NULL,1,1)`), /CHECK/, "적용 전 메모리 건은 기준 해시가 있다(재시작 판정)");
    assert.throws(insert(`('m','memory.propose','succeeded',1,'o','notes.md','${BASE}','${FINAL}',NULL,2,1,1)`), /CHECK/, "적용된 메모리 건은 결과 해시가 있다");
    insert(`('m','memory.propose','started',1,'o','notes.md','${BASE}','${FINAL}',NULL,NULL,1,1)`)();
    assert.equal(changes(db.prepare("UPDATE approved_effects SET status='succeeded', result_sha256=?, finished_at=2 WHERE interaction_id='m' AND status='started' AND attempt=1 AND owner='o'").run(FINAL)), 1);
  }));
});
