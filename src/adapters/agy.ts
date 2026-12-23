import { type Adapter, type PermissionProfile, jsonLines } from "./types.js";
import { loadPatterns } from "./patterns.js";

const patterns = loadPatterns("agy");

const PROFILE_ARGS = {
  "read-only": ["--mode", "plan"],
  "workspace-write": ["--mode", "accept-edits"],
  full: ["--mode", "auto"],
} satisfies Record<PermissionProfile, string[]>;

/** auto 모드는 자체 샌드박스를 켜므로 바깥 샌드박스 안에서는 full도 accept-edits로 낮춘다. */
const externalSandboxArgs = (profile: PermissionProfile): string[] => [
  ...PROFILE_ARGS[profile === "full" ? "workspace-write" : profile],
  "--settings", JSON.stringify({ enableTerminalSandbox: false }),
];

/**
 * Google 어댑터(Antigravity CLI) one-shot: `agy --output-format stream-json --mode <모드> -p "<프롬프트>"`.
 * -p는 값을 받는 플래그라 프롬프트를 인자로 넘긴다(스파이크 1.1-2).
 * 결과 줄: {"event":"result","result":{"status":"SUCCESS"|"ERROR","response":…,"conversation_id":…,"usage":…}}
 * 개발 Mac과 대상 Air의 GUI 로그인 세션에서 one-shot 실행을 확인했다(스파이크 3.1).
 */
export const agy: Adapter = {
  name: "agy",
  verified: true,
  versionArgs: ["--version"],
  isWaitingForSignIn: patterns.isWaitingForSignIn,
  build(input) {
    const argv = [
      "agy",
      "--output-format", "stream-json",
      ...(input.externalSandbox ? externalSandboxArgs(input.profile) : PROFILE_ARGS[input.profile]),
    ];
    if (input.model) argv.push("--model", input.model);
    if (input.effort) argv.push("--effort", input.effort);
    argv.push("-p", input.promptText);
    return { argv, promptVia: "arg" };
  },
  parse(stdout, files) {
    const lines = jsonLines(stdout);
    const ev = [...lines].reverse().find((l) => l.event === "result");
    const r = (ev?.result ?? undefined) as Record<string, unknown> | undefined;
    if (!r) {
      const hint = patterns.classify(files.stderr);
      return {
        ok: null,
        finalText: "",
        hint,
        ...(hint === "limit" ? { quotaScope: patterns.classifyQuotaScope(files.stderr) } : {}),
        errorText: files.stderr?.slice(-2000),
      };
    }
    const finalText = String(r.response ?? "").trim();
    // 권한이 거부되면 agy는 거기서 끝내면서도 종료 코드 0과 SUCCESS를 낸다(1.5.30).
    const denied = finalText === "" && Array.isArray(r.denied_actions) && r.denied_actions.length > 0;
    const ok = r.status === "SUCCESS" && !denied;
    const err = typeof r.error === "string" ? r.error : undefined;
    const hint = ok ? undefined : denied ? "permission" : patterns.classify(err, files.stderr);
    return {
      ok,
      finalText,
      sessionRef: (r.conversation_id as string | undefined) || undefined,
      providerUsage: { source: "agy.result", usage: r.usage, num_turns: r.num_turns, duration_seconds: r.duration_seconds },
      hint,
      ...(hint === "limit" ? { quotaScope: patterns.classifyQuotaScope(err, files.stderr) } : {}),
      errorText: ok ? undefined : err ?? files.stderr?.slice(-2000),
    };
  },
};
