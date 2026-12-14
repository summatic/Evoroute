import { appendEvent, tx } from "../db/db.js";
import type { Runner } from "../runner/runner.js";
import { redactIngress } from "../security/redact-ingress.js";
import { fileIngressRejection, IngressFileError, processSlackFiles, type FileIngressOptions } from "../ingress/files.js";
import type { AppMentionPayload } from "../slack/transport.js";
import { LadderOrchestrator, route, RulesOrchestrator } from "./router.js";
import { memoryContext } from "../memory/store.js";
import type { Orchestrator } from "./types.js";

/**
 * Log-safe failure kind for a route() exception: a fixed code chosen by the error's constructor, never its
 * message or its (mutable) name, either of which can carry the user's request or capability input.
 */
function routeFailureKind(error: unknown): string {
  if (error instanceof TypeError) return "type_error";
  if (error instanceof RangeError) return "range_error";
  if (error instanceof SyntaxError) return "syntax_error";
  if (error instanceof ReferenceError) return "reference_error";
  if (error instanceof Error) return "error";
  return "non_error";
}

/** SQLite owns both event deduplication and thread context; per-thread calls are serialized. */
export function makeMentionHandler(runner: Runner, wake: () => void, makeOrchestrator?: () => Orchestrator,
  fileIngress?: FileIngressOptions, log?: (line: string) => void) {
  const threadQueues = new Map<string, Promise<unknown>>();
  let lastMemoryErrorAt = 0;

  const handleOne = async (envelope: AppMentionPayload): Promise<string | null> => {
    const db = runner.db;
    const context = tx(db, () => {
      const cutoff = Date.now() - 30 * 24 * 60 * 60_000;
      db.prepare("DELETE FROM slack_ingress WHERE received_at<?").run(cutoff);
      db.prepare("DELETE FROM thread_contexts WHERE updated_at<?").run(cutoff);
      db.prepare("DELETE FROM orchestrator_calls WHERE started_at<?").run(cutoff);
      const ingressCount = db.prepare("SELECT count(*) AS n FROM slack_ingress").get() as { n: number };
      if (ingressCount.n > 100_000) db.prepare("DELETE FROM slack_ingress WHERE event_id IN (SELECT event_id FROM slack_ingress ORDER BY received_at LIMIT ?)")
        .run(ingressCount.n - 100_000);
      const threadCount = db.prepare("SELECT count(*) AS n FROM thread_contexts").get() as { n: number };
      if (threadCount.n > 10_000) db.prepare("DELETE FROM thread_contexts WHERE (channel,thread_ts) IN (SELECT channel,thread_ts FROM thread_contexts ORDER BY updated_at LIMIT ?)")
        .run(threadCount.n - 10_000);
      const inserted = db.prepare("INSERT OR IGNORE INTO slack_ingress (event_id,channel,thread_ts,received_at) VALUES (?,?,?,?)")
        .run(envelope.event_id, envelope.channel, envelope.thread_ts, Date.now());
      if (Number(inserted.changes) === 0) return null;
      const previous = db.prepare("SELECT context_json FROM thread_contexts WHERE channel=? AND thread_ts=?")
        .get(envelope.channel, envelope.thread_ts) as { context_json: string } | undefined;
      let history: { role: string; text: string }[] = [];
      try {
        const parsed = previous ? JSON.parse(previous.context_json) as { history?: unknown } : {};
        history = Array.isArray(parsed?.history) ? parsed.history.filter((h): h is { role: string; text: string } =>
          !!h && typeof h.role === "string" && typeof h.text === "string").slice(-8) : [];
      } catch { /* reset corrupt history */ }
      history = [...history.slice(-8), { role: "user", text: redactIngress(envelope.text, { max: 2000, forPrompt: true }).text }];
      db.prepare(`INSERT INTO thread_contexts (channel,thread_ts,user,context_json,updated_at) VALUES (?,?,?,?,?)
        ON CONFLICT(channel,thread_ts) DO UPDATE SET user=excluded.user,context_json=excluded.context_json,updated_at=excluded.updated_at`)
        .run(envelope.channel, envelope.thread_ts, envelope.user, JSON.stringify({ history }), Date.now());
      appendEvent(db, { type: "slack.app_mention", source: "slack", data: { eventId: envelope.event_id, channel: envelope.channel, threadTs: envelope.thread_ts, user: envelope.user } });
      // Never replay assistant/tool output into a later model prompt.
      return { history: history.filter((h) => h.role === "user").slice(-8) };
    });
    if (!context) return null;
    let message = envelope.text.replace(/<@[UW][A-Z0-9]+>/g, "").trim();
    if (!message && envelope.files?.length && !runner.cfg.ingress?.enabled) {
      return fileIngressRejection(new IngressFileError("disabled"));
    }
    let attachments: string | undefined;
    let voiceTranscript = false;
    if (envelope.files?.length && runner.cfg.ingress?.enabled) {
      if (!fileIngress) return fileIngressRejection(new IngressFileError("disabled"));
      let processed;
      try { processed = await processSlackFiles(envelope.files, fileIngress); }
      catch (error) { return fileIngressRejection(error); }
      voiceTranscript = !message && envelope.files.length === 1 && processed.voiceTranscripts.length === 1;
      if (voiceTranscript) {
        message = processed.voiceTranscripts[0]!.replace(/[.,!?。…\s]+$/gu, "").trim();
        if (!message) return "음성에서 요청 내용을 인식하지 못했습니다. 다시 말씀해 주세요.";
      } else {
        attachments = processed.attachments;
      }
      const safeInput = redactIngress(message, { max: 2000, forPrompt: true }).text;
      context.history[context.history.length - 1] = { role: "user", text: safeInput };
      tx(db, () => {
        db.prepare("UPDATE thread_contexts SET context_json=?,updated_at=? WHERE channel=? AND thread_ts=?")
          .run(JSON.stringify(context), Date.now(), envelope.channel, envelope.thread_ts);
      });
    }
    const capabilityContext = { runner, user: envelope.user, channel: envelope.channel, threadTs: envelope.thread_ts, wake };
    const configured = runner.cfg.orchestrator;
    const orchestrator = makeOrchestrator?.() ?? (configured.adapter === "rules"
      ? new RulesOrchestrator() : new LadderOrchestrator(capabilityContext, configured.ladder));
    let memory: string | undefined;
    if (runner.cfg.memory.enabled) {
      try { memory = memoryContext(db, runner.cfg.memory, message); }
      catch {
        const now = Date.now();
        if (now - lastMemoryErrorAt >= 60_000) {
          log?.("memory: 인덱싱 실패. 이번 요청에서는 메모리 없이 계속합니다");
          lastMemoryErrorAt = now;
        }
      }
    }
    let result;
    try {
      result = await route({ user: envelope.user, channel: envelope.channel, threadTs: envelope.thread_ts,
        text: redactIngress(message, { max: 2000, forPrompt: true }).text, context,
        ...(attachments ? { attachments } : {}), ...(memory ? { memory, memoryLimitBytes: runner.cfg.memory.contextBytes } : {}), ...(voiceTranscript ? { voiceTranscript: true } : {}) }, capabilityContext, orchestrator);
    } catch (error) {
      log?.(`mention: 요청 처리 실패. 원인 종류=${routeFailureKind(error)}`);
      result = { text: "요청을 처리하지 못했습니다. 상태·목록·브리핑·문자·워크플로우·승인·리마인더를 입력하세요.", results: [], usedModel: false };
    }
    const response = result.text.slice(0, 3500);
    tx(db, () => {
      const row = db.prepare("SELECT context_json FROM thread_contexts WHERE channel=? AND thread_ts=?")
        .get(envelope.channel, envelope.thread_ts) as { context_json: string } | undefined;
      let prior: { role: string; text: string }[] = [];
      try {
        const parsed = row ? JSON.parse(row.context_json) as { history?: unknown } : {};
        prior = Array.isArray(parsed?.history) ? parsed.history.filter((h): h is { role: string; text: string } =>
          !!h && typeof h.role === "string" && typeof h.text === "string").slice(-8) : [];
      } catch { /* corrupt context resets */ }
      const history = [...prior, { role: "assistant", text: redactIngress(response, { max: 2000 }).text }];
      db.prepare("UPDATE thread_contexts SET context_json=?,updated_at=? WHERE channel=? AND thread_ts=?")
        .run(JSON.stringify({ history }), Date.now(), envelope.channel, envelope.thread_ts);
    });
    return response;
  };

  return (envelope: AppMentionPayload): Promise<string | null> => {
    const key = `${envelope.channel}:${envelope.thread_ts}`;
    const prev = threadQueues.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => handleOne(envelope));
    const tail = run.finally(() => {
      if (threadQueues.get(key) === tail) threadQueues.delete(key);
    });
    threadQueues.set(key, tail);
    return run;
  };
}
