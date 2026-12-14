import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { appendEvent, openDb, schemaIsCurrent, UnsupportedSchemaVersionError } from "../src/db/db.js";
import { SCHEMA_VERSION } from "../src/db/schema.js";

const FUTURE = SCHEMA_VERSION + 1;
const DB_JS = pathToFileURL(path.resolve(import.meta.dirname, "..", "src", "db", "db.js")).href;

function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-futurever-"));
}

function sha(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** 현재 스키마로 만든 DB에 대표 행(이벤트) 하나를 남기고 닫는다. */
function seedCurrentDb(file: string): void {
  const db = openDb(file);
  appendEvent(db, { type: "seed", source: "cli", data: { keep: true } });
  db.close();
}

function inspect(file: string): { version: number; journal: string; seeds: number } {
  const raw = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      version: (raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      journal: (raw.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode,
      seeds: (raw.prepare("SELECT count(*) AS n FROM events WHERE type = 'seed'").get() as { n: number }).n,
    };
  } finally {
    raw.close();
  }
}

describe("schemaIsCurrent: 스키마 버전 판정", () => {
  it("과거 버전은 이행이 필요하다(false)", () => {
    assert.equal(schemaIsCurrent(0), false);
    assert.equal(schemaIsCurrent(SCHEMA_VERSION - 1), false);
  });

  it("현재 버전은 그대로 쓴다(true)", () => {
    assert.equal(schemaIsCurrent(SCHEMA_VERSION), true);
  });

  it("지원 범위를 넘는 미래 버전은 거절한다", () => {
    assert.throws(
      () => schemaIsCurrent(FUTURE),
      (e: unknown) =>
        e instanceof UnsupportedSchemaVersionError && e.version === FUTURE && e.supported === SCHEMA_VERSION && e.message.includes(String(FUTURE)),
    );
  });
});

describe("openDb: 과거·현재·미래 DB", () => {
  it("과거(빈) DB는 최신 버전으로 이행되고 WAL로 열린다", () => {
    const home = tempHome();
    try {
      const file = path.join(home, "past.db");
      const db = openDb(file);
      assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION);
      assert.equal((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode, "wal");
      db.close();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("현재 버전 DB는 다시 열어도 행과 버전이 그대로다", () => {
    const home = tempHome();
    try {
      const file = path.join(home, "current.db");
      seedCurrentDb(file);
      const db = openDb(file);
      appendEvent(db, { type: "seed", source: "cli" });
      db.close();
      assert.deepEqual(inspect(file), { version: SCHEMA_VERSION, journal: "wal", seeds: 2 });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("미래 버전 DB는 WAL 전환 전에 거절되어 파일·대표 행·버전이 바뀌지 않는다", () => {
    const home = tempHome();
    try {
      const file = path.join(home, "future-rollback.db");
      seedCurrentDb(file);
      // 더 새 바이너리가 롤백 저널 모드로 남긴 미래 버전 DB를 흉내 낸다.
      const raw = new DatabaseSync(file);
      raw.exec("PRAGMA journal_mode=DELETE");
      raw.exec(`PRAGMA user_version = ${FUTURE}`);
      raw.close();
      const before = sha(file);

      assert.throws(() => openDb(file), UnsupportedSchemaVersionError);

      assert.equal(sha(file), before, "DB 파일 바이트가 그대로다");
      for (const side of ["-wal", "-shm", "-journal"]) assert.equal(fs.existsSync(file + side), false, `${side} 파일을 만들지 않는다`);
      assert.deepEqual(inspect(file), { version: FUTURE, journal: "delete", seeds: 1 });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("보조 파일 없는 WAL 미래 버전 DB는 SQLite 연결 없이 거절되어 -wal·-shm을 만들지 않는다", () => {
    const home = tempHome();
    try {
      const file = path.join(home, "future-wal.db");
      seedCurrentDb(file);
      const raw = new DatabaseSync(file);
      raw.exec(`PRAGMA user_version = ${FUTURE}`);
      raw.close();
      for (const side of ["-wal", "-shm"]) assert.equal(fs.existsSync(file + side), false, `전제: ${side} 파일이 없다`);
      const before = sha(file);

      assert.throws(() => openDb(file), UnsupportedSchemaVersionError);

      assert.equal(sha(file), before, "DB 본체 바이트가 그대로다");
      for (const side of ["-wal", "-shm", "-journal"]) assert.equal(fs.existsSync(file + side), false, `${side} 파일을 만들지 않는다`);
      assert.deepEqual(inspect(file), { version: FUTURE, journal: "wal", seeds: 1 });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("체크포인트되지 않은 WAL이 남은 미래 버전 DB를 거절해도 본체와 WAL이 그대로다", () => {
    const home = tempHome();
    try {
      const file = path.join(home, "future-crashed.db");
      seedCurrentDb(file);
      // 더 새 바이너리가 미래 버전을 커밋한 직후 연결을 닫지 못하고 끝난 상태: 커밋이 -wal에만 있다.
      const crash = spawnSync(
        process.execPath,
        ["-e", `const { DatabaseSync } = require("node:sqlite"); const d = new DatabaseSync(process.argv[1]); d.exec("PRAGMA wal_autocheckpoint=0; PRAGMA user_version = ${FUTURE}"); process.exit(0);`, file],
        { stdio: "ignore" },
      );
      assert.equal(crash.status, 0);
      assert.ok(fs.statSync(`${file}-wal`).size > 0, "전제: 미래 버전 커밋이 -wal에만 있다");
      const before = { db: sha(file), wal: sha(`${file}-wal`) };

      assert.throws(() => openDb(file), UnsupportedSchemaVersionError);

      assert.deepEqual({ db: sha(file), wal: sha(`${file}-wal`) }, before, "본체와 -wal 바이트가 그대로다(체크포인트 없음)");
      assert.ok(fs.existsSync(`${file}-shm`), "-shm이 지워지지 않는다");
      assert.deepEqual(inspect(file), { version: FUTURE, journal: "wal", seeds: 1 });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  /** 롤백 저널 모드 DB를 version으로 두고, 쓰던 중 끝난 프로세스를 흉내 내 본체 일부가 덮인 hot journal을 남긴다. */
  function withHotJournal(file: string, version: number): void {
    seedCurrentDb(file);
    const raw = new DatabaseSync(file);
    raw.exec("PRAGMA journal_mode=DELETE");
    raw.exec(`PRAGMA user_version = ${version}`);
    raw.close();
    const crash = spawnSync(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite"); const d = new DatabaseSync(process.argv[1]); d.exec("PRAGMA cache_size=1; BEGIN; CREATE TABLE junk(x); INSERT INTO junk SELECT randomblob(4000) FROM (WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<50) SELECT i FROM c); PRAGMA user_version = 3"); process.exit(0);`,
        file,
      ],
      { stdio: "ignore" },
    );
    assert.equal(crash.status, 0);
    assert.ok(fs.statSync(`${file}-journal`).size > 0, "전제: hot journal이 남아 있다");
    const ro = new DatabaseSync(file, { readOnly: true });
    try {
      assert.throws(() => ro.prepare("PRAGMA user_version").get(), "전제: 읽기 전용 연결은 hot journal을 복구하지 못한다");
    } finally {
      ro.close();
    }
  }

  it("hot journal이 남은 미래 버전 DB는 복구 뒤 WAL 전환 전에 거절한다", () => {
    const home = tempHome();
    try {
      const file = path.join(home, "future-hot.db");
      withHotJournal(file, FUTURE);

      const executed: string[] = [];
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
        executed.push(sql);
        return exec.call(this, sql);
      };
      try {
        assert.throws(() => openDb(file), UnsupportedSchemaVersionError);
      } finally {
        DatabaseSync.prototype.exec = exec;
      }

      assert.ok(!executed.includes("PRAGMA journal_mode=WAL"), "WAL 전환을 실행하지 않는다");
      // hot journal 복구(끝나지 않은 트랜잭션 되돌리기)는 SQLite가 커밋 상태를 읽기 위한 필수 단계다.
      for (const side of ["-wal", "-shm", "-journal"]) assert.equal(fs.existsSync(file + side), false, `${side} 파일이 남지 않는다`);
      assert.deepEqual(inspect(file), { version: FUTURE, journal: "delete", seeds: 1 });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("hot journal이 남은 현재 버전 DB는 복구 뒤 정상으로 열린다(회귀)", () => {
    const home = tempHome();
    try {
      const file = path.join(home, "current-hot.db");
      withHotJournal(file, SCHEMA_VERSION);

      const db = openDb(file);
      const junk = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'junk'").get() as { n: number };
      db.close();

      assert.equal(junk.n, 0, "끝나지 않은 트랜잭션은 되돌려졌다");
      assert.deepEqual(inspect(file), { version: SCHEMA_VERSION, journal: "wal", seeds: 1 });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("openDb: 확인 뒤 다른 opener가 버전을 올리는 경합", () => {
  /**
   * 자식 프로세스가 openDb를 시작하고, argv[3]의 SQL을 실행하기 직전에 "paused"를 알린 뒤
   * 부모가 stdin으로 go를 보낼 때까지 동기적으로 멈춘다. 부모는 그사이 버전을 커밋하므로 잠금 대기 시간에 기대지 않는다.
   * BEGIN IMMEDIATE를 실제로 실행하면 "begin"을 남겨, 어느 확인이 거절했는지 가른다.
   */
  const CHILD = `
    const fs = require("node:fs");
    const { DatabaseSync } = require("node:sqlite");
    const pauseAt = process.argv[3];
    const exec = DatabaseSync.prototype.exec;
    let paused = false;
    DatabaseSync.prototype.exec = function (sql) {
      if (!paused && sql === pauseAt) {
        paused = true;
        fs.writeSync(1, "paused\\n");
        const buf = Buffer.alloc(16);
        let got = "";
        while (!got.includes("\\n")) {
          let n;
          try {
            n = fs.readSync(0, buf, 0, buf.length, null);
          } catch (e) {
            if (e.code === "EAGAIN") continue;
            throw e;
          }
          if (n === 0) break;
          got += buf.toString("utf8", 0, n);
        }
      }
      if (sql === "BEGIN IMMEDIATE") fs.writeSync(1, "begin\\n");
      return exec.call(this, sql);
    };
    import(process.argv[1]).then((m) => {
      try {
        const d = m.openDb(process.argv[2]);
        fs.writeSync(1, "opened " + d.prepare("PRAGMA user_version").get().user_version + "\\n");
        d.close();
      } catch (e) {
        fs.writeSync(1, "error " + e.name + "\\n");
        process.exitCode = 3;
      }
    });
  `;

  /** 과거 버전(SCHEMA_VERSION-1) DB를 만든다. journal이 "delete"면 롤백 저널 모드로 둔다. */
  function pastDb(home: string, journal: "wal" | "delete"): string {
    const file = path.join(home, "race.db");
    seedCurrentDb(file);
    const raw = new DatabaseSync(file);
    if (journal === "delete") raw.exec("PRAGMA journal_mode=DELETE");
    raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION - 1}`);
    raw.close();
    return file;
  }

  /** 자식이 pauseAt 직전에 멈춘 동안 다른 연결이 버전을 nextVersion으로 커밋하고, 자식을 이어서 실행한다. */
  function openWhileBumped(file: string, pauseAt: string, nextVersion: number): Promise<{ code: number | null; out: string }> {
    return new Promise((resolve, reject) => {
      const ch = spawn(process.execPath, ["-e", CHILD, DB_JS, file, pauseAt], { stdio: ["pipe", "pipe", "pipe"] });
      const timer = setTimeout(() => ch.kill(), 30_000);
      let out = "";
      let bumped = false;
      ch.stdout.on("data", (d: Buffer) => {
        out += d.toString();
        if (!bumped && out.includes("paused\n")) {
          bumped = true;
          try {
            const other = new DatabaseSync(file);
            other.exec(`PRAGMA user_version = ${nextVersion}`);
            other.close();
          } finally {
            ch.stdin.end("go\n");
          }
        }
      });
      ch.stderr.resume();
      ch.on("error", reject);
      ch.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, out });
      });
    });
  }

  it("쓰기 잠금 직전에 다른 opener가 미래 버전으로 올리면 잠금 후 재확인에서 거절한다", async () => {
    const home = tempHome();
    try {
      const file = pastDb(home, "wal");
      const r = await openWhileBumped(file, "BEGIN IMMEDIATE", FUTURE);
      assert.equal(r.out, "paused\nbegin\nerror UnsupportedSchemaVersionError\n");
      assert.equal(r.code, 3);
      assert.deepEqual(inspect(file), { version: FUTURE, journal: "wal", seeds: 1 });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("쓰기 잠금 직전에 다른 opener가 현재 버전으로 올리면 이행 없이 정상 반환한다", async () => {
    const home = tempHome();
    try {
      const file = pastDb(home, "wal");
      const r = await openWhileBumped(file, "BEGIN IMMEDIATE", SCHEMA_VERSION);
      assert.equal(r.out, `paused\nbegin\nopened ${SCHEMA_VERSION}\n`);
      assert.equal(r.code, 0);
      assert.deepEqual(inspect(file), { version: SCHEMA_VERSION, journal: "wal", seeds: 1 });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("WAL 전환 직전에 다른 opener가 미래 버전으로 올리면 잠금 전 확인에서 거절하고 저널 모드를 되돌린다", async () => {
    const home = tempHome();
    try {
      const file = pastDb(home, "delete");
      const r = await openWhileBumped(file, "PRAGMA journal_mode=WAL", FUTURE);
      assert.equal(r.out, "paused\nerror UnsupportedSchemaVersionError\n", "쓰기 잠금을 잡기 전에 거절한다");
      assert.equal(r.code, 3);
      for (const side of ["-wal", "-shm"]) assert.equal(fs.existsSync(file + side), false, `${side} 파일이 남지 않는다`);
      assert.deepEqual(inspect(file), { version: FUTURE, journal: "delete", seeds: 1 });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
