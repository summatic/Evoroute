import type { Db } from "../db/db.js";
import { sameProcessAlive } from "../proc.js";

/**
 * 데몬 실행권(daemon_lease) 조회. 엔진·실행기·대기열이 같은 판단을 쓴다(순환 import 없이 db·proc만 의존).
 * 실행권 획득·해제는 daemon/queue.ts에 있다.
 */

export interface DaemonHolder {
  pid: number;
  start: string;
  port: number | null;
  version: string | null;
  acquired_at: number;
}

/** 지금 살아 있는 데몬. 없거나 주인이 죽었으면 undefined. */
export function liveDaemon(db: Db): DaemonHolder | undefined {
  const row = db.prepare("SELECT pid, start, port, version, acquired_at FROM daemon_lease WHERE id=1").get() as DaemonHolder | undefined;
  return row && sameProcessAlive(row.pid, row.start) ? row : undefined;
}

/** 이 프로세스가 아닌 다른 살아 있는 데몬이 있는가. 직접 실행(run)·one-shot 접수 트랜잭션에서 부른다. */
export function otherDaemonAlive(db: Db): DaemonHolder | undefined {
  const d = liveDaemon(db);
  return d && d.pid !== process.pid ? d : undefined;
}
