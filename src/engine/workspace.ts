import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { launched } from "../launcher.js";
import type { WorkflowDef } from "../workflow/types.js";

const gitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
);
gitEnv.GIT_CONFIG_NOSYSTEM = "1";
gitEnv.GIT_CONFIG_GLOBAL = "/dev/null";
gitEnv.GIT_TERMINAL_PROMPT = "0";
gitEnv.GIT_ATTR_NOSYSTEM = "1";
gitEnv.GIT_NO_REPLACE_OBJECTS = "1";

function gitRaw(cwd: string, args: string[], input?: string | Buffer, index?: string): string {
  // 복제본의 .git/config는 에이전트가 고칠 수 있고 git이 실행할 프로그램도 적을 수 있다.
  const [cmd, argv] = launched("git", [
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false",
    "-c", "core.attributesFile=/dev/null",
    "-c", "protocol.file.allow=always",
    ...args,
  ]);
  return execFileSync(cmd, argv, {
    cwd, env: index ? { ...gitEnv, GIT_INDEX_FILE: index } : gitEnv, encoding: "utf8",
    input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
  });
}

function git(cwd: string, ...args: string[]): string {
  return gitRaw(cwd, args).trim();
}

/** 복제할 원본을 입력에서 한 번 고정한다. 미션을 다른 cwd에서 resume해도 같은 원본을 사용한다. */
export function workspaceInput(def: WorkflowDef, inputs: Record<string, string>): string | undefined {
  if (def.steps.every((step) => step.workspace === "scratch")) return undefined;
  const names = Object.keys(def.inputs).filter((name) => def.inputs[name]?.type === "path" && inputs[name]);
  if (names.length !== 1) throw new Error("scratch 외 작업 폴더에는 type: path 입력이 하나 필요합니다");
  const name = names[0]!;
  const source = fs.realpathSync(inputs[name]!);
  if (!fs.statSync(source).isDirectory()) throw new Error(`inputs.${name}: 폴더가 필요합니다 (${source})`);
  if (def.steps.some((step) => step.workspace === "clone")) {
    if (git(source, "rev-parse", "--is-bare-repository") === "true") {
      throw new Error(`inputs.${name}: clone에는 체크아웃이 있는 Git 저장소가 필요합니다`);
    }
    const root = git(source, "rev-parse", "--show-toplevel");
    if (fs.realpathSync(root) !== source) throw new Error(`inputs.${name}: clone에는 Git 저장소 루트가 필요합니다`);
  }
  inputs[name] = source;
  return source;
}

export function isolatedWorkspace(workDir: string, missionId: string): string {
  return path.join(workDir, missionId, "project");
}

export function resultBranch(missionId: string): string {
  return `evo/${missionId}`;
}

/** 임시 폴더에서 준비하고 마지막에 rename한다. 중단 후 재개해도 부분 사본을 사용하지 않는다. */
export function prepareWorkspace(workspace: string, source: string, mode: "clone" | "copy", missionId: string, onExcludedLink?: (file: string) => void): void {
  const parent = path.dirname(workspace);
  // 소스 안에 사본을 만들면 원본을 변경하고 복사도 재귀하게 된다.
  const relative = path.relative(source, existingAncestorPath(parent));
  if (!relative || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..")) {
    throw new Error(`원본 내부에 미션 작업 폴더를 만들 수 없습니다: ${workspace}`);
  }
  fs.mkdirSync(parent, { recursive: true });
  if (!fs.lstatSync(parent).isDirectory()) throw new Error(`미션 작업 경로가 폴더가 아닙니다: ${parent}`);
  const existing = fs.lstatSync(workspace, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isDirectory()) throw new Error(`작업 경로가 폴더가 아닙니다: ${workspace}`);
    checkLocalGit(workspace, mode);
    return;
  }
  const staging = path.join(parent, ".project-preparing");
  fs.rmSync(staging, { recursive: true, force: true });
  try {
    if (mode === "clone") {
      git(parent, "clone", "--no-local", "--template=", "--", source, staging);
      fs.mkdirSync(path.join(staging, ".git", "hooks"), { recursive: true });
      git(staging, "switch", "-C", resultBranch(missionId));
      git(staging, "remote", "remove", "origin");
      fs.writeFileSync(path.join(staging, ".git", "evoroute-object-format"), git(staging, "rev-parse", "--show-object-format"));
    } else {
      fs.cpSync(source, staging, {
        recursive: true,
        verbatimSymlinks: true,
        filter: (file) => path.basename(file).toLowerCase() !== ".git",
      });
    }
    removeExternalLinks(staging, onExcludedLink);
    fs.renameSync(staging, workspace);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function within(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..";
}

/** 내부 상대 링크만 보존한다. 절대 링크는 복제본에서도 원본 또는 외부를 가리킨다. */
function removeExternalLinks(workspace: string, onExcluded?: (file: string) => void): void {
  const root = fs.realpathSync(workspace);
  const excluded: string[] = [];
  function walk(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.toLowerCase() === ".git") continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      if (!entry.isSymbolicLink()) continue;
      const target = fs.readlinkSync(file);
      let keep = !path.isAbsolute(target) && within(root, path.resolve(dir, target));
      if (keep) {
        try {
          keep = within(root, fs.realpathSync(file));
        } catch (e) {
          if (!["ENOENT", "ENOTDIR", "ELOOP"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
        }
      }
      if (!keep) excluded.push(file);
    }
  }
  walk(root);
  for (const file of excluded) {
    fs.unlinkSync(file);
    onExcluded?.(path.relative(root, file));
  }
}

function existingAncestorPath(file: string): string {
  if (fs.lstatSync(file, { throwIfNoEntry: false })) return fs.realpathSync(file);
  return path.join(existingAncestorPath(path.dirname(file)), path.basename(file));
}

function checkLocalGit(workspace: string, mode: "clone" | "copy"): void {
  const metadata = fs.lstatSync(path.join(workspace, ".git"), { throwIfNoEntry: false });
  if (mode === "clone" && !metadata?.isDirectory()) throw new Error(`clone의 Git 메타데이터가 없습니다: ${workspace}`);
  if (mode === "clone" && fs.existsSync(path.join(workspace, ".git", "commondir"))) {
    throw new Error(`clone의 Git 메타데이터가 작업 폴더 밖을 가리킵니다: ${workspace}`);
  }
}

function resetCloneConfig(workspace: string): number {
  const metadata = path.join(workspace, ".git");
  const info = path.join(metadata, "info");
  const infoEntry = fs.lstatSync(info, { throwIfNoEntry: false });
  if (infoEntry && !infoEntry.isDirectory()) throw new Error("clone의 Git info 경로가 폴더가 아닙니다");
  fs.rmSync(path.join(info, "attributes"), { force: true });
  for (const name of ["HEAD", "index", "packed-refs", "objects", "refs", "logs", "info", "evoroute-object-format"]) {
    verifyMetadataPath(path.join(metadata, name));
  }
  if (fs.lstatSync(path.join(metadata, "objects", "info", "alternates"), { throwIfNoEntry: false })) {
    throw new Error("clone에는 외부 Git 객체를 연결할 수 없습니다");
  }
  const marker = path.join(metadata, "evoroute-object-format");
  const format = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "sha1";
  if (format !== "sha1" && format !== "sha256") throw new Error("지원하지 않는 Git 객체 형식입니다");
  const tmp = fs.mkdtempSync(path.join(metadata, ".evoroute-config-"));
  try {
    const file = path.join(tmp, "config");
    const extension = format === "sha256" ? "[extensions]\nobjectFormat = sha256\n" : "";
    fs.writeFileSync(file, `[core]\nrepositoryformatversion = ${format === "sha256" ? 1 : 0}\nfilemode = true\nbare = false\n${extension}`, { mode: 0o600 });
    fs.renameSync(file, path.join(metadata, "config"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return format === "sha256" ? 64 : 40;
}

function verifyMetadataPath(file: string): void {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isFile() && st.nlink === 1) return;
  if (!st.isDirectory()) throw new Error(`clone의 메타데이터가 독립된 파일이 아닙니다: ${file}`);
  for (const child of fs.readdirSync(file)) verifyMetadataPath(path.join(file, child));
}

/** Git의 --stdin-paths는 C 문자열 인용을 읽는다. 줄바꿈과 임의 UTF-8 바이트까지 한 경로로 보낸다. */
function quoteGitPath(file: string): string {
  return '"' + [...Buffer.from(file)].map((byte) => String.fromCharCode(92) + byte.toString(8).padStart(3, "0")).join("") + '"';
}

type IndexEntry = { mode: string; hash: string };
function readIndex(workspace: string, index?: string): Map<string, IndexEntry> {
  const entries = new Map<string, IndexEntry>();
  for (const entry of gitRaw(workspace, ["ls-files", "--stage", "-z"], undefined, index).split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const [mode, hash, stage] = entry.slice(0, tab).split(" ");
    if (stage === "0") entries.set(entry.slice(tab + 1), { mode: mode!, hash: hash! });
  }
  return entries;
}

function stageTree(workspace: string, index: string, head: string, hashLength: number): string {
  gitRaw(workspace, ["read-tree", head], undefined, index);
  const tracked = readIndex(workspace, index);
  const staged = readIndex(workspace);
  const others = gitRaw(workspace, ["ls-files", "--others", "--exclude-standard", "-z"], undefined, index).split("\0").filter(Boolean);
  const indexInfo: string[] = [];
  const regular: { file: string; mode: string }[] = [];
  const visitedDirs = new Map<string, boolean>([[".", true]]);
  function ordinaryDirectory(dir: string): boolean {
    const cached = visitedDirs.get(dir);
    if (cached !== undefined) return cached;
    const full = path.join(workspace, dir);
    const ordinary = ordinaryDirectory(path.dirname(dir)) &&
      fs.lstatSync(full, { throwIfNoEntry: false })?.isDirectory() === true &&
      !fs.lstatSync(path.join(full, ".git"), { throwIfNoEntry: false });
    visitedDirs.set(dir, ordinary);
    return ordinary;
  }
  function record(file: string, mode: string, hash: string): void {
    const prior = tracked.get(file);
    if (mode !== prior?.mode || hash !== prior.hash) indexInfo.push(`${mode} ${hash}\t${file}\0`);
  }
  for (const file of new Set([...tracked.keys(), ...staged.keys(), ...others])) {
    if (file.endsWith("/") || path.isAbsolute(file) ||
        file.split("/").some((part) => part === ".." || part.toLowerCase() === ".git")) continue;
    const full = path.join(workspace, file);
    const prior = tracked.get(file);
    if (!ordinaryDirectory(path.dirname(file))) {
      // 삭제/파일 치환된 디렉터리의 이전 항목은 인덱스에서 제거한다. 중첩 저장소에는 들어가지 않는다.
      const parent = path.dirname(file);
      if (prior && missingDirectory(workspace, parent, visitedDirs)) record(file, "0", "0".repeat(hashLength));
      continue;
    }
    const st = fs.lstatSync(full, { throwIfNoEntry: false });
    const gitlink = staged.get(file) ?? prior;
    if (gitlink?.mode === "160000" && st?.isDirectory()) {
      record(file, gitlink.mode, gitlink.hash);
      continue;
    }
    if (st?.isFile()) {
      regular.push({ file, mode: st.mode & 0o100 ? "100755" : "100644" });
    } else if (st?.isSymbolicLink()) {
      const hash = gitRaw(workspace, ["hash-object", "-w", "--no-filters", "--stdin"], fs.readlinkSync(full, { encoding: "buffer" }), index).trim();
      record(file, "120000", hash);
    } else if (prior) {
      record(file, "0", "0".repeat(hashLength));
    }
  }
  if (regular.length) {
    const input = regular.map(({ file }) => quoteGitPath(file)).join("\n") + "\n";
    const hashes = gitRaw(workspace, ["hash-object", "-w", "--no-filters", "--stdin-paths"], input, index).trim().split("\n");
    if (hashes.length !== regular.length) throw new Error("Git이 모든 파일의 해시를 반환하지 않았습니다");
    regular.forEach(({ file, mode }, i) => record(file, mode, hashes[i]!));
  }
  if (indexInfo.length) {
    // 파일↔폴더 변경을 위해 삭제 항목을 추가 전에 적용한다.
    indexInfo.sort((a, b) => Number(b.startsWith("0 ")) - Number(a.startsWith("0 ")));
    gitRaw(workspace, ["update-index", "-z", "--index-info"], indexInfo.join(""), index);
  }
  return gitRaw(workspace, ["write-tree"], undefined, index).trim();
}

function missingDirectory(workspace: string, dir: string, visited: Map<string, boolean>): boolean {
  const parent = path.dirname(dir);
  if (visited.get(parent) === false) return missingDirectory(workspace, parent, visited);
  return !fs.lstatSync(path.join(workspace, dir), { throwIfNoEntry: false })?.isDirectory();
}

export function commitWorkspace(workspace: string, missionId: string, stepId: string): string {
  if (!fs.lstatSync(workspace, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`clone 작업 폴더가 없습니다: ${workspace}`);
  }
  checkLocalGit(workspace, "clone");
  const hashLength = resetCloneConfig(workspace);
  const ref = `refs/heads/${resultBranch(missionId)}`;
  if (git(workspace, "symbolic-ref", "--quiet", "HEAD") !== ref) {
    throw new Error(`clone에서 결과 브랜치를 체크아웃해야 합니다: ${ref}`);
  }
  const head = git(workspace, "rev-parse", "--verify", ref);
  const temporary = fs.mkdtempSync(path.join(path.dirname(workspace), ".commit-"));
  try {
    const tree = stageTree(workspace, path.join(temporary, "index"), head, hashLength);
    let result = head;
    if (tree !== git(workspace, "rev-parse", `${head}^{tree}`)) {
      const message = `evo: ${missionId} ${stepId}`;
      result = git(workspace, "-c", "user.name=evoroute", "-c", "user.email=evoroute@localhost",
        "commit-tree", tree, "-p", head, "-m", message);
      git(workspace, "update-ref", "-m", message, ref, result, head);
    }
    git(workspace, "read-tree", "--reset", result);
    return result;
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

/**
 * 동시에 일한 단계의 복제본(clone)에서 커밋한 결과를 미션의 작업 폴더(project)에 합친다. 이미 합쳤으면 그대로 둔다.
 * 같은 곳을 다르게 고쳤으면 아무것도 바꾸지 않고 파일 이름과 함께 던진다.
 */
export function mergeWorkspace(project: string, clone: string, missionId: string, stepId: string): string {
  checkLocalGit(project, "clone");
  resetCloneConfig(project);
  const ref = `refs/heads/${resultBranch(missionId)}`;
  if (git(project, "symbolic-ref", "--quiet", "HEAD") !== ref) {
    throw new Error(`clone에서 결과 브랜치를 체크아웃해야 합니다: ${ref}`);
  }
  const ours = git(project, "rev-parse", "--verify", ref);
  const theirs = git(clone, "rev-parse", "--verify", ref);
  git(project, "-c", "gc.auto=0", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--", clone, ref);
  const base = git(project, "merge-base", ours, theirs);
  if (base === theirs) return ours;
  const message = `evo: ${missionId} ${stepId}`;
  const result = base === ours ? theirs : git(project, "-c", "user.name=evoroute", "-c", "user.email=evoroute@localhost",
    "commit-tree", mergeTree(project, ours, theirs), "-p", ours, "-p", theirs, "-m", message);
  git(project, "update-ref", "-m", message, ref, result, ours);
  git(project, "read-tree", "--reset", "-u", result);
  return result;
}

function mergeTree(project: string, ours: string, theirs: string): string {
  try {
    return git(project, "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ours, theirs).split("\0")[0]!;
  } catch (e) {
    const { status, stdout } = e as { status?: number; stdout?: string };
    if (status !== 1 || !stdout) throw e;
    const files = stdout.split("\0").slice(1).filter(Boolean);
    throw new Error(`동시에 일한 다른 단계와 같은 곳을 고쳐 합치지 못했습니다: ${files.join(", ")}`);
  }
}
