import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 대시보드 정적 파일(src/web/). 빌드 도구 없이 원본 HTML·CSS·JS(ES 모듈)를 그대로 보낸다.
 *
 * - 시작할 때 폴더를 한 번 읽어 허용 목록(경로 → 내용·형식)을 만든다. 요청 경로는 이 목록과 문자열로만 맞춘다.
 *   파일 시스템 경로를 요청에서 만들지 않으므로 `..`, 인코딩한 구분자, 링크로 폴더 밖을 읽을 수 없다.
 *   일반 파일이 아니거나 링크인 항목, 모르는 확장자는 목록에 넣지 않는다.
 * - 화면 경로(/, /m/:id, /sessions, /stats, /routing, /workflows…)는 index.html을 준다(브라우저 history 라우팅).
 * - 화면에는 데이터가 없다. 데이터는 /api/에서 인증을 거쳐 읽는다.
 */
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};
const MAX_FILE = 1024 * 1024;
const PAGE_ROUTES = [/^\/$/, /^\/m\/[^/]{1,200}$/, /^\/sessions$/, /^\/stats$/, /^\/routing$/, /^\/workflows(\/[^/]{1,100}\/\d{1,9})?$/, /^\/sms$/, /^\/alerts$/];

/** 저장소의 src/web (dist/src/daemon/static.js 기준 세 단계 위) */
export function webDir(): string {
  return fileURLToPath(new URL("../../../src/web/", import.meta.url));
}

interface Entry {
  body: Buffer;
  type: string;
}

export function loadWebFiles(dir: string): Map<string, Entry> {
  const files = new Map<string, Entry>();
  const walk = (rel: string, depth: number) => {
    if (depth > 2) return;
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of names) {
      if (d.name.startsWith(".")) continue;
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (!/^[A-Za-z0-9._/-]+$/.test(r)) continue;
      if (d.isDirectory()) walk(r, depth + 1);
      else if (d.isFile() && TYPES[path.extname(d.name)]) {
        const st = fs.statSync(path.join(dir, r));
        if (st.size <= MAX_FILE) files.set(`/${r}`, { body: fs.readFileSync(path.join(dir, r)), type: TYPES[path.extname(d.name)]! });
      }
    }
  };
  walk("", 0);
  return files;
}

export type StaticHandler = (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => boolean;

export function createStaticHandler(dir = webDir()): StaticHandler {
  const files = loadWebFiles(dir);
  return (req, res, url) => {
    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") return false;
    const p = url.pathname;
    const entry = files.get(p) ?? (PAGE_ROUTES.some((r) => r.test(p)) ? files.get("/index.html") : undefined);
    if (!entry) return false;
    res.writeHead(200, { "content-type": entry.type, "content-length": entry.body.length, "cache-control": "no-cache" });
    res.end(method === "HEAD" ? undefined : entry.body);
    return true;
  };
}
