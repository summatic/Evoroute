import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { appendEvent, type Db, tx } from "../db/db.js";
import type { Limits } from "../limits.js";
import type { WorkflowDef, WorkflowSource } from "./types.js";
import { validateWorkflow } from "./validate.js";

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** 정의 해시: YAML 원문과 prompt_file 내용(경로순). prompt_file만 바꿔도 해시가 달라진다. */
export function sourceSha(src: WorkflowSource): string {
  const files = Object.keys(src.files).sort().map((k) => [k, src.files[k]]);
  return sha256(JSON.stringify({ yaml: src.yaml, files }));
}

/** YAML 파일과 그 파일이 가리키는 prompt_file(YAML 파일 기준 상대 경로)을 읽는다. 못 읽은 파일은 빠지고 검사기가 거부한다. */
export function readWorkflowFile(file: string): WorkflowSource {
  const abs = path.resolve(file);
  const yaml = fs.readFileSync(abs, "utf8");
  const files: Record<string, string> = Object.create(null) as Record<string, string>;
  let raw: unknown;
  try {
    raw = parse(yaml);
  } catch {
    raw = undefined; // 문법 오류는 검사기가 위치와 함께 보고한다
  }
  const steps = (raw as { steps?: unknown } | undefined)?.steps;
  for (const s of Array.isArray(steps) ? steps : []) {
    const pf = (s as { prompt_file?: unknown } | null)?.prompt_file;
    if (typeof pf !== "string" || Object.hasOwn(files, pf)) continue;
    try {
      files[pf] = fs.readFileSync(path.resolve(path.dirname(abs), pf), "utf8");
    } catch {
      // 검사기가 "읽을 수 없습니다"로 거부한다
    }
  }
  return { yaml, files, sourcePath: abs };
}

export type RegisterResult =
  | { ok: true; id: string; version: number; sha: string; created: boolean; def: WorkflowDef }
  | { ok: false; errors: string[] };

/** 검사하고 workflow_defs에 정의 스냅샷(YAML·prompt_file 내용)과 해시를 저장한다. 같은 (id, version)에 다른 내용은 거부. */
export function registerWorkflow(db: Db, src: WorkflowSource): RegisterResult {
  const v = validateWorkflow(src);
  if (!v.ok) return v;
  const { def } = v;
  const sha = sourceSha(src);
  return tx(db, () => {
    const cur = db.prepare("SELECT sha256 FROM workflow_defs WHERE id=? AND version=?").get(def.id, def.version) as { sha256: string } | undefined;
    if (cur && cur.sha256 !== sha) {
      return { ok: false as const, errors: [`version: '${def.id}' v${def.version}은(는) 이미 다른 내용으로 등록돼 있습니다. version을 올려 주세요`] };
    }
    if (cur) return { ok: true as const, id: def.id, version: def.version, sha, created: false, def };
    appendEvent(db, { type: "workflow.registered", source: "cli", data: { id: def.id, version: def.version, sha, source: src.sourcePath ?? null } });
    db.prepare("INSERT INTO workflow_defs (id, version, yaml, sha256, created_at, files_json, source_path) VALUES (?,?,?,?,?,?,?)")
      .run(def.id, def.version, src.yaml, sha, Date.now(), JSON.stringify(src.files), src.sourcePath ?? null);
    return { ok: true as const, id: def.id, version: def.version, sha, created: true, def };
  });
}

export interface StoredWorkflow {
  def: WorkflowDef;
  src: WorkflowSource;
  sha: string;
}

/** 등록된 정의를 읽는다. version을 주지 않으면 가장 높은 버전. */
export function loadWorkflow(db: Db, id: string, version?: number, settings?: Limits, legacy = false): StoredWorkflow {
  const row = (version === undefined
    ? db.prepare("SELECT * FROM workflow_defs WHERE id=? ORDER BY version DESC LIMIT 1").get(id)
    : db.prepare("SELECT * FROM workflow_defs WHERE id=? AND version=?").get(id, version)) as
    | { yaml: string; sha256: string; files_json: string | null; source_path: string | null }
    | undefined;
  if (!row || id === "adhoc") throw new Error(`등록된 워크플로우가 없습니다: ${id}${version ? ` v${version}` : ""} (evoroute workflow add <파일>)`);
  const src: WorkflowSource = { yaml: row.yaml, files: row.files_json ? (JSON.parse(row.files_json) as Record<string, string>) : {}, ...(row.source_path ? { sourcePath: row.source_path } : {}) };
  const v = validateWorkflow(src, settings, legacy ? "legacy" : "stored");
  if (!v.ok) throw new Error(`저장된 정의를 해석하지 못했습니다: ${v.errors.join("; ")}`);
  return { def: v.def, src, sha: row.sha256 };
}

export function listWorkflows(db: Db): { id: string; version: number; sha256: string; created_at: number; steps: number }[] {
  const rows = db.prepare("SELECT id, version, sha256, created_at, yaml, files_json FROM workflow_defs WHERE id <> 'adhoc' ORDER BY id, version").all() as {
    id: string; version: number; sha256: string; created_at: number; yaml: string; files_json: string | null;
  }[];
  return rows.map((r) => {
    const v = validateWorkflow({ yaml: r.yaml, files: r.files_json ? (JSON.parse(r.files_json) as Record<string, string>) : {} }, undefined, "stored");
    return { id: r.id, version: r.version, sha256: r.sha256, created_at: r.created_at, steps: v.ok ? v.def.steps.length : 0 };
  });
}
