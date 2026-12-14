import type { Db } from "../../../src/db/db.js";

/** 시험이 읽기만 하는 DB 조회 모음(시험 연결은 데몬·CLI와 같은 WAL DB를 읽는다). */

export const missionStatus = (db: Db, id: string): string | undefined =>
  (db.prepare("SELECT status FROM missions WHERE id=?").get(id) as { status: string } | undefined)?.status;

export const countEvents = (db: Db, where: { mission?: string; attempt?: string }, type: string): number =>
  (db.prepare("SELECT count(*) AS n FROM events WHERE type=? AND (? IS NULL OR mission_id=?) AND (? IS NULL OR attempt_id=?)")
    .get(type, where.mission ?? null, where.mission ?? null, where.attempt ?? null, where.attempt ?? null) as { n: number }).n;

export const firstSeq = (db: Db, mission: string, type: string): number | undefined =>
  (db.prepare("SELECT seq FROM events WHERE mission_id=? AND type=? ORDER BY seq LIMIT 1").get(mission, type) as { seq: number } | undefined)?.seq;

export interface AttemptRow {
  id: string;
  status: string;
  fail_class: string | null;
  exit_code: number | null;
  collected_at: number | null;
  run_dir: string;
}

export const attemptsOf = (db: Db, mission: string, step?: string): AttemptRow[] =>
  db.prepare("SELECT id, status, fail_class, exit_code, collected_at, run_dir FROM attempts WHERE mission_id=? AND (? IS NULL OR step_id=?) ORDER BY seq")
    .all(mission, step ?? null, step ?? null) as unknown as AttemptRow[];

export const missionIds = (db: Db, workflow?: string): string[] =>
  (db.prepare("SELECT id FROM missions WHERE (? IS NULL OR workflow_id=?) ORDER BY created_at, id").all(workflow ?? null, workflow ?? null) as { id: string }[]).map((r) => r.id);
