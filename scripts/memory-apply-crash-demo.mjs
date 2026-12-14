#!/usr/bin/env node
// 메모리 승인 적용 중 종료 재현(mission-12 B09 확인용).
//
// 실행: npm run build && node scripts/memory-apply-crash-demo.mjs
//
// 임시 폴더에 evoroute DB와 메모리 파일만 만들어 쓰고, 끝나면 지웁니다. 운영자의 EVOROUTE_HOME·Slack·Gmail·캘린더는 건드리지 않습니다.
// 각 경우마다 메모를 제안하고, 별도 프로세스가 승인하다가 파일 교체 직전·직후에 강제로 종료합니다. 그 뒤 데몬이 기동할 때
// 부르는 것과 같은 복구 함수를 실행하고 '종료 전 / 종료 직후 / 복구 후'의 파일과 영수증(approved_effects·memory_writes) 상태를 찍습니다.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = (rel) => pathToFileURL(path.join(root, "dist", "src", rel)).href;
const sha = (b) => createHash("sha256").update(b).digest("hex");

if (!fs.existsSync(path.join(root, "dist", "src", "memory", "apply.js"))) {
  console.error("먼저 빌드하세요: npm run build");
  process.exit(2);
}

const { openDb } = await import(dist("db/db.js"));

// 자식 모드: 같은 DB를 열어 승인하다가 메모리 파일 rename 직전(before)·직후(after)에 강제 종료한다.
if (process.argv[2] === "--child") {
  const [, , , dbPath, id, phase, memJson] = process.argv;
  const { decideInteraction } = await import(dist("interactions/decide.js"));
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to).endsWith(".md")) {
      if (phase === "after") realRename(from, to);
      process.exit(42);
    }
    return realRename(from, to);
  };
  const db = openDb(dbPath);
  decideInteraction({ db, cfg: { memory: JSON.parse(memJson) } }, { id, action: "approve", decidedBy: "demo", source: "api" });
  process.exit(3); // 종료 주입이 일어나지 않았다
}

const { invokeCapability } = await import(dist("capabilities/registry.js"));
const { getInteraction } = await import(dist("interactions/store.js"));
const { recoverMemoryEffects } = await import(dist("memory/apply.js"));

const home = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-b09-demo-"));
const short = (h) => (h ? `${h.slice(0, 8)}…` : "-");
let allConsistent = true;

function scenario(index, title, phase, afterCrash) {
  const dir = path.join(home, `case-${index}`);
  const memoryDir = path.join(dir, "memory");
  fs.mkdirSync(memoryDir, { recursive: true });
  const dbPath = path.join(dir, "evoroute.db");
  const file = path.join(memoryDir, "notes.md");
  const memory = { enabled: true, dir: memoryDir, scopes: ["notes.md"], contextBytes: 512, localUsers: [] };
  const db = openDb(dbPath);
  const runner = { db, cfg: { memory, googleEnabled: false } };
  try {
    fs.writeFileSync(file, "병원: 서울\n");
    const text = `약속 메모 ${index}`;
    const gate = invokeCapability({ runner, user: "demo", channel: "local" }, "memory.propose", { file: "notes.md", text });
    const id = gate.interactionId;
    const meta = getInteraction(db, id).payload.meta;
    const base = meta.memoryBaseHash, final = meta.memoryFinalHash;
    const fileState = () => {
      if (!fs.existsSync(file)) return { hash: sha(""), label: "파일 없음" };
      const bytes = fs.readFileSync(file);
      const h = sha(bytes);
      const n = bytes.toString("utf8").split(text).length - 1;
      const kind = h === base ? "기준(승인 전 내용)" : h === final ? "결과(승인 문장 추가됨)" : "기준도 결과도 아님(다른 편집)";
      return { hash: h, label: `${kind}, 승인 문장 ${n}번, 해시 ${short(h)}` };
    };
    const receiptState = () => {
      const ix = getInteraction(db, id);
      const row = db.prepare("SELECT status,attempt,code,result_sha256 FROM approved_effects WHERE interaction_id=?").get(id);
      const writes = db.prepare("SELECT count(*) AS n FROM memory_writes WHERE interaction_id=?").get(id).n;
      const card = ix.status === "open" ? "카드 대기" : `카드 ${ix.status === "answered" ? "승인됨" : ix.status}`;
      if (!row) return { row, writes, label: `${card}, 적용 기록 없음, 옛 영수증 ${writes}건` };
      const status = { queued: "대기", started: "적용 중(의도만 기록됨)", succeeded: "완료", failed: "실패", unknown: "불명" }[row.status] ?? row.status;
      const why = row.code ? `·${{ conflict: "충돌", io_error: "쓰기 오류", not_approved: "승인 아님" }[row.code] ?? row.code}` : "";
      return { row, writes, label: `${card}, 적용 기록: ${status}${why} (시도 ${row.attempt}회), 결과 해시 ${short(row.result_sha256)}, 옛 영수증 ${writes}건` };
    };
    console.log(`\n[경우 ${index}] ${title}`);
    console.log(`  종료 전   · 파일: ${fileState().label}`);
    console.log(`             영수증: ${receiptState().label}`);
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--child", dbPath, id, phase, JSON.stringify(memory)], { encoding: "utf8" });
    if (r.status !== 42) throw new Error(`종료 재현 실패 (종료 코드 ${r.status}): ${r.stderr}`);
    const extra = afterCrash?.(file);
    console.log(`  종료 직후 · 파일: ${fileState().label}${extra ? ` (${extra})` : ""}`);
    console.log(`             영수증: ${receiptState().label}`);
    const edited = fs.existsSync(file) ? fs.readFileSync(file) : null;
    recoverMemoryEffects(db, memory, { foreign: true });
    const f = fileState();
    const rc = receiptState();
    console.log(`  복구 후   · 파일: ${f.label}`);
    console.log(`             영수증: ${rc.label}`);
    console.log(`             카드 메모: ${getInteraction(db, id).answer?.note ?? "-"}`);
    const leftovers = fs.readdirSync(memoryDir).filter((n) => n.endsWith(".tmp"));
    let ok;
    if (!afterCrash) {
      ok = rc.row?.status === "succeeded" && rc.row.result_sha256 === final && f.hash === final && rc.writes === 1;
    } else {
      const preserved = edited ? fs.readFileSync(file).equals(edited) : !fs.existsSync(file);
      ok = rc.row?.status === "failed" && rc.row.code === "conflict" && rc.writes === 0 && preserved;
    }
    ok = ok && leftovers.length === 0;
    allConsistent &&= ok;
    console.log(`  판정: ${ok ? "일관 — 파일 상태와 영수증이 같은 사실을 말합니다" : "불일치 — 파일과 영수증이 서로 다릅니다"}`);
  } finally {
    db.close();
  }
}

try {
  console.log("메모리 승인 적용 중 종료 재현 (임시 폴더에서만 실행)");
  scenario(1, "파일 교체 직전에 종료 → 복구가 '아직 안 바뀜(기준 해시)'으로 보고 한 번 적용", "before");
  scenario(2, "파일 교체 직후, 영수증 전에 종료 → 복구가 '이미 바뀜(결과 해시)'으로 보고 영수증만 기록", "after");
  scenario(3, "파일 교체 직후 종료, 그 사이 사람이 파일을 직접 고침 → 복구가 덮어쓰지 않고 충돌로 기록", "after", (file) => {
    fs.appendFileSync(file, "사람이 직접 고친 줄\n");
    return "사람이 한 줄을 직접 추가함";
  });
  console.log(`\n전체 판정: ${allConsistent ? "일관 (3/3 경우 모두 파일과 영수증이 일치)" : "불일치가 있습니다 (위 판정을 보세요)"}`);
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
process.exit(allConsistent ? 0 : 1);
