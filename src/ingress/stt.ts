import { vaultGet, type VaultGetResult } from "../security/vault.js";
import { MAX_INGRESS_BYTES } from "./files.js";

export interface SttAdapter {
  transcribe(input: { buffer: Buffer; mimeType: string; filename: string; language?: string }): Promise<{ text: string; provider: string }>;
}

export class SttError extends Error {
  constructor(readonly code: "too_large" | "missing_key" | "unavailable" | "invalid_response") { super(code); }
}

export interface GroqSttOptions {
  model?: string;
  language?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** 키체인 서비스 이름. 기본 evoroute-groq */
  vaultService?: string;
  getKey?: () => Promise<VaultGetResult>;
}

/** API key is read at call time and never appears in an exception or log. */
export class GroqWhisperAdapter implements SttAdapter {
  constructor(private readonly options: GroqSttOptions = {}) {}

  async transcribe(input: { buffer: Buffer; mimeType: string; filename: string; language?: string }): Promise<{ text: string; provider: string }> {
    if (input.buffer.length > MAX_INGRESS_BYTES) throw new SttError("too_large");
    let key: VaultGetResult;
    try { key = await (this.options.getKey ?? (() => vaultGet(this.options.vaultService ?? "evoroute-groq", "api-key")))(); }
    catch { throw new SttError("missing_key"); }
    if (!key.ok) throw new SttError("missing_key");
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(input.buffer)], { type: input.mimeType }), input.filename);
    form.set("model", this.options.model ?? "whisper-large-v3-turbo");
    form.set("language", input.language ?? this.options.language ?? "ko");
    form.set("response_format", "json");
    let response: Response;
    try {
      response = await (this.options.fetch ?? fetch)("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST", headers: { Authorization: `Bearer ${key.value}` }, body: form,
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000), redirect: "error",
      });
    } catch { throw new SttError("unavailable"); }
    if (!response.ok) throw new SttError("unavailable");
    try {
      const body: unknown = await response.json();
      const text = (body as { text?: unknown } | null)?.text;
      if (typeof text !== "string" || !text.trim()) throw new SttError("invalid_response");
      return { text: text.trim(), provider: "groq" };
    } catch { throw new SttError("invalid_response"); }
  }
}
