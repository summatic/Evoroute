import fs from "node:fs";

/**
 * SSE `log.append`용 term.log 추적(리뷰 daemon 1라운드: 오프셋 오류·끝부분 유실).
 *
 * - 연결할 때 이미 돌던 attempt는 지금 파일 끝부터, 연결 뒤 시작한 attempt(seq가 연결 시점보다 큰 attempt.running 이벤트로 안다)는
 *   0바이트부터 보낸다. 연결 전에 끝난 attempt의 로그는 다시 보내지 않는다.
 * - 한 조각은 UTF-8 문자 경계에서 자른다. `offset`은 그 조각이 term.log에서 시작하는 바이트 위치, `bytes`는 길이다.
 *   다음 조각의 offset은 항상 앞 조각의 offset+bytes이므로 클라이언트가 빈틈과 겹침을 확인할 수 있다.
 * - 수거된 attempt는 파일 끝까지 다 보낸 뒤에야 놓는다(한 번에 읽는 양에 상한이 있어도 남은 바이트를 버리지 않는다).
 * - 파일 경계(리뷰 daemon 1·2라운드 막음 5): 실행기가 창을 열기 전에 term.log를 직접 만들고 그 신원(dev, ino)을
 *   attempt.launching에 남긴다(dev, ino, 생성 시각 ns). 여기서는 O_NOFOLLOW|O_NONBLOCK으로 연 fd를 fstat해 일반 파일이고
 *   세 값이 모두 기록과 같을 때만 읽는다. 생성 시각을 묶어 원래 파일을 지운 뒤 inode 번호가 재사용된 파일과도 구별한다.
 *   상위 경로를 바꿔치기해도 열린 파일은 실행기가 만든 그 파일이어야 하므로 경로 경계 밖의 파일을 읽지 않는다(Node에는 openat이
 *   없어 디렉터리 fd 기준 열기 대신 신원을 고정한다). 한 번 연 fd를 추적이 끝날 때까지 쓴다. 신원 기록이 없는(이전 버전) attempt나
 *   조건에 맞지 않는 파일은 로그를 보내지 않는다.
 */

export interface LogChunk {
  attempt_id: string;
  mission_id: string;
  offset: number;
  bytes: number;
  text: string;
}

interface Tail {
  missionId: string;
  file: string;
  ident: FileIdent | null;
  offset: number;
  /** 연 파일. 아직 없으면 null(다음 번에 다시 연다), 열 수 없는 파일이면 "refused" */
  fd: number | null | "refused";
  /** 처음 열 때 이 위치(파일 끝)부터 읽는다 */
  fromEnd: boolean;
  /** 수거된 뒤 파일 끝을 한 번 확인했는가 */
  drained: boolean;
}

/** 실행기가 만든 term.log의 신원 */
export interface FileIdent {
  dev: string;
  ino: string;
  /** 생성 시각(ns). inode 번호 재사용과 구별한다 */
  birth: string;
}

export interface LogSource {
  /** 지금 창이 열려 있는(실행 중) attempt */
  running(): { id: string; mission_id: string; file: string; ident: FileIdent | null }[];
  /** 이 attempt가 수거됐는가(더는 쓰이지 않는다) */
  collected(id: string): boolean;
  /** attempt 하나의 term.log 경로·신원과 미션 */
  lookup(id: string): { mission_id: string; file: string; ident: FileIdent | null } | undefined;
}

export const LOG_TICK_BYTES = 256 * 1024;
const READ_BYTES = 64 * 1024;
/** JSON 문자열 이스케이프 최악 배율(제어 문자 1바이트 → \u00XX 6바이트) */
const JSON_ESCAPE_WORST = 6;
/** 프레임에서 text 밖의 부분(event 줄, 키, ID, 숫자)의 여유 */
const FRAME_HEADROOM = 512;

export class LogFollower {
  private readonly tails = new Map<string, Tail>();

  /** 연결 시점의 실행 중 attempt를 지금 파일 끝에서 시작한다. 이벤트 seq 기준점과 같은 읽기 스냅샷에서 부른다. */
  constructor(private readonly src: LogSource) {
    for (const r of src.running()) {
      const t: Tail = { missionId: r.mission_id, file: r.file, ident: r.ident, offset: 0, fd: null, fromEnd: true, drained: false };
      this.tails.set(r.id, t);
      this.open(t);
    }
  }

  /** 연결 뒤에 시작한 attempt: 처음부터 보낸다. */
  started(attemptId: string): void {
    if (this.tails.has(attemptId)) return;
    const a = this.src.lookup(attemptId);
    if (a) this.tails.set(attemptId, { missionId: a.mission_id, file: a.file, ident: a.ident, offset: 0, fd: null, fromEnd: false, drained: false });
  }

  /** 연 파일을 모두 닫는다(연결 종료). */
  close(): void {
    for (const t of this.tails.values()) closeFd(t);
    this.tails.clear();
  }

  private drop(id: string, t: Tail): void {
    closeFd(t);
    this.tails.delete(id);
  }

  /** 아직 열지 않았으면 연다. 파일이 아직 없으면 fd를 null로 두고 다음 번에 다시 연다. */
  private open(t: Tail): void {
    if (t.fd !== null) return;
    const fd = openLog(t.file, t.ident);
    if (fd === null) return; // 아직 없다
    t.fd = fd;
    if (fd !== "refused" && t.fromEnd) {
      const size = fs.fstatSync(fd).size;
      const edge = Buffer.alloc(Math.min(4, size));
      const start = size - edge.length;
      const n = fs.readSync(fd, edge, 0, edge.length, start);
      t.offset = start + utf8Boundary(edge, n);
    }
  }

  /** 마지막 pump가 예산 때문에 다 읽지 못하고 멈췄는가(API는 drain 뒤 바로 다음 틱을 돌린다) */
  backlogged = false;

  tracked(): string[] {
    return [...this.tails.keys()];
  }

  /**
   * 새 바이트를 읽어 조각으로 돌려준다. budget은 이 연결의 한 번 쓰기에서 로그에 줄 바이트로, 모든 attempt가 나눠 쓴다
   * (리뷰 daemon 3라운드 막음 1). 조각마다 실제 SSE 프레임(logFrame) 크기를 재서 예산에서 빼고, 남은 예산에 들어가지 않는
   * 조각은 오프셋을 그대로 둔 채 다음 틱으로 넘긴다. 원시 읽기 크기는 (남은 예산 - 머리 여유) ÷ JSON 이스케이프 최악 배율이라
   * 대개 한 번에 들어간다. 예산이 끊긴 attempt부터 다음 틱을 시작한다(다 보낸 attempt는 뒤로 돌린다).
   */
  pump(budget = LOG_TICK_BYTES): LogChunk[] {
    const out: LogChunk[] = [];
    let left = budget;
    this.backlogged = false;
    for (const [id, t] of [...this.tails]) {
      const done = this.src.collected(id);
      this.open(t);
      if (t.fd === "refused" || (t.fd === null && done)) {
        // 열 수 없는 파일(링크·일반 파일 아님·신원 불일치)이거나, 수거됐는데 로그 파일이 없다.
        this.drop(id, t);
        continue;
      }
      if (t.fd === null) continue;
      let readAny = false;
      let full = false;
      for (;;) {
        const raw = Math.floor((left - FRAME_HEADROOM) / JSON_ESCAPE_WORST);
        // 한 글자(최대 4바이트)는 읽을 수 있어야 한다: 그보다 작으면 다음 틱으로 넘긴다(글자를 쪼개지 않는다).
        if (raw < 4) {
          full = true;
          break;
        }
        const chunk = readChunk(t.fd, t.offset, Math.min(READ_BYTES, raw), done);
        if (!chunk) break;
        const c: LogChunk = { attempt_id: id, mission_id: t.missionId, offset: t.offset, bytes: chunk.bytes, text: chunk.text };
        const size = Buffer.byteLength(logFrame(c));
        if (size > left) {
          full = true; // 오프셋을 옮기지 않았으므로 다음 틱에 같은 자리부터 다시 읽는다
          break;
        }
        out.push(c);
        t.offset += chunk.bytes;
        left -= size;
        readAny = true;
      }
      if (full) {
        this.backlogged = true; // 이 attempt와 뒤의 attempt는 다음 틱에 이어서(drained로 보지 않는다)
        break;
      }
      // 수거된 뒤 한 번 더 읽어 아무것도 없을 때 놓는다(tmux pipe-pane가 늦게 쓴 바이트까지 받는다).
      if (done && !readAny) {
        if (t.drained) {
          this.drop(id, t);
          continue;
        }
        t.drained = true;
      }
      // 이번 틱에 다 보낸 attempt는 뒤로 돌려 다른 attempt가 먼저 예산을 쓰게 한다
      if (this.tails.get(id) === t) {
        this.tails.delete(id);
        this.tails.set(id, t);
      }
    }
    return out;
  }
}

/** log.append 한 조각의 SSE 프레임. API가 쓰는 것과 예산을 잴 때 쓰는 것이 같다. */
export function logFrame(c: LogChunk): string {
  return `event: log.append\ndata: ${JSON.stringify(c)}\n\n`;
}

function closeFd(t: Tail): void {
  if (typeof t.fd === "number") {
    try {
      fs.closeSync(t.fd);
    } catch {
      // 이미 닫힘
    }
  }
  t.fd = "refused";
}

/**
 * term.log를 연다. 없으면 null(아직 안 생김), 열면 안 되는 파일이면 "refused".
 *  - 마지막 요소가 링크면 O_NOFOLLOW로 실패한다. O_NONBLOCK이라 FIFO여도 open이 멈추지 않는다.
 *  - 연 fd가 일반 파일이고 (dev, ino)가 실행기가 만든 파일과 같아야 한다. 신원 기록이 없으면 열지 않는다.
 */
export function openLog(file: string, ident: FileIdent | null): number | null | "refused" {
  if (!ident) return "refused";
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? null : "refused";
  }
  const st = fs.fstatSync(fd, { bigint: true });
  if (!st.isFile() || String(st.dev) !== ident.dev || String(st.ino) !== ident.ino || String(st.birthtimeNs) !== ident.birth) {
    fs.closeSync(fd);
    return "refused";
  }
  return fd;
}

/**
 * offset부터 최대 max바이트를 읽어 UTF-8 경계에서 자른다. 끝에 덜 쓰인 문자가 있으면 그 앞까지만 가져간다.
 * final(더는 쓰이지 않는 파일)이면 깨진 끝도 그대로 내보내 멈추지 않게 한다. 읽을 것이 없으면 null.
 */
export function readChunk(fd: number, offset: number, max: number, final = false): { bytes: number; text: string } | null {
  const buf = Buffer.alloc(max);
  const n = fs.readSync(fd, buf, 0, max, offset);
  if (n === 0) return null;
  let cut = utf8Boundary(buf, n);
  if (cut === 0) {
    // 한 글자도 완성되지 않았다(max는 4 이상이므로 n이 max보다 작은 경우, 즉 파일 끝의 덜 쓰인 글자다).
    // 더 쓰일 수 있으면 기다리고, 더는 쓰이지 않는 파일(final)이면 깨진 바이트를 그대로 내보내 멈추지 않는다.
    if (!final || n === max) return null;
    cut = n;
  }
  return { bytes: cut, text: buf.subarray(0, cut).toString("utf8") };
}

/** buf[0..n) 안에서 마지막 완성된 UTF-8 문자 뒤의 위치 */
export function utf8Boundary(buf: Buffer, n: number): number {
  // 끝에서 최대 3바이트 거슬러 올라가 마지막 시작 바이트를 찾는다.
  for (let back = 1; back <= Math.min(4, n); back++) {
    const b = buf[n - back]!;
    if ((b & 0xc0) === 0x80) continue; // 이어지는 바이트
    const need = b < 0x80 ? 1 : (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1;
    return back >= need ? n : n - back;
  }
  return n; // 시작 바이트를 못 찾음(깨진 입력): 그대로 둔다
}
