import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { invokeCapability } from "../src/capabilities/registry.js";
import { decideInteraction } from "../src/interactions/decide.js";
import { getInteraction } from "../src/interactions/store.js";
import { MEMORY_MAX_IO_ATTEMPTS, MEMORY_STALE_STARTED_MS, completeMemoryApply, memoryApplyOwner, memoryNotes, recoverMemoryEffects } from "../src/memory/apply.js";
import { MAX_MEMORY_FILE_BYTES, applyMemoryWrite, manageMemory, memoryContext, searchMemory } from "../src/memory/store.js";
import { tx } from "../src/db/db.js";
import { opsAddon } from "../src/ops/addon.js";
import { makeRunner, waitFor } from "./helpers.js";

/**
 * mission-12 B09 (리뷰 종합 F05·QA06): 메모리 승인은 의도(approved_effects: file·기준·결과 해시)를 먼저 커밋한 뒤 파일을 교체하고,
 * 영수증은 교체 뒤에 쓴다. 재시작 복구는 파일의 현재 해시로 판정한다(= 결과: 영수증만, = 기준: 다시 적용, 그 밖: 충돌로 보존).
 * 종료는 실제 자식 프로세스가 rename 직전·직후에 process.exit로 끝나는 것으로 재현한다.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const moduleUrl = (rel: string) => pathToFileURL(path.join(here, rel)).href;

interface Effect {
  status: string; attempt: number; owner: string | null; code: string | null; file: string;
  base_sha256: string | null; final_sha256: string; result_sha256: string | null; notified_at: number | null; started_at: number | null;
}

// 자식 프로세스: 같은 DB를 따로 열어 승인한다. phase가 before-rename·after-rename이면 메모리 파일 rename 직전·직후에 종료한다.
const CHILD = `
const [{ openDb }, { decideInteraction }, fsm] = await Promise.all([import(process.argv[1]), import(process.argv[2]), import("node:fs")]);
const fs = fsm.default;
const [dbPath, id, phase, memJson, decidedBy, action] = process.argv.slice(3);
const realRename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (phase !== "none" && String(to).endsWith(".md")) {
    if (phase === "after-rename") realRename(from, to);
    process.exit(42);
  }
  return realRename(from, to);
};
const db = openDb(dbPath);
const r = decideInteraction({ db, cfg: { memory: JSON.parse(memJson) } }, { id, action, decidedBy, source: "api" });
process.stdout.write(JSON.stringify({ ok: r.ok, code: r.code ?? null, message: r.message }));
db.close();
`;

type Env = ReturnType<typeof makeRunner>;

function child(env: Env, id: string, phase: "before-rename" | "after-rename" | "none", o: { decidedBy?: string; action?: string } = {}):
  Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", CHILD, moduleUrl("../src/db/db.js"), moduleUrl("../src/interactions/decide.js"),
      env.runner.cfg.dbPath, id, phase, JSON.stringify(env.runner.cfg.memory), o.decidedBy ?? "me", o.action ?? "approve"],
    { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (b: Buffer) => { out += b; });
    p.stderr.on("data", (b: Buffer) => { err += b; });
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, out, err }));
  });
}

function setup(t: { after(fn: () => void | Promise<void>): void }, tag: string, o: { slack?: boolean } = {}) {
  const e = makeRunner(tag); t.after(e.cleanup);
  const memory = path.join(e.home, "memory"); fs.mkdirSync(memory);
  e.runner.cfg.memory = { enabled: true, dir: memory, scopes: ["notes.md"], contextBytes: 512, localUsers: ["me"] };
  if (o.slack) e.runner.cfg.slack = { enabled: true, allowedUsers: ["U0TEST1"], allowedChannels: ["C0TEST1"] };
  const db = e.runner.db;
  const file = path.join(memory, "notes.md");
  const ctx = o.slack
    ? { runner: e.runner, user: "U0TEST1", channel: "C0TEST1", threadTs: "1700000000.000100" }
    : { runner: e.runner, user: "me", channel: "local" };
  return {
    e, db, memory, file, cfg: e.runner.cfg.memory,
    propose(text: string, file = "notes.md"): string {
      const r = invokeCapability(ctx, "memory.propose", { file, text });
      if (r.kind !== "approval_required") throw new Error("approval card missing");
      return r.interactionId;
    },
    approve: (id: string, now?: number) => decideInteraction(e.runner, { id, action: "approve", decidedBy: "me", source: "api", ...(now ? { now } : {}) }),
    effect: (id: string) => db.prepare("SELECT * FROM approved_effects WHERE interaction_id=?").get(id) as Effect | undefined,
    receipts: (id: string) => (db.prepare("SELECT sha256 FROM memory_writes WHERE interaction_id=?").all(id) as { sha256: string }[]).map((r) => r.sha256),
    failures: (id: string) => {
      const row = db.prepare("SELECT attempts,next_at FROM memory_failures WHERE interaction_id=?").get(id) as { attempts: number; next_at: number } | undefined;
      return row ? { attempts: row.attempts, next_at: row.next_at } : undefined;
    },
    fileHash: () => sha(fs.existsSync(file) ? fs.readFileSync(file) : ""),
    count: (text: string) => fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(text).length - 1 : 0,
    temps: () => fs.readdirSync(memory).filter((n) => n.endsWith(".tmp")),
    note: (id: string) => getInteraction(db, id)!.answer?.note ?? "",
    mentions: () => (db.prepare("SELECT data_json FROM events WHERE type='slack.pending' AND json_extract(data_json,'$.kind')='mention'").all() as { data_json: string }[])
      .map((r) => JSON.parse(r.data_json) as { channel: string; user: string; threadTs: string; text: string }),
  };
}

const FAIL_RECEIPT = {
  memory_writes: "CREATE TRIGGER fail_receipt BEFORE INSERT ON memory_writes BEGIN SELECT RAISE(FAIL,'receipt_failed'); END",
  commit: `CREATE TABLE refuse_receipt (id INTEGER REFERENCES events(seq) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_receipt AFTER INSERT ON memory_writes BEGIN INSERT INTO refuse_receipt VALUES(-1); END`,
  approved_effects: "CREATE TRIGGER fail_receipt BEFORE UPDATE ON approved_effects WHEN NEW.status='succeeded' BEGIN SELECT RAISE(FAIL,'receipt_failed'); END",
};

describe("메모리 승인 적용: 의도 커밋 후 교체와 재시작 복구 (B09)", () => {
  it("교체 전 종료: 의도만 커밋된 건을 복구가 기준 해시로 보고 다시 적용해 영수증을 쓴다(BOM·CRLF 유지, 남은 임시 파일 정리)", async (t) => {
    const s = setup(t, "mem-before");
    fs.writeFileSync(s.file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("첫 줄\r\n둘째 줄", "utf8")]));
    const id = s.propose("재시작 기록");
    const r = await child(s.e, id, "before-rename");
    assert.equal(r.code, 42, r.err);
    const crashed = s.effect(id)!;
    // 결정과 의도는 파일보다 먼저 커밋됐다
    assert.equal(getInteraction(s.db, id)!.status, "answered");
    assert.equal(crashed.status, "started");
    assert.equal(crashed.attempt, 1);
    assert.notEqual(crashed.owner, memoryApplyOwner());
    assert.equal(crashed.file, "notes.md");
    assert.equal(s.fileHash(), crashed.base_sha256);
    assert.deepEqual(s.receipts(id), []);
    assert.equal(s.temps().length, 1);
    // 틱 복구는 다른 실행자의 최근 started 행을 건드리지 않는다(살아 있을 수 있다)
    assert.deepEqual(recoverMemoryEffects(s.db, s.cfg, { now: crashed.started_at! + 1_000 }), []);
    assert.equal(s.effect(id)!.status, "started");
    // 오래된 행은 버려진 것으로 보고 판정한다: 파일 = 기준이므로 실행권을 다시 잡아 적용한다
    const [out] = recoverMemoryEffects(s.db, s.cfg, { now: crashed.started_at! + MEMORY_STALE_STARTED_MS });
    assert.equal(out!.status, "succeeded");
    const done = s.effect(id)!;
    assert.equal(done.attempt, 2);
    assert.equal(done.owner, memoryApplyOwner());
    assert.equal(done.result_sha256, done.final_sha256);
    assert.equal(s.fileHash(), done.final_sha256);
    assert.deepEqual(s.receipts(id), [done.final_sha256]);
    assert.equal(fs.readFileSync(s.file).toString("utf8"), "﻿첫 줄\r\n둘째 줄\n재시작 기록\n");
    assert.deepEqual(s.temps(), []);
    assert.match(s.note(id), /메모리 기록 완료/);
    assert.ok(searchMemory(s.db, "재시작", ["notes.md"]).length);
    // 다시 돌려도 아무것도 바뀌지 않는다
    assert.deepEqual(recoverMemoryEffects(s.db, s.cfg, { foreign: true }), []);
    assert.equal(s.count("재시작 기록"), 1);
  });

  it("교체 후 종료: 파일은 결과 해시인데 영수증이 없는 건을 데몬 기동이 다시 쓰지 않고 영수증만 마저 쓴다(오래된 건은 멘션 없이 카드만)", async (t) => {
    const s = setup(t, "mem-after", { slack: true });
    fs.writeFileSync(s.file, "기존\n");
    const id = s.propose("교체 뒤 종료");
    const r = await child(s.e, id, "after-rename", { decidedBy: "U0TEST1" });
    assert.equal(r.code, 42, r.err);
    const crashed = s.effect(id)!;
    assert.equal(crashed.status, "started");
    assert.equal(s.fileHash(), crashed.final_sha256);
    assert.deepEqual(s.receipts(id), []);
    const ino = fs.statSync(s.file).ino;
    s.db.prepare("UPDATE interactions SET decided_at=? WHERE id=?").run(Date.now() - 25 * 3_600_000, id);
    const logs: string[] = [];
    const addon = opsAddon(s.e.runner, (line) => logs.push(line), { tickMs: 1_000_000 });
    await addon.start({ port: 0, wake: () => {} });
    try {
      const done = s.effect(id)!;
      assert.equal(done.status, "succeeded");
      assert.equal(done.attempt, 1);
      assert.equal(done.owner, crashed.owner);
      assert.equal(done.result_sha256, crashed.final_sha256);
      assert.equal(fs.statSync(s.file).ino, ino);
      assert.equal(s.count("교체 뒤 종료"), 1);
      assert.deepEqual(s.receipts(id), [crashed.final_sha256]);
      assert.ok(done.notified_at);
      assert.ok(logs.some((line) => /메모리 적용 1건 확인/.test(line)), logs.join("\n"));
      assert.deepEqual(s.mentions(), []);
      assert.ok(s.db.prepare("SELECT 1 FROM events WHERE type='interaction.updated' AND json_extract(data_json,'$.interactionId')=?").get(id));
    } finally { await addon.stop(); }
  });

  it("교체 후 종료 뒤 사용자 편집: 기준도 결과도 아니면 덮어쓰지 않고 실패·충돌로 닫고 Slack에 한 번 안내한다", async (t) => {
    const s = setup(t, "mem-conflict", { slack: true });
    fs.writeFileSync(s.file, "기존\n");
    const id = s.propose("내 기록");
    const r = await child(s.e, id, "after-rename", { decidedBy: "U0TEST1" });
    assert.equal(r.code, 42, r.err);
    fs.appendFileSync(s.file, "직접 고친 줄\n");
    const edited = fs.readFileSync(s.file);
    const [out] = recoverMemoryEffects(s.db, s.cfg, { foreign: true });
    assert.equal(out!.status, "failed");
    assert.equal(out!.code, "conflict");
    assert.deepEqual(fs.readFileSync(s.file), edited);
    const row = s.effect(id)!;
    assert.equal(row.status, "failed");
    assert.equal(row.code, "conflict");
    assert.equal(row.result_sha256, null);
    assert.ok(row.notified_at);
    assert.deepEqual(s.receipts(id), []);
    // 교체까지 했을 수 있는 시도라 '기록하지 않음'이 아니라 '적용 여부 확인 불가'로 안내한다
    assert.match(s.note(id), /적용됐는지 확인할 수 없습니다.*다시 제안/);
    const mentions = s.mentions();
    assert.equal(mentions.length, 1);
    assert.equal(mentions[0]!.channel, "C0TEST1");
    assert.equal(mentions[0]!.threadTs, "1700000000.000100");
    assert.match(mentions[0]!.text, /<@U0TEST1> .*다시 제안/);
    assert.deepEqual(recoverMemoryEffects(s.db, s.cfg, { foreign: true }), []);
    assert.equal(s.mentions().length, 1);
    assert.deepEqual(fs.readFileSync(s.file), edited);
  });

  for (const kind of ["invalid-utf8", "oversize", "symlink", "directory"]) {
    it(`승인 뒤 읽을 수 없는 파일(${kind})은 충돌로 닫고 한 번 안내한다`, async (t) => {
      const s = setup(t, `mem-${kind}`, { slack: true });
      const id = s.propose("승인 문장");
      assert.equal((await child(s.e, id, "before-rename", { decidedBy: "U0TEST1" })).code, 42);
      const other = path.join(s.e.home, "other.md");
      fs.writeFileSync(other, "");
      if (kind === "symlink") fs.symlinkSync(other, s.file);
      else if (kind === "directory") fs.mkdirSync(s.file);
      else fs.writeFileSync(s.file, kind === "oversize" ? Buffer.alloc(MAX_MEMORY_FILE_BYTES + 1) : Buffer.from([0xff]));
      const original = fs.lstatSync(s.file);
      const [out] = recoverMemoryEffects(s.db, s.cfg, { foreign: true });
      assert.equal(out?.code, "conflict");
      assert.equal(s.effect(id)?.status, "failed");
      assert.equal(fs.lstatSync(s.file).ino, original.ino);
      assert.equal(fs.lstatSync(s.file).size, original.size);
      assert.equal(fs.readFileSync(other, "utf8"), "");
      assert.deepEqual(s.temps(), []);
      assert.deepEqual(s.receipts(id), []);
      assert.deepEqual(recoverMemoryEffects(s.db, s.cfg, { foreign: true }), []);
      assert.equal(s.mentions().length, 1);
      assert.match(s.mentions()[0]!.text, /확인할 수 없습니다.*다시 제안/);
    });
  }

  it("빈 기준에서 복구할 때 사용자가 삭제한 폴더를 되살리지 않는다", async (t) => {
    const s = setup(t, "mem-missing-dir");
    const id = s.propose("새 파일");
    const other = s.propose("다른 승인");
    assert.equal((await child(s.e, id, "after-rename")).code, 42);
    fs.rmSync(s.memory, { recursive: true });
    // 복구보다 먼저 일반 요청이나 로컬 관리가 인덱싱을 시도해도 폴더를 만들지 않는다.
    assert.throws(() => memoryContext(s.db, s.cfg, "새 파일"), /폴더 열기 실패/);
    assert.throws(() => manageMemory(s.db, s.cfg, { source: "cli", user: "me", channel: "local" }, "list"), /폴더 열기 실패/);
    assert.throws(() => s.approve(other), /끝나지 않은 메모리 기록/);
    assert.equal(fs.existsSync(s.memory), false);
    assert.equal(recoverMemoryEffects(s.db, s.cfg, { foreign: true })[0]?.code, "conflict");
    assert.equal(fs.existsSync(s.memory), false);
    assert.deepEqual(s.receipts(id), []);
  });

  it("다른 프로세스의 폴더 생성은 미커밋 승인 뒤 잠금에서 다시 확인한다", async (t) => {
    const s = setup(t, "mem-dir-lock");
    const id = s.propose("잠금 안 승인");
    s.db.exec("BEGIN IMMEDIATE");
    try {
      assert.equal(s.approve(id).ok, true);
      assert.equal(s.effect(id)?.status, "started");
      fs.rmSync(s.memory, { recursive: true });
      const script = `
        const [{openDb}, {memoryContext}] = await Promise.all([import(process.argv[1]), import(process.argv[2])]);
        const db = openDb(process.argv[3]); process.stdout.write('ready\\n');
        try { memoryContext(db, JSON.parse(process.argv[4]), '잠금'); process.stdout.write('created\\n'); }
        catch { process.stdout.write('refused\\n'); }
        db.close();
      `;
      const p = spawn(process.execPath, ["--input-type=module", "-e", script, moduleUrl("../src/db/db.js"), moduleUrl("../src/memory/store.js"),
        s.e.runner.cfg.dbPath, JSON.stringify(s.cfg)], { stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      const done = new Promise<number | null>((resolve, reject) => { p.on("error", reject); p.on("close", resolve); });
      await new Promise<void>((resolve, reject) => {
        p.stdout.on("data", (b: Buffer) => { output += b; if (output.includes("ready\n")) resolve(); });
        p.on("error", reject);
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(output, "ready\n");
      assert.equal(fs.existsSync(s.memory), false);
      s.db.exec("COMMIT");
      assert.equal(await done, 0);
      assert.equal(output, "ready\nrefused\n");
      assert.equal(fs.existsSync(s.memory), false);
      assert.equal(recoverMemoryEffects(s.db, s.cfg, { foreign: true })[0]?.code, "conflict");
    } finally { if (s.db.isTransaction) s.db.exec("ROLLBACK"); }
  });

  it("queued 복구가 교체 후 커밋 전에 종료되면 뒤이은 편집을 적용 불확실로 안내한다", async (t) => {
    const s = setup(t, "mem-queued-crash", { slack: true });
    const id = s.propose("한 번만 기록");
    const rename = t.mock.method(fs, "renameSync", () => { throw new Error("injected"); });
    const approval = decideInteraction(s.e.runner, { id, action: "approve", decidedBy: "U0TEST1", source: "api" });
    rename.mock.restore();
    assert.equal(approval.ok, true);
    assert.equal(s.effect(id)?.status, "queued");
    const script = `
      const [{ openDb }, { recoverMemoryEffects }, fsm] = await Promise.all([import(process.argv[1]), import(process.argv[2]), import('node:fs')]);
      const fs = fsm.default, original = fs.renameSync;
      fs.renameSync = (from, to) => { if (String(to).endsWith('.md')) { original(from, to); process.exit(42); } return original(from, to); };
      const db = openDb(process.argv[3]);
      recoverMemoryEffects(db, JSON.parse(process.argv[4]), { foreign: true, now: Number(process.argv[5]) });
    `;
    const code = await new Promise<number | null>((resolve, reject) => {
      const p = spawn(process.execPath, ["--input-type=module", "-e", script, moduleUrl("../src/db/db.js"), moduleUrl("../src/memory/apply.js"),
        s.e.runner.cfg.dbPath, JSON.stringify(s.cfg), String(s.failures(id)!.next_at)], { stdio: "ignore" });
      p.on("error", reject); p.on("close", resolve);
    });
    assert.equal(code, 42);
    assert.equal(s.effect(id)?.status, "queued");
    assert.equal(s.count("한 번만 기록"), 1);
    fs.appendFileSync(s.file, "사용자 편집\n");
    assert.equal(recoverMemoryEffects(s.db, s.cfg, { foreign: true, now: s.failures(id)!.next_at })[0]?.code, "conflict");
    assert.match(s.note(id), /적용됐는지 확인할 수 없습니다/);
    assert.match(s.mentions()[0]!.text, /적용됐는지 확인할 수 없습니다/);
    assert.equal(s.count("한 번만 기록"), 1);
    assert.deepEqual(s.receipts(id), []);
  });

  it("실행권의 소유자·시도 번호·상태가 모두 맞아야 파일을 바꾼다", async (t) => {
    const s = setup(t, "mem-fence");
    const id = s.propose("소유자 기록");
    assert.equal((await child(s.e, id, "before-rename")).code, 42);
    const row = s.effect(id)!;
    const ticket = { kind: "memory_apply" as const, interactionId: id, file: row.file, dir: fs.realpathSync(s.memory),
      attempt: row.attempt, owner: row.owner! };
    for (const stale of [{ ...ticket, owner: memoryApplyOwner() }, { ...ticket, attempt: row.attempt + 1 }]) {
      assert.equal(completeMemoryApply(s.db, s.cfg, stale).code, "claim_lost");
      assert.deepEqual(s.effect(id), row);
      assert.equal(fs.existsSync(s.file), false);
      assert.deepEqual(s.receipts(id), []);
    }
    s.db.prepare("UPDATE approved_effects SET status='queued' WHERE interaction_id=?").run(id);
    assert.equal(completeMemoryApply(s.db, s.cfg, ticket).code, "claim_lost");
    assert.equal(s.effect(id)?.status, "queued");
    assert.equal(fs.existsSync(s.file), false);
    // 복구가 claim한 다음 커밋 전에 종료하면 다음 attempt의 임시 파일만 남을 수 있다.
    const orphan = path.join(s.memory, `.memory-${sha(id).slice(0, 16)}-${row.attempt + 1}.tmp`);
    fs.writeFileSync(orphan, "중단된 기록");
    fs.writeFileSync(s.file, "별도 편집");
    assert.equal(recoverMemoryEffects(s.db, s.cfg)[0]?.code, "conflict");
    assert.deepEqual(s.temps(), []);
    assert.equal(fs.readFileSync(s.file, "utf8"), "별도 편집");
  });

  it("결정 전 읽기 예외는 카드를 열어 두고 백오프 뒤에만 다시 승인한다", (t) => {
    const s = setup(t, "mem-before-approval");
    const id = s.propose("다시 승인");
    const now = Date.now();
    fs.writeFileSync(s.file, Buffer.from([0xff]));
    assert.throws(() => s.approve(id, now), /읽기 실패/);
    assert.throws(() => s.approve(id, now), /읽기 실패/);
    assert.equal(getInteraction(s.db, id)?.status, "open");
    assert.equal(s.effect(id), undefined);
    assert.deepEqual(s.failures(id), { attempts: 2, next_at: now + 1000 });
    fs.unlinkSync(s.file);
    const early = s.approve(id, now + 999);
    assert.equal(early.ok, false);
    assert.match(early.message, /잠시 대기/);
    assert.equal(fs.existsSync(s.file), false);
    assert.equal(s.approve(id, now + 1000).ok, true);
    assert.deepEqual(s.receipts(id), [s.fileHash()]);
    assert.equal(s.failures(id), undefined);
  });

  it("교체 직후 사용자 편집은 승인 응답과 카드에 적용 불확실성을 알린다", (t) => {
    const s = setup(t, "mem-rename-check");
    const id = s.propose("승인 문장");
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      rename(from, to);
      fs.appendFileSync(to, "직접 편집");
    });
    const out = s.approve(id);
    assert.equal(out.ok, false);
    assert.equal(s.effect(id)?.code, "conflict");
    assert.match(out.message, /적용됐는지 확인할 수 없습니다/);
    assert.equal(s.note(id), out.message);
    assert.deepEqual(s.receipts(id), []);
    assert.equal(fs.readFileSync(s.file, "utf8"), "승인 문장\n직접 편집");
  });

  it("종결 실패 안내는 내부 코드 대신 사유와 다음 행동을 설명한다", () => {
    for (const [code, reason] of Object.entries({
      not_approved: "승인", invalid_input: "승인 카드", out_of_scope: "허용", verify_failed: "기록할 내용",
      receipt_failed: "파일을 확인", closed: "파일과 카드 상태",
    })) {
      const note = memoryNotes.failed("notes.md", code);
      assert.ok(note.includes(reason));
      assert.match(note, /다시 제안/);
      assert.ok(!note.includes(code));
    }
  });

  it("영수증 실패의 백오프가 뒤의 작업을 통과시키고 한도에서 불확실성을 한 번 안내한다", async (t) => {
    const s = setup(t, "mem-receipt-limit", { slack: true });
    s.cfg.scopes.push("later.md");
    const id = s.propose("기록");
    assert.equal((await child(s.e, id, "after-rename", { decidedBy: "U0TEST1" })).code, 42);
    const later = s.propose("뒤의 작업", "later.md");
    assert.equal((await child(s.e, later, "before-rename", { decidedBy: "U0TEST1" })).code, 42);
    s.db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON memory_writes WHEN NEW.file='notes.md' BEGIN SELECT RAISE(FAIL,'receipt_failed'); END");
    const now = Date.now();
    const poll = (at: number) => recoverMemoryEffects(s.db, s.cfg, { now: at, foreign: true, limit: 1 });
    assert.equal(poll(now)[0]?.code, "receipt_failed");
    assert.deepEqual(s.failures(id), { attempts: 1, next_at: now + 30_000 });
    assert.equal(poll(now)[0]?.interactionId, later);
    assert.equal(s.effect(later)?.status, "succeeded");
    let at = now;
    for (let n = 1; n < MEMORY_MAX_IO_ATTEMPTS; n++) {
      const due = s.failures(id)!.next_at;
      assert.equal(due - at, Math.min(300_000, 30_000 * 2 ** (n - 1)));
      assert.deepEqual(poll(due - 1), []);
      assert.equal(poll(due)[0]?.code, "receipt_failed");
      at = due;
    }
    assert.equal(s.effect(id)?.status, "failed");
    assert.deepEqual(s.receipts(id), []);
    assert.equal(s.count("기록"), 1);
    assert.equal(s.failures(id), undefined);
    assert.deepEqual(poll(at + 300_000), []);
    assert.match(s.note(id), /파일을 확인.*빠졌으면 다시 제안/);
    assert.equal(s.mentions().filter((m) => m.text.includes(id)).length, 1);
  });

  for (const [table, trigger] of Object.entries(FAIL_RECEIPT)) {
    it(`영수증 실패(${table}): 결정·파일은 그대로 두고 started로 남긴 뒤 복구가 결과 해시로 영수증을 마저 쓴다`, (t) => {
      const s = setup(t, `mem-receipt-${table}`);
      fs.writeFileSync(s.file, "기존\n");
      const id = s.propose("영수증 실패 기록");
      s.db.exec(trigger);
      const r = s.approve(id);
      assert.equal(r.ok, true);
      assert.match(r.message, /적용 확인 대기/);
      assert.equal(getInteraction(s.db, id)!.status, "answered");
      assert.match(s.note(id), /적용 확인 대기/);
      const pending = s.effect(id)!;
      assert.equal(pending.status, "started");
      assert.equal(pending.owner, memoryApplyOwner());
      assert.equal(s.fileHash(), pending.final_sha256);
      assert.equal(s.count("영수증 실패 기록"), 1);
      assert.deepEqual(s.receipts(id), []);
      // 다시 눌러도 두 번 쓰지 않는다
      const again = s.approve(id);
      assert.equal(again.ok, false);
      if (!again.ok) assert.equal(again.code, "already_closed");
      s.db.exec("DROP TRIGGER fail_receipt");
      // 메모리가 꺼져 있으면 복구는 아무것도 바꾸지 않는다
      s.cfg.enabled = false;
      assert.deepEqual(recoverMemoryEffects(s.db, s.cfg, {}), []);
      assert.equal(s.effect(id)!.status, "started");
      s.cfg.enabled = true;
      // 틱 복구는 실패한 영수증의 재시도 시각을 지킨다
      const due = s.failures(id)!.next_at;
      assert.deepEqual(recoverMemoryEffects(s.db, s.cfg, { now: due - 1, foreign: true }), []);
      const [out] = recoverMemoryEffects(s.db, s.cfg, { now: due });
      assert.equal(out!.status, "succeeded");
      const done = s.effect(id)!;
      assert.equal(done.result_sha256, pending.final_sha256);
      assert.deepEqual(s.receipts(id), [pending.final_sha256]);
      assert.equal(s.count("영수증 실패 기록"), 1);
      assert.match(s.note(id), /메모리 기록 완료/);
      assert.ok(searchMemory(s.db, "영수증", ["notes.md"]).length);
    });
  }

  it("rename 실패: 파일이 기준 그대로임을 확인한 뒤 반납하고 백오프 후 재적용하며, 끝내 실패하면 io_error로 닫는다", (t) => {
    const s = setup(t, "mem-retry");
    fs.writeFileSync(s.file, "기존\n");
    const savedRename = fs.renameSync;
    t.after(() => { fs.renameSync = savedRename; });
    const failRename = () => { fs.renameSync = () => { throw new Error("test_rename_failed"); }; };
    const id = s.propose("재시도 기록");
    const t0 = Date.now();
    failRename();
    const r = s.approve(id, t0);
    assert.equal(r.ok, true);
    assert.match(r.message, /재시도 대기/);
    assert.equal(getInteraction(s.db, id)!.status, "answered");
    assert.equal(s.effect(id)!.status, "queued");
    assert.equal(s.effect(id)!.attempt, 1);
    assert.deepEqual(s.failures(id), { attempts: 1, next_at: t0 });
    assert.equal(s.count("재시도 기록"), 0);
    assert.deepEqual(s.temps(), []);
    assert.deepEqual(s.receipts(id), []);
    const [retry] = recoverMemoryEffects(s.db, s.cfg, { now: t0 });
    assert.equal(retry!.status, "queued");
    assert.equal(s.effect(id)!.attempt, 2);
    assert.deepEqual(s.failures(id), { attempts: 2, next_at: t0 + 1_000 });
    // 카드는 닫혔다: 백오프 중에 다시 승인해도 '잠시 대기'가 아니라 이미 처리됨이다
    const again = s.approve(id, t0);
    assert.equal(again.ok, false);
    if (!again.ok) assert.equal(again.code, "already_closed");
    assert.deepEqual(recoverMemoryEffects(s.db, s.cfg, { now: t0 + 999 }), []);
    fs.renameSync = savedRename;
    const [ok] = recoverMemoryEffects(s.db, s.cfg, { now: t0 + 1_000 });
    assert.equal(ok!.status, "succeeded");
    assert.equal(s.effect(id)!.attempt, 3);
    assert.equal(s.count("재시도 기록"), 1);
    assert.deepEqual(s.receipts(id), [s.effect(id)!.final_sha256]);
    assert.equal(s.failures(id), undefined);

    // rename이 실패를 알렸지만 파일은 이미 바뀐 경우: 반납하지 않고 결과 해시로 영수증을 쓴다
    const reported = s.propose("교체 뒤 오류");
    fs.renameSync = (from: fs.PathLike, to: fs.PathLike) => { savedRename(from, to); throw new Error("test_rename_reported_failure"); };
    let rep: ReturnType<typeof decideInteraction>;
    try { rep = s.approve(reported); } finally { fs.renameSync = savedRename; }
    assert.equal(rep.ok, true);
    assert.equal(s.effect(reported)!.status, "succeeded");
    assert.equal(s.effect(reported)!.result_sha256, s.fileHash());
    assert.deepEqual(s.receipts(reported), [s.fileHash()]);
    assert.equal(s.count("교체 뒤 오류"), 1);
    assert.equal(s.failures(reported), undefined);

    const stuck = s.propose("끝내 실패");
    failRename();
    assert.equal(s.approve(stuck).ok, true);
    for (let i = 0; i < MEMORY_MAX_IO_ATTEMPTS * 2 && s.effect(stuck)!.status === "queued"; i++)
      recoverMemoryEffects(s.db, s.cfg, { now: s.failures(stuck)!.next_at });
    fs.renameSync = savedRename;
    const failed = s.effect(stuck)!;
    assert.equal(failed.status, "failed");
    assert.equal(failed.code, "io_error");
    assert.equal(failed.attempt, MEMORY_MAX_IO_ATTEMPTS);
    assert.equal(s.count("끝내 실패"), 0);
    assert.deepEqual(s.receipts(stuck), []);
    assert.equal(s.failures(stuck), undefined);
    assert.match(s.note(stuck), /계속 실패/);
    assert.deepEqual(s.temps(), []);
  });

  it("거절·만료 경쟁: 거절·만료가 이기면 의도도 파일 변경도 없고, 동시 승인·거절은 하나만 이기며 승인 아닌 건은 복구도 쓰지 않는다", async (t) => {
    const s = setup(t, "mem-race");
    fs.writeFileSync(s.file, "기존\n");
    const original = fs.readFileSync(s.file);
    const denied = s.propose("거절될 기록");
    assert.equal(decideInteraction(s.e.runner, { id: denied, action: "deny", decidedBy: "me", source: "api" }).ok, true);
    const late = s.approve(denied);
    assert.equal(late.ok, false);
    if (!late.ok) assert.equal(late.code, "already_closed");
    assert.equal(s.effect(denied), undefined);
    const expired = s.propose("만료될 기록");
    const lateApproval = s.approve(expired, getInteraction(s.db, expired)!.expires_at!);
    assert.equal(lateApproval.ok, false);
    if (!lateApproval.ok) assert.equal(lateApproval.code, "expired");
    assert.equal(s.effect(expired), undefined);
    assert.deepEqual(fs.readFileSync(s.file), original);

    for (let round = 0; round < 3; round++) {
      const id = s.propose(`경쟁 ${round}`);
      const [a, d] = await Promise.all([child(s.e, id, "none"), child(s.e, id, "none", { action: "deny" })]);
      assert.equal(a.code, 0, a.err);
      assert.equal(d.code, 0, d.err);
      const results = [JSON.parse(a.out), JSON.parse(d.out)] as { ok: boolean }[];
      assert.equal(results.filter((x) => x.ok).length, 1);
      const winner = getInteraction(s.db, id)!.answer!.action;
      const row = s.effect(id);
      if (winner === "approve") {
        assert.equal(row?.status, "succeeded");
        assert.equal(row?.result_sha256, s.fileHash());
        assert.equal(s.count(`경쟁 ${round}`), 1);
        assert.deepEqual(s.receipts(id), [row!.final_sha256]);
      } else {
        assert.equal(winner, "deny");
        assert.equal(row, undefined);
        assert.equal(s.count(`경쟁 ${round}`), 0);
      }
    }

    // 의도가 남은 뒤 카드가 승인 상태가 아니게 되면(방어) 복구는 파일을 바꾸지 않고 닫는다
    const revoked = s.propose("승인 뒤 바뀐 카드");
    assert.equal((await child(s.e, revoked, "before-rename")).code, 42);
    assert.equal(s.temps().length, 1);
    s.db.prepare("UPDATE interactions SET status='canceled' WHERE id=?").run(revoked);
    const before = s.fileHash();
    const [out] = recoverMemoryEffects(s.db, s.cfg, { foreign: true });
    assert.equal(out!.status, "failed");
    assert.equal(out!.code, "not_approved");
    assert.equal(s.fileHash(), before);
    assert.equal(s.count("승인 뒤 바뀐 카드"), 0);
    assert.deepEqual(s.receipts(revoked), []);
    assert.deepEqual(s.temps(), []);
  });

  it("로컬 삭제 경합: 중간에 지워진 파일을 다시 만들지 않고, 끝나지 않은 적용이 있는 파일은 로컬 삭제를 거절한다", async (t) => {
    const s = setup(t, "mem-delete");
    // 1) 의도 커밋 뒤 종료, 그 사이 사용자가 파일을 지웠다
    fs.writeFileSync(s.file, "기존\n");
    const a = s.propose("지워진 뒤 기록");
    assert.equal((await child(s.e, a, "before-rename")).code, 42);
    fs.rmSync(s.file);
    const [out] = recoverMemoryEffects(s.db, s.cfg, { foreign: true });
    assert.equal(out!.status, "failed");
    assert.equal(out!.code, "conflict");
    assert.equal(fs.existsSync(s.file), false);
    assert.deepEqual(s.receipts(a), []);
    assert.deepEqual(s.temps(), []);

    // 2) 임시 파일을 쓴 직후(교체 직전) 파일이 지워졌다: 잠금 안 재확인이 잡는다
    fs.writeFileSync(s.file, "다시 만든 파일\n");
    const b = s.propose("교체 직전 삭제");
    const savedFsync = fs.fsyncSync;
    let fired = false;
    fs.fsyncSync = ((fd: number) => { savedFsync(fd); if (!fired) { fired = true; fs.rmSync(s.file); } }) as typeof fs.fsyncSync;
    let r: ReturnType<typeof decideInteraction>;
    try { r = s.approve(b); } finally { fs.fsyncSync = savedFsync; }
    assert.ok(fired);
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.code, "conflict");
      assert.match(r.message, /다시 제안/);
    }
    assert.equal(fs.existsSync(s.file), false);
    assert.deepEqual(s.temps(), []);
    assert.equal(s.effect(b)!.status, "failed");
    assert.equal(s.effect(b)!.code, "conflict");
    assert.deepEqual(s.receipts(b), []);
    assert.equal(getInteraction(s.db, b)!.status, "answered");

    // 3) 끝나지 않은 적용(영수증 실패로 started)이 있는 파일은 로컬 삭제를 거절하고, 복구 뒤에는 지울 수 있다
    fs.writeFileSync(s.file, "세 번째\n");
    const c = s.propose("삭제 대기 기록");
    s.db.exec(FAIL_RECEIPT.memory_writes);
    assert.equal(s.approve(c).ok, true);
    assert.equal(s.effect(c)!.status, "started");
    const auth = { source: "cli" as const, channel: "local", user: "me" };
    const asked = manageMemory(s.db, s.cfg, auth, "delete", "notes.md") as { token: string };
    assert.throws(() => manageMemory(s.db, s.cfg, auth, "delete", "notes.md", asked.token), /끝나지 않은 메모리 기록/);
    assert.ok(fs.existsSync(s.file));
    s.db.exec("DROP TRIGGER fail_receipt");
    assert.equal(recoverMemoryEffects(s.db, s.cfg, { now: s.failures(c)!.next_at })[0]!.status, "succeeded");
    assert.deepEqual(s.receipts(c), [s.effect(c)!.final_sha256]);
    assert.deepEqual(manageMemory(s.db, s.cfg, auth, "delete", "notes.md", asked.token), { deleted: true });
    assert.equal(fs.existsSync(s.file), false);
  });

  it("협력 작성자 직렬화: 같은 파일의 두 승인이 겹쳐도 한 건만 적용되고 다른 건은 덮어쓰지 않고 충돌로 닫힌다", async (t) => {
    const s = setup(t, "mem-coop");
    fs.writeFileSync(s.file, "기존\n");
    // 1) 두 의도가 모두 커밋된 뒤 두 실행자가 모두 종료했다
    const a = s.propose("가 기록");
    const b = s.propose("나 기록");
    assert.equal((await child(s.e, a, "before-rename")).code, 42);
    assert.equal((await child(s.e, b, "before-rename")).code, 42);
    assert.equal(s.effect(a)!.status, "started");
    assert.equal(s.effect(b)!.status, "started");
    const outs = recoverMemoryEffects(s.db, s.cfg, { foreign: true });
    assert.deepEqual(outs.map((o) => o.status).sort(), ["failed", "succeeded"]);
    const [won, lost] = s.effect(a)!.status === "succeeded" ? [a, b] : [b, a];
    assert.equal(s.effect(won)!.result_sha256, s.fileHash());
    assert.equal(s.effect(lost)!.code, "conflict");
    assert.deepEqual(s.receipts(lost), []);
    assert.equal(s.count("가 기록") + s.count("나 기록"), 1);

    // 2) 두 프로세스가 같은 파일의 두 카드를 동시에 승인한다
    for (let round = 0; round < 3; round++) {
      const x = s.propose(`동시 ${round} 하나`);
      const y = s.propose(`동시 ${round} 둘`);
      const [rx, ry] = await Promise.all([child(s.e, x, "none"), child(s.e, y, "none")]);
      assert.equal(rx.code, 0, rx.err);
      assert.equal(ry.code, 0, ry.err);
      const winners = [x, y].filter((id) => s.effect(id)?.status === "succeeded");
      assert.equal(winners.length, 1);
      assert.equal(s.effect(winners[0]!)!.result_sha256, s.fileHash());
      assert.equal(s.count(`동시 ${round} 하나`) + s.count(`동시 ${round} 둘`), 1);
      const loser = winners[0] === x ? y : x;
      const lostRow = s.effect(loser);
      // 진 쪽은 결정 전 판정에서 카드가 닫혔거나(행 없음), 의도 뒤 잠금 안 판정에서 충돌로 닫혔다
      if (lostRow) assert.equal(lostRow.code, "conflict");
      else assert.equal(getInteraction(s.db, loser)!.status, "canceled");
      assert.deepEqual(s.receipts(loser), []);
    }
  });

  it("옛 이름 applyMemoryWrite도 의도를 먼저 커밋한 뒤 교체하고, 트랜잭션 안에서는 파일을 건드리지 않고 거절한다", (t) => {
    const s = setup(t, "mem-legacy-api");
    fs.writeFileSync(s.file, "기존\n");
    const id = s.propose("옛 이름 기록");
    const meta = getInteraction(s.db, id)!.payload.meta!;
    s.db.prepare("UPDATE interactions SET status='answered', answer_json=?, decided_by='me', decided_at=? WHERE id=?")
      .run(JSON.stringify({ action: "approve" }), Date.now(), id);
    const call = () => applyMemoryWrite(s.db, s.cfg, id, "notes.md", "옛 이름 기록", String(meta.memoryBaseHash), String(meta.memoryFinalHash));
    assert.throws(() => tx(s.db, call), /의도 커밋 뒤/);
    assert.equal(s.effect(id), undefined);
    assert.equal(s.count("옛 이름 기록"), 0);
    assert.deepEqual(call(), { file: "notes.md", applied: true, indexed: true });
    assert.equal(s.effect(id)!.status, "succeeded");
    assert.deepEqual(s.receipts(id), [s.fileHash()]);
    assert.equal(s.count("옛 이름 기록"), 1);
  });

  it("ops 틱: 반납된 메모리 적용을 재시도 시각에 다시 적용한다", async (t) => {
    const s = setup(t, "mem-tick");
    fs.writeFileSync(s.file, "기존\n");
    const logs: string[] = [];
    const addon = opsAddon(s.e.runner, (line) => logs.push(line), { tickMs: 20, memoryPollMs: 20 });
    await addon.start({ port: 0, wake: () => {} });
    try {
      const id = s.propose("틱 재시도");
      const savedRename = fs.renameSync;
      fs.renameSync = () => { throw new Error("test_rename_failed"); };
      try { assert.equal(s.approve(id).ok, true); } finally { fs.renameSync = savedRename; }
      assert.equal(s.effect(id)!.status, "queued");
      await waitFor(() => s.effect(id)?.status === "succeeded", 5_000);
      assert.equal(s.count("틱 재시도"), 1);
      assert.deepEqual(s.receipts(id), [s.effect(id)!.final_sha256]);
      assert.ok(logs.some((line) => /메모리 적용 1건 확인/.test(line)), logs.join("\n"));
    } finally { await addon.stop(); }
  });
});
