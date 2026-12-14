import { appendEvent, type Db } from "../db/db.js";
import { sha256 } from "../workflow/registry.js";
import type { StoredWorkflow } from "../workflow/registry.js";

/**
 * 정책 묶음(설계 5.3·7장 policy_bundles). 미션을 시작할 때 라우팅 정책(지금은 사다리)·분류기·워크플로우 YAML·단계 프롬프트의
 * 해시를 묶어 고정한다. 내용이 같으면 같은 id라 행을 다시 만들지 않는다. 트랜잭션 안에서 부른다.
 */

export interface BundleManifest {
  router: { kind: "ladder"; ladder: string[] };
  classifier: "none";
  workspaceIsolation?: true;
  workflow: { id: string; version: number; sha256: string; yaml_sha256: string };
  /** 단계 id → 프롬프트 원문(prompt_file이면 파일 내용) 해시 */
  prompts: Record<string, { sha256: string; prompt_file?: string }>;
}

export function buildManifest(wf: StoredWorkflow, ladder: string[]): BundleManifest {
  const prompts = Object.create(null) as BundleManifest["prompts"];
  for (const s of wf.def.steps) {
    prompts[s.id] = { sha256: sha256(s.promptTemplate), ...(s.prompt_file ? { prompt_file: s.prompt_file } : {}) };
  }
  return {
    router: { kind: "ladder", ladder },
    classifier: "none",
    workspaceIsolation: true,
    workflow: { id: wf.def.id, version: wf.def.version, sha256: wf.sha, yaml_sha256: sha256(wf.src.yaml) },
    prompts,
  };
}

export function ensureBundle(db: Db, manifest: BundleManifest, missionId: string): string {
  const manifestJson = JSON.stringify(manifest);
  const routerSha = sha256(JSON.stringify(manifest.router));
  const classifierSha = sha256(JSON.stringify(manifest.classifier));
  const workflowsSha = manifest.workflow.yaml_sha256;
  const promptsSha = sha256(JSON.stringify(Object.keys(manifest.prompts).sort().map((k) => [k, manifest.prompts[k]!.sha256])));
  const id = `b_${sha256(manifestJson).slice(0, 16)}`;
  const exists = db.prepare("SELECT 1 FROM policy_bundles WHERE id=?").get(id);
  if (!exists) {
    appendEvent(db, { missionId, type: "bundle.created", source: "engine", data: { id, routerSha, classifierSha, workflowsSha, promptsSha } });
    db.prepare(
      "INSERT INTO policy_bundles (id, router_sha, classifier_sha, workflows_sha, prompts_sha, manifest_json) VALUES (?,?,?,?,?,?)",
    ).run(id, routerSha, classifierSha, workflowsSha, promptsSha, manifestJson);
  }
  return id;
}

export function readManifest(db: Db, bundleId: string): BundleManifest {
  const row = db.prepare("SELECT manifest_json FROM policy_bundles WHERE id=?").get(bundleId) as { manifest_json: string } | undefined;
  if (!row) throw new Error(`정책 묶음 없음: ${bundleId}`);
  return JSON.parse(row.manifest_json) as BundleManifest;
}
