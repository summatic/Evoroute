import path from "node:path";
import { agentLauncher } from "../launcher.js";
import { type Adapter, type PermissionProfile, jsonLines } from "./types.js";
import { loadPatterns } from "./patterns.js";

const patterns = loadPatterns("codex");

const PROFILE_ARGS = {
  "read-only": ["-s", "read-only"],
  "workspace-write": ["-s", "workspace-write"],
  full: ["--dangerously-bypass-approvals-and-sandbox"],
} satisfies Record<PermissionProfile, string[]>;

/**
 * Codex CLI one-shot: `codex exec --json -o <파일> -`.
 * JSONL 순서: thread.started → turn.started → item.completed… → turn.completed | turn.failed (스파이크 1.1-3)
 * externalSandbox면 파일 제한을 바깥 샌드박스에 맡긴다. 이때 read-only는 프롬프트 지시일 뿐 강제되지 않는다.
 */
export const codex: Adapter = {
  name: "codex",
  verified: true,
  versionArgs: ["--version"],
  build(input) {
    const lastMessageFile = path.join(input.runDir, "last.md");
    const argv = [
      "codex", "exec",
      "--json",
      // 더 좁은 샌드박스 안에서는 실행 폴더에 쓸 수 없다. 같은 글이 JSONL의 마지막 agent_message에도 있다.
      ...(agentLauncher() ? [] : ["-o", lastMessageFile]),
      "-C", input.cwd,
      "--skip-git-repo-check",
      ...(input.externalSandbox && input.profile !== "full" ? ["-s", "danger-full-access"] : PROFILE_ARGS[input.profile]),
    ];
    if (input.model) argv.push("-m", input.model);
    if (input.effort) argv.push("-c", `model_reasoning_effort="${input.effort}"`);
    argv.push("-");
    return { argv, promptVia: "stdin", lastMessageFile };
  },
  parse(stdout, files) {
    const lines = jsonLines(stdout);
    const thread = lines.find((l) => l.type === "thread.started");
    const completed = [...lines].reverse().find((l) => l.type === "turn.completed");
    const failed = [...lines].reverse().find((l) => l.type === "turn.failed" || l.type === "error");
    const messages = lines
      .filter((l) => l.type === "item.completed")
      .map((l) => l.item as Record<string, unknown> | undefined)
      .filter((i) => i?.type === "agent_message")
      .map((i) => String(i?.text ?? ""));
    const finalText = (files.lastMessage ?? messages.at(-1) ?? "").trim();
    const errorText = failed ? JSON.stringify(failed).slice(0, 2000) : undefined;
    const hint = patterns.classify(errorText, files.stderr);
    return {
      ok: failed ? false : completed ? true : null,
      finalText,
      sessionRef: thread?.thread_id as string | undefined,
      providerUsage: completed ? { source: "codex.turn.completed", usage: completed.usage } : undefined,
      hint,
      ...(hint === "limit" ? { quotaScope: patterns.classifyQuotaScope(errorText, files.stderr) } : {}),
      errorText: errorText ?? (completed ? undefined : files.stderr?.slice(-2000)),
    };
  },
};
