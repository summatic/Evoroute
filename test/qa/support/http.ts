import http from "node:http";
import type { QaSandbox } from "./sandbox.js";

/** 루프백 데몬에 거는 시험용 HTTP 호출(쿠키·헤더를 호출자가 정한다). */

export interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: Record<string, unknown>;
}

export function call(
  port: number,
  method: string,
  path: string,
  o: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const body = o.body === undefined ? undefined : JSON.stringify(o.body);
    const req = http.request(
      {
        host: "127.0.0.1", port, method, path, agent: false,
        headers: { ...(body !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } : {}), ...o.headers },
      },
      (res) => {
        let text = "";
        res.on("data", (b: Buffer) => (text += b.toString()));
        res.on("end", () => {
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // JSON이 아닌 본문(HTML 등)
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    req.setTimeout(15_000, () => req.destroy(new Error(`${method} ${path} 응답 시간 초과`)));
    req.end(body);
  });
}

/** 연결이 안 되는 포트(데몬이 닫힘)면 0 */
export async function healthStatus(port: number): Promise<number> {
  try {
    return (await call(port, "GET", "/api/health")).status;
  } catch {
    return 0;
  }
}

export interface SseStream {
  status: number;
  text(): string;
  close(): void;
}

/** SSE를 연다. 시험이 끝나면(샌드박스 정리) 닫는다. */
export function openStream(sb: QaSandbox, port: number, path: string, headers: Record<string, string>): Promise<SseStream> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, agent: false, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      const stream: SseStream = { status: res.statusCode ?? 0, text: () => text, close: () => req.destroy() };
      sb.defer(() => void req.destroy());
      resolve(stream);
    });
    req.on("error", (e) => reject(e));
    req.end();
  });
}
