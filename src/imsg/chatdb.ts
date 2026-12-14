import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { decodeAttributedBody } from "./attributed-body.js";
import { normalizeAddress } from "./contacts.js";

/**
 * macOS Messages `chat.db` 읽기 전용 리더(mission-8 imsg-bridge). 이 모듈은 imsg-bridge 프로세스만 연다:
 * 데몬·에이전트는 chat.db를 열지 않는다(Full Disk Access 분리).
 *
 *  - SQLITE_OPEN_READONLY(`readOnly: true`)로 열고 `PRAGMA query_only=ON`까지 걸어 어떤 쓰기도 하지 않는다.
 *  - `message.ROWID > cursor` 순으로 읽는다. 커서는 브리지 상태 파일에만 둔다(chat.db에 쓰지 않음).
 *  - 본문은 `message.text`, 비어 있으면 `message.attributedBody`(typedstream)에서 꺼낸다.
 *  - `message.date`는 2001-01-01 기준이며 macOS 10.13부터 나노초, 그 전은 초다. 값의 크기로 가린다.
 *  - 탭백·편집 표식 같은 연관 메시지(associated_message_type ≠ 0)와 그룹 이벤트(item_type ≠ 0)는 본문이 아니라 건너뛴다.
 */

/** 2001-01-01T00:00:00Z의 unix ms */
export const APPLE_EPOCH_MS = 978_307_200_000;
/** 이보다 큰 date 값은 나노초(1e11초 ≈ 3170년) */
const NANO_THRESHOLD = 100_000_000_000n;

export function appleDateToUnixMs(raw: number | bigint | string | null | undefined): number {
  if (raw === null || raw === undefined || raw === "") return 0;
  let v: bigint;
  try {
    v = typeof raw === "bigint" ? raw : BigInt(typeof raw === "number" ? Math.trunc(raw) : String(raw).trim().split(".")[0]!);
  } catch {
    return 0;
  }
  const abs = v < 0n ? -v : v;
  const ms = abs > NANO_THRESHOLD ? v / 1_000_000n : v * 1_000n;
  return Number(ms) + APPLE_EPOCH_MS;
}

export interface ChatMessage {
  rowid: number;
  guid: string;
  /** text 또는 attributedBody에서 꺼낸 본문. 없으면 null(첨부만 있는 문자 등) */
  text: string | null;
  isFromMe: boolean;
  /** unix ms */
  receivedAt: number;
  /** 발신자 handle(전화번호·이메일). 없으면 null */
  sender: string | null;
  chatGuid: string | null;
  /** iMessage·SMS 등 */
  service: string | null;
  /** 탭백·그룹 이벤트처럼 본문이 아닌 행 */
  ignorable: boolean;
}

/** 브리지가 쓰는 chat.db 읽기 면. 테스트는 같은 모양의 가짜를 넣을 수 있다. */
export interface ChatSource {
  maxRowid(): number;
  readAfter(cursor: number, limit: number): ChatMessage[];
  /** 브리지가 보낸 답장이 chat.db에 기록됐는지(같은 상대·같은 본문 해시·since 이후 is_from_me=1). 찾으면 guid */
  findSent(recipient: string, bodySha256: string, sinceUnixMs: number): string | null;
  close(): void;
}

export function bodyHash(body: string): string {
  return createHash("sha256").update(body.normalize("NFC")).digest("hex");
}

/** unix ms → chat.db date 비교값(나노초). since 비교에만 쓴다 */
function unixMsToAppleNanos(ms: number): bigint {
  return BigInt(Math.max(0, Math.trunc(ms - APPLE_EPOCH_MS))) * 1_000_000n;
}

export class ChatDb implements ChatSource {
  private readonly db: DatabaseSync;
  private readonly cols: Set<string>;

  constructor(readonly file: string) {
    // SQLITE_OPEN_READONLY. chat.db 파일·WAL에 쓰지 않는다.
    this.db = new DatabaseSync(file, { readOnly: true });
    try {
      this.db.exec("PRAGMA query_only = ON");
      this.db.exec("PRAGMA busy_timeout = 2000");
      const cols = this.db.prepare("SELECT name FROM pragma_table_info('message')").all() as { name: string }[];
      this.cols = new Set(cols.map((c) => c.name));
      for (const need of ["guid", "text", "is_from_me", "date", "handle_id"]) {
        if (!this.cols.has(need)) throw new Error(`chat.db message 표에 ${need} 열이 없습니다(Messages chat.db가 아닙니다)`);
      }
    } catch (e) {
      this.db.close();
      throw e;
    }
  }

  maxRowid(): number {
    const r = this.db.prepare("SELECT coalesce(max(ROWID), 0) AS n FROM message").get() as { n: number };
    return Number(r.n);
  }

  readAfter(cursor: number, limit: number): ChatMessage[] {
    const has = (c: string) => this.cols.has(c);
    const sql = `
      SELECT m.ROWID AS rowid, m.guid AS guid, m.text AS text,
        ${has("attributedBody") ? "m.attributedBody" : "NULL"} AS body_blob,
        m.is_from_me AS is_from_me, CAST(m.date AS TEXT) AS date_raw,
        ${has("service") ? "m.service" : "NULL"} AS service,
        ${has("associated_message_type") ? "coalesce(m.associated_message_type, 0)" : "0"} AS assoc,
        ${has("item_type") ? "coalesce(m.item_type, 0)" : "0"} AS item_type,
        h.id AS sender,
        (SELECT c.guid FROM chat_message_join j JOIN chat c ON c.ROWID = j.chat_id WHERE j.message_id = m.ROWID ORDER BY c.ROWID LIMIT 1) AS chat_guid
      FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id
      WHERE m.ROWID > ? ORDER BY m.ROWID LIMIT ?`;
    const rows = this.db.prepare(sql).all(Math.max(0, Math.trunc(cursor)), Math.max(1, Math.min(1_000, Math.trunc(limit)))) as {
      rowid: number; guid: string | null; text: string | null; body_blob: Uint8Array | null; is_from_me: number; date_raw: string | null;
      service: string | null; assoc: number; item_type: number; sender: string | null; chat_guid: string | null;
    }[];
    return rows.map((r) => {
      const plain = typeof r.text === "string" && r.text.replace(/￼/g, "").trim() ? r.text : null;
      const text = plain ?? decodeAttributedBody(r.body_blob);
      return {
        rowid: Number(r.rowid),
        guid: String(r.guid ?? `rowid-${r.rowid}`),
        text: text === null ? null : text.replace(/￼/g, "").trim() || null,
        isFromMe: Number(r.is_from_me) === 1,
        receivedAt: appleDateToUnixMs(r.date_raw),
        sender: r.sender ?? null,
        chatGuid: r.chat_guid ?? null,
        service: r.service ?? null,
        ignorable: Number(r.assoc) !== 0 || Number(r.item_type) !== 0,
      };
    });
  }

  findSent(recipient: string, bodySha256: string, sinceUnixMs: number): string | null {
    const since = unixMsToAppleNanos(sinceUnixMs);
    // date 단위가 섞여 있을 수 있으니 초 단위 값도 함께 비교한다
    const sinceSec = since / 1_000_000_000n;
    const rows = this.db.prepare(`
      SELECT m.guid AS guid, m.text AS text, ${this.cols.has("attributedBody") ? "m.attributedBody" : "NULL"} AS body_blob, h.id AS handle
      FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id
      WHERE m.is_from_me = 1 AND (m.date >= ? OR (m.date < ${NANO_THRESHOLD} AND m.date >= ?))
      ORDER BY m.ROWID DESC LIMIT 200`).all(since.toString(), sinceSec.toString()) as { guid: string; text: string | null; body_blob: Uint8Array | null; handle: string | null }[];
    for (const r of rows) {
      if (!sameAddress(r.handle, recipient)) continue;
      const text = (typeof r.text === "string" && r.text.trim() ? r.text : decodeAttributedBody(r.body_blob)) ?? "";
      if (bodyHash(text) === bodySha256) return r.guid;
    }
    return null;
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* 이미 닫힘 */
    }
  }
}

function sameAddress(a: string | null, b: string): boolean {
  if (!a) return false;
  const x = normalizeAddress(a);
  return x !== null && x === normalizeAddress(b);
}
