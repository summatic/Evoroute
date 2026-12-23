import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PATTERNS_PATH } from "../adapters/patterns.js";
import type { Config } from "../config.js";
import type { Db } from "../db/db.js";
import { writeAtomic } from "./files.js";

type Entry =
  | { kind: "directory"; mode: number }
  | { kind: "link"; target: string }
  | { kind: "file"; mode: number; hash: string; content?: string }
  | { kind: "hardlink"; fingerprint: string }
  | { kind: "special" };
type Entries = Record<string, Entry>;
type Snapshot = { roots: string[]; entries: Entries };
export type ConfigChange = { path: string; change: "added" | "deleted" | "modified"; restoreError?: string };

const PRIVATE_NAMES = /^(?:\.claude\.json|\.?credentials(?:\.json)?|\.?auth(?:\.json)?|\.?tokens?(?:\.json)?|oauth(?:\.json|_creds\.json|_credentials\.json)|\.token)$/i;
const sortByDepth = (a: string, b: string) => a.split(path.sep).length - b.split(path.sep).length || a.localeCompare(b);

function excluded(file: string): boolean {
  return file.split(path.sep).some((part) => PRIVATE_NAMES.test(part));
}

function canonicalEntry(file: string): string {
  const parent = path.dirname(file);
  if (parent === file) return file;
  try {
    return path.join(fs.realpathSync(parent), path.basename(file));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return path.join(canonicalEntry(parent), path.basename(file));
  }
}

function statEntry(file: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(file, { throwIfNoEntry: false });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOTDIR") throw e;
    return undefined;
  }
}

/** 조상 경로가 에이전트에 의해 링크로 바뀌었으면 그 아래를 읽지 않는다. */
function hasRealParent(file: string): boolean {
  const parent = path.dirname(file);
  if (parent === file) return true;
  return hasRealParent(parent) && statEntry(parent)?.isDirectory() === true;
}

function hardlink(st: fs.Stats): Entry {
  // 하드 링크 별칭이 자격 증명을 가리킬 수 있으므로 내용은 열지 않는다.
  return { kind: "hardlink", fingerprint: [st.dev, st.ino, st.nlink, st.mode, st.size, st.mtimeMs, st.ctimeMs].join(":") };
}

function scan(roots: string[], baseline?: Entries, shallow = false): Entries {
  const entries: Entries = Object.create(null) as Entries;
  function visit(file: string): void {
    if (excluded(file) || Object.hasOwn(entries, file)) return;
    const st = statEntry(file);
    if (!st) return;
    const mode = st.mode & 0o777;
    if (st.isDirectory()) {
      entries[file] = { kind: "directory", mode };
      if (shallow) return;
      let children: string[];
      try {
        children = fs.readdirSync(file);
      } catch (e) {
        if (!baseline || (e as NodeJS.ErrnoException).code !== "EACCES") throw e;
        return;
      }
      for (const name of children) visit(path.join(file, name));
    } else if (st.isSymbolicLink()) {
      entries[file] = { kind: "link", target: fs.readlinkSync(file) };
    } else if (st.isFile()) {
      if (st.nlink !== 1) {
        entries[file] = hardlink(st);
        return;
      }
      if (baseline && baseline[file]?.kind !== "file") {
        entries[file] = { kind: "file", mode, hash: "" };
        return;
      }
      let fd: number;
      try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      } catch (e) {
        if (!baseline || (e as NodeJS.ErrnoException).code !== "EACCES") throw e;
        entries[file] = { kind: "file", mode, hash: "" };
        return;
      }
      try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.nlink !== 1) {
          entries[file] = opened.isFile() ? hardlink(opened) : { kind: "special" };
          return;
        }
        const hash = createHash("sha256");
        if (!baseline) {
          const body = fs.readFileSync(fd);
          entries[file] = { kind: "file", mode, hash: hash.update(body).digest("hex"), content: body.toString("base64") };
        } else {
          const buf = Buffer.alloc(64 * 1024);
          let n: number;
          while ((n = fs.readSync(fd, buf)) > 0) hash.update(buf.subarray(0, n));
          entries[file] = { kind: "file", mode, hash: hash.digest("hex") };
        }
      } finally {
        fs.closeSync(fd);
      }
    } else {
      entries[file] = { kind: "special" };
    }
  }
  for (const file of roots) if (hasRealParent(file)) visit(file);
  return entries;
}

function same(before: Entry | undefined, now: Entry | undefined): boolean {
  if (!before || !now) return before === now;
  if (before.kind === "file" && now.kind === "file") return before.hash === now.hash && before.mode === now.mode;
  return JSON.stringify(before) === JSON.stringify(now);
}

function readPrivateJson<T>(file: string, expectedHash?: string): T {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw new Error(`독립된 정규 파일이 아닙니다: ${file}`);
    const raw = fs.readFileSync(fd, "utf8");
    if (expectedHash && createHash("sha256").update(raw).digest("hex") !== expectedHash) throw new Error("시작 사본 해시가 다릅니다");
    return JSON.parse(raw) as T;
  } finally {
    fs.closeSync(fd);
  }
}

function privateBackup(cfg: Config, attemptId: string): string {
  return path.join(fs.realpathSync(cfg.home), "config-guard", attemptId);
}

export function snapshotConfig(cfg: Config, db: Db, attemptId: string): string {
  const rows = db.prepare("SELECT source_path, files_json FROM workflow_defs WHERE source_path IS NOT NULL").all() as
    { source_path: string; files_json: string | null }[];
  const sources = rows.flatMap((r) => [
    r.source_path,
    ...Object.keys(JSON.parse(r.files_json ?? "{}")).map((p) => path.resolve(path.dirname(r.source_path), p)),
  ]);
  const trees = ["workflows", "policy", "prompts", "evals"].map((name) => path.join(cfg.home, name));
  const claudeDir = cfg.accounts.claudeConfigDir ?? path.join(cfg.userHome, ".claude");
  const codexDir = cfg.accounts.codexHome ?? path.join(cfg.userHome, ".codex");
  // 바깥 샌드박스가 감싼 인스턴스는 같은 계정 폴더를 사람이 쓰는 CLI와 함께 쓴다. 그 CLI가 바꾼 설정을 변조로 보고 되돌리지 않는다.
  const userPaths = cfg.externalSandbox ? [] : [path.join(claudeDir, "settings.json"), path.join(codexDir, "config.toml"), path.join(codexDir, "hooks.json")];
  const forbiddenRoots = [cfg.userHome, ...userPaths.map((file) => path.dirname(file)), cfg.home].map(canonicalEntry);
  const runtime = [cfg.dbPath, cfg.runsDir, cfg.workDir, path.join(cfg.home, "config-guard")].map(canonicalEntry);
  // 운영 설정 파일(allow_full·상한)도 에이전트가 바꾸지 못하게 지킨다.
  const explicit = [...userPaths, ...sources, path.join(cfg.home, "config.json"), PATTERNS_PATH, ...cfg.protectedPaths];
  const linkTargets = explicit.flatMap((file) => {
    if (excluded(file) || !statEntry(file)?.isSymbolicLink()) return [];
    try {
      const target = fs.realpathSync(file);
      return !excluded(target) && statEntry(target)?.isFile() ? [target] : [];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  });
  const roots = [...new Set([...trees, ...explicit, ...linkTargets]
    .filter((file) => !excluded(file))
    .map(canonicalEntry)
    .filter((file) => !excluded(file) && file !== path.parse(file).root &&
      !forbiddenRoots.some((root) => root === file || root.startsWith(file + path.sep)) &&
      !runtime.some((root) => file === root || file.startsWith(root + path.sep))))];
  const raw = JSON.stringify({ roots, entries: scan(roots) } satisfies Snapshot);
  writeAtomic(path.join(ensureBackup(cfg, attemptId), "start.json"), raw, 0o600);
  return createHash("sha256").update(raw).digest("hex");
}

function ensureBackup(cfg: Config, attemptId: string): string {
  const backup = privateBackup(cfg, attemptId);
  fs.mkdirSync(path.dirname(backup), { mode: 0o700, recursive: true });
  if (!hasRealParent(backup)) throw new Error("설정 사본의 상위 경로가 폴더가 아닙니다");
  fs.mkdirSync(backup, { mode: 0o700, recursive: true });
  if (!fs.lstatSync(backup).isDirectory()) throw new Error("설정 사본 경로가 폴더가 아닙니다");
  return backup;
}

/** 원복을 시작하기 전에 발견한 경로를 남긴다. 수거 도중 죽어도 다음 실행기는 발견 사실을 잃지 않는다. */
export function restoreConfig(cfg: Config, attemptId: string, expected?: boolean | string, successor?: string): ConfigChange[] {
  const backup = privateBackup(cfg, attemptId);
  const start = path.join(backup, "start.json");
  if (!hasRealParent(start) || !statEntry(start)?.isFile()) return expected
    ? [{ path: start, change: "deleted", restoreError: "보호 파일의 시작 사본을 읽을 수 없습니다" }] : [];
  try {
    const journal = successor ? path.join(ensureBackup(cfg, successor), "prelaunch.json") : path.join(backup, "changes.json");
    return inspectAndRestore(start, journal, typeof expected === "string" ? expected : undefined);
  } catch (e) {
    return [{ path: start, change: "modified", restoreError: (e as Error).message }];
  }
}

function inspectAndRestore(start: string, journal: string, expectedHash?: string): ConfigChange[] {
  const { roots, entries } = readPrivateJson<Snapshot>(start, expectedHash);
  const current = scan(roots, entries);
  const changed = [...new Set([...Object.keys(entries), ...Object.keys(current)])]
    .sort(sortByDepth)
    .filter((file) => !same(entries[file], current[file]));
  const first = statEntry(journal) ? readPrivateJson<ConfigChange[]>(journal) : [];
  const changes = new Map(first.map((entry) => [entry.path, entry]));
  for (const file of changed) {
    if (!changes.has(file)) changes.set(file, {
      path: file, change: !entries[file] ? "added" : !current[file] ? "deleted" : "modified",
    });
  }
  if (changes.size === 0) return [];
  writeAtomic(journal, JSON.stringify([...changes.values()]), 0o600);

  function restore(file: string, operation: () => void): void {
    try {
      operation();
    } catch (e) {
      changes.get(file)!.restoreError = (e as Error).message;
    }
  }
  for (const file of [...changed].reverse()) {
    const now = current[file];
    const before = entries[file];
    if (!now || before?.kind === "hardlink" || (now.kind === "directory" && before?.kind === "directory")) continue;
    restore(file, () => {
      if (!hasRealParent(file)) throw new Error("보호 경로의 부모가 폴더가 아닙니다");
      if (now.kind === "directory") fs.rmdirSync(file);
      else fs.unlinkSync(file);
    });
  }
  for (const file of changed) {
    const before = entries[file];
    if (!before) continue;
    restore(file, () => {
      if (!hasRealParent(file)) {
        // 없어진 상위 폴더는 만들되 기존 링크는 따라가지 않는다.
        ensureParent(path.dirname(file));
      }
      if (same(before, scan([file], entries, true)[file])) return;
      if (before.kind === "directory") {
        if (!statEntry(file)) fs.mkdirSync(file, { mode: before.mode });
        if (!fs.lstatSync(file).isDirectory()) throw new Error("원래 폴더를 복원할 수 없습니다");
        fs.chmodSync(file, before.mode);
      } else if (before.kind === "link") {
        fs.symlinkSync(before.target, file);
      } else if (before.kind === "file") {
        fs.writeFileSync(file, Buffer.from(before.content!, "base64"), { mode: 0o600, flag: "wx" });
        fs.chmodSync(file, before.mode);
      } else {
        throw new Error("특수 파일이나 하드 링크는 내용을 읽지 않아 복원할 수 없습니다");
      }
    });
  }
  return [...changes.values()];
}

function ensureParent(dir: string): void {
  if (hasRealParent(dir) && statEntry(dir)?.isDirectory()) return;
  const parent = path.dirname(dir);
  if (parent === dir) throw new Error("보호 경로의 부모를 복원할 수 없습니다");
  ensureParent(parent);
  const st = statEntry(dir);
  if (st?.isDirectory()) return;
  if (st) throw new Error(`보호 경로의 부모가 폴더가 아닙니다: ${dir}`);
  fs.mkdirSync(dir, { mode: 0o700 });
}

export function discardConfigSnapshot(cfg: Config, attemptId: string): void {
  const backup = privateBackup(cfg, attemptId);
  if (hasRealParent(backup)) fs.rmSync(backup, { recursive: true, force: true });
}
