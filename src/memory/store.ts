import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";
import type { Db } from "../db/db.js";
import { tx } from "../db/db.js";
import { redactIngress } from "../security/redact-ingress.js";
import { beginMemoryApplyIn, finishMemoryApproval } from "./apply.js";

export const MAX_MEMORY_FILE_BYTES = 256 * 1024;
const MAX_CHUNK_BYTES = 2048;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export interface MemoryConfig { enabled: boolean; dir: string; scopes: string[]; contextBytes: number; localUsers: string[] }
export interface MemoryHit { file: string; ordinal: number; body: string; score: number }
const hash = (s: Buffer | string) => createHash("sha256").update(s).digest("hex");
/** 메모리 파일 내용의 SHA-256(원시 바이트 그대로: BOM·줄 끝을 바꾸지 않는다). 없는 파일은 빈 내용과 같다. */
export const memorySha256 = hash;
export class MemoryConflictError extends Error {
  constructor() { super("메모리 파일이 제안 이후 변경되었습니다. 다시 제안해 주세요"); }
}

export function validMemoryFile(file: string): boolean {
  const normalized = file.normalize("NFC");
  return /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,127}\.md$/u.test(normalized) && !normalized.includes("..");
}

export function scopedDiskNames(dir: string, scopes: readonly string[]): Map<string, string> {
  const names = new Map<string, string>();
  const wanted = [...new Set(scopes.filter(validMemoryFile).slice(0, 50).map((x) => x.normalize("NFC")))];
  for (const name of wanted) {
    try { fs.lstatSync(path.join(dir, name)); names.set(name, name); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("메모리 파일 상태 확인 실패"); }
  }
  const directory = fs.opendirSync(dir);
  try {
    let entries = 0, markdown = 0;
    for (;;) {
      const entry = directory.readSync();
      if (!entry) break;
      if (++entries > 10_000) throw new Error("메모리 폴더 항목 수 상한 초과");
      if (!validMemoryFile(entry.name)) continue;
      if (++markdown > 1_000) throw new Error("메모리 마크다운 파일 수 상한 초과");
      const canonical = entry.name.normalize("NFC");
      if (wanted.includes(canonical) && !names.has(canonical)) names.set(canonical, entry.name);
    }
  } finally { directory.closeSync(); }
  return names;
}

export function safeDir(dir: string, create = false): string {
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("메모리 폴더 형식 오류");
  return fs.realpathSync(dir);
}

/** 폴더 재생성과 미완료 의도 생성은 같은 DB 쓰기 잠금으로 중재한다. */
export function memoryDirForCreate(db: Db, dir: string): string {
  return tx(db, () => {
    try { return safeDir(dir); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      const pending = db.prepare("SELECT 1 FROM approved_effects WHERE name='memory.propose' AND status IN ('queued','started') LIMIT 1").get();
      if (pending) throw new Error("끝나지 않은 메모리 기록의 폴더가 없습니다");
      return safeDir(dir, true);
    }
  });
}

export interface MemoryFileData { text: string; bytes: Buffer; mtimeMs: number; mode: number }

/**
 * 제안·적용·복구가 같은 규칙으로 만드는 결과 본문: 기존 본문(디코더가 BOM을 남긴 그대로) 끝에 줄바꿈이 없으면 "\n"을 넣고
 * 문장과 "\n"을 붙인다. 기준·결과 해시는 이 함수의 결과로만 계산한다(BOM·줄 끝 처리 일관).
 */
export function composeMemoryText(current: string | null | undefined, text: string): string {
  return (current ?? "") + (current && !current.endsWith("\n") ? "\n" : "") + text + "\n";
}

/** 폴더(safeDir 결과) 바로 아래의 일반 파일만 읽는다. 없으면 null, 형식·크기·UTF-8 오류는 예외. */
export const readMemoryFile = (dir: string, file: string): MemoryFileData | null => readFile(dir, file);

function readFile(dir: string, file: string): MemoryFileData | null {
  const data = readMemoryBytes(dir, file);
  if (!data) return null;
  try { return { ...data, text: decoder.decode(data.bytes) }; }
  catch { throw new Error("메모리 파일 읽기 실패"); }
}

/** 해시는 디코딩하기 전의 바이트로 비교한다. 읽는 동안 파일이 자라도 상한보다 한 바이트까지만 읽는다. */
export function readMemoryBytes(dir: string, file: string): Omit<MemoryFileData, "text"> | null {
  if (!validMemoryFile(file)) throw new Error("메모리 파일 이름 오류");
  const full = path.join(dir, file);
  let entry: fs.Stats;
  try {
    entry = fs.lstatSync(full);
    if (!entry.isFile() || entry.isSymbolicLink() || path.dirname(fs.realpathSync(full)) !== dir)
      throw new Error("메모리 파일 형식 오류");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("메모리 파일 읽기 실패");
  }
  let fd: number;
  try { fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw new Error("메모리 파일 읽기 실패"); }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.dev !== entry.dev || st.ino !== entry.ino || st.size > MAX_MEMORY_FILE_BYTES || st.size < 0)
      throw new Error("메모리 파일 형식 또는 크기 오류");
    const buffer = Buffer.allocUnsafe(MAX_MEMORY_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const n = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!n) break;
      length += n;
    }
    if (length > MAX_MEMORY_FILE_BYTES) throw new Error("메모리 파일 크기 오류");
    const bytes = buffer.subarray(0, length);
    return { bytes, mtimeMs: st.mtimeMs, mode: st.mode & 0o777 };
  } catch { throw new Error("메모리 파일 읽기 실패"); }
  finally { fs.closeSync(fd); }
}

function chunks(text: string): string[] {
  const out: string[] = [];
  let part = "";
  for (const line of text.split(/(?<=\n)/u)) {
    if (Buffer.byteLength(line) > MAX_CHUNK_BYTES) {
      if (part) { out.push(part); part = ""; }
      for (const cp of Array.from(line)) {
        if (Buffer.byteLength(part + cp) > MAX_CHUNK_BYTES) { out.push(part); part = ""; }
        part += cp;
      }
    } else if (Buffer.byteLength(part + line) > MAX_CHUNK_BYTES) {
      out.push(part); part = line;
    } else part += line;
  }
  if (part) out.push(part);
  return out;
}

/** Scan only direct .md files; a malformed file is skipped without publishing stale content. */
export function syncMemory(db: Db, cfg: MemoryConfig, createDir = true): void {
  if (!cfg.enabled) return;
  let dir: string;
  try { dir = createDir ? memoryDirForCreate(db, cfg.dir) : safeDir(cfg.dir); } catch { throw new Error("메모리 폴더 열기 실패"); }
  const seen = new Set<string>();
  const drop = (file: string) => tx(db, () => {
    db.prepare("DELETE FROM memory_chunks WHERE file=?").run(file);
    db.prepare("DELETE FROM memory_files WHERE file=?").run(file);
  });
  const diskNames = scopedDiskNames(dir, cfg.scopes);
  for (const file of [...new Set(cfg.scopes.filter(validMemoryFile).slice(0, 50).map((x) => x.normalize("NFC")))]) {
    const diskName = diskNames.get(file);
    const prior = db.prepare("SELECT mtime_ms,size,sha256,indexed_at FROM memory_files WHERE file=?").get(file) as
      { mtime_ms: number; size: number; sha256: string; indexed_at: number } | undefined;
    if (!diskName) { drop(file); continue; }
    let stat: fs.Stats;
    try { stat = fs.lstatSync(path.join(dir, diskName)); }
    catch { drop(file); continue; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_MEMORY_FILE_BYTES) { drop(file); continue; }
    seen.add(file);
    if (prior && prior.mtime_ms === stat.mtimeMs && prior.size === stat.size && Date.now() - prior.indexed_at < 60_000) continue;
    let data: ReturnType<typeof readFile>;
    try { data = readFile(dir, diskName); } catch { drop(file); continue; }
    if (!data) { drop(file); continue; }
    const digest = hash(data.bytes);
    if (prior && prior.sha256 === digest) {
      db.prepare("UPDATE memory_files SET mtime_ms=?,size=?,indexed_at=? WHERE file=?")
        .run(data.mtimeMs, data.bytes.length, Date.now(), file);
      continue;
    }
    tx(db, () => {
      db.prepare("DELETE FROM memory_chunks WHERE file=?").run(file);
      db.prepare("INSERT INTO memory_files(file,mtime_ms,size,sha256,indexed_at) VALUES(?,?,?,?,?) ON CONFLICT(file) DO UPDATE SET mtime_ms=excluded.mtime_ms,size=excluded.size,sha256=excluded.sha256,indexed_at=excluded.indexed_at")
        .run(file, data.mtimeMs, data.bytes.length, digest, Date.now());
      for (const [i, body] of chunks(data.text.normalize("NFC")).entries()) db.prepare("INSERT INTO memory_chunks(file,ordinal,body) VALUES(?,?,?)").run(file, i, body);
    });
  }
  for (const row of db.prepare("SELECT file FROM memory_files").all() as { file: string }[]) {
    if (!seen.has(row.file)) drop(row.file);
  }
}

/** RRF of escaped FTS tokens and literal LIKE; all queries are parameterized and bounded. */
export function searchMemory(db: Db, query: string, scopes: readonly string[], limit = 8, maxBytes = 4096): MemoryHit[] {
  if (!query.trim() || !scopes.length) return [];
  const allowed = [...new Set(scopes.filter(validMemoryFile).slice(0, 50).map((x) => x.normalize("NFC")))];
  if (!allowed.length) return [];
  let clipped = "";
  for (const cp of query.normalize("NFC")) {
    if (Buffer.byteLength(clipped + cp) > 256) break;
    clipped += cp;
  }
  const extracted = (validMemoryFile(clipped.trim()) ? [clipped.trim()] : (clipped.match(/[\p{L}\p{N}_-]+/gu) ?? []))
    .filter((t) => t.length > 1 || !/^[가-힣]$/u.test(t));
  const intentWords = new Set(["알려줘", "추천해줘", "어디야", "언제야", "근처"]);
  const meaningful = extracted.filter((t) => !intentWords.has(t));
  const terms = (meaningful.length ? meaningful : extracted).slice(0, 12);
  if (!terms.length) return [];
  const fts = terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(" OR ");
  const needles = [...new Set(terms.flatMap((term) => {
    if (/^[가-힣]{3,}$/u.test(term)) return [term, term.slice(0, 2), term.slice(-2)];
    return [term];
  }))].slice(0, 36);
  const patterns = needles.map((term) => `%${term.replace(/[\\%_]/g, (x) => `\\${x}`)}%`);
  const ranks = new Map<number, { file: string; ordinal: number; body: string; score: number }>();
  const add = (rows: { id: number; file: string; ordinal: number; body: string }[], weight: number) => {
    rows.forEach((r, i) => { const prior = ranks.get(r.id); ranks.set(r.id, { file: r.file, ordinal: r.ordinal, body: r.body, score: (prior?.score ?? 0) + weight / (60 + i + 1) }); });
  };
  if (fts) {
    try { add(db.prepare(`SELECT c.id,c.file,c.ordinal,c.body FROM memory_fts f JOIN memory_chunks c ON c.id=f.rowid WHERE memory_fts MATCH ? AND c.file IN (${allowed.map(() => "?").join(",")}) ORDER BY rank LIMIT 40`).all(fts, ...allowed) as never, 1); }
    catch { /* FTS syntax and tokenizer edge cases fall through to literal search. */ }
  }
  // Literal terms find identifiers and short Hangul substrings missed by unicode61.
  const literal = patterns.map(() => "(body LIKE ? ESCAPE '\\' OR file LIKE ? ESCAPE '\\')").join(" OR ");
  add(db.prepare(`SELECT id,file,ordinal,body FROM memory_chunks WHERE file IN (${allowed.map(() => "?").join(",")}) AND (${literal}) ORDER BY file,ordinal LIMIT 40`)
    .all(...allowed, ...patterns.flatMap((p) => [p, p])) as never, 1);
  let used = 0;
  const out: MemoryHit[] = [];
  const coverage = (hit: { file: string; body: string }) => {
    const haystack = `${hit.file} ${hit.body}`.normalize("NFC").toLocaleLowerCase();
    return terms.reduce((n, term) => {
      const word = term.toLocaleLowerCase();
      const variants = /^[가-힣]{3,}$/u.test(word) ? [word, word.slice(0, 2), word.slice(-2)] : [word];
      return n + (variants.some((v) => haystack.includes(v)) ? 1 : 0);
    }, 0);
  };
  for (const hit of [...ranks.values()].sort((a, b) => coverage(b) - coverage(a) || b.score - a.score)
    .slice(0, Math.max(1, Math.min(limit, 20)))) {
    const bytes = Buffer.byteLength(hit.file) + Buffer.byteLength(hit.body);
    if (used + bytes > maxBytes) continue;
    out.push(hit); used += bytes;
  }
  return out;
}

export function memoryContext(db: Db, cfg: MemoryConfig, query: string): string | undefined {
  if (!cfg.enabled || !cfg.scopes.length || cfg.contextBytes <= 0) return undefined;
  syncMemory(db, cfg);
  const hits = searchMemory(db, query, cfg.scopes, 8, cfg.contextBytes);
  let body = "";
  for (const h of hits) {
    const item = `[${redactIngress(h.file, { forPrompt: true, max: 130 }).text}] ${redactIngress(h.body, { forPrompt: true, max: 2000 }).text}\n`;
    if (Buffer.byteLength(body + item) > cfg.contextBytes) break;
    body += item;
  }
  return body || undefined;
}

export function proposeMemoryWrite(db: Db, cfg: MemoryConfig, file: string, text: string): { baseHash: string; finalHash: string; text: string } {
  file = file.normalize("NFC");
  if (!cfg.enabled || !validMemoryFile(file) || !cfg.scopes.some((s) => s.normalize("NFC") === file)) throw new Error("메모리 쓰기 범위 오류");
  let prior: ReturnType<typeof readFile> = null;
  try {
    const dir = safeDir(cfg.dir);
    prior = readFile(dir, scopedDiskNames(dir, [file]).get(file) ?? file);
  }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  const safe = redactIngress(text, { max: 2000 }).text;
  if (!safe.trim()) throw new Error("메모리 본문 오류");
  const next = composeMemoryText(prior?.text, safe);
  if (Buffer.byteLength(next) > MAX_MEMORY_FILE_BYTES) throw new Error("메모리 파일 크기 오류");
  return { baseHash: hash(prior?.bytes ?? ""), finalHash: hash(next), text: safe };
}

/**
 * @deprecated 옛 이름. 승인된 interaction의 의도를 먼저 커밋한 뒤 교체·영수증을 쓴다(apply.ts의 beginMemoryApplyIn·finishMemoryApproval).
 * 파일 교체가 의도 커밋보다 앞서지 않도록 트랜잭션 안에서는 부를 수 없다.
 */
export function applyMemoryWrite(db: Db, cfg: MemoryConfig, interactionId: string, file: string, text: string, baseHash: string, finalHash: string): { file: string; applied: boolean; indexed: boolean } {
  if (db.isTransaction) throw new Error("메모리 파일 교체는 의도 커밋 뒤에만 합니다(트랜잭션 밖에서 부르세요)");
  const ticket = tx(db, () => beginMemoryApplyIn(db, cfg, { interactionId, file, text, baseHash, finalHash }));
  const done = finishMemoryApproval(db, cfg, ticket);
  if (done.status === "failed" && done.code === "conflict") throw new MemoryConflictError();
  if (done.status !== "succeeded") throw new Error(done.note);
  return { file: done.file, applied: true, indexed: done.result.indexed === true };
}

/** Local management only. Callers must pass an authorized local principal. */
export function manageMemory(db: Db, cfg: MemoryConfig,
  auth: { source: "cli" | "api" | "slack"; channel: string; user: string },
  action: "list" | "read" | "delete", file?: string, confirm?: string): unknown {
  if (auth.source === "slack" || auth.channel !== "local" || !cfg.localUsers.includes(auth.user) || !cfg.enabled)
    throw new Error("로컬 메모리 접근 권한 없음");
  syncMemory(db, cfg);
  if (action === "list") {
    const scopes = cfg.scopes.filter(validMemoryFile).slice(0, 50);
    if (!scopes.length) return [];
    return db.prepare(`SELECT file,size,indexed_at FROM memory_files WHERE file IN (${scopes.map(() => "?").join(",")}) ORDER BY file LIMIT 50`)
      .all(...scopes);
  }
  file = file?.normalize("NFC");
  if (!file || !validMemoryFile(file) || !cfg.scopes.some((s) => s.normalize("NFC") === file)) throw new Error("메모리 파일 범위 오류");
  const dir = safeDir(cfg.dir);
  const diskName = scopedDiskNames(dir, [file]).get(file) ?? file;
  if (action === "read") {
    const text = readFile(dir, diskName)?.text ?? null;
    return text === null || auth.source === "cli" ? text : redactIngress(text, { max: MAX_MEMORY_FILE_BYTES }).text;
  }
  const current = readFile(dir, diskName);
  if (!current) return { deleted: false };
  const token = hash(`${file}\0${hash(current.bytes)}`);
  if (confirm !== token) return { confirmation_required: true, file, token };
  // 협력 작성자 직렬화: 메모리 적용(apply.ts)과 같은 SQLite 쓰기 잠금 안에서 다시 확인하고 지운다.
  // 끝나지 않은 적용이 있으면 지우지 않는다(지운 뒤 복구가 빈 파일을 기준으로 보고 다시 쓰는 일을 막는다).
  tx(db, () => {
    const pending = db.prepare("SELECT 1 FROM approved_effects WHERE name='memory.propose' AND file=? AND status IN ('queued','started') LIMIT 1").get(file);
    if (pending) throw new Error("이 파일에 아직 끝나지 않은 메모리 기록이 있습니다. 잠시 뒤 다시 시도하세요");
    if (hash(readFile(dir, diskName)?.bytes ?? "") !== hash(current.bytes))
      throw new Error("메모리 파일이 확인 후 변경되었습니다");
    fs.unlinkSync(path.join(dir, diskName));
  });
  syncMemory(db, cfg);
  return { deleted: true };
}
