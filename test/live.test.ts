import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { ApiServer } from "../src/daemon/api.js";
import { appendEvent } from "../src/db/db.js";
import { makeRunner, waitFor } from "./helpers.js";

/**
 * c2: 대시보드의 실시간 갱신(src/web/live.js). 화면 모듈은 빌드하지 않는 ES 모듈이라 저장소의 원본을 그대로 불러온다.
 *  - LiveStream: SSE 이벤트를 seq로 받고, 끊겼다 돌아오면 마지막 seq 다음부터 이어 받는다(브라우저 자동 재연결의 Last-Event-ID,
 *    EventSource가 닫힌 경우의 ?after=). 실제 서버(ApiServer)와 사양대로 동작하는 작은 EventSource로 확인한다.
 *  - LogBuffer: log.append 조각을 offset으로 이어 붙이고 겹침은 잘라 내며 빈틈은 알린다.
 */

/** 화면 모듈(타입 없는 JS)의 테스트가 쓰는 모양 */
interface LiveStreamLike {
  lastSeq: number | null;
  start(): void;
  stop(): void;
  nextUrl(): string;
}
interface LogBufferLike {
  text: string;
  start: number;
  end: number | null;
  gaps: number;
  reset(t: { start: number; size: number; text: string }): void;
  append(c: { offset: number; bytes: number; text: string }): string;
}
interface LiveModule {
  LiveStream: new (o: Record<string, unknown>) => LiveStreamLike;
  LogBuffer: new (max?: number) => LogBufferLike;
  cleanTerm(t: string): string;
}
interface GraphModule {
  layoutGraph(steps: { id: string; depends_on: string[] }[]): { nodes: { id: string; col: number; x: number }[]; edges: unknown[]; width: number; height: number };
}
function web(name: "live.js"): Promise<LiveModule>;
function web(name: "graph.js"): Promise<GraphModule>;
function web(name: string): Promise<unknown> {
  return import(new URL(`../../src/web/${name}`, import.meta.url).href) as Promise<unknown>;
}

/**
 * HTML 사양의 EventSource 동작을 따르는 테스트용 구현(쿠키 대신 헤더로 인증).
 *  - 200 + text/event-stream이 아니면 연결 실패: readyState CLOSED, error, 다시 붙지 않는다.
 *  - 열린 뒤 끊기면(응답 끝·소켓 오류) readyState CONNECTING, error, retry 뒤 Last-Event-ID를 붙여 다시 붙는다.
 *  - id 필드는 data가 없어도 lastEventId를 바꾼다(디스패치 첫 단계).
 */
class SpecEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  readyState = 0;
  lastEventId = "";
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, ((ev: { data: string; lastEventId: string }) => void)[]>();
  private req: http.ClientRequest | null = null;
  private retry = 50;
  readonly connects: { url: string; lastEventId: string | undefined }[] = [];

  constructor(
    readonly url: string,
    private readonly headers: () => Record<string, string>,
  ) {
    this.connect();
  }

  addEventListener(name: string, fn: (ev: { data: string; lastEventId: string }) => void): void {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
  }

  close(): void {
    this.readyState = 2;
    this.req?.destroy();
  }

  private connect(): void {
    const u = new URL(this.url);
    const headers: Record<string, string> = { accept: "text/event-stream", ...this.headers() };
    if (this.lastEventId) headers["last-event-id"] = this.lastEventId;
    this.connects.push({ url: `${u.pathname}${u.search}`, lastEventId: headers["last-event-id"] });
    let opened = false;
    const lost = () => {
      if (this.readyState === 2) return;
      if (!opened) return;
      opened = false;
      this.readyState = 0;
      this.onerror?.();
      setTimeout(() => this.readyState === 0 && this.connect(), this.retry);
    };
    const req = http.request({ host: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, headers, agent: false }, (res) => {
      if (res.statusCode !== 200 || !String(res.headers["content-type"]).startsWith("text/event-stream")) {
        res.resume();
        this.readyState = 2;
        this.onerror?.();
        return;
      }
      opened = true;
      this.readyState = 1;
      this.onopen?.();
      res.setEncoding("utf8");
      let buf = "";
      let data: string[] = [];
      let event = "";
      let idBuf = this.lastEventId;
      res.on("data", (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (line === "") {
            this.lastEventId = idBuf;
            if (data.length) {
              const ev = { data: data.join("\n"), lastEventId: this.lastEventId };
              for (const fn of this.listeners.get(event || "message") ?? []) fn(ev);
            }
            data = [];
            event = "";
            continue;
          }
          if (line.startsWith(":")) continue;
          const c = line.indexOf(":");
          const field = c < 0 ? line : line.slice(0, c);
          const value = c < 0 ? "" : line.slice(c + 1).replace(/^ /, "");
          if (field === "data") data.push(value);
          else if (field === "event") event = value;
          else if (field === "id") idBuf = value;
          else if (field === "retry" && /^\d+$/.test(value)) this.retry = Math.min(Number(value), 50);
        }
      });
      res.on("end", lost);
      res.on("error", lost);
    });
    req.on("error", () => {
      if (opened) lost();
      else if (this.readyState !== 2) {
        // 연결 자체가 안 됨(데몬 재시작 중): 브라우저처럼 CONNECTING으로 두고 다시 시도한다
        this.readyState = 0;
        this.onerror?.();
        setTimeout(() => this.readyState === 0 && this.connect(), this.retry);
      }
    });
    req.end();
    this.req = req;
  }
}

describe("c2: 실시간 갱신(live.js)", () => {
  it("c2: 실제 서버에서 이벤트를 seq 순으로 받고, 서버가 끊으면 Last-Event-ID로, 401로 닫히면 ?after=로 다시 붙어 빠짐·겹침 없이 이어 받는다", async (t) => {
    const { LiveStream } = await web("live.js");
    const ctx = makeRunner("live", { EVOROUTE_LADDER: "fake" });
    let token = "a".repeat(64);
    let api = new ApiServer({ runner: ctx.runner, token, version: "test", port: 0, pollMs: 20, keepaliveMs: 1000 });
    const port = await api.listen();
    t.after(async () => {
      await api.close();
      ctx.cleanup();
    });
    const sources: SpecEventSource[] = [];
    const got: number[] = [];
    const opens: boolean[] = [];
    const statuses: string[] = [];
    const live = new LiveStream({
      create: (url: string) => {
        const es = new SpecEventSource(`http://127.0.0.1:${port}${url}`, () => ({ "x-evoroute-token": token }));
        sources.push(es);
        return es;
      },
      onEvent: (_name: string, ev: { seq: number }) => got.push(ev.seq),
      onOpen: (reconnected: boolean) => opens.push(reconnected),
      onStatus: (s: string) => statuses.push(s),
      setTimer: (fn: () => void) => setTimeout(fn, 20),
    });
    t.after(() => live.stop());
    live.start();
    await waitFor(() => opens.length === 1, 5_000);
    await waitFor(() => sources[0]!.lastEventId === "0", 5_000);
    // 화면 이벤트를 받기 전 끊겨도 최초로 연결한 위치부터 이어 받는다.
    for (const end of [...(api as unknown as { streams: Set<() => void> }).streams]) end();
    const emit = (n: number) => {
      const seqs: number[] = [];
      for (let i = 0; i < n; i++) seqs.push(appendEvent(ctx.runner.db, { missionId: "m_live", type: "mission.tick", source: "engine", data: { i } }));
      return seqs;
    };
    const first = emit(3);
    // 보내지 않는 종류(daemon.*)는 id 블록으로 커서만 옮긴다
    appendEvent(ctx.runner.db, { type: "daemon.noise", source: "engine" });
    await waitFor(() => got.length === 3, 5_000);
    assert.equal(sources[0]!.connects[1]!.lastEventId, "0");
    assert.deepEqual(got, first);
    assert.equal(live.lastSeq, first[2]);

    // 1) 서버가 응답을 정상 종료(버퍼 초과·drain 제한 시간과 같은 경로) → 브라우저가 Last-Event-ID로 다시 붙는다
    const streams = (api as unknown as { streams: Set<() => void> }).streams;
    for (const end of [...streams]) end();
    const during = emit(2); // 끊긴 사이의 이벤트
    await waitFor(() => opens.length === 3, 5_000);
    await waitFor(() => got.length === 5, 5_000);
    assert.deepEqual(got, [...first, ...during]);
    const second = sources[0]!.connects[2]!;
    assert.ok(second.lastEventId !== undefined && Number(second.lastEventId) >= first[2]!, `Last-Event-ID를 보냈다: ${JSON.stringify(second)}`);
    assert.equal(sources.length, 1, "브라우저가 스스로 다시 붙었다(새 EventSource 없음)");
    assert.deepEqual(opens, [false, true, true]);

    // 2) 데몬이 내려갔다 다른 토큰(세션 만료와 같음)으로 돌아옴 → 401로 EventSource가 닫히면 ?after=로 직접 다시 연다
    await api.close();
    const whileDown = emit(2);
    const oldToken = token;
    token = "b".repeat(64);
    api = new ApiServer({ runner: ctx.runner, token, version: "test", port, pollMs: 20, keepaliveMs: 1000 });
    // 첫 재연결은 옛 토큰으로 가서 401을 받게 한다
    const swap = token;
    token = oldToken;
    await api.listen();
    await waitFor(() => statuses.includes("reconnecting") && sources.length >= 1 && sources[0]!.readyState === 2, 10_000);
    token = swap;
    await waitFor(() => opens.length === 4, 10_000);
    await waitFor(() => got.length === 7, 5_000);
    assert.deepEqual(got, [...first, ...during, ...whileDown], "끊긴 사이 이벤트가 순서대로 한 번씩");
    const reopened = sources[sources.length - 1]!.connects[0]!;
    assert.match(reopened.url, new RegExp(`after=${during[1]}$`), "닫힌 뒤에는 마지막 seq를 ?after=로 붙여 새로 연다");
    const after = emit(1);
    await waitFor(() => got.length === 8, 5_000);
    assert.deepEqual(got.slice(-1), after);
    assert.equal(new Set(got).size, got.length, "겹침 없음");
  });

  it("LiveStream은 이미 받은 seq를 다시 받으면 버리고, log.append는 seq 없이 onLog로 넘긴다", async () => {
    const { LiveStream } = await web("live.js");
    type L = (ev: { data: string; lastEventId: string }) => void;
    const fake = { readyState: 1, listeners: new Map<string, L>(), onopen: null as null | (() => void), onerror: null, close() {}, addEventListener(n: string, f: L) { this.listeners.set(n, f); } };
    const events: number[] = [];
    const logs: unknown[] = [];
    const live = new LiveStream({ create: () => fake, onEvent: (_: string, e: { seq: number }) => events.push(e.seq), onLog: (c: unknown) => logs.push(c) });
    live.start();
    const send = (name: string, seq: number | "", data: unknown) => fake.listeners.get(name)!({ data: JSON.stringify(data), lastEventId: String(seq) });
    send("mission.updated", 5, { seq: 5 });
    send("step.updated", 6, { seq: 6 });
    send("step.updated", 6, { seq: 6 });
    send("attempt.state", 4, { seq: 4 });
    send("log.append", 6, { attempt_id: "a", offset: 0, bytes: 1, text: "x" });
    assert.deepEqual(events, [5, 6]);
    assert.equal(logs.length, 1);
    assert.equal(live.nextUrl(), "/api/stream?after=6");
  });

  it("LiveStream: onClosed 콜백 안에서 stop()을 부르면 재연결 타이머를 예약하지 않는다", async () => {
    const { LiveStream } = await web("live.js");
    const fake = {
      readyState: 2,
      closed: 0,
      onopen: null as null | (() => void),
      onerror: null as null | (() => void),
      close() { this.closed++; },
      addEventListener() {},
    };
    let created = 0;
    let timers = 0;
    const statuses: string[] = [];
    const live = new LiveStream({
      create: () => {
        created++;
        return fake;
      },
      onStatus: (s: string) => statuses.push(s),
      onClosed: () => live.stop(),
      setTimer: () => {
        timers++;
        return 1;
      },
    });
    live.start();
    assert.equal(created, 1);
    fake.onerror!();
    assert.equal(timers, 0, "onClosed에서 stop()을 불렀으므로 재연결 타이머를 예약하지 않는다");
    assert.equal(created, 1);
    assert.equal(statuses.at(-1), "closed");
  });

  it("LogBuffer: offset으로 이어 붙이고, 겹친 바이트는(여러 바이트 글자 포함) 잘라 내며, 빈틈은 gap, 기준 전 조각은 모아 둔다", async () => {
    const { LogBuffer } = await web("live.js");
    const b = new LogBuffer();
    const enc = (s: string) => Buffer.byteLength(s);
    assert.equal(b.append({ offset: 10, bytes: 3, text: "abc" }), "pending");
    b.reset({ start: 0, size: 10, text: "0123456789" });
    assert.equal(b.text, "0123456789abc", "기준 전에 온 조각은 기준 뒤에 이어 붙인다");
    assert.equal(b.end, 13);
    assert.equal(b.append({ offset: 10, bytes: 3, text: "abc" }), "duplicate");
    const tail = "가나다";
    assert.equal(b.append({ offset: 13, bytes: enc(tail), text: tail }), "appended");
    // 앞 조각과 3바이트(한 글자) 겹치는 조각
    const over = "다라마";
    assert.equal(b.append({ offset: 13 + enc("가나"), bytes: enc(over), text: over }), "appended");
    assert.equal(b.text, "0123456789abc가나다라마");
    assert.equal(b.end, 13 + enc("가나다라마"));
    assert.equal(b.append({ offset: b.end! + 5, bytes: 1, text: "z" }), "gap");
    assert.equal(b.gaps, 1);
    assert.ok(String(b.text as string).endsWith("마"), "빈틈 조각은 붙이지 않는다");

    const small = new LogBuffer(20);
    small.reset({ start: 100, size: 100, text: "" });
    small.append({ offset: 100, bytes: 30, text: "line1\nline2\nline3\nline4\nline5\n" });
    assert.ok(small.text.length <= 20);
    assert.equal(small.start + enc(small.text), small.end!, "자른 만큼 start가 앞으로 간다");
  });

  it("cleanTerm은 ANSI 제어열을 지우고 줄 안의 \\r은 마지막 내용만 남긴다", async () => {
    const { cleanTerm } = await web("live.js");
    assert.equal(cleanTerm("\x1b[1;32mok\x1b[0m done\r\n"), "ok done\n");
    assert.equal(cleanTerm("progress 10%\rprogress 100%\nnext"), "progress 100%\nnext");
    assert.equal(cleanTerm("\x1b]0;title\x07hi\x1b[?25l"), "hi");
  });

  it("단계 그래프 배치: 열은 가장 긴 선행 경로, 간선은 의존마다 하나, 모르는 의존은 무시", async () => {
    const { layoutGraph } = await web("graph.js");
    const g = layoutGraph([
      { id: "analyze", depends_on: [] },
      { id: "fix", depends_on: ["analyze"] },
      { id: "report", depends_on: ["analyze", "fix", "ghost"] },
      { id: "side", depends_on: [] },
    ]);
    const col = Object.fromEntries(g.nodes.map((n) => [n.id, n.col]));
    assert.deepEqual(col, { analyze: 0, fix: 1, report: 2, side: 0 });
    assert.equal(g.edges.length, 3);
    assert.ok(g.width > 0 && g.height > 0);
    const xs = g.nodes.map((n) => n.x);
    assert.ok(xs[1]! > xs[0]! && xs[2]! > xs[1]!);
  });
});
