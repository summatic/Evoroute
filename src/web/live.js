// 실시간 갱신(SSE)과 터미널 로그 이어 붙이기. DOM을 쓰지 않는 순수 모듈이라 node 테스트에서 그대로 불러 검사한다.

export const STREAM_EVENTS = ["mission.updated", "step.updated", "attempt.state", "sms.updated", "ops.updated", "log.append"];
export const EVENT_SOURCE_CLOSED = 2;

/**
 * /api/stream 연결.
 *  - 이벤트 ID(events.seq)를 기억한다. 브라우저가 스스로 다시 붙을 때(연결이 정상 종료·네트워크 끊김)는 Last-Event-ID를 보내고,
 *    서버가 200이 아닌 응답(데몬 재시작 중 503, 세션 만료 401 등)으로 끊어 EventSource가 닫히면(readyState CLOSED)
 *    직접 새로 열면서 `?after=<마지막 seq>`를 붙인다. 어느 쪽이든 서버는 그 다음 seq부터 보낸다.
 *  - 같은 seq가 다시 오면 버린다(겹침 방지). 이벤트 없이 커서만 옮기는 id 블록은 브라우저가 Last-Event-ID로만 쓰므로
 *    여기서 기억하는 seq가 그보다 작을 수 있지만, 그 사이에는 보내지 않는 종류의 이벤트만 있다.
 *  - 연결이 (다시) 열릴 때마다 onOpen(reconnected)을 부른다. 화면은 이때 한 번 다시 읽어 연결 전·사이의 빈틈을 메운다.
 */
export class LiveStream {
  constructor(o) {
    this.url = o.url ?? "/api/stream";
    this.create = o.create;
    this.onEvent = o.onEvent ?? (() => {});
    this.onLog = o.onLog ?? (() => {});
    this.onStatus = o.onStatus ?? (() => {});
    this.onOpen = o.onOpen ?? (() => {});
    this.onClosed = o.onClosed ?? (() => {});
    this.setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = o.clearTimer ?? ((t) => clearTimeout(t));
    this.lastSeq = null;
    this.es = null;
    this.timer = null;
    this.opens = 0;
    this.failures = 0;
    this.stopped = false;
    this.status = "connecting";
  }

  start() {
    this.stopped = false;
    this.open();
  }

  stop() {
    this.stopped = true;
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
    this.es?.close();
    this.es = null;
    this.setStatus("closed");
  }

  /** 지금 열 주소: 기억한 seq가 있으면 그 다음부터 */
  nextUrl() {
    if (this.lastSeq === null) return this.url;
    return `${this.url}${this.url.includes("?") ? "&" : "?"}after=${this.lastSeq}`;
  }

  open() {
    if (this.stopped) return;
    const es = this.create(this.nextUrl());
    this.es = es;
    es.onopen = () => {
      if (this.es !== es) return;
      this.failures = 0;
      const reconnected = this.opens > 0;
      this.opens++;
      this.setStatus("live");
      this.onOpen(reconnected);
    };
    es.onerror = () => {
      if (this.es !== es || this.stopped) return;
      if (es.readyState === EVENT_SOURCE_CLOSED) {
        // 브라우저가 포기했다: 직접 다시 연다(점점 길게, 최대 30초)
        es.close();
        this.es = null;
        this.failures++;
        this.setStatus("reconnecting");
        this.onClosed(this.failures); // 화면은 세션이 살아 있는지 확인한다(데몬 재시작·만료면 로그인 안내)
        if (this.stopped) return;
        const wait = Math.min(30_000, 1000 * 2 ** Math.min(5, this.failures - 1));
        this.timer = this.setTimer(() => {
          this.timer = null;
          this.open();
        }, wait);
      } else {
        // 브라우저가 Last-Event-ID로 스스로 다시 붙는 중
        this.setStatus("reconnecting");
      }
    };
    for (const name of STREAM_EVENTS) {
      es.addEventListener(name, (ev) => {
        if (this.es !== es) return;
        this.dispatch(name, ev);
      });
    }
  }

  dispatch(name, ev) {
    let data;
    try {
      data = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (name === "log.append") {
      this.onLog(data);
      return;
    }
    const seq = Number(ev.lastEventId);
    if (Number.isFinite(seq) && ev.lastEventId !== "") {
      if (this.lastSeq !== null && seq <= this.lastSeq) return; // 이미 받은 이벤트
      this.lastSeq = seq;
    }
    this.onEvent(name, data);
  }

  setStatus(s) {
    if (this.status === s) return;
    this.status = s;
    this.onStatus(s);
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * attempt 하나의 터미널 로그. 서버가 주는 바이트 위치(offset)로 이어 붙인다.
 *  - reset(tail): GET /api/attempts/:id/log 결과({start, size, text})로 기준을 잡는다. text는 [start, size) 바이트다.
 *  - append(chunk): log.append 조각({offset, bytes, text}).
 *      "appended"  offset이 지금 끝과 같거나 그 앞에서 시작해 끝을 넘으면, 겹친 바이트를 잘라 내고 붙인다
 *      "duplicate" 이미 가진 범위 안이면 버린다
 *      "gap"       지금 끝보다 뒤에서 시작하면(연결 시점·재연결로 빠진 바이트) 붙이지 않는다. 화면은 끝부분을 다시 읽는다
 *      "pending"   아직 기준이 없으면 모아 두었다가 reset 뒤에 적용한다
 *  - 화면에 두는 글자 수는 maxChars로 자른다(앞쪽부터 줄 단위로 버림).
 */
export class LogBuffer {
  constructor(maxChars = 200_000) {
    this.maxChars = maxChars;
    this.text = "";
    this.end = null;
    this.start = 0;
    this.pending = [];
    this.gaps = 0;
  }

  reset(tail) {
    this.text = String(tail.text ?? "");
    this.start = Number(tail.start ?? 0);
    this.end = Number(tail.size ?? 0);
    const queued = this.pending;
    this.pending = [];
    for (const c of queued) this.append(c);
    this.trim();
  }

  append(chunk) {
    if (this.end === null) {
      if (this.pending.length < 500) this.pending.push(chunk);
      return "pending";
    }
    const offset = Number(chunk.offset);
    const bytes = Number(chunk.bytes);
    const chunkEnd = offset + bytes;
    if (chunkEnd <= this.end) return "duplicate";
    if (offset > this.end) {
      this.gaps++;
      return "gap";
    }
    let text = String(chunk.text);
    if (offset < this.end) {
      const raw = encoder.encode(text);
      text = decoder.decode(raw.subarray(this.end - offset));
    }
    this.text += text;
    this.end = chunkEnd;
    this.trim();
    return "appended";
  }

  trim() {
    if (this.text.length <= this.maxChars) return;
    let cut = this.text.length - this.maxChars;
    const nl = this.text.indexOf("\n", cut);
    if (nl >= 0 && nl - cut < 2000) cut = nl + 1;
    this.start += encoder.encode(this.text.slice(0, cut)).length;
    this.text = this.text.slice(cut);
  }
}

/**
 * 터미널 출력을 읽을 수 있는 글로: ANSI 제어열을 지우고, 줄 안의 \r(같은 줄 다시 그리기)은 마지막 내용만 남긴다.
 */
export function cleanTerm(text) {
  const noEsc = String(text)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "") // OSC
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "") // CSI
    .replace(/\x1b[PX^_][^\x1b]*\x1b\\/g, "") // DCS 등
    .replace(/\x1b[()*+][0-9A-Za-z]/g, "")
    .replace(/\x1b[=>78DEHMNOcZ]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, "");
  return noEsc
    .split("\n")
    .map((line) => {
      const parts = line.split("\r");
      // 줄 끝의 \r(\r\n)은 무시하고, 가운데의 \r은 그 뒤 내용이 앞을 덮는다
      while (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
      return parts[parts.length - 1];
    })
    .join("\n");
}

/** 같은 키의 호출을 ms 동안 모아 한 번 부른다 */
export function debounce(fn, ms) {
  let t = null;
  const wrapped = (...args) => {
    if (t) clearTimeout(t);
    t = setTimeout(() => {
      t = null;
      fn(...args);
    }, ms);
  };
  wrapped.cancel = () => {
    if (t) clearTimeout(t);
    t = null;
  };
  return wrapped;
}
