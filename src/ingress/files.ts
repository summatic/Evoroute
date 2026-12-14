import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { redactIngress } from "../security/redact-ingress.js";
import type { SttAdapter } from "./stt.js";

export const MAX_INGRESS_BYTES = 15 * 1024 * 1024;
export const MAX_INGRESS_FILES = 5;
export const MAX_TOTAL_INGRESS_BYTES = 30 * 1024 * 1024;
export const MAX_INGRESS_DURATION_MS = 90_000;
const AUDIO = new Set(["audio/mpeg", "audio/mp4", "audio/m4a", "audio/x-m4a", "audio/ogg", "audio/wav", "audio/webm"]);
const IMAGE = new Set(["image/png", "image/jpeg", "image/webp"]);
const DOCUMENT = new Set(["application/pdf", "text/plain"]);
export const ALLOWED_INGRESS_MIME = new Set([...AUDIO, ...IMAGE, ...DOCUMENT]);

export interface SlackFile {
  id?: string;
  name?: string;
  mimetype?: string;
  size?: number;
  url_private_download?: string;
}

export class IngressFileError extends Error {
  constructor(readonly code: "disabled" | "unsupported_type" | "too_large" | "too_many" | "timeout" | "invalid_url" | "download_failed" | "invalid_file" | "stt_unavailable") { super(code); }
}

export function safeSlackDownloadUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new IngressFileError("invalid_url"); }
  if (url.protocol !== "https:" || url.hostname !== "files.slack.com" || url.port || url.username || url.password)
    throw new IngressFileError("invalid_url");
  return url;
}

export interface FileIngressOptions {
  botToken: string;
  stt: SttAdapter;
  fetch?: typeof fetch;
  tempRoot?: string;
  maxDurationMs?: number;
}

export interface ProcessedSlackFiles {
  attachments: string;
  voiceTranscripts: string[];
  totalBytes: number;
}

function remaining(deadline: number): number {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new IngressFileError("timeout");
  return ms;
}

async function beforeDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
  const ms = remaining(deadline);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new IngressFileError("timeout")), ms);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

function safeName(name: string | undefined): string {
  return (name ?? "attachment").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) || "attachment";
}

function checkSignature(mime: string, data: Buffer): void {
  const starts = (sig: string) => data.subarray(0, sig.length).toString("binary") === sig;
  if (mime === "application/pdf" && (!starts("%PDF-") || !data.includes(Buffer.from("%%EOF")))) throw new IngressFileError("invalid_file");
  if (mime === "image/png" && !data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new IngressFileError("invalid_file");
  if (mime === "image/jpeg" && !(data[0] === 0xff && data[1] === 0xd8 && data[data.length - 2] === 0xff && data[data.length - 1] === 0xd9)) throw new IngressFileError("invalid_file");
  if (mime === "image/webp" && !(starts("RIFF") && data.subarray(8,12).toString("ascii") === "WEBP")) throw new IngressFileError("invalid_file");
}

/** Never follow redirects: an Authorization header cannot reach another host. */
async function download(file: SlackFile, dir: string, index: number, options: FileIngressOptions, deadline: number, signal: AbortSignal): Promise<Buffer> {
  const url = safeSlackDownloadUrl(file.url_private_download ?? "");
  let response: Response;
  try {
    response = await beforeDeadline((options.fetch ?? fetch)(url, { headers: { Authorization: `Bearer ${options.botToken}` },
      redirect: "manual", signal: AbortSignal.any([AbortSignal.timeout(Math.min(30_000, remaining(deadline))), signal]) }), deadline);
  } catch (error) { if (error instanceof IngressFileError) throw error; if (signal.aborted || Date.now() >= deadline) throw new IngressFileError("timeout"); throw new IngressFileError("download_failed"); }
  if (!response.ok || response.status >= 300 || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new IngressFileError("download_failed");
  }
  if ((file.mimetype?.toLowerCase() === "text/plain" || AUDIO.has(file.mimetype?.toLowerCase() ?? "")) &&
      response.headers.get("content-type")?.toLowerCase().startsWith("text/html")) {
    await response.body.cancel().catch(() => {});
    throw new IngressFileError("invalid_file");
  }
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_INGRESS_BYTES)) {
    await response.body.cancel().catch(() => {});
    throw new IngressFileError("too_large");
  }
  const handle = await fs.open(path.join(dir, `${index}-${safeName(file.name)}`), "wx", 0o600);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await beforeDeadline(reader.read(), deadline);
      if (done) break;
      total += value.byteLength;
      if (total > MAX_INGRESS_BYTES) {
        void reader.cancel().catch(() => {});
        throw new IngressFileError("too_large");
      }
      const chunk = Buffer.from(value);
      chunks.push(chunk);
      let offset = 0;
      while (offset < chunk.length) offset += (await handle.write(chunk, offset, chunk.length - offset)).bytesWritten;
    }
  } catch (error) {
    if (error instanceof IngressFileError) throw error;
    if (signal.aborted || Date.now() >= deadline) throw new IngressFileError("timeout");
    throw new IngressFileError("download_failed");
  } finally { await handle.close(); }
  return Buffer.concat(chunks, total);
}

/** All downloaded bytes live in an isolated 0700 directory until this call returns. */
export async function processSlackFiles(files: readonly SlackFile[], options: FileIngressOptions): Promise<ProcessedSlackFiles> {
  if (files.length > MAX_INGRESS_FILES) throw new IngressFileError("too_many");
  const deadline = Date.now() + (options.maxDurationMs ?? MAX_INGRESS_DURATION_MS);
  const abort = new AbortController();
  const dir = await fs.mkdtemp(path.join(options.tempRoot ?? os.tmpdir(), "evoroute-ingress-"));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    timer = setTimeout(() => abort.abort(), Math.max(1, remaining(deadline)));
    await fs.chmod(dir, 0o700);
    const output: string[] = [];
    const voiceTranscripts: string[] = [];
    let totalBytes = 0;
    let declaredBytes = 0;
    for (const [index, file] of files.entries()) {
      remaining(deadline);
      const mime = file.mimetype?.toLowerCase() ?? "";
      if (!ALLOWED_INGRESS_MIME.has(mime)) throw new IngressFileError("unsupported_type");
      if (file.size !== undefined && (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_INGRESS_BYTES)) throw new IngressFileError("too_large");
      if (file.size !== undefined) {
        declaredBytes += file.size;
        if (declaredBytes > MAX_TOTAL_INGRESS_BYTES) throw new IngressFileError("too_large");
      }
      const data = await download(file, dir, index, options, deadline, abort.signal);
      totalBytes += data.length;
      if (totalBytes > MAX_TOTAL_INGRESS_BYTES) throw new IngressFileError("too_large");
      checkSignature(mime, data);
      const name = safeName(file.name);
      let content: string;
      if (AUDIO.has(mime)) {
        remaining(deadline);
        try { content = (await beforeDeadline(options.stt.transcribe({ buffer: data, mimeType: mime, filename: name }), deadline)).text; }
        catch (error) { if (error instanceof IngressFileError && error.code === "timeout") throw error; throw new IngressFileError("stt_unavailable"); }
        voiceTranscripts.push(redactIngress(content, { max: 2000, forPrompt: true }).text);
      } else if (mime === "text/plain") {
        try { content = new TextDecoder("utf-8", { fatal: true }).decode(data); }
        catch { throw new IngressFileError("invalid_file"); }
        if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(content)) throw new IngressFileError("invalid_file");
      } else if (mime === "application/pdf") {
        // No parser dependency: do not interpret untrusted PDF streams or encrypted objects.
        content = data.includes(Buffer.from("/Encrypt")) ? "암호화된 PDF 문서(본문 추출 불가)" : "PDF 문서(본문 추출 없음)";
      } else {
        content = `이미지 첨부(${mime}, ${data.length}바이트)`;
      }
      output.push(`[첨부 ${index + 1}: ${name}] ${redactIngress(content, { max: 2000, forPrompt: true }).text}`);
    }
    return { attachments: output.join("\n"), voiceTranscripts, totalBytes };
  } finally {
    if (timer) clearTimeout(timer);
    abort.abort();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export function fileIngressRejection(error: unknown): string {
  const code = error instanceof IngressFileError ? error.code : "download_failed";
  switch (code) {
    case "disabled": return "파일 첨부 처리가 비활성화되어 있습니다.";
    case "unsupported_type": return "지원하지 않는 파일 형식입니다. 음성, PNG/JPEG/WebP, PDF, 텍스트만 사용할 수 있습니다.";
    case "too_large": return "파일 크기는 각각 15 MiB, 멘션 전체는 30 MiB 이하여야 합니다.";
    case "too_many": return "한 번에 첨부할 수 있는 파일은 최대 5개입니다.";
    case "timeout": return "파일 처리 시간이 초과되었습니다. 파일 수나 크기를 줄여 다시 시도해 주세요.";
    case "invalid_url": return "Slack 파일 주소를 안전하게 확인할 수 없어 처리하지 않았습니다.";
    case "invalid_file": return "파일 형식이 손상되었거나 확인되지 않아 처리하지 않았습니다.";
    case "stt_unavailable": return "음성 전사를 사용할 수 없습니다. Groq 키 설정이나 서비스 상태를 확인해 주세요.";
    default: return "파일을 다운로드하지 못했습니다. 다시 시도해 주세요.";
  }
}
