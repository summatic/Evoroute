import { randomUUID } from "node:crypto";
import { MAX_SCHEDULES, parseSchedulesConfig, type ScheduleConfig } from "../config.js";
import { type Db, tx } from "../db/db.js";
import { Engine } from "../engine/engine.js";
import type { Runner } from "../runner/runner.js";
import { syncSchedules } from "./scheduler.js";

/**
 * API로 만들고 고치고 지우는 예약(user_schedules).
 *
 * config.json의 schedules와 달리 등록된 workflow만 접수할 수 있고 셸 명령은 담지 못한다. 토큰을 가진 쪽은 이미
 * POST /api/missions로 같은 접수를 할 수 있으므로 새 권한이 생기지 않는다.
 */

const ID_PREFIX = "user_";
const KEYS = ["name", "workflow", "inputs", "agents", "cron", "every_minutes", "run_at", "enabled", "notify"];

export type UserScheduleResult =
  | { ok: true; id: string }
  | { ok: false; code: "invalid" | "not_found" | "running" | "limit"; errors: string[] };

export function isUserSchedule(id: string): boolean {
  return id.startsWith(ID_PREFIX);
}

function parse(id: string, spec: Record<string, unknown>): ScheduleConfig {
  return parseSchedulesConfig([{ jitter_sec: 0, ...spec, id, kind: "workflow" }], "schedule")[0]!;
}

function parseRow(row: { id: string; spec_json: string }): ScheduleConfig | undefined {
  try {
    return parse(row.id, JSON.parse(row.spec_json) as Record<string, unknown>);
  } catch {
    // 검증을 거쳐 저장하므로 손으로 고친 행뿐이다. 데몬 시작을 막지 않고 그 예약만 끈다.
    return undefined;
  }
}

export function userSchedule(db: Db, id: string): ScheduleConfig | undefined {
  const row = db.prepare("SELECT id, spec_json FROM user_schedules WHERE id=?").get(id) as { id: string; spec_json: string } | undefined;
  return row && parseRow(row);
}

export function userSchedules(db: Db): ScheduleConfig[] {
  const rows = db.prepare("SELECT id, spec_json FROM user_schedules ORDER BY created_at, id").all() as { id: string; spec_json: string }[];
  return rows.flatMap((row) => parseRow(row) ?? []);
}

/** 데몬이 실행할 예약 전체. config.json이 API 예약과 같은 ID 모양을 쓰면 그 항목은 뺀다. */
export function allSchedules(runner: Runner): ScheduleConfig[] {
  return [...runner.cfg.schedules.filter((s) => !isUserSchedule(s.id)), ...userSchedules(runner.db)];
}

/** id가 없으면 새로 만들고, 있으면 정의 전체를 바꾼다. */
export function saveUserSchedule(runner: Runner, body: unknown, id: string | null, now = Date.now()): UserScheduleResult {
  const invalid = (...errors: string[]): UserScheduleResult => ({ ok: false, code: "invalid", errors });
  if (!body || typeof body !== "object" || Array.isArray(body)) return invalid("본문은 JSON 객체여야 합니다");
  const unknown = Object.keys(body).filter((k) => !KEYS.includes(k));
  if (unknown.length) return invalid(`모르는 필드: ${unknown.slice(0, 5).join(", ")}`);
  const target = id ?? `${ID_PREFIX}${randomUUID()}`;
  let cfg: ScheduleConfig;
  try {
    cfg = parse(target, body as Record<string, unknown>);
    // 정한 시각에 가서야 실패하지 않도록 접수와 같은 검사를 지금 한다.
    const checked = new Engine(runner).checkMission(cfg.workflow!, cfg.inputs, cfg.agents.length ? { agents: cfg.agents } : {});
    if (!checked.ok) return invalid(...checked.errors);
  } catch (e) {
    return invalid((e as Error).message);
  }
  if (cfg.enabled && cfg.runAt !== null && cfg.runAt <= now) return invalid("run_at이 이미 지난 시각입니다");

  const spec = JSON.stringify(body);
  const saved = tx(runner.db, (): UserScheduleResult => {
    if (id !== null) {
      const changed = runner.db.prepare("UPDATE user_schedules SET spec_json=?, updated_at=? WHERE id=?").run(spec, now, id).changes;
      return changed ? { ok: true, id } : { ok: false, code: "not_found", errors: [`API로 만든 예약 없음: ${id}`] };
    }
    const { n } = runner.db.prepare("SELECT count(*) AS n FROM user_schedules").get() as { n: number };
    if (n >= MAX_SCHEDULES) return { ok: false, code: "limit", errors: [`예약은 최대 ${MAX_SCHEDULES}개입니다`] };
    runner.db.prepare("INSERT INTO user_schedules (id, spec_json, created_at, updated_at) VALUES (?,?,?,?)").run(target, spec, now, now);
    return { ok: true, id: target };
  });
  if (saved.ok) syncSchedules(runner.db, allSchedules(runner), now);
  return saved;
}

/** 정의와 실행 기록을 지운다. 이미 접수된 미션은 그대로 둔다. */
export function deleteUserSchedule(db: Db, id: string): UserScheduleResult {
  return tx(db, () => {
    if (!db.prepare("SELECT 1 FROM user_schedules WHERE id=?").get(id)) return { ok: false, code: "not_found", errors: [`API로 만든 예약 없음: ${id}`] };
    if (db.prepare("SELECT 1 FROM schedule_runs WHERE schedule_id=? AND status='running' LIMIT 1").get(id)) {
      return { ok: false, code: "running", errors: ["지금 접수하는 중입니다. 잠시 뒤 다시 지워 주세요."] };
    }
    db.prepare("DELETE FROM schedule_runs WHERE schedule_id=?").run(id);
    db.prepare("DELETE FROM schedules WHERE id=?").run(id);
    db.prepare("DELETE FROM user_schedules WHERE id=?").run(id);
    return { ok: true, id };
  });
}
