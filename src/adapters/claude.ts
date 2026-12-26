import { type Adapter, type PermissionProfile, type QuotaScope, type StepGuard, jsonLines } from "./types.js";
import { loadPatterns } from "./patterns.js";

const patterns = loadPatterns("claude");

function rateLimitScope(info: { rateLimitType?: string; scope?: string } | undefined, ...texts: (string | undefined)[]): QuotaScope {
  if (info?.scope === "model") return "model";
  if (info?.scope === "account") return "account";
  const kind = info?.rateLimitType?.toLowerCase();
  if (kind) {
    if (/(?:opus|sonnet|haiku|model)/.test(kind)) return "model";
    if (/(?:five_hour|5_hour|seven_day|7_day|session|account|overage)/.test(kind)) return "account";
  }
  return patterns.classifyQuotaScope(...texts);
}

const PROFILE_ARGS = {
  "read-only": ["--permission-mode", "plan"],
  "workspace-write": ["--permission-mode", "acceptEdits", "--disallowed-tools", "Bash(git push*)", "Bash(rm -rf*)", "WebFetch"],
  full: ["--dangerously-skip-permissions"],
} satisfies Record<PermissionProfile, string[]>;

const HOOK_NAMES = { before_tool: "PreToolUse", after_tool: "PostToolUse", stop: "Stop" } as const;

/** --setting-sources ""이어도 --settings로 넘긴 값은 적용된다. */
function guardArgs(guard: StepGuard): string[] {
  const hooks: Record<string, unknown[]> = {};
  for (const hook of guard.hooks) {
    (hooks[HOOK_NAMES[hook.on]] ??= []).push({
      ...(hook.on === "stop" ? {} : { matcher: hook.tools ?? "*" }),
      hooks: [{ type: "command", command: hook.run }],
    });
  }
  const { mcp } = guard;
  const allow = mcp?.servers.flatMap(({ name, tools }) => tools.length ? tools.map((tool) => `mcp__${name}__${tool}`) : [`mcp__${name}`]);
  return [
    "--settings", JSON.stringify({
      permissions: { ...(allow ? { allow } : {}), deny: guard.deny_tools },
      hooks,
      ...(mcp ? { allowedMcpServers: mcp.servers.map(({ name }) => ({ serverName: name })) } : {}),
    }),
    ...(mcp ? ["--mcp-config", mcp.config] : []),
    ...(guard.max_turns ? ["--max-turns", String(guard.max_turns)] : []),
  ];
}

/**
 * Claude Code one-shot: `claude -p --output-format stream-json --verbose`.
 * - --bare는 쓰지 않는다(구독 로그인 대신 API 키만 받음, 설계 1.3).
 * - --setting-sources "" --strict-mcp-config: 사용자 설정·플러그인 훅이 결과를 오염시키는 것을 막는다(리뷰 R-6).
 * - --permission-prompts none: 물어볼 일은 자동 거부(설계 4.5).
 */
export const claude: Adapter = {
  name: "claude",
  verified: true,
  versionArgs: ["--version"],
  signInWarning: patterns.signInWarning,
  build(input) {
    const argv = [
      "claude",
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--setting-sources", "",
      "--strict-mcp-config",
      "--permission-prompts", "none",
    ];
    argv.push(...PROFILE_ARGS[input.profile]);
    if (input.model) argv.push("--model", input.model);
    if (input.effort) argv.push("--effort", input.effort);
    if (input.guard) argv.push(...guardArgs(input.guard));
    return { argv, promptVia: "stdin" };
  },
  parse(stdout, files) {
    const lines = jsonLines(stdout);
    const init = lines.find((l) => l.type === "system" && l.subtype === "init");
    const newest = [...lines].reverse();
    const result = newest.find((l) => l.type === "result");
    const rateLimit = newest.find((l) => l.type === "rate_limit_event")?.rate_limit_info as
      { status?: string; resetsAt?: number; rateLimitType?: string; scope?: string } | undefined;
    const rejected = rateLimit?.status === "rejected";
    const quotaResetAt = rejected && Number.isFinite(rateLimit.resetsAt) ? rateLimit.resetsAt! * 1000 : undefined;
    if (!result) {
      const hint = rejected ? "limit" : patterns.classify(files.stderr);
      return {
        ok: null,
        finalText: "",
        modelResolved: init?.model as string | undefined,
        hint,
        ...(hint === "limit" ? { quotaScope: rateLimitScope(rateLimit, files.stderr) } : {}),
        quotaResetAt,
        errorText: files.stderr?.slice(-2000),
      };
    }
    const text = typeof result.result === "string" ? result.result : "";
    const isError = result.is_error === true || result.subtype !== "success";
    const denials = Array.isArray(result.permission_denials) ? result.permission_denials.length : 0;
    const repeatDenial = denials >= 3;
    const hint = repeatDenial ? "permission" : isError ? (rejected ? "limit" : patterns.classify(text, files.stderr)) : undefined;
    return {
      ok: !isError && !repeatDenial,
      finalText: text,
      sessionRef: result.session_id as string | undefined,
      modelResolved: init?.model as string | undefined,
      providerUsage: {
        source: "claude.stream-json.result",
        usage: result.usage,
        modelUsage: result.modelUsage,
        // 구독 로그인에서는 실제 과금이 아니라 목록가 환산치(스파이크 1.1-4)
        total_cost_usd_list: result.total_cost_usd,
        num_turns: result.num_turns,
        duration_ms: result.duration_ms,
        permission_denials: denials,
      },
      hint,
      ...(hint === "limit" ? { quotaScope: rateLimitScope(rateLimit, text, files.stderr) } : {}),
      quotaResetAt,
      errorText: repeatDenial ? `도구 권한 거부 ${denials}회` : result.subtype === "error_max_turns" ? "정해 둔 최대 차례 수(max_turns)에 닿아 멈췄습니다" : isError ? text || files.stderr?.slice(-2000) : undefined,
    };
  },
};
