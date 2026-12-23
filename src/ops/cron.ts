import { createHash } from "node:crypto";

/**
 * 내장 스케줄러의 시간 계산(mission-8 ops-scheduler). 의존성이 없어 config.ts의 설정 검증에서도 쓴다.
 *
 *  - 5필드 cron(`분 시 일 월 요일`)을 이 머신의 지역 시간으로 해석한다(crontab과 같다). 각 필드는 `*`, `*\/n`, `a`, `a-b`, `a-b/n`과
 *    그 쉼표 목록을 받는다. 요일은 0~7(0과 7은 일요일). 일과 요일이 둘 다 `*`가 아니면 crontab처럼 둘 중 하나만 맞아도 된다.
 *  - every_minutes는 epoch 기준으로 정렬한 칸(예: 60분이면 매시 정각)을 쓴다. 재시작해도 같은 칸이 나온다.
 *  - 지터: 같은 정시에 여러 일이 몰리지 않도록 칸 시작에 0~jitter_sec초를 더한다. 기본은 (일 ID, 칸 시각)의 해시로 정하는
 *    결정적 지터라 재시작해도 같은 시각이고, 테스트·특수 용도로 난수 함수를 넣으면 랜덤 지터가 된다.
 */

export interface CronSpec {
  source: string;
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekdays: ReadonlySet<number>;
  /** 일 필드가 `*`인가(요일과의 OR 규칙에 쓴다) */
  anyDay: boolean;
  anyWeekday: boolean;
}

const FIELDS = [
  { name: "분", min: 0, max: 59 },
  { name: "시", min: 0, max: 23 },
  { name: "일", min: 1, max: 31 },
  { name: "월", min: 1, max: 12 },
  { name: "요일", min: 0, max: 7 },
] as const;

const MONTH_MAX_DAYS = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function parseField(text: string, f: (typeof FIELDS)[number]): Set<number> {
  const out = new Set<number>();
  if (!text) throw new Error(`cron ${f.name} 필드가 비었습니다`);
  for (const part of text.split(",")) {
    const m = /^(\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!m) throw new Error(`cron ${f.name} 필드를 읽지 못했습니다: ${part}`);
    const step = m[4] !== undefined ? Number(m[4]) : 1;
    if (step < 1) throw new Error(`cron ${f.name} 필드의 간격은 1 이상입니다: ${part}`);
    let lo: number;
    let hi: number;
    if (m[1] === "*") {
      lo = f.min;
      hi = f.max;
    } else {
      lo = Number(m[2]);
      // `a/n`은 a부터 끝까지 n 간격(vixie cron과 같다)
      hi = m[3] !== undefined ? Number(m[3]) : m[4] !== undefined ? f.max : lo;
    }
    if (lo < f.min || hi > f.max || lo > hi) throw new Error(`cron ${f.name} 필드 범위(${f.min}~${f.max})를 벗어났습니다: ${part}`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/** 5필드 cron을 해석한다. 틀리면 이유를 담아 던진다. */
export function parseCron(source: string): CronSpec {
  if (typeof source !== "string") throw new Error("cron은 문자열입니다");
  const parts = source.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron은 '분 시 일 월 요일' 5필드입니다: ${source}`);
  const [mi, ho, da, mo, wd] = parts.map((p, i) => parseField(p, FIELDS[i]!));
  const weekdays = new Set([...wd!].map((d) => (d === 7 ? 0 : d)));
  const spec: CronSpec = {
    source: parts.join(" "),
    minutes: mi!, hours: ho!, days: da!, months: mo!, weekdays,
    anyDay: parts[2] === "*" || parts[2] === "*/1",
    anyWeekday: parts[4] === "*" || parts[4] === "*/1",
  };
  // 요일로 고를 수 없는데 일·월 조합이 달력에 없으면(예: 2월 31일) 영원히 돌지 않는다.
  if (spec.anyWeekday && !spec.anyDay && ![...spec.months].some((m) => [...spec.days].some((d) => d <= MONTH_MAX_DAYS[m]!))) {
    throw new Error(`cron 일·월 조합이 달력에 없습니다: ${source}`);
  }
  return spec;
}

function dayMatches(c: CronSpec, d: Date): boolean {
  const dom = c.days.has(d.getDate());
  const dow = c.weekdays.has(d.getDay());
  if (c.anyDay && c.anyWeekday) return true;
  if (c.anyDay) return dow;
  if (c.anyWeekday) return dom;
  return dom || dow;
}

const MINUTE = 60_000;
const HORIZON_MS = 5 * 366 * 24 * 60 * MINUTE;

/** afterMs보다 뒤(epoch 기준 분 정렬)에서 처음 맞는 시각. 5년 안에 없으면 null. 반환값은 항상 > afterMs. */
export function nextCronTime(c: CronSpec, afterMs: number): number | null {
  // epoch 기준으로 다음 분 경계(> afterMs)에 맞춘다: setSeconds(0,0)은 DST 역전환 두 번째 시간에서 과거 오프셋으로 되돌아갈 수 있다.
  const startMs = Math.floor(afterMs / MINUTE) * MINUTE + MINUTE;
  const d = new Date(startMs);
  const limit = afterMs + HORIZON_MS;
  while (d.getTime() <= limit) {
    const before = d.getTime();
    if (!c.months.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
    } else if (!dayMatches(c, d)) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
    } else if (!c.hours.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
    } else if (!c.minutes.has(d.getMinutes())) {
      // 분 단위는 순수 epoch +1분으로 전진한다(DST 역전환 중복 시각에서 setMinutes가 앞 오프셋으로 되돌아가는 문제 차단).
      d.setTime(before + MINUTE);
    } else {
      const hit = d.getTime();
      if (hit > afterMs) return hit;
      d.setTime(before + MINUTE);
    }
    // 일광 절약 시간 전환에서 지역 시각 계산이 뒤로 가거나 멈추면 epoch 기준 1분 앞으로 민다(무한 반복·과거 반환 방지).
    if (d.getTime() <= before) d.setTime(before + MINUTE);
  }
  return null;
}

/** every_minutes 칸: afterMs 뒤의 첫 칸 시작(epoch 정렬) */
export function nextIntervalTime(everyMinutes: number, afterMs: number): number {
  const p = everyMinutes * MINUTE;
  return Math.floor(afterMs / p) * p + p;
}

/** 칸 시작에 더할 지터(ms). random이 있으면 랜덤, 없으면 (key, 칸)으로 정하는 결정적 값. 0~jitterSec초. */
export function jitterMs(key: string, slotMs: number, jitterSec: number, random?: () => number): number {
  if (!(jitterSec > 0)) return 0;
  const span = jitterSec * 1000 + 1;
  if (random) return Math.min(span - 1, Math.floor(random() * span));
  const h = createHash("sha256").update(`${key}:${slotMs}`).digest();
  return h.readUInt32BE(0) % span;
}

export interface TimingSpec {
  cron?: string | null;
  everyMinutes?: number | null;
  /** 한 번만 도는 시각(epoch ms). 지터를 더하지 않는다 */
  runAt?: number | null;
  jitterSec: number;
}

/**
 * afterMs 뒤의 다음 실행 시각(지터 포함). 지터를 더한 시각이 afterMs 이하이면(칸 시작은 지났지만 지터 전에 다시 계산한 경우)
 * 그 칸을 쓰고, 이미 그 칸에서 돌았으면 호출하는 쪽이 last_run 뒤로 afterMs를 준다.
 */
export function nextRunTime(spec: TimingSpec, key: string, afterMs: number, random?: () => number): number | null {
  if (spec.runAt) return spec.runAt > afterMs ? spec.runAt : null;
  let slot: number | null;
  if (spec.cron) slot = nextCronTime(parseCron(spec.cron), afterMs);
  else if (spec.everyMinutes) slot = nextIntervalTime(spec.everyMinutes, afterMs);
  else return null;
  if (slot === null) return null;
  return slot + jitterMs(key, slot, spec.jitterSec, random);
}
