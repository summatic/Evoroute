import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { appendEvent, type Db, tx } from "../db/db.js";
import { APPROVED_EFFECTS_RECONCILE_V11 } from "../db/schema.js";
import { getInteraction } from "../interactions/store.js";
import { INTERACTION_UPDATED, type InteractionView } from "../interactions/types.js";
import { redactIngress } from "../security/redact-ingress.js";
import { enqueueIn } from "../slack/outbox.js";
import { isValidTs } from "../slack/policy.js";
import {
  composeMemoryText,
  MAX_MEMORY_FILE_BYTES,
  MemoryConflictError,
  type MemoryConfig,
  memorySha256,
  memoryDirForCreate,
  readMemoryBytes,
  readMemoryFile,
  safeDir,
  scopedDiskNames,
  syncMemory,
  validMemoryFile,
} from "./store.js";

/**
 * 승인된 메모리 기록(memory.propose)의 파일 적용 거래(mission-12 B09, 리뷰 종합 F05). 기록은 approved_effects 한 행이다(v11 계약).
 *
 *  1. 의도: 결정 트랜잭션 안에서 파일의 현재 해시가 기준(base)·결과(final) 가운데 하나인지 확인하고, 행을 만든 뒤(queued)
 *     실행권을 잡는다(started, owner, attempt). 이 커밋이 끝나야 파일을 건드린다. 기준도 결과도 아니면 의도를 남기지 않고
 *     MemoryConflictError를 던져 결정을 롤백한다(카드는 닫히고 재제안을 안내한다).
 *  2. 교체: 커밋 뒤 BEGIN IMMEDIATE 쓰기 잠금 안에서 행·승인을 다시 확인하고, 파일 해시를 다시 판정해 임시 파일을 쓰고
 *     rename으로 원자 교체한다. 같은 잠금 안에서 영수증(succeeded, result_sha256)과 옛 영수증(memory_writes)·카드 메모·
 *     capability.executed를 남긴다. 영수증 쓰기가 실패하면 그 트랜잭션만 롤백되어 행은 started로 남고 파일은 final이다.
 *  3. 판정(교체 직전과 재시작 복구 모두 같은 규칙): 현재 해시 = final이면 이미 적용됨(영수증만 마저 쓴다),
 *     = base면 미적용(교체한다), 둘 다 아니면 독립 편집 충돌이다(덮어쓰지 않고 failed·conflict로 닫고 안내한다).
 *     없는 파일은 빈 내용으로 본다. 해시는 원시 바이트(BOM·줄 끝 그대로)로 계산하고 결과 본문은 composeMemoryText로만 만든다.
 *  4. 협력 작성자(이 코드 경로의 다른 승인·복구·로컬 삭제)는 모두 같은 SQLite 쓰기 잠금 안에서 재확인 후 파일을 바꾸므로
 *     프로세스가 달라도 직렬화된다. 비협력 편집(에디터로 직접 고침·삭제)은 잠금 밖이라 해시 비교로만 감지한다(G2):
 *     교체 직전 재확인과 rename 사이의 아주 짧은 틈, 그리고 파일이 정확히 base로 되돌아간 경우(ABA)는 구별하지 못한다.
 *  5. 파일을 바꾸기 전 I/O 실패(임시 파일·rename)는 파일이 base 그대로인 것을 확인한 뒤에만 started→queued로 반납하고
 *     memory_failures에 백오프를 적는다. 데몬 ops 틱이 다시 적용한다. MAX_IO_ATTEMPTS번째 실패는 failed·io_error.
 */

export const MEMORY_EFFECT = "memory.propose";
/** 다른 실행자가 잡은 started 행을 틱 복구가 버려진 것으로 보는 나이. 적용 한 번은 잠금 안에서 밀리초 단위로 끝난다. */
export const MEMORY_STALE_STARTED_MS = 5 * 60_000;
export const MEMORY_MAX_IO_ATTEMPTS = 10;
/** 결정된 지 이만큼 지난 건의 복구 결과는 멘션 없이 카드만 고친다(첫 기동에 오래된 안내가 한꺼번에 나가지 않게). */
export const MEMORY_NOTICE_MAX_AGE_MS = 24 * 60 * 60_000;
const RECOVERY_LIMIT = 20;

/** 이 프로세스의 실행자 이름(불투명). claim 때만 정해지고 그 행에서 바뀌지 않는다. */
const PROCESS_OWNER = `memory:${process.pid}:${randomUUID().slice(0, 8)}`;
export function memoryApplyOwner(): string {
  return PROCESS_OWNER;
}

export interface MemoryApplyTicket {
  kind: "memory_apply";
  interactionId: string;
  file: string;
  owner: string;
  attempt: number;
  /** 의도 기록 때 확인한 폴더 실경로(같은 동기 호출 안에서만 다시 쓴다) */
  dir: string;
}

export type MemoryEffectStatus = "queued" | "started" | "succeeded" | "failed" | "unknown";

export interface MemoryApplyOutcome {
  interactionId: string;
  file: string;
  status: MemoryEffectStatus;
  /**
   * failed 사유(conflict·io_error·not_approved·invalid_input·out_of_scope·verify_failed) 또는 미종결 사유
   * (receipt_failed: 잠금 안의 판정·영수증 쓰기가 롤백됨 · claim_lost · deferred: 바깥 트랜잭션 안 · memory_disabled)
   */
  code?: string;
  /** 이 호출이 영수증까지 마쳤다 */
  applied: boolean;
  note: string;
}

export function isMemoryApplyTicket(value: unknown): value is MemoryApplyTicket {
  return !!value && typeof value === "object" && (value as { kind?: unknown }).kind === "memory_apply";
}

interface EffectRow {
  interaction_id: string;
  status: MemoryEffectStatus;
  attempt: number;
  owner: string | null;
  file: string;
  base_sha256: string | null;
  final_sha256: string;
  started_at: number | null;
  created_at: number;
}

const loadRow = (db: Db, id: string) =>
  db.prepare(`SELECT interaction_id,status,attempt,owner,file,base_sha256,final_sha256,started_at,created_at
    FROM approved_effects WHERE interaction_id=? AND name='memory.propose'`).get(id) as EffectRow | undefined;

const inScope = (cfg: MemoryConfig, file: string) => validMemoryFile(file) && cfg.scopes.some((s) => s.normalize("NFC") === file);

export const memoryNotes = {
  applying: (file: string) => `메모리 기록 승인됨 · 적용 중: ${file}`,
  succeeded: (file: string) => `메모리 기록 완료: ${file}`,
  pending: (file: string) => `메모리 기록 승인됨 · 적용 확인 대기: ${file}`,
  retry: (file: string) => `메모리 기록 승인됨 · 파일 적용 재시도 대기: ${file}`,
  failed(file: string, code: string, uncertain = false): string {
    switch (code) {
      case "conflict": return uncertain
        ? `메모리 기록이 적용됐는지 확인할 수 없습니다. 파일을 확인하고 내용이 빠졌으면 다시 제안해 주세요: ${file}`
        : `승인 당시의 파일 내용을 확인할 수 없어 기록을 중단했습니다. 파일을 확인하고 다시 제안해 주세요: ${file}`;
      case "receipt_failed": return `메모리 기록의 적용 결과를 저장하지 못해 자동 확인을 중단했습니다. 파일을 확인하고 내용이 빠졌으면 다시 제안해 주세요: ${file}`;
      case "io_error": return `메모리 파일 기록이 계속 실패해 중단했습니다. 폴더의 쓰기 권한과 남은 공간을 확인한 뒤 다시 제안해 주세요: ${file}`;
      case "not_approved": return `승인을 확인할 수 없어 기록을 중단했습니다. 카드 상태를 확인하고 필요하면 다시 제안해 주세요: ${file}`;
      case "invalid_input": return `승인 카드와 기록할 내용이 일치하지 않습니다. 파일명과 내용을 확인하고 다시 제안해 주세요: ${file}`;
      case "out_of_scope": return `현재 쓰기가 허용되지 않은 파일입니다. 메모리 설정의 허용 파일 목록을 확인하고 다시 제안해 주세요: ${file}`;
      case "verify_failed": return `기록할 내용이 승인 결과와 일치하지 않거나 파일 크기 한도를 넘습니다. 파일과 추가할 내용을 확인하고 다시 제안해 주세요: ${file}`;
      default: return `처리가 종료된 메모리 기록입니다. 파일과 카드 상태를 확인하고 필요하면 다시 제안해 주세요: ${file}`;
    }
  },
};

/**
 * 결정 트랜잭션 안에서 부른다: 승인 입력은 호출자가 검증했다. 파일을 판정하고 의도 행을 만들어 실행권을 잡는다.
 * 파일은 바꾸지 않는다. 이 트랜잭션이 커밋된 뒤 completeMemoryApply(또는 finishMemoryApproval)로 교체한다.
 */
export function beginMemoryApplyIn(db: Db, cfg: MemoryConfig, p: {
  interactionId: string; file: string; text: string; baseHash: string; finalHash: string; owner?: string; now?: number;
}): MemoryApplyTicket {
  if (!db.isTransaction) throw new Error("메모리 적용 의도는 결정 트랜잭션 안에서만 기록합니다");
  const file = p.file.normalize("NFC");
  if (!cfg.enabled) throw new Error("메모리 기능이 꺼져 있습니다");
  if (!inScope(cfg, file)) throw new Error("메모리 쓰기 범위 오류");
  const dir = memoryDirForCreate(db, cfg.dir);
  const current = readMemoryFile(dir, scopedDiskNames(dir, [file]).get(file) ?? file);
  const currentHash = memorySha256(current?.bytes ?? "");
  if (currentHash !== p.baseHash && currentHash !== p.finalHash) throw new MemoryConflictError();
  if (currentHash === p.baseHash) {
    const next = composeMemoryText(current?.text, p.text);
    if (memorySha256(next) !== p.finalHash || Buffer.byteLength(next) > MAX_MEMORY_FILE_BYTES) throw new Error("메모리 쓰기 검증 실패");
  }
  const now = p.now ?? Date.now();
  const owner = p.owner ?? PROCESS_OWNER;
  // 옛 코드가 events·memory_writes에만 남긴 진행을 claim과 같은 쓰기 트랜잭션에서 먼저 따라잡는다(v11 계약).
  db.exec(APPROVED_EFFECTS_RECONCILE_V11);
  const inserted = db.prepare(`INSERT INTO approved_effects(interaction_id,name,status,attempt,owner,file,base_sha256,final_sha256,created_at,updated_at)
    VALUES(?,'memory.propose','queued',0,NULL,?,?,?,?,?) ON CONFLICT(interaction_id) DO NOTHING`)
    .run(p.interactionId, file, p.baseHash, p.finalHash, now, now);
  if (Number(inserted.changes) !== 1) throw new Error("메모리 적용 기록이 이미 있습니다");
  const claimed = db.prepare(`UPDATE approved_effects SET status='started', attempt=attempt+1, owner=?, started_at=?, updated_at=?
    WHERE interaction_id=? AND status='queued'`).run(owner, now, now, p.interactionId);
  if (Number(claimed.changes) !== 1) throw new Error("메모리 적용 실행권을 잡지 못했습니다");
  return { kind: "memory_apply", interactionId: p.interactionId, file, owner, attempt: 1, dir };
}

/** 의도 커밋 뒤: 잡은 실행권으로 파일을 교체하고 영수증을 쓴다. 효과 실패는 던지지 않고 결과로 돌려준다. */
export function completeMemoryApply(db: Db, cfg: MemoryConfig, ticket: MemoryApplyTicket, now = Date.now()): MemoryApplyOutcome {
  return settle(db, cfg, ticket.interactionId, ticket.file, { kind: "own", owner: ticket.owner, attempt: ticket.attempt }, now, ticket.dir);
}

/**
 * 교체·영수증 트랜잭션을 커밋한 뒤 별도 쓰기 트랜잭션에서 잠금을 잡고 검색 인덱스를 갱신한다.
 * 인덱싱 실패는 결과를 바꾸지 않고 메모에만 남는다.
 */
export function finishMemoryApproval(db: Db, cfg: MemoryConfig, ticket: MemoryApplyTicket, now = Date.now()):
  MemoryApplyOutcome & { result: Record<string, unknown> } {
  const outcome = completeMemoryApply(db, cfg, ticket, now);
  let indexed = outcome.status === "succeeded";
  if (outcome.status === "succeeded") {
    try { tx(db, () => syncMemory(db, cfg, false)); } catch { indexed = false; }
    if (!indexed) {
      outcome.note = `${outcome.note} (검색 인덱스 갱신 대기)`;
      try { tx(db, () => setNote(db, ticket.interactionId, outcome.note, now)); } catch { /* 메모는 다음 복구·조회에서 다시 쓴다 */ }
    }
  }
  return {
    ...outcome,
    result: { file: outcome.file, applied: outcome.status === "succeeded", indexed, status: outcome.status, ...(outcome.code ? { code: outcome.code } : {}) },
  };
}

export interface MemoryRecoveryOptions {
  now?: number;
  /** 이 실행자의 이름(기본: 이 프로세스) */
  owner?: string;
  /** 다른 실행자의 started 행도 나이와 관계없이 본다(데몬 기동: 이전 실행자는 이미 끝났다) */
  foreign?: boolean;
  staleMs?: number;
  limit?: number;
}

/**
 * 재시작·틱 복구: 종결되지 않은 메모리 적용을 기준·결과 해시로 판정한다. started 행은 이 프로세스 것, foreign, 또는
 * staleMs보다 오래된 것만 본다. started와 queued 모두 memory_failures.next_at을 지킨다. 메모리가 꺼져 있으면 아무것도 바꾸지 않는다.
 */
export function recoverMemoryEffects(db: Db, cfg: MemoryConfig, o: MemoryRecoveryOptions = {}): MemoryApplyOutcome[] {
  if (!cfg.enabled || db.isTransaction) return [];
  const now = o.now ?? Date.now();
  const owner = o.owner ?? PROCESS_OWNER;
  // 기동 때는 옛 코드가 events·memory_writes에만 남긴 진행을 먼저 따라잡는다(v11 계약). 이 정산은 이미 있는 메모리 행을
  // 바꾸지 않으므로(없는 행만 succeeded로 만든다) 아래 행별 재claim 트랜잭션에서는 다시 돌리지 않는다.
  if (o.foreign) tx(db, () => db.exec(APPROVED_EFFECTS_RECONCILE_V11));
  const staleBefore = now - (o.staleMs ?? MEMORY_STALE_STARTED_MS);
  const rows = db.prepare(`SELECT e.interaction_id, e.file FROM approved_effects e
    LEFT JOIN memory_failures f ON f.interaction_id = e.interaction_id
    WHERE e.name='memory.propose' AND (f.next_at IS NULL OR f.next_at<=?) AND (
      (e.status='started' AND (? OR e.owner=? OR e.started_at<=?))
      OR e.status='queued')
    ORDER BY e.created_at, e.interaction_id LIMIT ?`)
    .all(now, o.foreign ? 1 : 0, owner, staleBefore, Math.max(1, Math.min(o.limit ?? RECOVERY_LIMIT, 100))) as { interaction_id: string; file: string }[];
  const out = rows.map((r) => settle(db, cfg, r.interaction_id, r.file, { kind: "recover", owner, staleBefore: o.foreign ? Infinity : staleBefore }, now));
  // 복구는 승인 응답 경로 밖(데몬 기동·틱)이다: 적용을 마친 건이 있으면 검색 인덱스도 여기서 맞춘다. 실패는 다음 검색이 고친다.
  if (out.some((r) => r.applied && r.status === "succeeded")) {
    try { tx(db, () => syncMemory(db, cfg, false)); } catch { /* next search re-indexes */ }
  }
  return out;
}

type Mode = { kind: "own"; owner: string; attempt: number } | { kind: "recover"; owner: string; staleBefore: number };

function settle(db: Db, cfg: MemoryConfig, id: string, file: string, mode: Mode, now: number, dirHint?: string): MemoryApplyOutcome {
  // 바깥 트랜잭션 안에서는 의도가 아직 커밋되지 않았을 수 있다: 파일을 건드리지 않고 복구에 맡긴다.
  if (db.isTransaction) return { interactionId: id, file, status: "started", code: "deferred", applied: false, note: memoryNotes.pending(file) };
  const pending = (status: MemoryEffectStatus, code: string): MemoryApplyOutcome =>
    ({ interactionId: id, file, status, code, applied: false, note: memoryNotes.pending(file) });
  let attempted: EffectRow | undefined;
  let attempts = 0;
  const failureCount = () => db.prepare("SELECT attempts,next_at FROM memory_failures WHERE interaction_id=?").get(id) as
    { attempts: number; next_at: number } | undefined;
  const closeReceiptFailure = (row: EffectRow) =>
    failEffect(db, row, getInteraction(db, id), "receipt_failed", true, mode.kind === "recover", now);
  try {
    return tx(db, () => {
      const row = loadRow(db, id);
      if (!row) throw new Error("메모리 적용 기록이 없습니다");
      if (row.status === "succeeded") return { interactionId: id, file, status: row.status, applied: false, note: memoryNotes.succeeded(file) };
      if (row.status === "failed" || row.status === "unknown")
        return { ...pending(row.status, "closed"), note: memoryNotes.failed(file, "closed") };
      if (mode.kind === "own" && !(row.status === "started" && row.owner === mode.owner && row.attempt === mode.attempt))
        return pending(row.status, "claim_lost");
      if (mode.kind === "recover" && row.status === "started" && row.owner !== mode.owner && row.started_at! > mode.staleBefore)
        return pending(row.status, "claim_lost");
      if (!cfg.enabled) return pending(row.status, "memory_disabled");
      const prior = failureCount();
      if (prior && now < prior.next_at) return pending(row.status, "backoff");
      attempted = row;
      attempts = prior?.attempts ?? 0;
      if (attempts >= MEMORY_MAX_IO_ATTEMPTS) return closeReceiptFailure(row);
      return settleIn(db, cfg, row, mode, now, attempts + 1, dirHint);
    });
  } catch {
    // 영수증 쓰기나 COMMIT 자체가 실패하면 파일은 이미 바뀌었을 수 있다. 롤백된 실행권을 재확인하고 백오프를 따로 커밋한다.
    const original = attempted;
    if (!original) return pending("started", "receipt_failed");
    const count = Math.min(attempts + 1, MEMORY_MAX_IO_ATTEMPTS);
    try {
      const outcome = tx(db, () => {
        const row = loadRow(db, id);
        const prior = failureCount();
        if (!row || row.status !== original.status || row.attempt !== original.attempt || row.owner !== original.owner ||
            (prior?.attempts ?? 0) !== attempts || (prior && prior.next_at > now))
          return pending(row?.status ?? original.status, "claim_lost");
        recordRetry(db, id, count, now, Math.min(300_000, 30_000 * 2 ** (count - 1)));
        try { setNote(db, id, memoryNotes.pending(file), now); } catch { /* 카드 오류가 백오프를 되돌리지 않게 한다. */ }
        return pending(row.status, "receipt_failed");
      });
      if (outcome.code === "receipt_failed" && count === MEMORY_MAX_IO_ATTEMPTS && attempts < count) {
        // 종결 안내도 실패할 수 있다. 이미 저장한 한도와 시각에 따라 다음에는 종결만 다시 시도한다.
        return tx(db, () => closeReceiptFailure(original));
      }
      return outcome;
    } catch {
      return pending(original.status, "receipt_failed");
    }
  }
}

/** approved_effects 행과 승인 카드가 같은 기록을 가리키는지 다시 확인한다(승인 아님·변조면 파일을 건드리지 않는다). */
function approvedIntent(ix: InteractionView | null, row: EffectRow): { text: string } | { error: string } {
  if (!ix || ix.kind !== "approve" || ix.target_kind !== "capability" || ix.status !== "answered" ||
    ix.answer?.action !== "approve" || ix.payload.meta?.name !== MEMORY_EFFECT) return { error: "not_approved" };
  const meta = ix.payload.meta;
  const input = meta.input as { file?: unknown; text?: unknown } | undefined;
  if (!input || typeof input.file !== "string" || typeof input.text !== "string") return { error: "invalid_input" };
  const preview = JSON.stringify(input);
  if (ix.payload.text !== preview || meta.inputHash !== createHash("sha256").update(preview).digest("hex") ||
    redactIngress(input.text, { max: 2000 }).text !== input.text || input.file.normalize("NFC") !== row.file ||
    meta.memoryBaseHash !== row.base_sha256 || meta.memoryFinalHash !== row.final_sha256) return { error: "invalid_input" };
  return { text: input.text };
}

function recordRetry(db: Db, id: string, attempts: number, now: number, delay: number): void {
  db.prepare(`INSERT INTO memory_failures(interaction_id,attempts,next_at) VALUES(?,?,?)
    ON CONFLICT(interaction_id) DO UPDATE SET attempts=excluded.attempts,next_at=excluded.next_at`).run(id, attempts, now + delay);
}

function failEffect(db: Db, row: EffectRow, ix: InteractionView | null, code: string, maybeApplied: boolean, notify: boolean, now: number): MemoryApplyOutcome {
  const { interaction_id: id, file } = row;
  const changed = db.prepare(`UPDATE approved_effects SET status='failed', code=?, finished_at=?, notified_at=?, updated_at=?
    WHERE interaction_id=? AND status=? AND attempt=? AND owner IS ?`)
    .run(code, now, now, now, id, row.status, row.attempt, row.owner);
  if (Number(changed.changes) !== 1) throw new Error("메모리 적용 실행권을 잃었습니다");
  const note = memoryNotes.failed(file, code, maybeApplied);
  closeIn(db, ix, id, { file, applied: false, status: "failed", code }, note, notify, now);
  return { interactionId: id, file, status: "failed", applied: false, note, code };
}

function settleIn(db: Db, cfg: MemoryConfig, row: EffectRow, mode: Mode, now: number, attempts: number, dirHint?: string): MemoryApplyOutcome {
  const { interaction_id: id, file } = row;
  const ix = getInteraction(db, id);
  const intent = approvedIntent(ix, row);
  const notify = mode.kind === "recover";
  const finishFailed = (current: EffectRow, code: string, maybeApplied = false) =>
    failEffect(db, current, ix, code, maybeApplied, notify, now);
  // 승인 검증이 실패해도 이전 시도가 남긴 민감한 임시 파일은 먼저 정리한다.
  try {
    const cleanupDir = safeDir(cfg.dir);
    for (let n = 1; n <= row.attempt + 1; n++) removeQuietly(path.join(cleanupDir, tempName(id, n)));
  } catch { /* 폴더가 없거나 접근할 수 없으면 뒤의 판정이 처리한다. */ }
  if ("error" in intent) return finishFailed(row, intent.error);
  // 실행권: own은 이미 쥐고 있다. recover는 queued를 잡거나, started를 반납(파일이 base임을 잠금 안에서 확인한 뒤)하고 다시 잡는다.
  const claim = (current: EffectRow): EffectRow => {
    if (current.status === "started") {
      const released = db.prepare(`UPDATE approved_effects SET status='queued', updated_at=?
        WHERE interaction_id=? AND status='started' AND attempt=? AND owner IS ?`).run(now, id, current.attempt, current.owner);
      if (Number(released.changes) !== 1) throw new Error("메모리 적용 실행권을 잃었습니다");
    }
    const claimed = db.prepare(`UPDATE approved_effects SET status='started', attempt=attempt+1, owner=?, started_at=?, updated_at=?
      WHERE interaction_id=? AND status='queued'`).run(mode.owner, now, now, id);
    if (Number(claimed.changes) !== 1) throw new Error("메모리 적용 실행권을 잡지 못했습니다");
    return loadRow(db, id)!;
  };
  const finishSucceeded = (current: EffectRow, resultHash: string) => {
    if (current.status !== "started") current = claim(current);
    const changed = db.prepare(`UPDATE approved_effects SET status='succeeded', result_sha256=?, code=NULL, finished_at=?, notified_at=?, updated_at=?
      WHERE interaction_id=? AND status='started' AND attempt=? AND owner=?`)
      .run(resultHash, now, now, now, id, current.attempt, current.owner);
    if (Number(changed.changes) !== 1) throw new Error("메모리 적용 실행권을 잃었습니다");
    // 행 상태를 먼저 바꾼 뒤에만 옛 영수증·이벤트를 남긴다(v11 정산 계약).
    db.prepare("INSERT INTO memory_writes(interaction_id,file,sha256,created_at) VALUES(?,?,?,?) ON CONFLICT(interaction_id) DO NOTHING")
      .run(id, file, resultHash, now);
    const note = memoryNotes.succeeded(file);
    closeIn(db, ix, id, { file, applied: true, status: "succeeded" }, note, notify, now);
    return { interactionId: id, file, status: "succeeded" as const, applied: true, note };
  };
  const releaseForRetry = (current: EffectRow) => {
    if (attempts >= MEMORY_MAX_IO_ATTEMPTS) return finishFailed(current, "io_error");
    const released = db.prepare(`UPDATE approved_effects SET status='queued', updated_at=?
      WHERE interaction_id=? AND status='started' AND attempt=? AND owner=?`).run(now, id, current.attempt, current.owner);
    if (Number(released.changes) !== 1) throw new Error("메모리 적용 실행권을 잃었습니다");
    const delay = attempts < 2 ? 0 : Math.min(60_000, 1000 * 2 ** (attempts - 2));
    recordRetry(db, id, attempts, now, delay);
    const note = memoryNotes.retry(file);
    setNote(db, id, note, now);
    return { interactionId: id, file, status: "queued" as const, applied: false, note, code: "io_error" };
  };

  // queued claim도 교체 뒤 커밋 전에 중단되면 롤백되어 queued로 남는다.
  const previousWritePossible = notify;
  let dir: string;
  let diskName: string;
  try {
    dir = safeDir(cfg.dir);
    if (dirHint && dir !== dirHint) throw new Error("메모리 폴더 변경");
    diskName = scopedDiskNames(dir, [file]).get(file) ?? file;
  } catch { return finishFailed(row, "conflict", previousWritePossible); }
  const target = path.join(dir, diskName);
  const snapshot = () => {
    try {
      if (safeDir(cfg.dir) !== dir) return null;
      const data = readMemoryBytes(dir, diskName);
      return { data, hash: memorySha256(data?.bytes ?? "") };
    } catch { return null; }
  };
  const current = snapshot();
  if (!current) return finishFailed(row, "conflict", previousWritePossible);
  const currentHash = current.hash;
  if (currentHash === row.final_sha256) return finishSucceeded(row, currentHash);
  // 복구가 이전 시도의 started 행을 볼 때는 그 시도가 교체까지 했을 수 있다: 충돌이면 '적용 여부 확인 불가'로 안내한다.
  if (currentHash !== row.base_sha256) return finishFailed(row, "conflict", previousWritePossible);
  if (!inScope(cfg, file)) return finishFailed(row, "out_of_scope");
  const next = composeMemoryText(current.data?.bytes.toString("utf8"), intent.text);
  if (memorySha256(next) !== row.final_sha256 || Buffer.byteLength(next) > MAX_MEMORY_FILE_BYTES) return finishFailed(row, "verify_failed");
  if (mode.kind === "recover") row = claim(row);
  const tmp = path.join(dir, tempName(id, row.attempt));
  let renameAttempted = false;
  try {
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      fs.writeFileSync(fd, next, "utf8");
      if (current.data && process.platform !== "win32") fs.fchmodSync(fd, current.data.mode);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    // 교체 직전 재확인: 잠금 밖의 편집·삭제를 여기서 마지막으로 잡는다.
    if (snapshot()?.hash !== row.base_sha256) {
      removeQuietly(tmp);
      return finishFailed(row, "conflict");
    }
    renameAttempted = true;
    fs.renameSync(tmp, target);
    try {
      const dirFd = fs.openSync(dir, fs.constants.O_RDONLY);
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* directory fsync is unavailable on some filesystems */ }
  } catch {
    removeQuietly(tmp);
    // 기준 해시를 확인한 경우에만 반납한다.
    const after = snapshot()?.hash;
    if (after === row.base_sha256) return releaseForRetry(row);
    if (after !== row.final_sha256) return finishFailed(row, "conflict", renameAttempted);
  }
  const done = snapshot()?.hash;
  if (done !== row.final_sha256) return finishFailed(row, "conflict", true);
  return finishSucceeded(row, done);
}

function tempName(id: string, attempt: number): string {
  return `.memory-${createHash("sha256").update(id).digest("hex").slice(0, 16)}-${attempt}.tmp`;
}

function removeQuietly(file: string): void {
  try { fs.unlinkSync(file); } catch { /* already removed */ }
}

function setNote(db: Db, id: string, note: string, now: number): void {
  const ix = getInteraction(db, id);
  if (!ix || ix.status !== "answered" || !ix.answer || ix.answer.note === note) return;
  db.prepare("UPDATE interactions SET answer_json=?, updated_at=? WHERE id=? AND status='answered'")
    .run(JSON.stringify({ ...ix.answer, note }), now, id);
}

/** 종결 기록: 카드 메모, 옛 소비자용 capability.executed, 백오프 정리. 복구가 닫은 건은 카드를 고치고 한 번 안내한다. */
function closeIn(db: Db, ix: InteractionView | null, id: string, result: Record<string, unknown>, note: string, notify: boolean, now: number): void {
  db.prepare("DELETE FROM memory_failures WHERE interaction_id=?").run(id);
  setNote(db, id, note, now);
  appendEvent(db, { type: "capability.executed", source: "daemon", data: { interactionId: id, name: MEMORY_EFFECT, result }, at: now });
  if (!notify || !ix) return;
  appendEvent(db, { type: INTERACTION_UPDATED, source: "daemon", data: { interactionId: id }, at: now });
  if (!ix.slack_channel || !ix.decided_by) return;
  if (ix.decided_at !== null && now - ix.decided_at > MEMORY_NOTICE_MAX_AGE_MS) return;
  const threadTs = isValidTs(ix.payload.threadTs) ? ix.payload.threadTs : ix.slack_ts;
  if (!isValidTs(threadTs)) return;
  const seq = appendEvent(db, { type: "memory.apply.notice", source: "daemon", data: { interactionId: id, status: result.status, ...(result.code ? { code: result.code } : {}) }, at: now });
  enqueueIn(db, null, { kind: "mention", channel: ix.slack_channel, user: ix.decided_by, threadTs, text: `<@${ix.decided_by}> ${note} (${id})`, src: seq }, now);
}
