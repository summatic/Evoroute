import { fileURLToPath } from "node:url";
import { agy } from "./agy.js";
import { claude } from "./claude.js";
import { loadPatterns } from "./patterns.js";
import { type Adapter, type QuotaScope, jsonLines } from "./types.js";

const SCRIPT = fileURLToPath(new URL("./fake-agent.js", import.meta.url));
const patterns = loadPatterns("claude");

function makeFake(name: string, promptVia: "stdin" | "arg"): Adapter {
  return {
    name,
    verified: true,
    versionArgs: ["--version"],
    build(input) {
      // argv[0]을 node 절대 경로로 둬서 PATH와 상관없이 돈다.
      const argv = [process.execPath, SCRIPT];
      if (input.model) argv.push("--model", input.model);
      if (input.effort) argv.push("--effort", input.effort);
      if (promptVia === "arg") argv.push("--prompt", input.promptText);
      return { argv, promptVia };
    },
    isWaitingForSignIn: agy.isWaitingForSignIn,
    parse(stdout, files) {
      const r = [...jsonLines(stdout)].reverse().find((l) => l.type === "result");
      if (!r) return agy.parse(stdout, files);
      if (Array.isArray(r.permission_denials)) return claude.parse(stdout, files);
      const hint = r.hint as "sign_in" | "limit" | undefined;
      const quotaScope =
        r.quotaScope === "model" || r.quotaScope === "account"
          ? (r.quotaScope as QuotaScope)
          : hint === "limit"
            ? patterns.classifyQuotaScope(String(r.text ?? ""), files.stderr)
            : undefined;
      return {
        ok: r.ok === true,
        finalText: String(r.text ?? ""),
        sessionRef: String(r.session ?? ""),
        modelResolved: typeof r.model === "string" && r.model ? r.model : "fake-1",
        providerUsage: { source: "fake", turns: 1 },
        hint,
        ...(quotaScope ? { quotaScope } : {}),
        errorText: r.ok === true ? undefined : String(r.text ?? ""),
      };
    },
  };
}

/** 테스트용 가짜 에이전트. 실제 구독을 쓰지 않고 러너·수거·복구 경로를 검증한다. */
export const fake = makeFake("fake", "stdin");
export const fakeArg = makeFake("fake-arg", "arg");
