import type { Db } from "./db/db.js";

function localDate(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

/** 'm_20261205_0007'. 로컬 날짜 기준 일련번호(리뷰 R-16). 쓰기 트랜잭션 안에서 불러야 한다. */
export function nextMissionId(db: Db, now: number): string {
  const prefix = `m_${localDate(now)}_`;
  const row = db
    .prepare("SELECT id FROM missions WHERE id LIKE ? ORDER BY id DESC LIMIT 1")
    .get(`${prefix}%`) as { id: string } | undefined;
  const n = row ? Number(row.id.slice(prefix.length)) + 1 : 1;
  return `${prefix}${String(n).padStart(4, "0")}`;
}

/** 'a_000123'. 전역 일련번호. 쓰기 트랜잭션 안에서 불러야 한다. */
export function nextAttemptId(db: Db): string {
  const row = db
    .prepare("SELECT id FROM attempts ORDER BY id DESC LIMIT 1")
    .get() as { id: string } | undefined;
  const n = row ? Number(row.id.slice(2)) + 1 : 1;
  return `a_${String(n).padStart(6, "0")}`;
}
